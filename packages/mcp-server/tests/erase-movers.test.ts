// A memory that is deleted, or moved by another job, while it is moved. The movers and the
// in-memory store are those of the rollback tests: real movers, one request at a time.
import { randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { ONLY_IF_ABSENT } from "../src/stored-text.js";
import { CONSOLIDATION, PRUNING, REHYDRATION, runWorkflow, serve, TRANSFER, type Bridge } from "./helpers/workflow-run.js";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Pool } from "pg";
import type { FrontierDeps } from "../src/frontier-capabilities.js";
import type { MemoryEnhancementDeps } from "../src/memory-enhancements.js";
import type { AdvancedMemoryDeps } from "../src/advanced-memory.js";
import type { RollbackDeps } from "../src/rollback.js";

const QDRANT_URL = "http://127.0.0.1:59969";
const OLLAMA_URL = "http://127.0.0.1:59967";
const ENV = ["GOVERNANCE_API_KEY", "QDRANT_URL", "OLLAMA_URL", "RERANK_ENABLED", "CLAUDE_MEMORY_PG_USER", "CLAUDE_MEMORY_PG_DB",
  "CLAUDE_MEMORY_PG_PASSWORD", "CLAUDE_MEMORY_PG_HOST", "CLAUDE_MEMORY_PG_PORT", "CLAUDE_MEMORY_POLARITY_MODE"] as const;
const TIERS = ["claude_memories", "memories_warm", "memories_hot", "memories_cold", "short_term_memory"];
const A = "11111111-1111-4111-8111-111111111111";
const HASH = "a".repeat(64);
const OLD = new Date(Date.now() - 10 * 86_400_000).toISOString();

type P = Record<string, any>;
let store: Record<string, Map<string, P>>;
let coldRow: P | null;
let step: () => Promise<void>;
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

const request = async (method: string, path: string, body?: unknown): Promise<P> => { await step(); return qdrant(method, path, body as P); };

/** Dependencies as index.ts builds them, over the same store. */
function engine(): FrontierDeps & MemoryEnhancementDeps & AdvancedMemoryDeps {
  let n = 0;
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
      select: async (p: P) => ({ points: coldRow && !coldRow.retired_by_rollback && p.ids?.includes(A) ? [{ id: A, payload: coldRow }] : [], truncated: false }),
      retire: async (ids: string[], fields: P) => { if (coldRow && ids.includes(A)) { coldRow = { ...coldRow, ...fields }; return [A]; } return []; },
      linked: async (ids: string[]) => (coldRow && ids.includes(A) ? [{ id: A, payload: coldRow }] : []),
      retiredBy: async (id: string) => (coldRow?.retired_by_rollback === id ? [{ id: A, payload: coldRow }] : []),
      restore: async () => [],
    } as unknown as RollbackDeps["cold"],
    audit: async () => true, journal: () => {}, now: () => new Date().toISOString(),
    newId: () => `eeeeeeee-0000-4000-8000-${String(++n).padStart(12, "0")}`,
  };
}

type Mover = { from: string; to: string; payload?: P; cold?: boolean; copy?: boolean; undo: boolean; run: () => Promise<unknown> };
const promotable = { access_count: 9, provenance_status: "user_confirmed" };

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

// ── The n8n workflows in this repository, from their trigger to their end; the server does the copying ─────────────
const KEY = "test-erase-movers";
let bridge: Bridge | undefined;
const workflow = (name: string) => async () => runWorkflow(name, (bridge ??= await serve(await import("../src/index.js"), KEY)));
afterAll(async () => { await bridge?.close(); });

