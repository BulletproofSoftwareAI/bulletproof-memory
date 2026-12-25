// A retire or an undo that lands while a memory is being moved, before every single request of the mover.
// The movers are the real ones, over the same kind of in-memory store as in erase-movers.test.ts.
import { randomUUID } from "node:crypto";
import { ONLY_IF_ABSENT } from "../src/stored-text.js";
import { CONSOLIDATION, PRUNING, REHYDRATION, runWorkflow, serve, TRANSFER, type Bridge } from "./helpers/workflow-run.js";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Pool } from "pg";
import type { FrontierDeps } from "../src/frontier-capabilities.js";
import type { MemoryEnhancementDeps } from "../src/memory-enhancements.js";
import type { AdvancedMemoryDeps } from "../src/advanced-memory.js";
import { RETIRE_KEYS, type RollbackDeps } from "../src/rollback.js";

const QDRANT_URL = "http://127.0.0.1:59969";
const OLLAMA_URL = "http://127.0.0.1:59967";
const KEY = "test-rollback-movers";
const ENV = ["GOVERNANCE_API_KEY", "QDRANT_URL", "OLLAMA_URL", "RERANK_ENABLED", "CLAUDE_MEMORY_PG_USER", "CLAUDE_MEMORY_PG_DB",
  "CLAUDE_MEMORY_PG_PASSWORD", "CLAUDE_MEMORY_PG_HOST", "CLAUDE_MEMORY_PG_PORT", "CLAUDE_MEMORY_POLARITY_MODE"] as const;
const TIERS = ["claude_memories", "memories_warm", "memories_hot", "memories_cold", "short_term_memory"];
const A = "11111111-1111-4111-8111-111111111111";
const HASH = "a".repeat(64);
const OLD = new Date(Date.now() - 10 * 86_400_000).toISOString();

type P = Record<string, any>;
let store: Record<string, Map<string, P>>;
let coldRow: P | null;
let step: (path?: string) => Promise<void>;
const realFetch = globalThis.fetch;
const saved: Record<string, string | undefined> = {};
const col = (c: string) => (store[c] ??= new Map());

function matches(id: string, p: P, f: P): boolean {
  const holds = (x: P): boolean => {
    if (x.has_id) return x.has_id.map(String).includes(id);
    if (x.is_empty) return [p[x.is_empty.key] ?? []].flat().length === 0;
    const has = [p[x.key] ?? []].flat();
    if (x.key && x.match) return has.some((v) => ("any" in x.match ? x.match.any.includes(v) : v === x.match.value)); // a list matches by any element, as in Qdrant
    if (x.key && x.values_count) return has.length >= (x.values_count.gte ?? 0) && has.length <= (x.values_count.lte ?? Infinity);
    if (x.nested) return [p[x.nested.key] ?? []].flat().some((e: P) => matches(id, e, x.nested.filter));
    if (x.must || x.must_not || x.should) return matches(id, p, x);
    throw new Error(`unsupported condition ${JSON.stringify(x)}`);
  };
  return (f.must ?? []).every(holds) && (!f.should?.length || f.should.some(holds)) && !(f.must_not ?? []).some(holds);
}

/** The Qdrant REST subset the server uses, over `store`. Each write is atomic, filter included. */
function qdrant(method: string, path: string, body: P = {}): P {
  const m = path.split("?")[0].match(/^\/collections\/([^/]+)\/points(?:\/(.+))?$/);
  if (path === "/") return { version: "1.20.0" };
  if (!m) return { result: { points_count: 25 } };
  const [, c, op = ""] = m;
  const chosen = () => (body.points ? body.points.map(String).filter((id: string) => col(c).has(id))
    : [...col(c)].filter(([id, p]) => matches(id, p, body.filter ?? {})).map(([id]) => id)) as string[];
  const out = (id: string) => ({ id, payload: structuredClone(col(c).get(id)!), vector: [0.1, 0.2], score: 0.9 });
  if (method === "PUT") { for (const p of body.points) if (!body.update_filter || !col(c).has(String(p.id))) col(c).set(String(p.id), structuredClone(p.payload ?? {})); return { result: {} }; }
  if (op === "") return { result: body.ids.map(String).filter((id: string) => col(c).has(id)).map(out) };
  if (op === "scroll") return { result: { points: chosen().map(out) } };
  if (op === "search") return { result: c === "claude_memories" ? chosen().map(out) : [] };
  if (op === "delete") for (const id of chosen()) col(c).delete(id);
  else if (op === "payload") for (const id of chosen()) Object.assign(col(c).get(id)!, structuredClone(body.payload));
  else if (op === "payload/delete") for (const id of chosen()) for (const k of body.keys) delete col(c).get(id)![k];
  else throw new Error(`unsupported ${method} ${path}`);
  return { result: { status: "completed" } };
}

