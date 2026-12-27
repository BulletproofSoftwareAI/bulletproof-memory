/**
 * Rollback: retire memories by predicate, with undo (OWASP Agent Memory Guard
 * P2 item 15; spec docs/specs/2026-12-19-amg-rollback-spec.md).
 *
 * An incident responder (a person, or a detection-and-response service such as
 * AgentDR) names WHAT to roll back: memories from a source, with a provenance,
 * in a project, carrying a tag, written in a time window, or an explicit id
 * list. Every copy of each matching memory (each Qdrant tier holding the id and
 * the Postgres cold row) gets status "retired" and the rollback's id. So do the
 * copies under another id (copies.ts): a memory that was moved is found by the id
 * it had, and a working copy goes with the memory it was made from. Nothing is
 * deleted. Recall and the graph tools drop retired memories.
 *
 * The record IS the payload: `retired_by_rollback` on each retired copy. Undo
 * selects exactly the copies carrying that id, so undo restores the same id set
 * the retire wrote, and never touches a memory a different rollback retired. A
 * memory already retired or superseded is not retired again, so undoing this
 * rollback never revives it. Supersession refuses a retired memory as target or
 * successor (supersession.ts), and every read path keys on `retired_by_rollback`
 * as well as the status, so no later status write brings a retired memory back.
 *
 * Who may call it: the operation is admin-only and bulk, so it is not an MCP
 * tool (MCP callers carry no principal, and a model acting on poisoned input
 * could retire good memories). It is served on the governance bridge, behind
 * GOVERNANCE_API_KEY, and every call names an actor that is recorded on each
 * retired copy and in the audit log. Operations are serialised in-process.
 */

import { createHash } from "node:crypto";
import { z } from "zod";
import { COLD_ROWS, copiesOf } from "./copies.js";
import { maskCredentials } from "./memory-guard.js";

export const RETIRED_STATUS = "retired";
/** Hard ceiling on one retirement; `max` (default DEFAULT_MAX) may raise it up to this. */
export const HARD_MAX = 10_000;
export const DEFAULT_MAX = 1_000;
export const MAX_IDS = 1_000;
/** Most points one selection reads from a store; a predicate needing more is refused (ScanIncomplete). */
export const SCAN_LIMIT = 50_000;
/** Payload keys a retirement writes; undo removes them (`status` only while it is still "retired"). */
export const RETIRE_KEYS = ["status", "retired_by_rollback", "retired_at", "retired_by", "retired_reason", "retired_request_id", "retired_request_sha256"] as const;
const RETIRE_KEYS_BUT_STATUS = RETIRE_KEYS.filter((k) => k !== "status");
/** Statuses a retirement never overwrites (and undo therefore never revives). */
const NOT_RETIRABLE = ["superseded", RETIRED_STATUS];

const POINT_ID = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|\d+)$/i;
/** The one spelling of an id in filters, SQL and responses: a lower-case UUID, or a decimal integer without leading zeros. */
export function canonicalId(id: string): string {
  return /^\d+$/.test(id) ? String(Number(id)) : id.toLowerCase();
}
const memoryId = z.string().regex(POINT_ID, "not a memory id")
  .refine((s) => !/^\d+$/.test(s) || Number.isSafeInteger(Number(s)), "integer id out of range")
  .transform(canonicalId);
// Strict ISO 8601 with a zone, so JavaScript (Date.parse) and Postgres (::timestamptz)
// read the same instant: no date-only form, no zone-less local time.
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/;
const isoInstant = z.string().max(64)
  .refine((s) => ISO_INSTANT.test(s) && !Number.isNaN(Date.parse(s)) && realDate(s), "not an ISO 8601 date-time with a zone (e.g. 2026-12-19T10:00:00Z)");
/** The calendar date exists (JavaScript reads 2026-02-30 as 2 March; Postgres refuses it). */
function realDate(s: string): boolean {
  const [y, m, d] = s.slice(0, 10).split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
}
const label = z.string().trim().min(1).max(200);

export const RetirePredicateSchema = z.strictObject({
  ids: z.array(memoryId).min(1).max(MAX_IDS).optional(),
  source: label.optional(),
  provenance_status: z.array(z.enum(["observed", "inferred", "user_confirmed", "imported", "generated"])).min(1).max(5).optional(),
  project: label.optional(),
  tags_any: z.array(label).min(1).max(50).optional(),
  created_after: isoInstant.optional(),
  created_before: isoInstant.optional(),
});
export type RetirePredicate = z.infer<typeof RetirePredicateSchema>;

