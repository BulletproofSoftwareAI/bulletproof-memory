// AMG P2 item 15: a retire or an undo that lands while a memory is being moved or copied.
//
// A mover reads a memory, embeds it, writes a whole payload elsewhere and deletes the
// source. Each case here runs one real mover against an in-memory Qdrant (and a fake cold
// row), once per store request it makes, with a real rollback operation (rollback.ts)
// landing just before that request. So every gap between two requests is tried, not only
// the one a reviewer thought of. Afterwards:
//   retire  no copy of a memory the retire reported as retired is live
//   undo    no copy is hidden, and every copy carries the undo's mark with its text hash
// The n8n workflows run from their files in node:vm, not in a live n8n.
// Hermetic: fetch is a stub on dead loopback ports.
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Pool } from "pg";
import type { FrontierDeps } from "../src/frontier-capabilities.js";
import type { MemoryEnhancementDeps } from "../src/memory-enhancements.js";
import type { AdvancedMemoryDeps } from "../src/advanced-memory.js";
import type { RollbackDeps } from "../src/rollback.js";

const QDRANT_URL = "http://127.0.0.1:59969";
const OLLAMA_URL = "http://127.0.0.1:59967";
const ENV = ["QDRANT_URL", "OLLAMA_URL", "RERANK_ENABLED", "CLAUDE_MEMORY_PG_USER", "CLAUDE_MEMORY_PG_DB",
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
    if (x.is_empty) return p[x.is_empty.key] === undefined || p[x.is_empty.key] === null;
    if (x.key && x.match) return "any" in x.match ? x.match.any.includes(p[x.key]) : p[x.key] === x.match.value;
    if (x.must || x.must_not) return matches(id, p, x);
    throw new Error(`unsupported condition ${JSON.stringify(x)}`);
  };
  return (f.must ?? []).every(holds) && !(f.must_not ?? []).some(holds);
}

