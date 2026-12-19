/**
 * Rollback: retire memories by predicate, with undo (OWASP Agent Memory Guard
 * P2 item 15; spec docs/specs/2026-12-19-amg-rollback-spec.md).
 *
 * An incident responder (a person, or a detection-and-response service such as
 * AgentDR) names WHAT to roll back: memories from a source, with a provenance,
 * in a project, carrying a tag, written in a time window, or an explicit id
 * list. Every copy of each matching memory (each Qdrant tier holding the id and
 * the Postgres cold row) gets status "retired" and the rollback's id. Nothing is
 * deleted. Recall and the graph tools drop retired memories.
 *
 * The record IS the payload: `retired_by_rollback` on each retired copy. Undo
 * selects exactly the copies still carrying that id and status "retired", so
 * undo restores the same id set the retire wrote, and never touches a memory a
 * different rollback retired. A memory already retired or superseded is not
 * retired again, so undoing this rollback never revives it.
 *
 * Who may call it: the operation is admin-only and bulk, so it is not an MCP
 * tool (MCP callers carry no principal, and a model acting on poisoned input
 * could retire good memories). It is served on the governance bridge, behind
 * GOVERNANCE_API_KEY, and every call names an actor that is recorded on each
 * retired copy and in the audit log.
 */

import { z } from "zod";

export const RETIRED_STATUS = "retired";
/** Hard ceiling on one retirement; `max` (default DEFAULT_MAX) may raise it up to this. */
export const HARD_MAX = 10_000;
export const DEFAULT_MAX = 1_000;
export const MAX_IDS = 1_000;
/** Payload keys a retirement writes; undo removes them. */
export const RETIRE_KEYS = ["status", "retired_by_rollback", "retired_at", "retired_by", "retired_reason"] as const;
/** Statuses a retirement never overwrites (and undo therefore never revives). */
const NOT_RETIRABLE = ["superseded", RETIRED_STATUS];

const POINT_ID = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|\d+)$/i;
const isoInstant = z.string().max(64).refine((s) => !Number.isNaN(Date.parse(s)), "not an ISO 8601 date-time");
const label = z.string().trim().min(1).max(200);

export const RetirePredicateSchema = z.strictObject({
  ids: z.array(z.string().regex(POINT_ID, "not a memory id")).min(1).max(MAX_IDS).optional(),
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
  }),
  z.strictObject({ operation: z.literal("undo"), rollback_id: z.string().uuid(), actor: label }),
  z.strictObject({ operation: z.literal("get"), rollback_id: z.string().uuid() }),
  z.strictObject({ operation: z.literal("list"), limit: z.number().int().min(1).max(200).optional().default(50) }),
]);
export type RollbackRequest = z.infer<typeof RollbackRequestSchema>;

export class RollbackError extends Error {
  constructor(readonly code: "PredicateEmpty" | "PredicateInvalid" | "TooMany" | "NotFound", message: string, readonly detail: Record<string, unknown> = {}) {
    super(`${code}: ${message}`);
  }
}

export interface PointRef { id: string; payload: Record<string, unknown> }
export type QdrantFilter = Record<string, unknown>;

export interface RollbackDeps {
  /** The Qdrant collections holding memory copies. */
  collections: readonly string[];
  /** Every point in `collection` matching `filter`, up to `cap` (payload only). A missing collection yields []. */
  scroll(collection: string, filter: QdrantFilter, cap: number): Promise<PointRef[]>;
  /** Merge `fields` into the points of `collection` that match `filter`. */
  setPayload(collection: string, filter: QdrantFilter, fields: Record<string, unknown>): Promise<void>;
  /** Remove `keys` from the points of `collection` that match `filter`. */
  deleteKeys(collection: string, filter: QdrantFilter, keys: readonly string[]): Promise<void>;
  /** The Postgres cold tier, when configured. */
  cold: ColdRollbackStore | null;
  audit(action: string, details: Record<string, unknown>): Promise<void>;
  /** Tell the memory journal these ids changed. */
  journal(ids: string[]): void;
  now(): string;
  newId(): string;
}

export interface ColdRollbackStore {
  /** Retirable rows (not superseded or retired) matching the predicate's exact-match fields, up to `cap`. */
  select(predicate: RetirePredicate, cap: number): Promise<PointRef[]>;
  /** Merge `fields` into the retirable rows with these ids; returns the ids changed. */
  retire(ids: string[], fields: Record<string, unknown>): Promise<string[]>;
  /** Rows currently retired by `rollbackId`, up to `cap`. */
  retiredBy(rollbackId: string, cap: number): Promise<PointRef[]>;
  /** Remove RETIRE_KEYS and merge `fields` into the rows retired by `rollbackId`; returns the ids restored. */
  restore(rollbackId: string, fields: Record<string, unknown>): Promise<string[]>;
}

