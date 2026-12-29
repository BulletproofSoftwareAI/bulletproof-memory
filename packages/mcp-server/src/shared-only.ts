// src/shared-only.ts: a team server that keeps shared memories only (BPM_SHARED_ONLY, docs/PRIVATE-MEMORY.md).
//
// Private memories are then on each person's own computer. This server refuses to take one:
//
//   memory_store            before the text goes anywhere (isForProject)
//   making one private      memory_share and /memory/change take_back (NO_TAKE_BACK)
//   what else takes a text  closed for people's keys (access-control.ts SHARED_ONLY_OPEN)
//   every write             a last look at what goes to the store (assertStaysShared)
//   the start               not on a store that holds a private memory (notSharedIn)
//
// The server's own bookkeeping (audit log, earlier wordings, notes of deletes, links) is private to
// whoever caused it, and is made from shared memories here: it is neither refused nor counted.

import { ALL_ERASURE_COLLECTIONS, isMissingCollection } from "./erasure.js";
import { isShared } from "./visibility.js";

type Payload = Record<string, unknown>;

export const NOT_FOR_PROJECT = 'This server keeps shared memories only. Memory NOT stored: a memory for everybody in a project needs visibility "project" and the name of the project. Keep a private one in the memory on your own computer.';
/** Shown for memory_share and the dashboard's "take back" (person-change.ts adds that nothing was changed). */
export const NO_TAKE_BACK = "this server keeps shared memories only, so none can be made private again: delete the memory instead";
export const HOLDS_PRIVATE = "BPM_SHARED_ONLY is on, but the store holds memories that are private or belong to nobody. Use a new, empty store for the team (docs/PRIVATE-MEMORY.md). Found:";

/** Whether this call of memory_store says that the memory is for everybody in a project it names. */
export const isForProject = (args: { visibility?: unknown; project?: unknown }): boolean =>
  args.visibility === "project" && typeof args.project === "string" && args.project.trim() !== "";

/** The reasons a held memory can be rejected with here: the audit log keeps them as they are. */
export const REJECT_CODES = ["unsafe", "untrue", "duplicate", "not_for_the_team", "other"] as const;
/** Why this decision on a held memory would leave typed text on the server, or null. */
export function typedText(request: { operation: string; note?: string; reason?: string }): string | null {
  if (request.note !== undefined) return "This server keeps shared memories only, so a release takes no note. Nothing was done.";
  if (request.operation === "reject" && !(REJECT_CODES as readonly unknown[]).includes(request.reason)) return `This server keeps shared memories only, so a reason is one of: ${REJECT_CODES.join(", ")}. Nothing was done.`;
  return null;
}

/** Where memories are: also those held for review, and all tiers. */
const MEMORIES: ReadonlySet<string> = new Set(ALL_ERASURE_COLLECTIONS.map((c) => c.name));
const DECIDES = ["owner", "visibility", "project"];

/** Throws when this Qdrant request could leave a memory that no project sees. */
export function assertStaysShared(method: string, path: string, body: unknown): void {
  const m = /^\/collections\/([^/?]+)\/points(\/[^?]*)?(?:\?|$)/.exec(path);
  if (!m || !MEMORIES.has(m[1]) || method === "GET") return;
  const op = `${method} ${m[2] ?? ""}`, b = (body ?? {}) as { points?: unknown; payload?: Payload; keys?: unknown };
  const stays =
    op === "PUT " ? Array.isArray(b.points) && b.points.every((p: { payload?: Payload } | null) => isShared(p?.payload ?? {}))
    : op === "PUT /payload" ? isShared(b.payload ?? {}) // replaces the whole payload
    : op === "POST /payload" ? DECIDES.every((k) => !Object.hasOwn(b.payload ?? {}, k)) || isShared({ owner: "unchanged", visibility: "project", project: "unchanged", ...b.payload })
    : op === "POST /payload/delete" ? Array.isArray(b.keys) && !b.keys.some((k) => DECIDES.includes(String(k)))
    // Reads, deletes and vectors change nothing about who sees a memory. Any other request is not known here.
    : ["POST ", "POST /search", "POST /scroll", "POST /count", "POST /delete", "PUT /vectors"].includes(op);
  if (!stays) throw new Error("refused: this server keeps shared memories only (BPM_SHARED_ONLY)");
}

export interface SharedOnlyDeps {
  /** One request to Qdrant, past the rule of who sees what. */
  store: (method: string, path: string, body?: unknown) => Promise<unknown>;
  /** How many rows of the cold tier in Postgres are not shared; null when there is none. */
  cold: (() => Promise<number>) | null;
}
/** Where the store holds memories that no project sees, and how many. Throws when it cannot be read. */
export async function notSharedIn(deps: SharedOnlyDeps): Promise<Array<{ place: string; count: number }>> {
  const found: Array<{ place: string; count: number }> = [];
  for (const place of MEMORIES) {
    let count = 0;
    for (let offset: unknown; ;) {
      const page = await deps.store("POST", `/collections/${place}/points/scroll`, { limit: 1000, with_payload: DECIDES, with_vector: false, ...(offset === undefined ? {} : { offset }) })
        .catch((err: unknown) => { if (isMissingCollection(err)) return { result: { points: [] } }; throw err; }) as { result?: { points?: Array<{ payload?: Payload }>; next_page_offset?: unknown } };
      if (!Array.isArray(page.result?.points)) throw new Error(`no answer about ${place}`);
      count += page.result.points.filter((p) => !isShared(p.payload ?? {})).length;
      offset = page.result.next_page_offset ?? undefined;
      if (offset === undefined) break;
    }
    if (count > 0) found.push({ place, count });
  }
  const cold = deps.cold ? await deps.cold() : 0;
  return cold > 0 ? [...found, { place: "the cold tier in Postgres", count: cold }] : found;
}