/** The Qdrant REST subset the server uses, over `store`. Each write is atomic, filter included. */
function qdrant(method: string, path: string, body: P = {}): P {
  const m = path.split("?")[0].match(/^\/collections\/([^/]+)\/points(?:\/(.+))?$/);
  if (!m) return { result: { points_count: 25 } };
  const [, c, op = ""] = m;
  const chosen = () => (body.points ? body.points.map(String).filter((id: string) => col(c).has(id))
    : [...col(c)].filter(([id, p]) => matches(id, p, body.filter ?? {})).map(([id]) => id)) as string[];
  const out = (id: string) => ({ id, payload: structuredClone(col(c).get(id)!), vector: [0.1, 0.2], score: 0.9 });
  if (method === "PUT") { for (const p of body.points) col(c).set(String(p.id), structuredClone(p.payload ?? {})); return { result: {} }; }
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
    logAudit: async () => null, qdrantRequest: request, ollamaGenerate: async () => null, computeTemporalScore: () => 1,
    generateUUID: () => `99999999-0000-4000-8000-${String(++n).padStart(12, "0")}`,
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

// ── The n8n workflows in this repository, run from their files ──────────────
const workflow = (file: string): P => JSON.parse(readFileSync(new URL(`../../../workflows/${file}`, import.meta.url), "utf8"));
const helpers = {
  httpRequest: async (o: P) => {
    const body = typeof o.body === "string" ? JSON.parse(o.body) : o.body;
    if (/\/api\/embed/.test(o.url)) { await step(); return { embeddings: [[0.1, 0.2]] }; }
    return request(o.method, String(o.url).replace("http://qdrant:6333", ""), body);
  },
};
const evaluate = (code: string, vars: P) => vm.runInContext(code, vm.createContext({ helpers, $env: {}, console, ...vars }));

/** An unpublished workflow: one Code node that does everything. */
const draft = (file: string, name: string) => async () => {
  const node = workflow(file).nodes.find((n: P) => n.name === name);
  await evaluate(`(async () => {\n${node.parameters.jsCode}\n})()`, {});
};

/** The published graph for one memory: from `start`, node after node, to where the loop goes on. */
const published = (file: string, start: string, from: string, before: string) => async () => {
  const { nodes, connections } = workflow(file).activeVersion;
  const point = (await request("POST", `/collections/${from}/points`, { ids: [A] })).result[0];
  if (!point) return;
  const mem = { point_id: A, content: point.payload.content, payload: point.payload, action: "warm", reason: "t" };
  await step(); // the embedding
  const items: P = { [before]: [{ json: mem }] };
  let input: P[] = [{ json: { embedding: [0.1, 0.2], result: [point] } }];
  for (let name: string | undefined = start; name && !/^(Loop|Scroll|Mark Source)/.test(name); name = connections[name]?.main?.[0]?.[0]?.node) {
    const { parameters: p } = nodes.find((n: P) => n.name === name);
    const vars = { $json: input[0].json, $input: { first: () => input[0], all: () => input }, $: (n: string) => ({ first: () => items[n][0], all: () => items[n] }) };
    if (p.jsCode) input = [await evaluate(`(async () => {\n${p.jsCode}\n})()`, vars)].flat();
    else {
      const value = (v: string) => (v.startsWith("=") ? evaluate(v.replace(/^=\{\{|\}\}$/g, ""), vars) : v);
      await helpers.httpRequest({ method: p.method, url: value(p.url), body: value(p.jsonBody) });
    }
    items[name] = input;
  }
};
const CONSOLIDATION = "memory-hippocampal-consolidation-daily-3am.json";
const TRANSFER = "memory-tier-transfer-daily-330am.json";
const PRUNING = "memory-active-pruning-weekly-sun-5am.json";
const REHYDRATION = "memory-hot-rehydration-weekly-sun-2am.json";

const MOVERS: Record<string, Mover> = {
  "n8n draft consolidation, hot to warm": { from: "memories_hot", to: "memories_warm", payload: { recall_count: 3 }, undo: true, run: draft(CONSOLIDATION, "Consolidation Cycle") },
  "n8n draft consolidation, hot to cold": { from: "memories_hot", to: "memories_cold", undo: true, run: draft(CONSOLIDATION, "Consolidation Cycle") },
  "n8n draft pruning": { from: "claude_memories", to: "memories_cold", payload: { confidence: 0.1 }, undo: true, run: draft(PRUNING, "Pruning Engine") },
  "n8n draft tier transfer": { from: "memories_warm", to: "claude_memories", copy: true, undo: true, run: draft(TRANSFER, "Tier Transfer") },
  "n8n published consolidation": { from: "claude_memories", to: "memories_warm", copy: true, undo: true, run: published(CONSOLIDATION, "Build Point", "claude_memories", "Loop Candidates") },
  "n8n published pruning": { from: "claude_memories", to: "memories_cold", copy: true, undo: true, run: published(PRUNING, "Build Cold Point", "claude_memories", "Loop Candidates") },
  "n8n published tier transfer": { from: "memories_warm", to: "claude_memories", copy: true, undo: true, run: published(TRANSFER, "Build Long-Term Point", "memories_warm", "Loop Promotable") },
  "n8n hot rehydration from warm": { from: "memories_warm", to: "memories_hot", copy: true, undo: true, run: published(REHYDRATION, "Mark as Hot (Warm Source)", "memories_warm", "-") },
  "n8n hot rehydration from cold": { from: "memories_cold", to: "memories_hot", copy: true, undo: true, run: published(REHYDRATION, "Mark as Hot (Cold Source)", "memories_cold", "-") },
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
async function runWith(m: Mover, k: number, act: () => Promise<void>): Promise<boolean> {
  let n = 0;
  step = async () => { if (n++ === k) await act(); };
  await m.run().catch((e: Error) => { if (!/changed while it was being|not found/.test(e.message)) throw e; });
  step = async () => {};
  return n > k;
}

beforeEach(() => {
  for (const k of ENV) { saved[k] = process.env[k]; delete process.env[k]; }
  Object.assign(process.env, { QDRANT_URL, OLLAMA_URL, RERANK_ENABLED: "false", CLAUDE_MEMORY_POLARITY_MODE: "off" });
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

describe("a rollback that lands during a move is kept, whatever the moment", () => {
  for (const [name, m] of Object.entries(MOVERS)) {
    it(`${name}: with no rollback the memory arrives, live and unmarked`, async () => {
      seed(m);
      await runWith(m, Infinity, async () => {});
      expect(col(m.to).size).toBe(1);
      const [p] = [...col(m.to).values()];
      expect(p.content).toBe("poison");
      for (const k of ["status", "retired_by_rollback", "restored_from_rollback"]) expect(p[k]).toBeUndefined();
      if (m.undo) expect(col(m.from).size).toBe(m.copy ? 1 : 0);
    });

    it(`${name}: a retire`, { timeout: 60_000 }, async () => {
      const { handleRollback, isRetired } = await import("../src/rollback.js");
      const lost: string[] = [];
      let k = 0;
      let hit = 0;
      for (; ; k++) {
        seed(m);
        let retired: string[] = [];
        const more = await runWith(m, k, async () => {
          const r = await handleRollback(rollbackDeps(), { operation: "retire", predicate: { ids: [A] }, actor: "x", reason: "r", dry_run: false, max: 10 } as any);
          retired = r.retired as string[];
        });
        if (!more) break;
        if (retired.length === 0) continue; // it came after the move had finished under a new id
        hit++;
        for (const [c, , p] of copies()) if (!isRetired(p)) lost.push(`before request ${k}: live in ${c}`);
        expect(copies().length + (coldRow ? 1 : 0), `before request ${k}: the memory is gone`).toBeGreaterThan(0);
      }
      expect(lost).toEqual([]);
      expect(hit).toBeGreaterThan(2);
    });

    if (!m.undo) continue;
    it(`${name}: an undo`, { timeout: 60_000 }, async () => {
      const { handleRollback, isRetired } = await import("../src/rollback.js");
      const RID = "dddddddd-0000-4000-8000-000000000001";
      const lost: string[] = [];
      let k = 0;
      for (; ; k++) {
        seed(m, { status: "retired", retired_by_rollback: RID, retired_at: OLD, retired_by: "x", retired_reason: "r", retired_request_id: "q" });
        const more = await runWith(m, k, async () => {
          const deps = rollbackDeps();
          await handleRollback(deps, { operation: "undo", rollback_id: RID, actor: "op" });
          for (const c of TIERS) await deps.setPayload(c, { must: [{ key: "restored_from_rollback", match: { value: RID } }] }, { restored_content_sha256: HASH });
        });
        if (!more) break;
        expect(copies().length, `before request ${k}: the memory is gone`).toBeGreaterThan(0);
        for (const [c, , p] of copies()) {
          if (isRetired(p)) lost.push(`before request ${k}: hidden in ${c}`);
          if (p.restored_from_rollback !== RID || p.restored_content_sha256 !== HASH) lost.push(`before request ${k}: no mark in ${c}`);
        }
      }
      expect(lost).toEqual([]);
      expect(k).toBeGreaterThan(3);
    });
  }
});

describe("the parts of a safe move", () => {
  const RET = { status: "retired", retired_by_rollback: "rb-1", retired_at: "t" };

  it("a copy still retired by an undone rollback is behind; one retired by another rollback is not", async () => {
    const { rollbackState } = await import("../src/rollback.js");
    const mark = { restored_at: "2026-12-01", restored_by: "op", restored_from_rollback: "rb-1", restored_content_sha256: HASH };
    expect(rollbackState([RET, mark])).toMatchObject({ mark, held: null });
    expect(rollbackState([{ ...mark, ...RET, retired_by_rollback: "rb-2" }]).held).toMatchObject({ retired_by_rollback: "rb-2" });
    expect(rollbackState([mark, { ...mark, restored_at: "2026-12-02", restored_from_rollback: "rb-3" }]).mark).toMatchObject({ restored_from_rollback: "rb-3" });
    expect(rollbackState([{}, { restored_at: "2026-12-01" }])).toMatchObject({ mark: null, held: null }); // a supersession undo is no rollback mark
  });

  it("a copy (not a move) is repaired too, and leaves its source: federation sync", async () => {
    const { FederationManager } = await import("../src/advanced-memory.js");
    const { handleRollback, isRetired } = await import("../src/rollback.js");
    const peer = (n: number) => ({ federation_id: `f${n}`, instance_name: `i${n}`, endpoint: "http://127.0.0.1:1", jurisdiction: "us", type: "federation_instance" });
    col("federation_registry").set("f1", peer(1)).set("f2", peer(2));
    seed({ from: "claude_memories", to: "claude_memories", undo: false, run: async () => null });
    col("federation_registry").set("f1", peer(1)).set("f2", peer(2));
    const deps = engine();
    const put = deps.storePoint;
    let landed = false;
    (deps as P).storePoint = async (...a: Parameters<typeof put>) => {
      await put(...a);
      if (landed) return;
      landed = true;
      await handleRollback(rollbackDeps(), { operation: "retire", predicate: { ids: [A] }, actor: "x", reason: "r", dry_run: false, max: 10 } as any);
    };
    await new FederationManager(deps).syncCollections("f2", "private");
    expect(landed).toBe(true);
    expect(col("claude_memories").size).toBe(2);
    for (const [, , p] of copies()) expect(isRetired(p)).toBe(true);
  });
});