const request = async (method: string, path: string, body?: unknown): Promise<P> => { await step(path); return qdrant(method, path, body as P); };

/** Dependencies as index.ts builds them, over the same store. */
function engine(): FrontierDeps & MemoryEnhancementDeps & AdvancedMemoryDeps {
  return {
    generateEmbedding: async () => { await step(); return [0.1, 0.2]; },
    storePoint: async (c: string, id: string, vector: number[], payload: P) => { await request("PUT", `/collections/${c}/points`, { points: [{ id, vector, payload }] }); },
    scrollPoints: async (c: string, filter?: P) => (await request("POST", `/collections/${c}/points/scroll`, { filter: c === "episodes" ? { must: [{ has_id: [] }] } : filter })).result.points,
    searchPoints: async () => [],
    deletePoints: async (c: string, ids: string[], where?: P) => {
      await request("POST", `/collections/${c}/points/delete`, where ? { filter: { ...where, must: [{ has_id: ids }, ...(where.must ?? [])] } } : { points: ids });
    },
    updatePayload: async (c: string, ids: string[], payload: P) => { await request("POST", `/collections/${c}/points/payload`, { points: ids, payload }); },
    changePayload: async (c: string, id: string, fields: P, only: P) => { await request("POST", `/collections/${c}/points/payload`, { filter: { ...only, must: [{ has_id: [String(id)] }, ...(only.must ?? [])] }, payload: fields }); },
    createPoint: async (c: string, id: string, vector: number[], payload: P) => { await request("PUT", `/collections/${c}/points`, { points: [{ id, vector, payload }], update_filter: ONLY_IF_ABSENT }); return true; },
    changeVector: async () => { await step(); },
    guard: { hold: async () => { throw new Error("nothing here is held"); }, report: () => {} },
    logAudit: async () => null, qdrantRequest: request, ollamaGenerate: async () => null, computeTemporalScore: () => 1,
    generateUUID: () => randomUUID(),
    getPoint: async (c: string, id: string) => (await request("POST", `/collections/${c}/points`, { ids: [id] })).result[0] ?? null,
  } as unknown as FrontierDeps & MemoryEnhancementDeps & AdvancedMemoryDeps;
}

/** Rollback over the same store, not counted as the mover's requests. */
function rollbackDeps(): RollbackDeps {
  let n = 0;
  return {
    collections: TIERS,
    scroll: async (c, filter, cap) => {
      const points = qdrant("POST", `/collections/${c}/points/scroll`, { filter }).result.points;
      return { points: points.slice(0, cap), truncated: points.length > cap };
    },
    setPayload: async (c, filter, payload) => { qdrant("POST", `/collections/${c}/points/payload`, { filter, payload }); },
    deleteKeys: async (c, filter, keys) => { qdrant("POST", `/collections/${c}/points/payload/delete`, { filter, keys }); },
    cold: {
      linked: async (ids: string[]) => (coldRow && ids.includes(A) ? [{ id: A, payload: coldRow }] : []),
      select: async (p: P) => ({ points: coldRow && !coldRow.retired_by_rollback && p.ids?.includes(A) ? [{ id: A, payload: coldRow }] : [], truncated: false }),
      retire: async (ids: string[], fields: P) => { if (coldRow && ids.includes(A)) { coldRow = { ...coldRow, ...fields }; return [A]; } return []; },
      retiredBy: async (id: string) => (coldRow?.retired_by_rollback === id ? [{ id: A, payload: coldRow }] : []),
      restore: async (id: string, fields: P) => {
        if (coldRow?.retired_by_rollback !== id) return [];
        const kept = Object.fromEntries(Object.entries(coldRow).filter(([k]) => !(RETIRE_KEYS as readonly string[]).includes(k)));
        coldRow = { ...kept, ...fields };
        return [A];
      },
    } as unknown as RollbackDeps["cold"],
    audit: async () => true, journal: () => {}, now: () => new Date().toISOString(),
    newId: () => `eeeeeeee-0000-4000-8000-${String(++n).padStart(12, "0")}`,
  };
}