export const RollbackRequestSchema = z.discriminatedUnion("operation", [
  z.strictObject({
    operation: z.literal("retire"),
    predicate: RetirePredicateSchema,
    actor: label,
    reason: z.string().trim().min(1).max(1000),
    dry_run: z.boolean().optional().default(false),
    max: z.number().int().min(1).max(HARD_MAX).optional().default(DEFAULT_MAX),
    /** Idempotency key: a retire repeated with the same request_id answers the rollback it made. */
    request_id: label.optional(),
  }),
  z.strictObject({ operation: z.literal("undo"), rollback_id: z.string().uuid(), actor: label }),
  z.strictObject({ operation: z.literal("get"), rollback_id: z.string().uuid() }),
  z.strictObject({ operation: z.literal("list"), limit: z.number().int().min(1).max(200).optional().default(50) }),
]);
export type RollbackRequest = z.infer<typeof RollbackRequestSchema>;

export type RollbackErrorCode = "PredicateEmpty" | "PredicateInvalid" | "TooMany" | "ScanIncomplete" | "NotFound" | "Partial" | "StoreFailed" | "RequestConflict";
export class RollbackError extends Error {
  constructor(readonly code: RollbackErrorCode, message: string, readonly detail: Record<string, unknown> = {}) {
    super(`${code}: ${message}`);
  }
}

export interface PointRef { id: string; payload: Record<string, unknown> }
/** A selection: the points read, and whether the read stopped at its cap with more left. */
export interface Scan { points: PointRef[]; truncated: boolean }
export type QdrantFilter = Record<string, unknown>;

export interface RollbackDeps {
  /** The Qdrant collections holding memory copies. */
  collections: readonly string[];
  /** Collections with working copies: a predicate does not search them, only an id and the copies of a match are found there. */
  copyCollections?: readonly string[];
  /** Points in `collection` matching `filter`, up to `cap` (payload only); truncated when more remain. A missing collection yields none. */
  scroll(collection: string, filter: QdrantFilter, cap: number): Promise<Scan>;
  /** Merge `fields` into the points of `collection` that match `filter`. */
  setPayload(collection: string, filter: QdrantFilter, fields: Record<string, unknown>): Promise<void>;
  /** Remove `keys` from the points of `collection` that match `filter`. */
  deleteKeys(collection: string, filter: QdrantFilter, keys: readonly string[]): Promise<void>;
  /** The Postgres cold tier, when configured. */
  cold: ColdRollbackStore | null;
  /** Write an audit event; false when it was not recorded. */
  audit(action: string, details: Record<string, unknown>): Promise<boolean>;
  /** Tell the memory journal these ids changed. */
  journal(ids: string[]): void;
  now(): string;
  newId(): string;
  /** Told the texts of the memories that are about to be retired, before the first write; what it returns is called when the retire has ended. */
  hiding?(texts: string[]): () => void;
}

export interface ColdRollbackStore {
  /** Retirable rows (not superseded or retired) matching the predicate (time bounds on the created_at column), up to `cap`. */
  select(predicate: RetirePredicate, cap: number): Promise<Scan>;
  /** Merge `fields` into the retirable rows with these ids; returns the ids changed. */
  retire(ids: string[], fields: Record<string, unknown>): Promise<string[]>;
  /** The rows with these ids, and every row that names the memory it was copied from. */
  linked(ids: string[]): Promise<PointRef[]>;
  /** Rows carrying `retired_by_rollback = rollbackId`, up to `cap`. */
  retiredBy(rollbackId: string, cap: number): Promise<PointRef[]>;
  /** Remove RETIRE_KEYS (status only while "retired") and merge `fields` into the rows retired by `rollbackId`; returns the ids restored. */
  restore(rollbackId: string, fields: Record<string, unknown>): Promise<string[]>;
}

/**
 * True when a read path must not return this payload (it was rolled back). Keyed on
 * `retired_by_rollback` as well as the status, so a later writer that overwrites
 * `status` (a contradiction resolution, say) cannot bring a rolled-back memory back.
 */
export function isRetired(payload: unknown): boolean {
  if (!payload || typeof payload !== "object") return false;
  const p = payload as Record<string, unknown>;
  return p.status === RETIRED_STATUS || typeof p.retired_by_rollback === "string";
}

