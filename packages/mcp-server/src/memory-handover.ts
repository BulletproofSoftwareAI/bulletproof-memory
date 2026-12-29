// src/memory-handover.ts: the operator hands the memories of somebody who has left to a teammate (docs/TEAM-MEMORY.md).
//
// Only src/memory-handover-cli.ts uses this, on the server and with the store's own keys. No tool and no route
// leads here, so nobody who reaches the store through the memory server can start it.
//
// First the records are counted. They change only when that count is given back, and what is not shared only when
// asked for. Nothing but the owner changes, so a memory that belonged to a verified person still needs one.

import { randomUUID } from "node:crypto";
import { PERSON_ID } from "./access-control.js";
import { ALL_ERASURE_COLLECTIONS, CONTENT_FREE } from "./erasure.js";
import { EARLIER_WORDINGS } from "./open-delete.js";
import { QDRANT_COLLECTIONS } from "./store-init.js";
import { WRITE_TARGETS } from "./workflow-groups.js";

type Json = Record<string, any>;
export interface Counts { shared: number; private: number }
export interface HandoverDeps {
  /** One request to Qdrant: the answer's `result`, or null for a collection that does not exist. Throws on anything else. */
  qdrant: (method: string, path: string, body?: unknown) => Promise<any>;
  /** One statement on Postgres; null when it is not set up. */
  sql: ((text: string, params: unknown[]) => Promise<{ rows: Json[]; rowCount: number | null }>) | null;
  /** The copy of an audit entry in Postgres. */
  mirrorAudit: (id: string, entry: Json) => Promise<boolean>;
}
export interface Handover { from: string; to: string; includePrivate: boolean }
export class HandoverRefused extends Error {}

const AUDIT = "audit_log";
/** What the other tools store for a person (index.ts ensureCollection). Not delegation_tokens: a right given to
    one person is not a memory, and does not pass to the next. */
const TOOL_RECORDS = [
  "a2a_agents", "a2a_tasks", "agent_identities", "agent_marketplace", "benchmark_runs", "bft_consensus", "causal_analysis", "compiled_workflows", "compliance_dashboard", "consolidation_cycles",
  "constitutional_assessments", "constitutional_contracts", "cost_routing", "dev_environments", "discovered_skills", "federation_registry", "formal_verification",
  "meta_agent_assessments", "multimodal_artifacts", "nhi_lifecycle", "nhi_transitions", "pheromone_trails", "predictive_patterns", "red_team_campaigns", "sandbox_runs", "self_assessments", "semantic_diffs",
  "session_recordings", "sovereignty_zones", "swarm_runs", "task_specialization", "temporal_plans", "workflow_flows", "workflow_optimizations", "world_model",
];
/** Every collection whose records name an owner, those the workflows write included. The audit log keeps saying who did what. */
export const HANDED_OVER: readonly string[] = [...new Set([...QDRANT_COLLECTIONS, ...ALL_ERASURE_COLLECTIONS.map((c) => c.name), ...WRITE_TARGETS.filter((c) => c !== AUDIT), ...TOOL_RECORDS, EARLIER_WORDINGS])];

/** The Postgres tables with an owner. A past session is always private: it has no column and no field that shares it. */
const SHARED_ROW = "(payload->>'visibility' = 'project' AND coalesce(payload->>'project', '') <> '')";
const IN_PAYLOAD = { owner: "payload->>'owner'", set: "payload = payload || jsonb_build_object('owner', $2::text)" };
const TABLES: ReadonlyArray<{ table: string; owner: string; set: string; shared: string }> = [
  { table: "memory.memories_cold", ...IN_PAYLOAD, shared: SHARED_ROW },
  { table: "memory.episodes", ...IN_PAYLOAD, shared: SHARED_ROW },
  { table: "memory.session_transcripts", ...IN_PAYLOAD, shared: "false" },
  { table: "memory.session_concepts", owner: "owner", set: "owner = $2::text", shared: "false" },
];

const equals = (key: string, value: string): Json => ({ key, match: { value } });
const owned = (from: string): Json => ({ must: [equals("owner", from)] });
/** What teammates see: as visibility.ts isShared, where a memory without a project is shared with nobody. */
const ownedShared = (from: string): Json => ({
  must: [equals("owner", from), equals("visibility", "project")],
  must_not: [{ is_empty: { key: "project" } }, equals("project", "")],
});
/** No such table, or a store from before the column: no row there names anybody. */
const hasNone = (err: unknown): boolean => ["42P01", "42703", "3F000"].includes(String((err as { code?: unknown } | null)?.code));

export function checkHandover({ from, to }: Handover): void {
  for (const id of [from, to]) if (!PERSON_ID.test(id)) throw new HandoverRefused("--from and --to each need the name of a person");
  if (from === to) throw new HandoverRefused("--from and --to name the same person");
}

async function count(deps: HandoverDeps, collection: string, filter: Json): Promise<number> {
  const result = await deps.qdrant("POST", `/collections/${collection}/points/count`, { filter, exact: true });
  if (result === null) return 0;
  if (!Number.isInteger(result?.count)) throw new Error(`${collection} did not answer with a count`);
  return result.count;
}