/**
 * `there`: the target has a copy under this id already. `after`: the collection of the caller's own note, written when the
 * copy is finished. A rollback from then on is no longer during the move.
 */
type Mover = { from: string; to: string; payload?: P; cold?: boolean; copy?: boolean; there?: boolean; after?: string; run: () => Promise<unknown> };

async function recall(): Promise<void> {
  vi.resetModules();
  const pg = await import("../src/postgres-cold.js");
  const trace = await import("../src/recall-trace.js");
  const idx = await import("../src/index.js");
  const query = async (text: string) => {
    if (!/^\s*SELECT/i.test(text) || !/memories_cold/.test(text)) return { rows: [], rowCount: 0 };
    await step();
    const rows = coldRow ? [{ id: A, score: 0.9, content: coldRow.content, payload: structuredClone(coldRow) }] : [];
    return { rows, rowCount: rows.length };
  };
  const pool = { connect: async () => ({ query, release() {} }), query, on() { return this; }, end: async () => {} } as unknown as Pool;
  if (coldRow) pg.setPoolForTests(pool);
  trace.setPoolForTests({ ...pool, query: async () => ({ rows: [], rowCount: 0 }) } as unknown as Pool);
  await idx.handleMemoryRecall({ query: "poison", limit: 5, include_short_term: false, include_all_projects: true, verify_top: false } as any);
  await new Promise((r) => setTimeout(r, 25)); // the promotion is fire-and-forget
  pg.setPoolForTests(null);
  trace.setPoolForTests(null);
}

let bridge: Bridge | undefined;
const workflow = (name: string) => async () => runWorkflow(name, (bridge ??= await serve(await import("../src/index.js"), KEY)));
afterAll(async () => { await bridge?.close(); });

const consolidation = async () => new (await import("../src/frontier-capabilities.js")).HippocampalConsolidation(engine());
const federate = async () => {
  for (const n of [1, 2]) col("federation_registry").set(`f${n}`, { federation_id: `f${n}`, instance_name: `i${n}`, endpoint: "http://127.0.0.1:1", jurisdiction: "us", type: "federation_instance" });
  return new (await import("../src/advanced-memory.js")).FederationManager(engine()).syncCollections("f2", "private");
};
const preload = (what: P) => async () => {
  const id = "33333333-3333-4333-8333-333333333333";
  const deps = engine() as P;
  deps.searchPoints = async (c: string) => {
    await step();
    if (c !== "claude_memories") return [{ id, score: 1, payload: { id, strength: 1, ...what } }];
    return [...col(c)].map(([x, payload]) => ({ id: x, score: 0.9, payload: structuredClone(payload) }));
  };
  return new (await import("../src/advanced-memory.js")).PredictivePreloader(deps as any).preloadForSession("anything");
};