/**
 * The payload for a whole-payload copy of a memory under the same id, built from a
 * snapshot read earlier: the retirement as the copies hold it NOW (`current`: the fresh
 * payloads of the source and target copies, null where a copy is missing). The
 * snapshot's own retirement keys are replaced, never mixed with a newer rollback's.
 * With no copy to compare against, the snapshot is kept as it is (a missing copy is
 * no proof of an undo). The n8n tier workflows carry the same logic (withRetirement).
 */
export function carryRetirement(snapshot: Record<string, unknown>, current: Array<Record<string, unknown> | null | undefined>): Record<string, unknown> {
  const found = current.filter((p): p is Record<string, unknown> => !!p && typeof p === "object");
  if (found.length === 0) return { ...snapshot };
  const out: Record<string, unknown> = { ...snapshot };
  if (out.status === RETIRED_STATUS) delete out.status;
  for (const k of RETIRE_KEYS_BUT_STATUS) delete out[k];
  const holder = found.find((p) => typeof p.retired_by_rollback === "string");
  if (holder) for (const k of RETIRE_KEYS) if (k in holder) out[k] = holder[k];
  return out;
}

/** Qdrant condition: the point carries a rollback id (a nested filter: NOT is_empty). */
export const CARRIES_ROLLBACK: QdrantFilter = { must_not: [{ is_empty: { key: "retired_by_rollback" } }] };

/** `filter`, and no retired memory (isRetired as a Qdrant filter): so that none takes a place among the results. */
export const notRetiredFilter = (filter?: QdrantFilter): QdrantFilter =>
  ({ ...(filter ? { must: [filter] } : {}), must_not: [{ key: "status", match: { value: RETIRED_STATUS } }, CARRIES_ROLLBACK] });

const SELECTORS = ["ids", "source", "provenance_status", "project", "tags_any", "created_after"] as const;

/** A predicate must select something: an empty one, or only an upper time bound, would retire everything. */
export function assertSelective(p: RetirePredicate): void {
  if (!SELECTORS.some((k) => p[k] !== undefined)) {
    throw new RollbackError("PredicateEmpty", `name at least one of ${SELECTORS.join(", ")} (created_before alone would retire every older memory)`);
  }
  if (p.created_after && p.created_before && Date.parse(p.created_after) >= Date.parse(p.created_before)) {
    throw new RollbackError("PredicateInvalid", "created_after must be earlier than created_before");
  }
}

const pointId = (id: string): string | number => (/^\d+$/.test(id) ? Number(id) : id);

/** The Qdrant filter for the predicate's exact-match fields. Time bounds are applied by `inWindow`. */
export function retirableFilter(p: RetirePredicate): QdrantFilter {
  const must: unknown[] = [];
  if (p.ids) must.push({ has_id: p.ids.map(pointId) });
  if (p.source) must.push({ key: "source", match: { value: p.source } });
  if (p.provenance_status) must.push({ key: "provenance_status", match: { any: p.provenance_status } });
  if (p.project) must.push({ key: "project", match: { value: p.project } });
  if (p.tags_any) must.push({ key: "tags", match: { any: p.tags_any } });
  return { must, must_not: [{ key: "status", match: { any: NOT_RETIRABLE } }, CARRIES_ROLLBACK] };
}

/**
 * created_at is compared as an instant, not as text, so "2026-12-19T10:00:00Z"
 * and "2026-12-19T10:00:00.000+00:00" agree. A memory with no parseable
 * created_at never matches a time-bounded predicate.
 */
export function inWindow(payload: Record<string, unknown>, p: RetirePredicate): boolean {
  if (!p.created_after && !p.created_before) return true;
  const t = Date.parse(String(payload.created_at ?? ""));
  if (Number.isNaN(t)) return false;
  if (p.created_after && t < Date.parse(p.created_after)) return false;
  if (p.created_before && t >= Date.parse(p.created_before)) return false;
  return true;
}

const retiredByFilter = (rollbackId: string): QdrantFilter => ({
  must: [{ key: "retired_by_rollback", match: { value: rollbackId } }],
});

const sorted = (ids: Iterable<string>): string[] => [...new Set(ids)].sort();

// One rollback operation at a time in this process: two overlapping retires could
// otherwise split one memory's copies between two rollback ids.
let queue: Promise<unknown> = Promise.resolve();
function serialised<T>(fn: () => Promise<T>): Promise<T> {
  const run = queue.then(fn, fn);
  queue = run.catch(() => undefined);
  return run;
}

const stores = (deps: RollbackDeps): string[] => [...deps.collections, ...(deps.copyCollections ?? [])];

