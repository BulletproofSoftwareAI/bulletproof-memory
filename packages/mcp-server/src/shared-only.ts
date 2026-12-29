// src/shared-only.ts: a team server that keeps shared memories only (BPM_SHARED_ONLY, docs/PRIVATE-MEMORY.md).
//
// Private memories are then on each person's own computer. This server refuses to take one:
//
//   memory_store            before the text goes anywhere (isForProject)
//   making one private      memory_share and /memory/change take_back (NO_TAKE_BACK)
//   what else takes a text  closed for people's keys (access-control.ts SHARED_ONLY_OPEN)
//   every write             a last look at what goes to the store (assertStaysShared)
//   the start               not on a store with anything that was not written with the setting on, or that is private
//                           (notSharedIn, shared-only-tables.ts); the backup asks the same (shared-only-check.ts)
//
// The server's own bookkeeping (audit log, earlier wordings, notes of deletes, links) is private to
// whoever caused it, and is made from shared memories here: written with the setting on, it is not refused.

import { ALL_ERASURE_COLLECTIONS, isMissingCollection } from "./erasure.js";
import { isShared } from "./visibility.js";

type Payload = Record<string, unknown>;

export const NOT_FOR_PROJECT = 'This server keeps shared memories only. Memory NOT stored: a memory for everybody in a project needs visibility "project" and the name of the project. Keep a private one in the memory on your own computer.';
/** Shown for memory_share and the dashboard's "take back" (person-change.ts adds that nothing was changed). */
export const NO_TAKE_BACK = "this server keeps shared memories only, so none can be made private again: delete the memory instead";
export const HOLDS_PRIVATE = "BPM_SHARED_ONLY is on, but the store holds records that are private, or that were written without this setting. Use a new, empty store for the team (docs/PRIVATE-MEMORY.md). Found:";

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

/**
 * On every record that is written while the setting is on, in every collection: transcripts, notes, earlier wordings and
 * held memories have no "who sees it" that could be looked at. One without it was there before, and nobody knows what it holds.
 */
export const MARK = "stored_shared_only";
const isPutOfPoints = (method: string, path: string): "points" | "payload" | null => {
  const m = method === "PUT" ? /^\/collections\/[^/?]+\/points(\/payload)?(?:\?|$)/.exec(path) : null;
  return m ? (m[1] ? "payload" : "points") : null;
};
/** The same request with the mark on what it stores. Throws for one that stores or clears in another way. */
export function withMark(method: string, path: string, body: unknown): unknown {
  if (/^\/collections\/[^/?]+\/points\/(?:batch|payload\/clear)(?:\?|$)/.test(path)) throw new Error("refused: this server keeps shared memories only (BPM_SHARED_ONLY)");
  const kind = isPutOfPoints(method, path), b = (body ?? {}) as { points?: unknown; payload?: Payload };
  if (kind === "payload") return { ...b, payload: { ...b.payload, [MARK]: true } };
  if (kind === null) return body;
  if (!Array.isArray(b.points)) throw new Error("refused: this server keeps shared memories only (BPM_SHARED_ONLY)");
  return { ...b, points: b.points.map((p: { payload?: Payload } | null) => ({ ...p, payload: { ...p?.payload, [MARK]: true } })) };
}
/** An answer of Qdrant without the mark: it is about the store, not about the memory, and a record that is stored again gets it anew. */
export function withoutMark(answer: unknown): unknown {
  const result = (answer as { result?: unknown } | null)?.result, r = result as { points?: unknown; payload?: unknown } | unknown[] | null | undefined;
  const records = Array.isArray(r) ? r : r && typeof r === "object" ? (Array.isArray(r.points) ? r.points : [r]) : [];
  for (const p of records) if (p && typeof p === "object" && p.payload && typeof p.payload === "object") delete (p.payload as Payload)[MARK];
  return answer;
}

export interface SharedOnlyDeps {
  /** One request to Qdrant, past the rule of who sees what, and with the mark in its answer. */
  store: (method: string, path: string, body?: unknown) => Promise<unknown>;
  /** What Postgres holds that is not shared (shared-only-tables.ts); null when there is none. */
  tables: (() => Promise<Place[]>) | null;
}
export interface Place { place: string; count: number }
/** Where the store holds what may be private, and how many records. Throws when it cannot be read. */
export async function notSharedIn(deps: SharedOnlyDeps): Promise<Place[]> {
  const found: Place[] = [];
  const all = await deps.store("GET", "/collections") as { result?: { collections?: Array<{ name: string }> } };
  if (!Array.isArray(all.result?.collections)) throw new Error("no answer about the collections");
  for (const { name: place } of all.result.collections) {
    let count = 0;
    for (let offset: unknown; ;) {
      const page = await deps.store("POST", `/collections/${place}/points/scroll`, { limit: 1000, with_payload: [MARK, ...DECIDES], with_vector: false, ...(offset === undefined ? {} : { offset }) })
        .catch((err: unknown) => { if (isMissingCollection(err)) return { result: { points: [] } }; throw err; }) as { result?: { points?: Array<{ payload?: Payload }>; next_page_offset?: unknown } };
      if (!Array.isArray(page.result?.points)) throw new Error(`no answer about ${place}`);
      count += page.result.points.filter((p) => p.payload?.[MARK] !== true || (MEMORIES.has(place) && !isShared(p.payload))).length;
      offset = page.result.next_page_offset ?? undefined;
      if (offset === undefined) break;
    }
    if (count > 0) found.push({ place, count });
  }
  return [...found, ...(deps.tables ? await deps.tables() : [])];
}