/** True when a read path must not return this payload (it was rolled back). */
export function isRetired(payload: unknown): boolean {
  return !!payload && typeof payload === "object" && (payload as Record<string, unknown>).status === RETIRED_STATUS;
}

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

const pointId = (id: string): string | number => (/^\d+$/.test(id) && Number.isSafeInteger(Number(id)) ? Number(id) : id.toLowerCase());

/** The Qdrant filter for the predicate's exact-match fields. Time bounds are applied by `inWindow`. */
export function retirableFilter(p: RetirePredicate): QdrantFilter {
  const must: unknown[] = [];
  if (p.ids) must.push({ has_id: p.ids.map(pointId) });
  if (p.source) must.push({ key: "source", match: { value: p.source } });
  if (p.provenance_status) must.push({ key: "provenance_status", match: { any: p.provenance_status } });
  if (p.project) must.push({ key: "project", match: { value: p.project } });
  if (p.tags_any) must.push({ key: "tags", match: { any: p.tags_any } });
  return { must, must_not: [{ key: "status", match: { any: NOT_RETIRABLE } }] };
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
  must: [
    { key: "status", match: { value: RETIRED_STATUS } },
    { key: "retired_by_rollback", match: { value: rollbackId } },
  ],
});

const sorted = (ids: Iterable<string>): string[] => [...new Set(ids)].sort();

async function matchingIds(deps: RollbackDeps, p: RetirePredicate, cap: number): Promise<Map<string, string>> {
  const found = new Map<string, string>(); // id -> content preview
  const filter = retirableFilter(p);
  const add = (pts: PointRef[]) => {
    for (const pt of pts) {
      if (!inWindow(pt.payload, p)) continue;
      if (!found.has(pt.id)) found.set(pt.id, String(pt.payload.content ?? "").slice(0, 120));
    }
  };
  // Scan past `cap` so a time-filtered page does not undercount; `cap + 1` hits are enough to refuse.
  const scanCap = p.created_after || p.created_before ? HARD_MAX * 5 : cap + 1;
  for (const c of deps.collections) {
    add(await deps.scroll(c, filter, scanCap));
    if (found.size > cap) return found;
  }
  if (deps.cold) add(await deps.cold.select(p, scanCap));
  return found;
}

export interface RetireResult {
  rollback_id: string | null;
  dry_run: boolean;
  matched: number;
  retired: string[];
  copies: Record<string, number>;
  previews?: Array<{ id: string; preview: string }>;
}

export async function retireByPredicate(
  deps: RollbackDeps,
  req: { predicate: RetirePredicate; actor: string; reason: string; dry_run?: boolean; max?: number },
): Promise<RetireResult> {
  assertSelective(req.predicate);
  const max = Math.min(req.max ?? DEFAULT_MAX, HARD_MAX);
  const found = await matchingIds(deps, req.predicate, max);
  if (found.size > max) {
    throw new RollbackError("TooMany", `the predicate matches more than ${max} memories; nothing was retired. Narrow it or raise max (up to ${HARD_MAX}).`, { matched_at_least: found.size, max });
  }
  const ids = sorted(found.keys());
  if (req.dry_run) {
    return { rollback_id: null, dry_run: true, matched: ids.length, retired: ids, copies: {}, previews: ids.map((id) => ({ id, preview: found.get(id)! })) };
  }
  if (ids.length === 0) return { rollback_id: null, dry_run: false, matched: 0, retired: [], copies: {} };

  const rollbackId = deps.newId();
  const fields = {
    status: RETIRED_STATUS,
    retired_by_rollback: rollbackId,
    retired_at: deps.now(),
    retired_by: req.actor,
    retired_reason: req.reason,
  };
  // Every copy of each id, not only the copy that matched, so no tier keeps serving it.
  const target: QdrantFilter = {
    must: [{ has_id: ids.map(pointId) }],
    must_not: [{ key: "status", match: { any: NOT_RETIRABLE } }],
  };
  for (const c of deps.collections) await deps.setPayload(c, target, fields);
  if (deps.cold) await deps.cold.retire(ids, fields);

  // Report what the store now holds under this rollback, not what was asked for.
  const state = await retiredState(deps, rollbackId);
  const retired = sorted(state.keys());
  deps.journal(retired);
  await deps.audit("rollback_retire", {
    rollback_id: rollbackId, actor: req.actor, reason: req.reason, predicate: req.predicate,
    memory_ids: retired, count: retired.length,
  });
  return { rollback_id: rollbackId, dry_run: false, matched: ids.length, retired, copies: copyCounts(state) };
}