/** The records with these ids and their copies, in every store. */
function family(deps: RollbackDeps, ids: Iterable<string>) {
  return copiesOf({
    collections: stores(deps),
    every: async (c, filter) => {
      const scan = await deps.scroll(c, filter, SCAN_LIMIT);
      if (scan.truncated) throw new RollbackError("ScanIncomplete", `${c} has more than ${SCAN_LIMIT} records that name another memory, so the copies cannot be found; nothing more was retired.`, { store: c, scan_limit: SCAN_LIMIT });
      return scan.points;
    },
    cold: deps.cold ? (ids_) => deps.cold!.linked(ids_) : null,
  }, ids);
}

/** Ids to report to the journal: it does not follow the working memory. */
const journaled = (deps: RollbackDeps, state: Map<string, string[]>): string[] =>
  sorted([...state].filter(([, where]) => where.length === 0 || where.some((s) => !deps.copyCollections?.includes(s))).map(([id]) => id));

interface Match { text: string; preview: string; supersedes: string[] }

const matchOf = (payload: Record<string, unknown>): Match => ({
  text: String(payload.content ?? ""),
  preview: maskCredentials(String(payload.content ?? "")).text.slice(0, 120),
  supersedes: Array.isArray(payload.supersedes) ? payload.supersedes.map(String) : [],
});
const isLive = (payload: Record<string, unknown>): boolean => !isRetired(payload) && !NOT_RETIRABLE.includes(String(payload.status));

/** Add the live copies of these memories that are not among them yet; returns the ids that were added. */
async function addCopies(deps: RollbackDeps, found: Map<string, Match>, of: Iterable<string>): Promise<string[]> {
  const added: string[] = [], known = new Set([...found.keys(), ...of]);
  for (const r of await family(deps, known)) {
    if (known.has(r.id) || !isLive(r.payload)) continue;
    known.add(r.id); found.set(r.id, matchOf(r.payload)); added.push(r.id);
  }
  return added;
}

async function matching(deps: RollbackDeps, p: RetirePredicate, max: number, before?: number): Promise<Map<string, Match>> {
  const found = new Map<string, Match>();
  const filter = retirableFilter(p);
  // `before` (a replay): matches dated at or after it are skipped, so the read must reach
  // the end of the selection like a time-bounded one; undated matches are kept.
  const timed = Boolean(p.created_after || p.created_before) || before !== undefined;
  // Without a time bound every point read matches, so max + 1 reads are enough to refuse.
  // With one, the window is checked here, so the read must reach the end of the selection.
  const cap = timed ? SCAN_LIMIT : max + 1;
  const take = (scan: Scan, where: string) => {
    if (scan.truncated && timed) {
      throw new RollbackError("ScanIncomplete", `the predicate selects more than ${SCAN_LIMIT} memories in ${where} before the time window is applied; nothing was retired. Add source, project, provenance_status, tags_any or ids.`, { store: where, scan_limit: SCAN_LIMIT });
    }
    for (const pt of scan.points) {
      if (!inWindow(pt.payload, p)) continue;
      if (before !== undefined) { const t = Date.parse(String(pt.payload.created_at ?? "")); if (!Number.isNaN(t) && t >= before) continue; }
      const id = canonicalId(pt.id);
      if (found.has(id)) continue;
      found.set(id, matchOf(pt.payload));
    }
  };
  for (const c of p.ids ? stores(deps) : deps.collections) {
    take(await deps.scroll(c, filter, cap), c);
    if (found.size > max) return found;
  }
  if (deps.cold) take(await deps.cold.select(p, cap), COLD_ROWS);
  return found;
}

export interface RetireResult {
  rollback_id: string | null;
  dry_run: boolean;
  matched: number;
  retired: string[];
  copies: Record<string, number>;
  /** Those among the ids that the predicate did not name or select: copies of the others, or what a named memory became. */
  copies_included?: string[];
  /** Memories the retired ones had superseded: still hidden; restore each with memory_supersede undo if it was good. */
  still_superseded?: string[];
  previews?: Array<{ id: string; preview: string }>;
  audit_recorded?: boolean;
  /** A repeat of an earlier request_id: the rollback it continues. */
  replayed?: boolean;
  /** On a replay: the ids this call retired (still live from the earlier attempt). */
  resumed?: string[];
  /** Ids with a copy that is still live after the re-checks (a concurrent writer kept restoring it). */
  incomplete?: string[];
}

