/**
 * What a program that acts for one signed-in person asks the server (docs/TEAM-MEMORY.md):
 *   GET  /person         whose key this is, and what it may do
 *   POST /person/read    one read from the store, as this person sees it
 *   POST /person/rights  for memories by id: whose they are, and what this person may do with them
 *   POST /memory/change  one change to a memory (person-change.ts)
 *
 * All of them need a key whose entry in the access policy names a person; the operator's key and a
 * key without a person are refused. The list of reads is closed, and each goes through the one
 * guard (visibility.ts). A memory that is hidden is answered like one that does not exist.
 */
import { z } from "zod";
import { authorize, teamRefusal, type AccessRequest, type Operation, type Principal } from "./access-control.js";
import { BackendError } from "./backend-error.js";
import { INTERNAL_COLLECTIONS } from "./open-delete.js";
import { personSessions } from "./past-sessions/service.js";
import { isOwner, type Viewer } from "./visibility.js";

type Payload = Record<string, unknown>;
export interface Reply { status: number; json: unknown }
export interface Caller { principal: Principal; viewer: Viewer; activeProject: string }

export const PERSON_ROUTES: Readonly<Record<string, string>> = Object.freeze({ "/person": "GET", "/person/read": "POST", "/person/rights": "POST", "/memory/change": "POST" });
/** Held writes, the notes of unfinished deletes and the wordings from before an edit: here they are collections that do not exist. */
const INTERNAL: ReadonlySet<string> = new Set(INTERNAL_COLLECTIONS);
export const MAX_PAGE = 10_000;
export const MAX_IDS = 200;

/** The verified person of this caller, or null. */
export function personOf({ principal, viewer }: Caller): string | null {
  return viewer.team && principal.via === "bridge" && viewer.person?.assurance === "verified" && principal.person?.id === viewer.person.id ? viewer.person.id : null;
}
export const NO_PERSON = "This key belongs to no person. Use the key of an entry with \"person\" in the access policy (docs/TEAM-MEMORY.md).";
export const NEEDS_SIGN_IN = "This needs the key a person signs in with (\"sign_in\" in the access policy). Nothing was changed.";

// ── What a person may do with one memory ────────────────────────────────────

export const ACTIONS = ["edit", "confirm", "release", "forget", "share", "take_back"] as const;
export type Action = (typeof ACTIONS)[number];
/**
 * The grants each action needs in the memory's own project. `signIn`: only with a key that is made
 * for signing in, so that an assistant cannot confirm what it wrote. `owner`: only the owner.
 */
export const ACTION_RULES: Readonly<Record<Action, { needs: readonly Operation[]; signIn?: true; owner?: true }>> = Object.freeze({
  edit: { needs: ["write"] },
  confirm: { needs: ["verify", "write"], signIn: true },
  release: { needs: ["quarantine", "write"], signIn: true },
  forget: { needs: ["forget"] },
  share: { needs: ["write"], owner: true },
  take_back: { needs: [], owner: true }, // it only hides what is their own
});
const projectOf = (p: Payload): string | undefined => (typeof p.project === "string" && p.project !== "" ? p.project : undefined);

/** The access checks that an action on a memory with this payload has to pass. */
export function actionRequests(action: Action, payload: Payload, activeProject: string): AccessRequest[] {
  const project = projectOf(payload);
  return ACTION_RULES[action].needs.map((operation) => ({ operation, target: `/memory/change ${action}`, scope: "explicit", ...(project ? { project } : {}), activeProject }));
}
/** What the caller may do with a memory that they see. An external grant source is asked only when they do it. */
export function rightsOn(caller: Caller, payload: Payload): Record<Action, boolean> {
  const { principal, viewer } = caller, mine = isOwner(viewer, payload), shared = payload.visibility === "project";
  return Object.fromEntries(ACTIONS.map((action) => {
    const rule = ACTION_RULES[action];
    const possible = action === "share" ? !shared && projectOf(payload) !== undefined : action === "take_back" ? shared && !viewer.sharedOnly : true;
    return [action, possible && (!rule.owner || mine) && (!rule.signIn || principal.signIn === true)
      && actionRequests(action, payload, caller.activeProject).every((r) => authorize(principal, r).allowed && teamRefusal(principal, viewer.person !== null, r, viewer.sharedOnly) === null)];
  })) as Record<Action, boolean>;
}

// ── The requests ────────────────────────────────────────────────────────────