async function retiredState(deps: RollbackDeps, rollbackId: string): Promise<Map<string, string[]>> {
  const where = new Map<string, string[]>(); // id -> stores holding a retired copy
  const filter = retiredByFilter(rollbackId);
  for (const c of deps.collections) {
    for (const pt of await deps.scroll(c, filter, HARD_MAX)) where.set(pt.id, [...(where.get(pt.id) ?? []), c]);
  }
  if (deps.cold) {
    for (const pt of await deps.cold.retiredBy(rollbackId, HARD_MAX)) where.set(pt.id, [...(where.get(pt.id) ?? []), "postgres_cold"]);
  }
  return where;
}

function copyCounts(state: Map<string, string[]>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const stores of state.values()) for (const s of stores) out[s] = (out[s] ?? 0) + 1;
  return out;
}

export async function undoRollback(deps: RollbackDeps, req: { rollback_id: string; actor: string }): Promise<{ rollback_id: string; restored: string[] }> {
  const state = await retiredState(deps, req.rollback_id);
  if (state.size === 0) {
    throw new RollbackError("NotFound", `no memory is retired by rollback ${req.rollback_id} (unknown id, or already undone)`);
  }
  const ids = sorted(state.keys());
  const filter = retiredByFilter(req.rollback_id);
  const restoredFields = { restored_at: deps.now(), restored_by: req.actor, restored_from_rollback: req.rollback_id };
  for (const c of deps.collections) {
    // Stamp first, then clear: the stamp's filter still sees status "retired".
    await deps.setPayload(c, filter, restoredFields);
    await deps.deleteKeys(c, { must: [{ has_id: ids.map(pointId) }, { key: "restored_from_rollback", match: { value: req.rollback_id } }, ...((filter.must as unknown[]))] }, RETIRE_KEYS);
  }
  if (deps.cold) await deps.cold.restore(req.rollback_id, restoredFields);
  deps.journal(ids);
  await deps.audit("rollback_undo", { rollback_id: req.rollback_id, actor: req.actor, memory_ids: ids, count: ids.length });
  return { rollback_id: req.rollback_id, restored: ids };
}

export async function getRollback(deps: RollbackDeps, rollbackId: string): Promise<Record<string, unknown>> {
  const filter = retiredByFilter(rollbackId);
  let sample: Record<string, unknown> | null = null;
  for (const c of deps.collections) {
    const pts = await deps.scroll(c, filter, 1);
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

export async function listRollbacks(deps: RollbackDeps, limit: number): Promise<Array<Record<string, unknown>>> {
  const groups = new Map<string, { retired_at: unknown; retired_by: unknown; retired_reason: unknown; ids: Set<string> }>();
  const take = (pts: PointRef[]) => {
    for (const pt of pts) {
      const rid = pt.payload.retired_by_rollback;
      if (typeof rid !== "string") continue;
      const g = groups.get(rid) ?? { retired_at: pt.payload.retired_at, retired_by: pt.payload.retired_by, retired_reason: pt.payload.retired_reason, ids: new Set<string>() };
      g.ids.add(pt.id);
      groups.set(rid, g);
    }
  };
  const filter = { must: [{ key: "status", match: { value: RETIRED_STATUS } }] };
  for (const c of deps.collections) take(await deps.scroll(c, filter, HARD_MAX));
  return [...groups.entries()]
    .map(([rollback_id, g]) => ({ rollback_id, retired_at: g.retired_at, retired_by: g.retired_by, retired_reason: g.retired_reason, count: g.ids.size }))
    .sort((a, b) => String(b.retired_at ?? "").localeCompare(String(a.retired_at ?? "")))
    .slice(0, limit);
}

/** Dispatch one validated request. Throws RollbackError for refusals the caller maps to 4xx. */
export async function handleRollback(deps: RollbackDeps, req: RollbackRequest): Promise<Record<string, unknown>> {
  switch (req.operation) {
    case "retire": return { success: true, ...(await retireByPredicate(deps, req)) };
    case "undo": return { success: true, ...(await undoRollback(deps, req)) };
    case "get": return { success: true, ...(await getRollback(deps, req.rollback_id)) };
    case "list": return { success: true, rollbacks: await listRollbacks(deps, req.limit) };
  }
}