/** With `unread`, a store that cannot be read is named there; without it, that is an error. */
async function retiredState(deps: RollbackDeps, rollbackId: string, unread?: string[]): Promise<Map<string, string[]>> {
  const where = new Map<string, string[]>(); // id -> stores holding a copy under this rollback
  const filter = retiredByFilter(rollbackId);
  const { cold } = deps;
  const reads: Array<[store: string, read: () => Promise<PointRef[]>]> = stores(deps).map((c) => [c, async () => (await deps.scroll(c, filter, HARD_MAX)).points]);
  if (cold) reads.push([COLD_ROWS, () => cold.retiredBy(rollbackId, HARD_MAX)]);
  for (const [store, read] of reads) {
    let held: PointRef[] = [];
    try { held = await read(); } catch (err) { if (!unread) throw err; unread.push(store); }
    for (const pt of held) { const k = canonicalId(pt.id); where.set(k, [...(where.get(k) ?? []), store]); }
  }
  return where;
}

const why = (err: unknown): string => (err instanceof Error ? err.message : "store error");
/** Reads before the first write: when one fails, the caller is told that nothing was changed. */
async function beforeWriting<T>(done: string, read: () => Promise<T>): Promise<T> {
  try { return await read(); } catch (err) {
    if (err instanceof RollbackError) throw err;
    throw new RollbackError("StoreFailed", `a store could not be read (${why(err)}); nothing was ${done} by this call`);
  }
}

function copyCounts(state: Map<string, string[]>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const where of state.values()) for (const s of where) out[s] = (out[s] ?? 0) + 1;
  return out;
}

/** sha256 of the predicate in one key order, with set-valued arrays sorted: what a request_id is bound to. */
export function predicateSha256(p: RetirePredicate): string {
  const norm: Record<string, unknown> = {};
  for (const k of Object.keys(p).sort() as Array<keyof RetirePredicate>) {
    const v = p[k];
    if (v === undefined) continue;
    norm[k] = Array.isArray(v) ? [...new Set(v)].sort() : k === "created_after" || k === "created_before" ? new Date(String(v)).toISOString() : v;
  }
  return createHash("sha256").update(JSON.stringify(norm)).digest("hex");
}

async function findByRequestId(deps: RollbackDeps, requestId: string): Promise<{ rollbackId: string; sha256: unknown; retiredAt: unknown } | null> {
  const filter = { must: [{ key: "retired_request_id", match: { value: requestId } }, CARRIES_ROLLBACK] };
  for (const c of stores(deps)) {
    const hit = (await deps.scroll(c, filter, 1)).points[0];
    if (hit && typeof hit.payload.retired_by_rollback === "string") {
      return { rollbackId: hit.payload.retired_by_rollback, sha256: hit.payload.retired_request_sha256, retiredAt: hit.payload.retired_at };
    }
  }
  return null;
}

/** Ids with a copy in a Qdrant collection that `target` still selects (not yet retired). */
async function stragglers(deps: RollbackDeps, target: QdrantFilter, n: number): Promise<string[]> {
  const out = new Set<string>();
  for (const c of stores(deps)) for (const pt of (await deps.scroll(c, target, n + 1)).points) out.add(canonicalId(pt.id));
  return sorted(out);
}

/** How many times a retire or undo re-checks and re-applies its write (a concurrent whole-payload write can undo it). */
const VERIFY_PASSES = 3;

export async function retireByPredicate(
  deps: RollbackDeps,
  req: { predicate: RetirePredicate; actor: string; reason: string; dry_run?: boolean; max?: number; request_id?: string },
): Promise<RetireResult> {
  assertSelective(req.predicate);
  const ended: Array<() => void> = [];
  const hiding = (texts: string[]) => { if (deps.hiding) ended.push(deps.hiding(texts)); };
  try {
    const next = await beforeWriting("retired", () => planRetire(deps, req, hiding));
    return typeof next === "function" ? await next() : next;
  } finally {
    for (const end of ended) end();
  }
}