const MOVERS: Record<string, Mover> = {
  "n8n consolidation, to warm": { from: "claude_memories", to: "memories_warm", payload: { access_count: 3 }, copy: true, run: workflow(CONSOLIDATION) },
  "n8n consolidation, to cold": { from: "claude_memories", to: "memories_cold", copy: true, run: workflow(CONSOLIDATION) },
  "n8n pruning": { from: "claude_memories", to: "memories_cold", payload: { confidence: 0.1 }, copy: true, run: workflow(PRUNING) },
  "n8n tier transfer": { from: "memories_warm", to: "claude_memories", copy: true, run: workflow(TRANSFER) },
  "n8n hot rehydration from warm": { from: "memories_warm", to: "memories_hot", copy: true, run: workflow(REHYDRATION) },
  "n8n hot rehydration from cold": { from: "memories_cold", to: "memories_hot", copy: true, run: workflow(REHYDRATION) },
  "consolidation, hot to warm": { from: "memories_hot", to: "memories_warm", payload: { recall_count: 3 }, run: async () => (await consolidation()).runConsolidationCycle() },
  "consolidation, warm to long-term": { from: "memories_warm", to: "claude_memories", payload: { last_consolidated: OLD }, run: async () => (await consolidation()).runConsolidationCycle() },
  "tier_transfer to long-term (new id)": { from: "memories_warm", to: "claude_memories", run: async () => (await consolidation()).tierTransfer(A, "warm", "long_term", "t") },
  "tier_transfer to pruned (same id)": { from: "claude_memories", to: "memories_cold", run: async () => (await consolidation()).tierTransfer(A, "long_term", "pruned", "t") },
  "pruning to cold (new id)": { from: "claude_memories", to: "memories_cold", run: async () => new (await import("../src/memory-enhancements.js")).PruningEngine(engine()).executePrune(A, "claude_memories", "t") },
  "memory_promote (new id)": {
    from: "short_term_memory", to: "claude_memories",
    run: async () => (await import("../src/index.js")).handleMemoryPromote({ memory_id: A, from_tier: "short_term", to_tier: "long_term", type: "fact" } as any),
  },
  "recall promotion to hot (copy)": { from: "claude_memories", to: "memories_hot", payload: { access_count: 9, provenance_status: "user_confirmed" }, copy: true, run: recall },
  "recall promotion, cold to warm (copy)": { from: "", to: "memories_warm", cold: true, copy: true, run: recall },
  "recall promotion, cold to warm (over a copy)": { from: "", to: "memories_warm", cold: true, copy: true, there: true, run: recall },
  "federation sync (new id)": { from: "claude_memories", to: "claude_memories", copy: true, after: "federation_registry", run: federate },
  "preload by id into working memory (new id)": { from: "claude_memories", to: "working_memory", copy: true, after: "predictive_patterns", run: preload({ likely_needed_memories: [A], memory_queries: [] }) },
  "preload by search into working memory (new id)": { from: "claude_memories", to: "working_memory", copy: true, after: "predictive_patterns", run: preload({ likely_needed_memories: [], memory_queries: ["q"] }) },
};

/** Every copy that a reader can be shown: one that its mover has not settled is shown to nobody. */
const copies = (): Array<[string, string, P]> => Object.entries(store).filter(([c]) => [...TIERS, "working_memory", "memory_quarantine"].includes(c))
  .flatMap(([c, m]) => [...m].filter(([, p]) => !p.unfinished_until && JSON.stringify(p).includes("poison")).map(([id, p]) => [c, id, p] as [string, string, P]));
/** The copy that the mover made or wrote over. */
const arrivedAt = (m: Mover) => copies().filter(([c, id, p]) => c === m.to && (m.from !== m.to || id !== A) && (!m.there || p.promoted_from === "cold"));
const place = (c: string, id: string) => `${c}${id === A ? "" : " (new id)"}`;

function seed(m: Mover, state: P = {}): void {
  const payload = { content: "poison", type: "fact", project: "global", created_at: OLD, polarity: "directive", polarity_source: "regex", ...m.payload, ...state };
  store = {};
  coldRow = m.cold ? payload : null;
  if (!m.cold) col(m.from).set(A, payload);
  if (m.there) col(m.to).set(A, structuredClone(payload));
}

/** Run the mover with `act` landing just before its k-th request; whether there was a k-th. */
async function runWith(m: Mover, k: number, act: () => Promise<void>): Promise<boolean> {
  let n = 0, finished = false;
  step = async (path) => {
    finished ||= m.after !== undefined && path === `/collections/${m.after}/points/payload`;
    if (!finished && n++ === k) await act();
  };
  await m.run().catch((e: Error) => { if (!/was changed, pinned or hidden (while|meanwhile)|not found|was not moved|is retired by a rollback/.test(e.message)) throw e; });
  step = async () => {};
  return n > k;
}