const collection = z.string().regex(/^[A-Za-z0-9_-]{1,255}$/);
/** A point id as the store writes it. */
export const pointId = z.union([z.uuid(), z.string().regex(/^\d{1,15}$/).transform(Number), z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)]);
const filter = z.record(z.string(), z.unknown());
const names = z.array(z.string().max(200)).max(100);
const with_payload = z.union([z.boolean(), names, z.strictObject({ include: names }), z.strictObject({ exclude: names })]).optional();
const page = { filter: filter.optional(), limit: z.number().int().min(1).max(MAX_PAGE).optional(), with_payload };
export const ReadSchema = z.discriminatedUnion("read", [
  z.strictObject({ read: z.literal("collections") }),
  z.strictObject({ read: z.literal("collection"), collection }),
  z.strictObject({ read: z.literal("point"), collection, id: pointId }),
  z.strictObject({ read: z.literal("points"), collection, ids: z.array(pointId).min(1).max(1000), with_payload }),
  z.strictObject({ read: z.literal("scroll"), collection, ...page, offset: pointId.optional(), order_by: z.strictObject({ key: z.string().min(1).max(200), direction: z.enum(["asc", "desc"]).optional() }).optional() }),
  z.strictObject({ read: z.literal("search"), collection, ...page, vector: z.array(z.number()).min(1).max(8192), score_threshold: z.number().optional() }),
  z.strictObject({ read: z.literal("count"), collection, filter: filter.optional(), exact: z.boolean().optional() }),
  // The person's own past sessions, as stored in Postgres. They are never shared.
  z.strictObject({ read: z.literal("sessions"), query: z.string().trim().min(1).max(1000).optional(), limit: z.number().int().min(1).max(100).optional() }),
  z.strictObject({ read: z.literal("session"), id: z.string().min(1).max(200), from_turn: z.number().int().nonnegative().optional() }),
]);
export const RightsSchema = z.strictObject({ collection, ids: z.array(pointId).min(1).max(MAX_IDS) });

export interface PersonDeps {
  /** One request to the store as the current viewer (index.ts qdrantRequest). */
  store: (method: string, path: string, body?: unknown) => Promise<unknown>;
  log: (err: unknown) => void;
}

const NOT_FOUND: Reply = { status: 404, json: { status: { error: "Not found" } } };
const invalid = (error: z.ZodError): Reply => ({ status: 400, json: { error: `Invalid request: ${error.issues.map((i) => i.path.join(".") || i.code).slice(0, 5).join(", ")}` } });

/** The store's answer, or a fixed text for its error. */
async function fromStore(deps: PersonDeps, ask: () => Promise<unknown>): Promise<Reply> {
  try {
    return { status: 200, json: await ask() };
  } catch (err) {
    const status = err instanceof BackendError ? err.status : undefined;
    if (status === 404) return NOT_FOUND;
    deps.log(err);
    return status === 400 ? { status: 400, json: { error: "The store does not accept this read" } } : { status: 502, json: { error: "The store could not be read" } };
  }
}

function whoIs(caller: Caller): Reply {
  const { principal } = caller;
  return { status: 200, json: { person: personOf(caller), assurance: "verified", principal: principal.id, sign_in: principal.signIn === true, grants: [...principal.grants], projects: [...principal.projects] } };
}

async function readAs(deps: PersonDeps, raw: unknown): Promise<Reply> {
  const parsed = ReadSchema.safeParse(raw);
  if (!parsed.success) return invalid(parsed.error);
  const r = parsed.data;
  if (r.read === "collections") {
    return fromStore(deps, async () => {
      const answer = await deps.store("GET", "/collections") as { result?: { collections?: Array<{ name?: unknown }> } };
      return { ...answer, result: { ...answer.result, collections: (answer.result?.collections ?? []).filter((c) => !INTERNAL.has(String(c.name))) } };
    });
  }
  if (r.read === "sessions") return fromStore(deps, () => (r.query === undefined ? personSessions.list(r.limit) : personSessions.search(r.query, r.limit)));
  if (r.read === "session") return fromStore(deps, () => personSessions.read(r.id, r.from_turn));
  if (INTERNAL.has(r.collection)) return NOT_FOUND;
  const at = `/collections/${r.collection}`;
  if (r.read === "collection") return fromStore(deps, () => deps.store("GET", at));
  if (r.read === "point") return fromStore(deps, () => deps.store("GET", `${at}/points/${r.id}`));
  const { read, collection: _collection, ...body } = r;
  if (read === "count") return fromStore(deps, () => deps.store("POST", `${at}/points/count`, body));
  return fromStore(deps, () => deps.store("POST", read === "points" ? `${at}/points` : `${at}/points/${read}`, { ...body, with_vector: false }));
}

async function rightsAs(deps: PersonDeps, caller: Caller, raw: unknown): Promise<Reply> {
  const parsed = RightsSchema.safeParse(raw);
  if (!parsed.success) return invalid(parsed.error);
  if (INTERNAL.has(parsed.data.collection)) return NOT_FOUND;
  return fromStore(deps, async () => {
    const answer = await deps.store("POST", `/collections/${parsed.data.collection}/points`, {
      ids: parsed.data.ids, with_payload: ["owner", "owner_assurance", "visibility", "project"], with_vector: false,
    }) as { result?: Array<{ id: string | number; payload?: Payload }> };
    return {
      memories: (answer.result ?? []).map(({ id, payload: p = {} }) => ({
        id, owner: p.owner ?? null, visibility: p.visibility === "project" ? "project" : "private", project: projectOf(p) ?? null, mine: isOwner(caller.viewer, p), may: rightsOn(caller, p),
      })),
    };
  });
}

/** Answer one of PERSON_ROUTES for a caller that passed the access check. */
export async function answerPerson(deps: PersonDeps, caller: Caller, path: string, body: unknown): Promise<Reply> {
  if (personOf(caller) === null) return { status: 403, json: { error: NO_PERSON } };
  return path === "/person" ? whoIs(caller) : path === "/person/read" ? readAs(deps, body) : rightsAs(deps, caller, body);
}