/** Reads what the request selects. The answer, or, when there is something to retire, the function that retires it. */
async function planRetire(
  deps: RollbackDeps, req: Parameters<typeof retireByPredicate>[1], hiding: (texts: string[]) => void,
): Promise<RetireResult | (() => Promise<RetireResult>)> {
  const sha = predicateSha256(req.predicate);
  // A repeated request_id continues the rollback it started: a retry after a part-way
  // failure retires what is still live under the same rollback id, and a retry after
  // success finds nothing left and answers the same rollback.
  let prior: string | null = null;
  let priorAt: string | null = null;
  if (req.request_id && !req.dry_run) {
    const hit = await findByRequestId(deps, req.request_id);
    if (hit) {
      if (hit.sha256 !== sha) {
        throw new RollbackError("RequestConflict", `request_id ${JSON.stringify(req.request_id)} was used for rollback ${hit.rollbackId} with a different predicate; nothing was retired. Use a new request_id.`, { rollback_id: hit.rollbackId });
      }
      prior = hit.rollbackId;
      priorAt = typeof hit.retiredAt === "string" && !Number.isNaN(Date.parse(hit.retiredAt)) ? hit.retiredAt : null;
    }
  }
  const max = Math.min(req.max ?? DEFAULT_MAX, HARD_MAX);
  // A replay never reaches memories dated after the first attempt: a match whose
  // created_at is at or after that attempt's retired_at (every copy of one rollback
  // carries the same retired_at) is skipped while reading, and the read goes to the end
  // of the selection. A memory with no parseable created_at (legacy or imported) is kept:
  // the first attempt could select it too, and must not be left live by a retry.
  // A memory that was moved since is matched by the id it had; the other fields must hold for it as for any other.
  const { ids: named } = req.predicate;
  const predicate = named ? { ...req.predicate, ids: sorted([...named, ...(await family(deps, named)).map((r) => r.id)]) } : req.predicate;
  const found = await matching(deps, predicate, max, prior && priorAt ? Date.parse(priorAt) : undefined);
  const direct = new Set(named ?? found.keys());
  // On a replay the ids the rollback already holds are retired again too: a copy the
  // predicate no longer selects (its fields differ from the copy that matched) must not stay live.
  const priorIds = prior ? [...(await retiredState(deps, prior)).keys()] : [];
  if (found.size <= max) await addCopies(deps, found, priorIds);
  if (found.size > max) {
    throw new RollbackError("TooMany", `the predicate matches more than ${max} memories; nothing was retired. Narrow it or raise max (up to ${HARD_MAX}).`, { matched_at_least: found.size, max });
  }
  let ids = sorted([...found.keys(), ...priorIds]);
  const stillSuperseded = sorted([...found.values()].flatMap((m) => m.supersedes).map(canonicalId).filter((x) => !found.has(x)));
  const included = (of: string[]) => { const more = of.filter((id) => !direct.has(id)); return more.length ? { copies_included: more } : {}; };
  if (req.dry_run) {
    return { rollback_id: null, dry_run: true, matched: ids.length, retired: ids, copies: {}, ...included(ids), still_superseded: stillSuperseded, previews: ids.map((id) => ({ id, preview: found.get(id)!.preview })) };
  }
  if (ids.length === 0) return { rollback_id: null, dry_run: false, matched: 0, retired: [], copies: {} };
  // Every copy of each id, not only the copy that matched, so no tier keeps serving it.
  const liveOf = (of: string[]): QdrantFilter => ({
    must: [{ has_id: of.map(pointId) }],
    must_not: [{ key: "status", match: { any: NOT_RETIRABLE } }, CARRIES_ROLLBACK],
  });
  let target = liveOf(ids);
  // On a replay, what is still live: new matches, plus copies of the rollback's ids that are not retired yet.
  const coldLive = prior && deps.cold ? (await deps.cold.select({ ids }, ids.length)).points.map((p) => canonicalId(p.id)) : [];
  const resumed = prior ? sorted([...found.keys(), ...(await stragglers(deps, target, ids.length)), ...coldLive]) : [];
  if (prior && resumed.length === 0) {
    const state = await retiredState(deps, prior);
    return { rollback_id: prior, dry_run: false, matched: state.size, retired: sorted(state.keys()), copies: copyCounts(state), replayed: true, resumed: [] };
  }

  return async () => {
    const rollbackId = prior ?? deps.newId();
    // Recorded before the first write, so a retire that fails part-way still leaves its id in the audit log.
    const started = await deps.audit("rollback_retire_started", {
      rollback_id: rollbackId, actor: req.actor, reason: req.reason, predicate: req.predicate, memory_ids: ids, count: ids.length,
      ...(req.request_id ? { request_id: req.request_id, resumed: prior !== null } : {}),
    });
    const fields = {
      status: RETIRED_STATUS,
      retired_by_rollback: rollbackId,
      retired_at: (prior && priorAt) || deps.now(),
      retired_by: req.actor,
      retired_reason: req.reason,
      ...(req.request_id ? { retired_request_id: req.request_id, retired_request_sha256: sha } : {}),
    };
    const fail = async (err: unknown, what: string, assumed: string[] = []): Promise<never> => {
      const unread: string[] = [];
      const partial = await retiredState(deps, rollbackId, unread);
      for (const x of assumed) if (!partial.has(x)) partial.set(x, []);
      deps.journal(journaled(deps, partial));
      await deps.audit("rollback_retire_failed", { rollback_id: rollbackId, actor: req.actor, retired_so_far: sorted(partial.keys()), ...(unread.length ? { not_read: unread } : {}) });
      throw new RollbackError("Partial",
        `${what} (${why(err)}); ${unread.length ? `${unread.join(", ")} could not be read, so what is retired there is not known; ` : ""}a change that was already sent may still be made; retry with the same request_id to finish it, or undo rollback ${rollbackId} to restore what was retired`,
        { rollback_id: rollbackId, retired_so_far: sorted(partial.keys()), copies: copyCounts(partial), ...(unread.length ? { not_read: unread } : {}) });
    };

    let incomplete: string[] = [];
    hiding([...found.values()].map((m) => m.text));
    try {
      for (const c of stores(deps)) await deps.setPayload(c, target, fields);
      if (deps.cold) await deps.cold.retire(ids, fields);
      // A whole-payload write that read the memory before this retire (a tier job's
      // write-back, say) can land after it and drop the fields; re-check and re-apply.
      // So can a copy that was being made of a memory retired here.
      for (let pass = 0; pass < VERIFY_PASSES; pass++) {
        const more = await addCopies(deps, found, ids);
        if (more.length) {
          hiding(more.map((id) => found.get(id)!.text));
          ids = sorted([...ids, ...more]);
          target = liveOf(ids);
          if (deps.cold) await deps.cold.retire(more, fields);
        }
        incomplete = await stragglers(deps, target, ids.length);
        if (incomplete.length === 0) break;
        for (const c of stores(deps)) await deps.setPayload(c, target, fields);
      }
      if (incomplete.length) incomplete = await stragglers(deps, target, ids.length);
    } catch (err) {
      return fail(err, "the retire failed part-way");
    }

    // Report what the store now holds under this rollback, not what was asked for.
    let state: Map<string, string[]>;
    try {
      state = await retiredState(deps, rollbackId);
    } catch (err) {
      return fail(err, "the retire was written but could not be read back", ids);
    }
    const retired = sorted(state.keys());
    deps.journal(journaled(deps, state));
    const done = await deps.audit("rollback_retire", {
      rollback_id: rollbackId, actor: req.actor, reason: req.reason, predicate: req.predicate,
      memory_ids: retired, count: retired.length, ...(incomplete.length ? { incomplete } : {}),
      ...(req.request_id ? { request_id: req.request_id, resumed: prior !== null } : {}),
    });
    return {
      rollback_id: rollbackId, dry_run: false, matched: prior ? retired.length : ids.length, retired, copies: copyCounts(state), ...included(retired),
      still_superseded: stillSuperseded, audit_recorded: started && done,
      ...(incomplete.length ? { incomplete } : {}),
      ...(prior ? { replayed: true, resumed } : {}),
    };
  };
}