beforeEach(() => {
  for (const k of ENV) { saved[k] = process.env[k]; delete process.env[k]; }
  Object.assign(process.env, { GOVERNANCE_API_KEY: KEY, QDRANT_URL, OLLAMA_URL, RERANK_ENABLED: "false", CLAUDE_MEMORY_POLARITY_MODE: "off" });
  step = async () => {};
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { "Content-Type": "application/json" } });
    if (!url.startsWith(QDRANT_URL)) { await step(); return json({ embedding: new Array(768).fill(0.01), response: "fact" }); }
    return json(await request(init?.method ?? "GET", url.slice(QDRANT_URL.length), body));
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
  for (const k of ENV) if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
});

describe.each(Object.entries(MOVERS))("a rollback during a move: %s", (_name, m) => {
  it("control: without a rollback the memory arrives, live and unmarked", { timeout: 60_000 }, async () => {
    seed(m);
    await runWith(m, Infinity, async () => {});
    const arrived = arrivedAt(m);
    expect(arrived).toHaveLength(1);
    for (const k of ["status", "retired_by_rollback", "restored_from_rollback"]) expect(arrived[0][2][k]).toBeUndefined();
    if (!m.cold) expect(col(m.from).has(A), "the source stays only after a copy").toBe(m.copy === true);
  });

  it("a retire is kept", { timeout: 60_000 }, async () => {
    const { handleRollback, isRetired } = await import("../src/rollback.js");
    const lost: string[] = [];
    let hit = 0;
    for (let k = 0; ; k++) {
      seed(m);
      let retired: string[] = [];
      const more = await runWith(m, k, async () => {
        const r = await handleRollback(rollbackDeps(), { operation: "retire", predicate: { ids: [A] }, actor: "x", reason: "r", dry_run: false, max: 10 } as any);
        retired = r.retired as string[];
      });
      if (!more) break;
      if (retired.length === 0) continue; // the move had finished under a new id
      hit++;
      for (const [c, id, p] of copies()) if (!isRetired(p)) lost.push(`before request ${k}: live in ${place(c, id)}`);
      if (copies().length === 0 && !coldRow) lost.push(`before request ${k}: the memory is gone`);
    }
    expect(lost).toEqual([]);
    expect(hit).toBeGreaterThan(2);
  });

  it("an undo is kept", { timeout: 60_000 }, async () => {
    const { handleRollback, isRetired } = await import("../src/rollback.js");
    const RID = "dddddddd-0000-4000-8000-000000000001";
    const lost: string[] = [];
    let k = 0, moved = 0;
    for (; ; k++) {
      seed(m, { status: "retired", retired_by_rollback: RID, retired_at: OLD, retired_by: "x", retired_reason: "r", retired_request_id: "q" });
      const more = await runWith(m, k, async () => {
        const deps = rollbackDeps();
        await handleRollback(deps, { operation: "undo", rollback_id: RID, actor: "op" });
        for (const c of TIERS) await deps.setPayload(c, { must: [{ key: "restored_from_rollback", match: { value: RID } }] }, { restored_content_sha256: HASH });
        if (coldRow) coldRow = { ...coldRow, restored_content_sha256: HASH };
      });
      if (!more) break;
      moved += arrivedAt(m).length;
      if (copies().length === 0 && !coldRow) lost.push(`before request ${k}: the memory is gone`);
      for (const [c, id, p] of copies()) {
        if (isRetired(p)) lost.push(`before request ${k}: hidden in ${place(c, id)}`);
        else if (p.restored_from_rollback !== RID || p.restored_content_sha256 !== HASH) lost.push(`before request ${k}: no mark in ${place(c, id)}`);
      }
    }
    expect(lost).toEqual([]);
    expect(moved, "no copy arrived after an undo: this proves nothing").toBeGreaterThan(0);
  });
});