/** How many records of `from` there are, by place. Throws when a place could not be read: a count that misses one is none. */
export async function countOwned(deps: HandoverDeps, from: string): Promise<Map<string, Counts>> {
  const out = new Map<string, Counts>();
  const add = (place: string, all: number, shared: number): void => { if (all > 0) out.set(place, { shared, private: all - shared }); };
  for (const c of HANDED_OVER) add(c, await count(deps, c, owned(from)), await count(deps, c, ownedShared(from)));
  if (deps.sql) for (const t of TABLES) {
    try {
      const { rows } = await deps.sql(`SELECT count(*)::int AS "all", (count(*) FILTER (WHERE ${t.shared}))::int AS shared FROM ${t.table} WHERE ${t.owner} = $1::text`, [from]);
      add(t.table, Number(rows[0].all), Number(rows[0].shared));
    } catch (err) { if (!hasNone(err)) throw err; }
  }
  return out;
}

/** How many records a hand-over changes: the number that has to be given back. */
export const toMove = (counts: ReadonlyMap<string, Counts>, includePrivate: boolean): number =>
  [...counts.values()].reduce((n, c) => n + c.shared + (includePrivate ? c.private : 0), 0);

async function audit(deps: HandoverDeps, details: Json): Promise<void> {
  const info = await deps.qdrant("GET", `/collections/${AUDIT}`);
  if (info === null) throw new Error("the audit log does not exist yet: start the memory server once");
  const size = info?.config?.params?.vectors?.size, id = randomUUID();
  const entry = { action: "ownership_handover", timestamp: new Date().toISOString(), session_id: "operator-command", project: "", sensitivity: "internal", details, [CONTENT_FREE]: true };
  await deps.qdrant("PUT", `/collections/${AUDIT}/points?wait=true`, {
    points: [{ id, vector: Array.from({ length: typeof size === "number" ? size : 768 }, (_, i) => (i === 0 ? 1 : 0)), payload: entry }],
  });
  if (!(await deps.mirrorAudit(id, entry))) throw new Error("the audit entry could not be written to Postgres");
}

/**
 * Hand the records over when `confirmed` is still how many there are. Written to the audit log before the first
 * change, which does not happen without that entry, and again at the end. Returns what `from` still owns, and how
 * many records were really handed over: not always `confirmed`, because the store goes on being used.
 */
export async function handOver(deps: HandoverDeps, what: Handover, confirmed: number): Promise<{ left: Map<string, Counts>; moved: number }> {
  checkHandover(what);
  const { from, to, includePrivate } = what;
  const before = await countOwned(deps, from), n = toMove(before, includePrivate);
  if (n === 0) throw new HandoverRefused(`${from} has nothing to hand over${before.size > 0 ? " but private records" : ""}`);
  if (n !== confirmed) throw new HandoverRefused(`there are ${n} records to hand over now, not ${confirmed}: look at the count again`);
  const about = { from, to, include_private: includePrivate };
  await audit(deps, { ...about, phase: "started", records: Object.fromEntries(before) });

  const moved = new Map<string, number>();
  const done = (place: string, some: number | null): void => { if (some) moved.set(place, (moved.get(place) ?? 0) + some); };
  // Each write says whose the record must be, so one that was changed meanwhile is judged as it is then.
  if (deps.sql) for (const t of TABLES) {
    try {
      const { rowCount } = await deps.sql(`UPDATE ${t.table} SET ${t.set} WHERE ${t.owner} = $1::text${includePrivate ? "" : ` AND ${t.shared}`}`, [from, to]);
      done(t.table, rowCount);
    } catch (err) { if (!hasNone(err)) throw err; }
  }
  for (const c of HANDED_OVER) if (before.has(c)) {
    // Qdrant does not say how many records a write by filter changed. So the ids are listed first, and those counted that are `to`'s then.
    const filter = includePrivate ? owned(from) : ownedShared(from), ids: unknown[] = [];
    for (let offset: unknown = undefined; offset !== null;) {
      const page = await deps.qdrant("POST", `/collections/${c}/points/scroll`, { filter, limit: 1000, with_payload: false, ...(offset === undefined ? {} : { offset }) });
      if (!Array.isArray(page?.points)) throw new Error(`${c} did not answer with its records`);
      ids.push(...page.points.map((p: Json) => p.id));
      offset = page.next_page_offset ?? null;
    }
    for (let i = 0; i < ids.length; i += 1000) {
      const these = { has_id: ids.slice(i, i + 1000) };
      await deps.qdrant("POST", `/collections/${c}/points/payload?wait=true`, { payload: { owner: to }, filter: { ...filter, must: [these, ...filter.must] } });
      done(c, await count(deps, c, { must: [these, equals("owner", to)] }));
    }
  }
  const left = await countOwned(deps, from);
  await audit(deps, { ...about, phase: "finished", complete: toMove(left, includePrivate) === 0, moved: Object.fromEntries(moved), left: Object.fromEntries(left) });
  return { left, moved: [...moved.values()].reduce((a, b) => a + b, 0) };
}