export async function undoRollback(deps: RollbackDeps, req: { rollback_id: string; actor: string }): Promise<{ rollback_id: string; restored: string[]; audit_recorded: boolean; incomplete?: string[] }> {
  const state = await beforeWriting("restored", () => retiredState(deps, req.rollback_id));
  if (state.size === 0) {
    throw new RollbackError("NotFound", `no memory is retired by rollback ${req.rollback_id} (unknown id, or already undone)`);
  }
  const ids = sorted(state.keys());
  const byRollback = retiredByFilter(req.rollback_id);
  const restoredFields = { restored_at: deps.now(), restored_by: req.actor, restored_from_rollback: req.rollback_id };
  const stillRetired = { must: [...(byRollback.must as unknown[]), { key: "status", match: { value: RETIRED_STATUS } }] };
  const restoreQdrant = async () => {
    for (const c of stores(deps)) {
      await deps.setPayload(c, byRollback, restoredFields);
      // The status goes only while it is still ours: a status another writer set stays.
      await deps.deleteKeys(c, stillRetired, ["status"]);
      await deps.deleteKeys(c, byRollback, RETIRE_KEYS_BUT_STATUS);
    }
  };
  let incomplete: string[] = [];
  try {
    await restoreQdrant();
    if (deps.cold) await deps.cold.restore(req.rollback_id, restoredFields);
    // A whole-payload write from a snapshot taken before the undo can put the fields back; re-check.
    for (let pass = 0; pass < VERIFY_PASSES; pass++) {
      incomplete = await stragglers(deps, byRollback, ids.length);
      if (incomplete.length === 0) break;
      await restoreQdrant();
    }
    if (incomplete.length) incomplete = await stragglers(deps, byRollback, ids.length);
  } catch (err) {
    deps.journal(journaled(deps, state));
    await deps.audit("rollback_undo_failed", { rollback_id: req.rollback_id, actor: req.actor, memory_ids: ids });
    throw new RollbackError("Partial",
      `the undo is not finished (${why(err)}); some copies may be restored and others not, and a change that was already sent may still be made; repeat the undo of rollback ${req.rollback_id} to finish it (NotFound then means that it is finished)`,
      { rollback_id: req.rollback_id, memory_ids: ids });
  }
  deps.journal(journaled(deps, state));
  const audited = await deps.audit("rollback_undo", {
    rollback_id: req.rollback_id, actor: req.actor, memory_ids: ids, count: ids.length, ...(incomplete.length ? { incomplete } : {}),
  });
  // `incomplete`: ids with a copy still retired (hidden) after the re-checks; undo again to finish.
  return { rollback_id: req.rollback_id, restored: ids, audit_recorded: audited, ...(incomplete.length ? { incomplete } : {}) };
}