const MOVERS: Record<string, Mover> = {
  "n8n consolidation, to warm": { from: "claude_memories", to: "memories_warm", payload: { access_count: 3 }, copy: true, undo: true, run: workflow(CONSOLIDATION) },
  "n8n consolidation, to cold": { from: "claude_memories", to: "memories_cold", copy: true, undo: true, run: workflow(CONSOLIDATION) },
  "n8n pruning": { from: "claude_memories", to: "memories_cold", payload: { confidence: 0.1 }, copy: true, undo: true, run: workflow(PRUNING) },
  "n8n tier transfer": { from: "memories_warm", to: "claude_memories", copy: true, undo: true, run: workflow(TRANSFER) },
  "n8n hot rehydration from warm": { from: "memories_warm", to: "memories_hot", copy: true, undo: true, run: workflow(REHYDRATION) },
  "n8n hot rehydration from cold": { from: "memories_cold", to: "memories_hot", copy: true, undo: true, run: workflow(REHYDRATION) },
  "consolidation, hot to warm": {
    from: "memories_hot", to: "memories_warm", payload: { recall_count: 3 }, undo: true,
    run: async () => new (await import("../src/frontier-capabilities.js")).HippocampalConsolidation(engine()).runConsolidationCycle(),
  },
  "consolidation, warm to long-term": {
    from: "memories_warm", to: "claude_memories", payload: { last_consolidated: OLD }, undo: true,
    run: async () => new (await import("../src/frontier-capabilities.js")).HippocampalConsolidation(engine()).runConsolidationCycle(),
  },
  "tier_transfer to long-term (new id)": {
    from: "memories_warm", to: "claude_memories", undo: true,
    run: async () => new (await import("../src/frontier-capabilities.js")).HippocampalConsolidation(engine()).tierTransfer(A, "warm", "long_term", "t"),
  },
  "tier_transfer to pruned (same id)": {
    from: "claude_memories", to: "memories_cold", undo: true,
    run: async () => new (await import("../src/frontier-capabilities.js")).HippocampalConsolidation(engine()).tierTransfer(A, "long_term", "pruned", "t"),
  },
  "pruning to cold (new id)": {
    from: "claude_memories", to: "memories_cold", undo: true,
    run: async () => new (await import("../src/memory-enhancements.js")).PruningEngine(engine()).executePrune(A, "claude_memories", "t"),
  },
  "memory_promote (new id)": {
    from: "short_term_memory", to: "claude_memories", undo: true,
    run: async () => (await import("../src/index.js")).handleMemoryPromote({ memory_id: A, from_tier: "short_term", to_tier: "long_term", type: "fact" } as any),
  },
  // A retired memory is not recalled, so only a retire can meet these two.
  "recall promotion to hot (copy)": { from: "claude_memories", to: "memories_hot", payload: promotable, undo: false, run: recall },
  "recall promotion, cold to warm (copy)": { from: "", to: "memories_warm", cold: true, undo: false, run: recall },
};

const copies = (): Array<[string, string, P]> => Object.entries(store).filter(([c]) => TIERS.includes(c))
  .flatMap(([c, m]) => [...m].map(([id, p]) => [c, id, p] as [string, string, P]));

function seed(m: Mover, state: P = {}): void {
  const payload = { content: "poison", type: "fact", project: "global", created_at: OLD, polarity: "directive", polarity_source: "regex", ...m.payload, ...state };
  store = {};
  coldRow = m.cold ? payload : null;
  if (!m.cold) col(m.from).set(A, payload);
}

/** Run the mover with `act` landing just before its k-th request; whether there was a k-th. */
let runAgain = false; // a workflow said that a delete is at work and that its next run tries again
async function runWith(m: Mover, k: number, act: () => Promise<void>, deleting = false): Promise<boolean> {
  let n = 0;
  runAgain = false;
  step = async () => { if (n++ === k) await act(); };
  await m.run().catch((e: Error) => {
    if (deleting && n > k && /\(store_error\)\. The next run tries them again\.$/.test(e.message)) { runAgain = true; return; }
    if (!/was changed, pinned or hidden (while|meanwhile)|not found|was not moved|a delete is running/.test(e.message)) throw e;
  });
  step = async () => {};
  return n > k;
}