export async function getRollback(deps: RollbackDeps, rollbackId: string): Promise<Record<string, unknown>> {
  const filter = retiredByFilter(rollbackId);
  let sample: Record<string, unknown> | null = null;
  for (const c of stores(deps)) {
    const pts = (await deps.scroll(c, filter, 1)).points;
    if (pts.length) { sample = pts[0].payload; break; }
  }
  if (!sample && deps.cold) sample = (await deps.cold.retiredBy(rollbackId, 1))[0]?.payload ?? null;
  if (!sample) throw new RollbackError("NotFound", `no memory is retired by rollback ${rollbackId} (unknown id, or already undone)`);
  const state = await retiredState(deps, rollbackId);
  return {
    rollback_id: rollbackId,
    retired_at: sample.retired_at, retired_by: sample.retired_by, retired_reason: sample.retired_reason,
    retired: sorted(state.keys()), count: state.size, copies: copyCounts(state),
  };
}

export async function listRollbacks(deps: RollbackDeps, limit: number): Promise<{ rollbacks: Array<Record<string, unknown>>; truncated: boolean }> {
  const groups = new Map<string, { retired_at: unknown; retired_by: unknown; retired_reason: unknown; ids: Set<string> }>();
  let truncated = false;
  const take = (pts: PointRef[]) => {
    for (const pt of pts) {
      const rid = pt.payload.retired_by_rollback;
      if (typeof rid !== "string") continue;
      const g = groups.get(rid) ?? { retired_at: pt.payload.retired_at, retired_by: pt.payload.retired_by, retired_reason: pt.payload.retired_reason, ids: new Set<string>() };
      g.ids.add(canonicalId(pt.id));
      groups.set(rid, g);
    }
  };
  for (const c of stores(deps)) {
    const scan = await deps.scroll(c, CARRIES_ROLLBACK, HARD_MAX);
    truncated ||= scan.truncated;
    take(scan.points);
  }
  const rollbacks = [...groups.entries()]
    .map(([rollback_id, g]) => ({ rollback_id, retired_at: g.retired_at, retired_by: g.retired_by, retired_reason: g.retired_reason, count: g.ids.size }))
    .sort((a, b) => String(b.retired_at ?? "").localeCompare(String(a.retired_at ?? "")))
    .slice(0, limit);
  return { rollbacks, truncated };
}

/** Dispatch one validated request. Throws RollbackError for refusals the caller maps to 4xx (Partial to 500). */
export async function handleRollback(deps: RollbackDeps, req: RollbackRequest): Promise<Record<string, unknown>> {
  switch (req.operation) {
    case "retire": return serialised(async () => ({ success: true, ...(await retireByPredicate(deps, req)) }));
    case "undo": return serialised(async () => ({ success: true, ...(await undoRollback(deps, req)) }));
    case "get": return { success: true, ...(await getRollback(deps, req.rollback_id)) };
    case "list": return { success: true, ...(await listRollbacks(deps, req.limit)) };
  }
}