beforeEach(() => {
  for (const k of ENV) { saved[k] = process.env[k]; delete process.env[k]; }
  Object.assign(process.env, { GOVERNANCE_API_KEY: "test-erase-movers", QDRANT_URL, OLLAMA_URL, RERANK_ENABLED: "false", CLAUDE_MEMORY_POLARITY_MODE: "off" });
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


const ALL = [...TIERS, "memory_quarantine", "working_memory", "episodes", "learnings"];
const erase = async () => {
  const { eraseMemory } = await import("../src/erasure.js");
  coldRow = null; // as if the row were gone too: memory_forget does NOT reach Postgres today (docs/MCP-TOOLS.md, "What a delete does not erase")
  const pts = (c: string) => `/collections/${c}/points`;
  return eraseMemory(A, {
    getPoint: async (c: string, id: any) => qdrant("POST", pts(c), { ids: [id] }).result[0] ?? null,
    deletePoints: async (c: string, ids: any[], only?: P) => { qdrant("POST", `${pts(c)}/delete`, only ? { filter: { must: [{ has_id: ids.map(String) }, only] } } : { points: ids }); },
    scrollPoints: async (c: string, filter?: P, limit = 100, offset?: any) => qdrant("POST", `${pts(c)}/scroll`, { filter }).result.points.sort((a: P, b: P) => (a.id < b.id ? -1 : 1)).filter((p: P) => offset === undefined || p.id >= String(offset)).slice(0, limit),
    generateEmbedding: async () => [0.1, 0.2],
    storePoint: async (c: string, id: any, vector: number[], payload: P) => { qdrant("PUT", pts(c), { points: [{ id, vector, payload }] }); },
  } as any, ALL.map((c) => ({ name: c, label: c })) as any);
};
const live = () => Object.entries(store).filter(([c]) => ALL.includes(c)).flatMap(([c, m]) => [...m].filter(([, p]) => JSON.stringify(p).includes("poison")).map(([x]) => `${c}${x === A ? " (same id)" : " (new id)"}`));

describe("a delete that finishes during a move", () => {
  const peer = (n: number) => ({ federation_id: `f${n}`, instance_name: `i${n}`, endpoint: "http://127.0.0.1:1", jurisdiction: "us", type: "federation_instance" });
  const preload = async (what: P) => {
    const id = "33333333-3333-4333-8333-333333333333";
    const deps = engine() as P;
    deps.searchPoints = async (c: string) => {
      await step();
      if (c !== "claude_memories") return [{ id, score: 1, payload: { id, strength: 1, ...what } }];
      return [...col(c)].map(([x, payload]) => ({ id: x, score: 0.9, payload: structuredClone(payload) }));
    };
    return new (await import("../src/advanced-memory.js")).PredictivePreloader(deps as any).preloadForSession("anything");
  };
  const MORE: Record<string, Mover> = {
    "federation sync (new id)": { from: "claude_memories", to: "claude_memories", copy: true, undo: false, run: async () => {
      col("federation_registry").set("f1", peer(1)).set("f2", peer(2));
      return new (await import("../src/advanced-memory.js")).FederationManager(engine()).syncCollections("f2", "private");
    } },
    "preload by id into working memory (new id)": { from: "claude_memories", to: "working_memory", copy: true, undo: false, run: () => preload({ likely_needed_memories: [A], memory_queries: [] }) },
    "preload by search into working memory (new id)": { from: "claude_memories", to: "working_memory", copy: true, undo: false, run: () => preload({ likely_needed_memories: [], memory_queries: ["q"] }) },
  };
  // The copy of a Postgres row still has its own way to move; it follows in a change of its own.
  const LATER = /cold to warm/;
  for (const [name, m] of Object.entries({ ...MOVERS, ...MORE }).filter(([n]) => !LATER.test(n))) {
    it(name, { timeout: 60_000 }, async () => {
      const lost: string[] = [];
      seed(m);
      await runWith(m, Infinity, async () => {});
      expect([...col(m.to)].filter(([id, p]) => JSON.stringify(p).includes("poison") && (m.from !== m.to || id !== A)), "control: without a delete there is a copy").toHaveLength(1);
      let k = 0;
      for (; ; k++) {
        seed(m);
        let r: any;
        if (!(await runWith(m, k, async () => { r = await erase(); }, true))) break;
        if (r.errors?.length || r.still_present?.length) { lost.push(`#${k} the delete itself reports ${JSON.stringify(r.errors?.length ? r.errors : r.still_present).slice(0, 120)}`); continue; }
        if (runAgain) await m.run(); // that next run: nothing fails, and nothing comes back
        const left = live();
        if (left.length) { await erase(); lost.push(`#${k}: ${left.join(",")}${live().length ? " STILL THERE after a second delete" : ""}`); }
      }
      expect(lost).toEqual([]);
    });
  }
});

// The other fault is worse: a mover that finds its source gone must not take the last copy
// away because another job has moved the memory meanwhile.
describe("a copy of a memory still says the memory's own words", () => {
  it.each(Object.entries(MOVERS).filter(([n]) => !/cold to warm/.test(n)))("%s", { timeout: 60_000 }, async (_name, m) => {
    const { erasedTexts } = await import("../src/erasure.js");
    seed(m);
    await runWith(m, Infinity, async () => {});
    for (const id of [...col(m.to).keys()].filter((x) => m.from !== m.to || x !== A)) expect(col(m.to).get(id)?.content).toBe("poison");
    const said = erasedTexts([await erase()] as any).filter((t) => t.content === "poison");
    expect(said.length).toBeGreaterThan(0);
    expect(said.filter((t) => !t.own), "a text that does not count as the memory's own").toEqual([]);
  });
});

describe("two jobs that move one memory at the same time never lose it", () => {
  const SERVER = Object.entries(MOVERS).filter(([n]) => !n.startsWith("recall"));
  for (const [name, m] of SERVER) {
    it(name, { timeout: 120_000 }, async () => {
      const lost: string[] = [];
      let runs = 0;
      for (const [other, o] of SERVER) {
        for (let k = 0; ; k++) {
          seed({ ...m, payload: { ...o.payload, ...m.payload } });
          if (o.from !== m.from) col(o.from).set(A, structuredClone(col(m.from).get(A)!)); // the second job has a copy of its own to move
          const mine = step;
          const more = await runWith(m, k, async () => { const s = step; step = async () => {}; await o.run().catch(() => {}); step = s; });
          step = mine;
          if (!more) break;
          runs++;
          if (![...copies()].some(([, , p]) => p.content === "poison")) lost.push(`${other} before #${k}`);
        }
      }
      expect(lost).toEqual([]);
    });
  }
});

// One job runs to its i-th request, the other to its j-th, then the first finishes and then the other.
describe("two jobs that take turns", () => {
  type Job = { n: number; limit: number; wake: () => void; stopped: () => void };
  const job = new AsyncLocalStorage<Job>();
  const SERVER = Object.entries(MOVERS).filter(([n]) => !/^(recall|n8n)/.test(n));
  async function turns(x: Mover, y: Mover, i: number, j: number, between: () => Promise<unknown>): Promise<[boolean, boolean]> {
    step = async () => {
      const me = job.getStore();
      if (!me || me.n++ < me.limit) return;
      me.stopped();
      await new Promise<void>((r) => { me.wake = r; });
    };
    const start = async (m: Mover, limit: number) => {
      const me: Job = { n: 0, limit, wake: () => {}, stopped: () => {} };
      const at = new Promise<boolean>((r) => { me.stopped = () => r(true); });
      const end = job.run(me, () => m.run().then(() => {}, () => {}));
      const waiting = await Promise.race([at, end.then(() => false)]);
      return { waiting, finish: async () => { me.limit = Infinity; me.wake(); await end; } };
    };
    const a = await start(x, i), b = await start(y, j);
    await between();
    await a.finish();
    await b.finish();
    step = async () => {};
    return [a.waiting, b.waiting];
  }
  const all = async (m: Mover, between: () => Promise<unknown>, bad: () => string | false) => {
    const found: string[] = [];
    let runs = 0;
    for (const [other, o] of SERVER) {
      for (let i = 0, more = true; more; i++) {
        more = false;
        for (let j = 0; ; j++) {
          seed({ ...m, payload: { ...o.payload, ...m.payload } });
          if (o.from !== m.from) col(o.from).set(A, structuredClone(col(m.from).get(A)!));
          const [first, second] = await turns(m, o, i, j, between);
          runs++;
          more ||= first;
          const b = bad();
          if (b) found.push(`${other} at ${i}/${j}: ${b}`);
          if (!second) break;
        }
      }
    }
    return { runs, found };
  };
  for (const [name, m] of SERVER) {
    it(`${name}: the memory is never lost`, { timeout: 120_000 }, async () => {
      const r = await all(m, async () => {}, () => !copies().some(([, , p]) => p.content === "poison") && "LOST");
      expect(r.found).toEqual([]);
    });
    it(`${name}: a delete in between leaves nothing`, { timeout: 120_000 }, async () => {
      let said: any;
      const r = await all(m, async () => { said = await erase(); }, () => { const left = live(); return left.length > 0 && !said.errors.length && !said.still_present.length && left.join(","); });
      expect(r.found).toEqual([]);
    });
  }
});

// The movers of the server go one way. Two that go opposite ways, or one that another program runs, must not take
// each other's copy for their own. Every job reads its source, stores and settles with the functions of the server.
describe("moves in opposite directions", () => {
  type Job = { n: number; limit: number; wake: () => void; stopped: () => void };
  const job = new AsyncLocalStorage<Job>();
  const [HOT, WARM] = ["memories_hot", "memories_warm"];
  const move = (from: string, to: string, sameId: boolean) => async () => {
    const { isUnfinished, storeNew, storeOver, settleCopy } = await import("../src/stored-text.js");
    const { copyLineage } = await import("../src/erasure.js");
    const d = engine() as any;
    const read = (await d.getPoint(from, A))?.payload;
    if (!read || isUnfinished(read)) return;
    const id = sameId ? A : randomUUID(), mark = randomUUID(), payload = { ...read, tier: to.slice(9), ...(sameId ? {} : copyLineage(read, A)) };
    let mine: string | undefined = mark;
    if (sameId) {
      const stored = await storeOver(d, to, id, [0.1], payload, mark);
      if (!stored) return;
      mine = stored === "made" ? mark : undefined;
    } else if (!(await storeNew(d, { id: A, read }, { collection: to, id, mine: mark }, [0.1], payload))) return;
    await settleCopy(d, { collection: from, id: A, read }, { collection: to, id, mine, wrote: mark }, "move");
  };
  const DOWN = [true, false].map((same) => ({ name: `hot to warm, ${same ? "same" : "new"} id`, run: move(HOT, WARM, same) }));
  const UP = [true, false].map((same) => ({ name: `warm to hot, ${same ? "same" : "new"} id`, run: move(WARM, HOT, same) }));
  const seedIn = (tiers: string[]) => {
    store = {};
    coldRow = null;
    for (const c of tiers) col(c).set(A, { content: "poison", created_at: OLD, recall_count: 3, tier: c.slice(9) });
  };
  /** Each job runs to its own limit, in this order; then each one to its end, in the same order. False for one that was done before its limit. */
  async function turns(jobs: Array<() => Promise<unknown>>, limits: number[], between?: () => Promise<unknown>): Promise<boolean[]> {
    step = async () => {
      const me = job.getStore();
      if (!me || me.n++ < me.limit) return;
      me.stopped();
      await new Promise<void>((r) => { me.wake = r; });
    };
    const started: Array<{ waiting: boolean; finish: () => Promise<void> }> = [];
    for (const [i, run] of jobs.entries()) {
      const me: Job = { n: 0, limit: limits[i], wake: () => {}, stopped: () => {} };
      const at = new Promise<boolean>((r) => { me.stopped = () => r(true); });
      const end = job.run(me, () => run().then(() => {}, () => {}));
      started.push({ waiting: await Promise.race([at, end.then(() => false)]), finish: async () => { me.limit = Infinity; me.wake(); await end; } });
    }
    await between?.();
    for (const s of started) await s.finish();
    step = async () => {};
    return started.map((s) => s.waiting);
  }
  /** Every combination of limits, up to where each job is done. */
  async function every(jobs: Array<() => Promise<unknown>>, tiers: string[], between: (() => Promise<unknown>) | undefined, check: (at: string) => Promise<void> | void): Promise<number> {
    let runs = 0;
    const go = async (limits: number[]): Promise<boolean> => { // whether the job after `limits` was still waiting
      if (limits.length === jobs.length) {
        seedIn(tiers);
        const waiting = await turns(jobs, limits, between);
        runs++;
        await check(`${limits.join("/")} from ${tiers.join("+")}`);
        last = waiting;
        return true;
      }
      for (let n = 0; ; n++) {
        await go([...limits, n]);
        if (!last[limits.length]) return true;
      }
    };
    let last: boolean[] = [];
    await go([]);
    return runs;
  }
  const kept = (at: string) => { if (!copies().some(([, , p]) => p.content === "poison")) lost.push(at); };
  let lost: string[] = [];
  beforeEach(() => { lost = []; });

  it.each(DOWN.flatMap((d) => UP.map((u) => [`${d.name} | ${u.name}`, d.run, u.run] as const)))("%s: the memory is never lost", { timeout: 120_000 }, async (_name, d, u) => {
    let runs = 0;
    for (const tiers of [[HOT, WARM], [HOT], [WARM]]) for (const jobs of [[d, u], [u, d]]) runs += await every(jobs, tiers, undefined, kept);
    expect(lost.slice(0, 5), `${lost.length} of ${runs}`).toEqual([]);
    expect(runs).toBeGreaterThan(50);
  });
  it.each(DOWN.flatMap((d) => UP.map((u) => [`${d.name} | ${u.name}`, d.run, u.run] as const)))("%s: a delete in between leaves nothing, or says so", { timeout: 120_000 }, async (_name, d, u) => {
    let said: any, runs = 0;
    for (const tiers of [[HOT, WARM], [HOT], [WARM]]) for (const jobs of [[d, u], [u, d]]) {
      runs += await every(jobs, tiers, async () => { said = await erase(); }, (at) => { if (live().length && !said.errors.length && !said.still_present.length) lost.push(`${at}: ${live()}`); });
    }
    expect(lost.slice(0, 5), `${lost.length} of ${runs}`).toEqual([]);
  });
  it.each([["down, up, down", DOWN[0].run, UP[0].run, DOWN[0].run], ["up, down, up", UP[0].run, DOWN[0].run, UP[0].run], ["down, up with a new id, down", DOWN[0].run, UP[1].run, DOWN[0].run], ["up, down with a new id, up", UP[0].run, DOWN[1].run, UP[0].run]] as const)("three movers, %s: the memory is never lost", { timeout: 240_000 }, async (_name, ...jobs) => {
    let runs = 0;
    for (const tiers of [[HOT, WARM], [HOT], [WARM]]) runs += await every([...jobs], tiers, undefined, kept);
    expect(lost.slice(0, 5), `${lost.length} of ${runs}`).toEqual([]);
    expect(runs).toBeGreaterThan(200);
  });
  it("two copies that stay are one again after the next consolidation, and a delete removes both", async () => {
    const both = async () => { // each job has stored its copy and not yet settled it
      for (let n = 1; n < 12; n++) { seedIn([HOT, WARM]); await turns([DOWN[0].run, UP[0].run], [n, n]); if (col(HOT).has(A) && col(WARM).has(A)) return; }
      throw new Error("the two copies never stayed");
    };
    await both();
    await MOVERS["consolidation, hot to warm"].run();
    expect([col(HOT).has(A), col(WARM).has(A)]).toEqual([false, true]);
    await both();
    await erase();
    expect(live()).toEqual([]);
  });
});
