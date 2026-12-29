// memory-polarity spec rev 3.6 §5.1 + §5.3 (T6): tier moves keep polarity (REQ-POL-008).
//
// One case per in-repo §5.1 row, located by symbol:
//   memory_promote                 buildPromotedPayload / handleMemoryPromote   src/index.ts
//   recall auto-promote to HOT     handleMemoryRecall default writes.upsertHot  src/index.ts
//   COLD to WARM on recall         handleMemoryRecall default writes.copyColdToWarm (+ getColdRow)
//   hippocampal hot→warm, warm→long_term  HippocampalConsolidation.runConsolidationCycle
//   tierTransfer                   HippocampalConsolidation.tierTransfer        src/frontier-capabilities.ts
//   active pruning to cold         PruningEngine.executePrune                   src/memory-enhancements.ts
//   federation sync                FederationManager.syncCollections            src/advanced-memory.ts
//   Postgres mirror                mirrorMemoryCold (setPoolForTests recorder)  src/postgres-cold.ts
// The n8n rows are tests/polarity-n8n.test.ts (T7); the host mirror is outside this repo.
// Every row asserts polarity, polarity_source AND gov_approval_status travel as stored (§5.1).
//
// §5.3 classify-if-absent: a scratch-origin point is classified on promote; a point that already
// has polarity keeps it and its polarity_source; no polarity outcome fails a promote.
//
// Hermetic. Qdrant and Ollama are a global fetch stub on dead loopback ports; COLD and the
// recall trace are setPoolForTests recorders; every CLAUDE_MEMORY_PG_* variable is cleared.
import { deletedIds } from "./helpers/deleted-ids.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Pool } from "pg";
import type { MemoryEnhancementDeps } from "../src/memory-enhancements.js";
import type { FrontierDeps } from "../src/frontier-capabilities.js";
import type { AdvancedMemoryDeps } from "../src/advanced-memory.js";
import { versionAnswer, withCreate } from "./helpers/store-defaults.js";

const QDRANT_URL = "http://127.0.0.1:59969";   // never dialed: the stub intercepts
const OLLAMA_URL = "http://127.0.0.1:59967";
const RERANK_URL = "http://127.0.0.1:59968";
const POLARITY_PROMPT_HEAD = "You label one stored memory with exactly one word.";

const ENV_KEYS = [
  "QDRANT_URL", "OLLAMA_URL", "RERANK_URL", "RERANK_ENABLED",
  "CLAUDE_MEMORY_PG_USER", "CLAUDE_MEMORY_PG_DB", "CLAUDE_MEMORY_PG_PASSWORD",
  "CLAUDE_MEMORY_PG_HOST", "CLAUDE_MEMORY_PG_PORT",
  "STAGE_8_DUAL_WRITE", "STAGE_11_DUAL_WRITE", "STAGE_13_DUAL_WRITE",
  "CLAUDE_MEMORY_POLARITY_MODE", "CLAUDE_MEMORY_POLARITY_TIMEOUT_MS", "CLAUDE_MEMORY_POLARITY_KEEP_ALIVE",
] as const;

const uid = (n: number): string => `00000000-0000-0000-0000-${String(n).padStart(12, "0")}`;
type Payload = Record<string, unknown>;

/** The three fields every tier move must carry as stored. */
const POL = { polarity: "constraint", polarity_source: "explicit", gov_approval_status: "pending_review" } as const;
const POL_FIELDS = Object.keys(POL);
const expectCarried = (p: Payload | undefined, src: Payload = POL): void => {
  expect(p, "no write captured").toBeDefined();
  for (const k of POL_FIELDS) expect(p![k], k).toBe(src[k]);
};

// ── fetch stub: records every request ──────────────────────────────────────
interface Call { method: string; path: string; body: any }
interface StubState {
  points: Record<string, Record<string, { vector?: number[]; payload: Payload }>>;
  search: Record<string, Array<{ id: string; score: number; payload: Payload }>>;
  polarityAnswer: string | "throw";
  calls: Call[];
}
const realFetch = globalThis.fetch;
const savedEnv: Record<string, string | undefined> = {};
let stub: StubState;

function installFetchStub(): void {
  const json = (body: unknown): Response =>
    new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    let body: any = null;
    try { body = init?.body ? JSON.parse(String(init.body)) : null; } catch { body = null; }
    const path = url.startsWith(OLLAMA_URL) ? url.slice(OLLAMA_URL.length) : url.replace(/^https?:\/\/[^/]+/, "").split("?")[0];
    stub.calls.push({ method, path, body });
    if (url.startsWith(`${OLLAMA_URL}/api/embeddings`)) return json({ embedding: new Array(768).fill(0.01) });
    if (url.startsWith(`${OLLAMA_URL}/api/generate`)) {
      if (typeof body?.prompt === "string" && body.prompt.startsWith(POLARITY_PROMPT_HEAD)) {
        if (stub.polarityAnswer === "throw") throw new TypeError("fetch failed");
        return json({ response: stub.polarityAnswer });
      }
      return json({ response: "internal" });
    }
    if (url.startsWith(`${RERANK_URL}`)) return new Response("off", { status: 503 });
    const m = path.match(/^\/collections\/([^/]+)\/points(?:\/(search|scroll|delete|payload))?$/);
    if (m) {
      const c = decodeURIComponent(m[1]);
      if (m[2] === "search") return json({ result: (stub.search[c] ?? []).slice(0, Number(body?.limit ?? 100)) });
      if (m[2] === "scroll") return json({ result: { points: [] } });
      if (m[2] === "delete") for (const id of deletedIds(body)) delete stub.points[c]?.[id];   // gone, as in Qdrant
      if (m[2] === "payload") for (const id of deletedIds(body)) {   // null removes a field, as in Qdrant
        const p = stub.points[c]?.[id];
        if (p) p.payload = Object.fromEntries(Object.entries({ ...p.payload, ...body.payload }).filter(([, v]) => v !== null));
      }
      if (m[2]) return json({ result: { status: "acknowledged" } });
      if (method === "POST" && Array.isArray(body?.ids)) {
        const found = body.ids.filter((id: string) => stub.points[c]?.[id]).map((id: string) => ({
          id, payload: stub.points[c][id].payload,
          ...(body.with_vector ? { vector: stub.points[c][id].vector ?? new Array(768).fill(0.02) } : {}),
        }));
        return json({ result: found });
      }
      for (const p of body?.points ?? []) (stub.points[c] ??= {})[p.id] = { payload: p.payload };   // a stored point can be read back, as in Qdrant
      return json({ result: { status: "acknowledged" } });   // PUT upsert
    }
    if (method === "GET" && /^\/collections\/[^/]+$/.test(path)) return json({ result: { points_count: 25 } });
    return json(versionAnswer(method, url) ?? { result: [] });
  }) as typeof fetch;
}

/** Payloads PUT to a collection, in order. */
const putsTo = (collection: string): Payload[] => stub.calls
  .filter((c) => c.method === "PUT" && c.path === `/collections/${collection}/points`)
  .flatMap((c) => (c.body?.points ?? []).map((p: any) => p.payload as Payload));
const polarityCalls = (): number => stub.calls
  .filter((c) => c.path === "/api/generate" && String(c.body?.prompt ?? "").startsWith(POLARITY_PROMPT_HEAD)).length;

/** A pg Pool fake that records SQL and params; COLD SELECTs return `rows`. */
function recordingPool(rows: Payload[] = []): { pool: Pool; queries: Array<{ text: string; params: unknown[] }> } {
  const queries: Array<{ text: string; params: unknown[] }> = [];
  const client = {
    query: async (text: string, params: unknown[] = []) => {
      queries.push({ text: String(text), params });
      return /FROM memory\.memories_cold/.test(text) && /^\s*SELECT/i.test(text)
        ? { rows, rowCount: rows.length } : { rows: [], rowCount: 0 };
    },
    release: () => { /* no-op */ },
  };
  const pool = { connect: async () => client, query: client.query, on() { return this; }, end: async () => { /* no-op */ } } as unknown as Pool;
  return { pool, queries };
}

type Index = typeof import("../src/index.js");
async function loadIndex(): Promise<Index> {
  vi.resetModules();
  return import("../src/index.js");
}
const settle = () => new Promise((r) => setTimeout(r, 30));

beforeEach(() => {
  for (const k of ENV_KEYS) { savedEnv[k] = process.env[k]; delete process.env[k]; }
  process.env.QDRANT_URL = QDRANT_URL;
  process.env.OLLAMA_URL = OLLAMA_URL;
  process.env.RERANK_URL = RERANK_URL;
  process.env.RERANK_ENABLED = "false";
  stub = { points: {}, search: {}, polarityAnswer: "directive", calls: [] };
  installFetchStub();
});
afterEach(async () => {
  const pgCold = await import("../src/postgres-cold.js");
  const trace = await import("../src/recall-trace.js");
  pgCold.setPoolForTests(null);
  trace.setPoolForTests(null);
  globalThis.fetch = realFetch;
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k];
  }
  vi.restoreAllMocks();
});

// ── memory_promote: buildPromotedPayload (§5.3) ─────────────────────────────
describe("buildPromotedPayload", () => {
  const NOW = "2026-10-10T12:00:00.000Z";
  const src: Payload = { content: "c", type: "fact", expires_at: "2026-10-10T13:00:00.000Z", ...POL, polarity_source: "ollama" };

  it("keeps polarity, polarity_source and gov_approval_status to short_term and long_term", async () => {
    const idx = await loadIndex();
    const st = idx.buildPromotedPayload(src, "working", "short_term", undefined, NOW);
    expectCarried(st, src);
    expect(st).toMatchObject({ tier: "short_term", promoted_from: "working", promoted_at: NOW, expires_at: expect.any(String) });
    const lt = idx.buildPromotedPayload(src, "short_term", "long_term", "decision", NOW);
    expectCarried(lt, src);
    expect(lt).toMatchObject({ tier: "long_term", promoted_from: "short_term", promoted_at: NOW, type: "decision" });
    expect(lt).not.toHaveProperty("expires_at");
    expect(src.expires_at).toBe("2026-10-10T13:00:00.000Z");   // the source payload is not mutated
  });

  it("still throws when a long_term promote has no type, and tolerates a missing payload", async () => {
    const idx = await loadIndex();
    expect(() => idx.buildPromotedPayload(src, "working", "long_term", undefined, NOW)).toThrow(/Type required/);
    expect(idx.buildPromotedPayload(undefined, "working", "short_term", undefined, NOW)).toMatchObject({ tier: "short_term" });
  });
});

// ── memory_promote: handleMemoryPromote (§5.1 row 1, §5.3) ──────────────────
describe("handleMemoryPromote", () => {
  const promote = async (idx: Index, args: Record<string, unknown>, deps?: Parameters<Index["handleMemoryPromote"]>[1]) => {
    const res: any = await idx.handleMemoryPromote(args as any, deps);
    return { res, text: res.content[0].text as string };
  };

  it("a point that already has polarity keeps it and its polarity_source; no classifier call", async () => {
    stub.points.working_memory = { [uid(1)]: { payload: { content: "never push to main", ...POL } } };
    const idx = await loadIndex();
    const classify = vi.fn();
    const { res, text } = await promote(idx, { memory_id: uid(1), from_tier: "working", to_tier: "long_term", type: "decision" },
      { classifyPolarity: classify as any });
    expect(res.isError, text).toBeFalsy();
    const [p] = putsTo("claude_memories");
    expectCarried(p);
    expect(classify).not.toHaveBeenCalled();
    expect(polarityCalls()).toBe(0);
    expect(stub.calls.some((c) => c.path === "/collections/working_memory/points/delete")).toBe(true);
  });

  it("a scratch-origin point (no polarity) is classified via the default classifier, before the embedding", async () => {
    stub.points.working_memory = { [uid(2)]: { payload: { content: "always run the linter", gov_approval_status: "pending_review" } } };
    stub.polarityAnswer = "directive";
    const idx = await loadIndex();
    const { res, text } = await promote(idx, { memory_id: uid(2), from_tier: "working", to_tier: "short_term" });
    expect(res.isError, text).toBeFalsy();
    const [p] = putsTo("short_term_memory");
    expect(p).toMatchObject({ polarity: "directive", polarity_source: "ollama", gov_approval_status: "pending_review", tier: "short_term" });
    expect(polarityCalls()).toBe(1);
    const order = stub.calls.map((c) => c.path);
    expect(order.indexOf("/api/generate")).toBeLessThan(order.indexOf("/api/embeddings"));
  });

  it("an invalid stored polarity counts as absent and is classified (injected classifier)", async () => {
    stub.points.short_term_memory = { [uid(3)]: { payload: { content: "x content", polarity: "Constraint", polarity_source: "explicit" } } };
    const idx = await loadIndex();
    const classify = vi.fn(async () => ({ polarity: "preference" as const, polarity_source: "regex" as const, latency_ms: 0 }));
    const { res, text } = await promote(idx, { memory_id: uid(3), from_tier: "short_term", to_tier: "long_term", type: "fact" },
      { classifyPolarity: classify });
    expect(res.isError, text).toBeFalsy();
    expect(classify).toHaveBeenCalledTimes(1);
    expect(putsTo("claude_memories")[0]).toMatchObject({ polarity: "preference", polarity_source: "regex" });
  });

  it("fail-open: a throwing or rejecting classifier falls back to the regex and the promote succeeds", async () => {
    for (const classify of [
      () => { throw new Error("sync boom"); },
      async () => { throw new Error("async boom"); },
    ]) {
      stub.calls = [];
      stub.points.working_memory = { [uid(4)]: { payload: { content: "never commit secrets" } } };
      const idx = await loadIndex();
      const { res, text } = await promote(idx, { memory_id: uid(4), from_tier: "working", to_tier: "short_term" },
        { classifyPolarity: classify as any });
      expect(res.isError, text).toBeFalsy();
      expect(putsTo("short_term_memory")[0]).toMatchObject({ polarity: "constraint", polarity_source: "regex" });
    }
  });

  it("fail-open: an Ollama network error falls back to the regex (default classifier)", async () => {
    stub.points.working_memory = { [uid(5)]: { payload: { content: "I like dark mode" } } };
    stub.polarityAnswer = "throw";
    const idx = await loadIndex();
    const { res, text } = await promote(idx, { memory_id: uid(5), from_tier: "working", to_tier: "short_term" });
    expect(res.isError, text).toBeFalsy();
    expect(putsTo("short_term_memory")[0]).toMatchObject({ polarity: "preference", polarity_source: "regex" });
  });

  it("an embedding failure returns the old error and leaves no unhandled rejection", async () => {
    stub.points.working_memory = { [uid(6)]: { payload: { content: "y content" } } };
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown) => { unhandled.push(e); };
    process.on("unhandledRejection", onUnhandled);
    try {
      const idx = await loadIndex();
      const stubFetch = globalThis.fetch;
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("/api/embeddings")) return new Response("down", { status: 503 });
        return stubFetch(input, init);
      }) as typeof fetch;
      const { res, text } = await promote(idx, { memory_id: uid(6), from_tier: "working", to_tier: "short_term" },
        { classifyPolarity: async () => { throw new Error("late boom"); } });
      expect(res.isError).toBe(true);
      expect(text).toMatch(/Error promoting memory: Failed to generate embedding/);
      await settle();
      expect(unhandled).toEqual([]);
      expect(putsTo("short_term_memory")).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  // OD-34 ("Replicas store unlabelled"): off mode never classifies on promote.
  it("off mode: an unlabelled point is promoted unlabelled, with zero classifier and Ollama polarity calls", async () => {
    process.env.CLAUDE_MEMORY_POLARITY_MODE = "off";
    for (const [to_tier, collection, type] of [["short_term", "short_term_memory", undefined], ["long_term", "claude_memories", "fact"]] as const) {
      stub.calls = [];
      const idx = await loadIndex();
      const classify = vi.fn(async () => ({ polarity: "preference" as const, polarity_source: "regex" as const, latency_ms: 0 }));
      for (const deps of [{ classifyPolarity: classify }, undefined]) {
        stub.calls = [];
        stub.points.working_memory = { [uid(7)]: { payload: { content: "never commit secrets", gov_approval_status: "pending_review" } } };
        const { res, text } = await promote(idx, { memory_id: uid(7), from_tier: "working", to_tier, ...(type ? { type } : {}) }, deps);
        expect(res.isError, text).toBeFalsy();
        const [p] = putsTo(collection);
        expect(p).toMatchObject({ tier: to_tier, gov_approval_status: "pending_review" });
        expect("polarity" in p).toBe(false);
        expect("polarity_source" in p).toBe(false);
        expect(polarityCalls()).toBe(0);
      }
      expect(classify).not.toHaveBeenCalled();
    }
  });

  it("off mode: a labelled point keeps polarity and polarity_source as stored", async () => {
    process.env.CLAUDE_MEMORY_POLARITY_MODE = "off";
    stub.points.working_memory = { [uid(8)]: { payload: { content: "never push to main", ...POL } } };
    const idx = await loadIndex();
    const { res, text } = await promote(idx, { memory_id: uid(8), from_tier: "working", to_tier: "long_term", type: "decision" });
    expect(res.isError, text).toBeFalsy();
    expectCarried(putsTo("claude_memories")[0]);
    expect(polarityCalls()).toBe(0);
  });

  it("the memory_promote registration passes one argument: no MCP input reaches the deps seam", async () => {
    const { readFileSync } = await import("node:fs");
    const src = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
    const reg = src.slice(src.indexOf('server.tool(\n  "memory_promote"'));
    expect(reg.slice(0, 400)).toMatch(/\(args\) => handleMemoryPromote\(args\)\n\);/);
  });
});

// ── recall: auto-promote to HOT and COLD to WARM (§5.1 rows 2-3) ─────────────
describe("recall tier moves (default writes)", () => {
  const FIXED_MS = Date.parse("2026-10-01T00:00:00.000Z");
  const FIXED_ISO = new Date(FIXED_MS).toISOString();
  const base = (content: string, extra: Payload = {}): Payload => ({
    content, project: "global", created_at: FIXED_ISO, last_accessed_at: FIXED_ISO, decay_halflife_days: 30, ...extra,
  });

  async function recallWith(coldRows: Payload[] | null) {
    vi.spyOn(Date, "now").mockReturnValue(FIXED_MS);
    vi.resetModules();
    const pgCold = await import("../src/postgres-cold.js");
    const trace = await import("../src/recall-trace.js");
    const idx = await import("../src/index.js");
    const cold = recordingPool(coldRows ?? []);
    if (coldRows !== null) pgCold.setPoolForTests(cold.pool);
    trace.setPoolForTests(recordingPool().pool);
    idx._resetRerankRecalibrationForTests(true);
    const res: any = await idx.handleMemoryRecall({
      query: "elephants", limit: 5, include_short_term: true, include_all_projects: false, verify_top: false,
    } as any);
    expect(res.isError, res.content?.[0]?.text).toBeFalsy();
    await settle();
    return { cold };
  }

  it("auto-promote to HOT copies polarity, polarity_source and gov_approval_status", async () => {
    // AMG P1 item 9: only operator-granted trust earns recall promotion.
    const payload = base("long one", { ...POL, access_count: 4, provenance_status: "user_confirmed" });
    stub.search.claude_memories = [{ id: uid(401), score: 0.8, payload }];
    stub.points.claude_memories = { [uid(401)]: { vector: new Array(768).fill(0.02), payload } };
    await recallWith(null);
    const [hot] = putsTo("memories_hot");
    expectCarried(hot);
    expect(hot).toMatchObject({ tier: "hot", promoted_from: "long_term" });
  });

  // Rollback (AMG P2 item 15), round-3 review MAJOR-1: the cold row is read before the
  // embed, and the warm write is a whole-payload PUT. A retire (or an undo) that lands
  // during the embed must not be lost: the copy carries the retirement as it is now.
  describe("COLD to WARM carries a rollback retirement as it is at write time", () => {
    const RET = { status: "retired", retired_by_rollback: "rb-1", retired_at: FIXED_ISO, retired_by: "agentdr", retired_reason: "planted" };
    function duringEmbedOf(content: string, act: () => void): void {
      const inner = globalThis.fetch;
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input).includes("/api/embed") && String(init?.body ?? "").includes(content)) act();
        return inner(input, init);
      }) as typeof fetch;
    }

    it("a retire during the embed: the warm copy is written retired", async () => {
      const payload = base("cold poisoned");
      const rows: Payload[] = [{ id: uid(407), score: 0.75, content: "cold poisoned", payload }];
      duringEmbedOf("cold poisoned", () => { rows[0].payload = { ...payload, ...RET }; });
      await recallWith(rows);
      const [warm] = putsTo("memories_warm");
      expect(warm).toMatchObject({ ...RET, tier: "warm", promoted_from: "cold" });
    });

    it("control: with no retirement anywhere, the warm copy carries none", async () => {
      // (A retired row is dropped by the recall itself, so an undo during the embed cannot
      // be staged here; carryRetirement's undo case is unit-tested in rollback.test.ts.)
      const payload = base("cold restored");
      const rows: Payload[] = [{ id: uid(408), score: 0.75, content: "cold restored", payload: { ...payload } }];
      stub.points.memories_warm = { [uid(408)]: { payload: { ...payload } } };
      await recallWith(rows);
      const warm = stub.points.memories_warm[uid(408)].payload;
      expect(warm).toMatchObject({ tier: "warm", promoted_from: "cold" });
      expect(warm.retired_by_rollback).toBeUndefined();
      expect(warm.status).toBeUndefined();
    });
  });

  it.each([["taken back", { visibility: "private" }], ["replaced", { status: "superseded", superseded_by: uid(499) }], ["pinned", { pinned: true, pinned_at: FIXED_ISO }]])(
    "COLD to WARM copies the row as it is at write time: %s meanwhile", async (_n, now) => {
      const payload = base("cold changed", { visibility: "project" });
      const rows: Payload[] = [{ id: uid(411), score: 0.75, content: "cold changed", payload }];
      const inner = globalThis.fetch;
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input).includes("/api/embed") && String(init?.body ?? "").includes("cold changed")) rows[0].payload = { ...payload, ...now };
        return inner(input, init);
      }) as typeof fetch;
      await recallWith(rows);
      expect(putsTo("memories_warm")[0]).toMatchObject({ ...now, tier: "warm", promoted_from: "cold" });
    });

  it("COLD to WARM makes no copy of a row that was edited meanwhile, and leaves another text that is there", async () => {
    const rows: Payload[] = [{ id: uid(409), score: 0.75, content: "cold two", payload: base("cold two") }];
    const inner = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes("/api/embed") && String(init?.body ?? "").includes("cold two")) rows[0].content = "edited meanwhile";
      return inner(input, init);
    }) as typeof fetch;
    await recallWith(rows);
    expect(putsTo("memories_warm")).toEqual([]);
    stub.points.memories_warm = { [uid(410)]: { payload: { content: "another text" } } };
    await recallWith([{ id: uid(410), score: 0.75, content: "cold three", payload: base("cold three") }]);
    expect([putsTo("memories_warm"), stub.points.memories_warm[uid(410)].payload.content]).toEqual([[], "another text"]);
  });

  it("COLD to WARM on recall copies the Postgres row's payload fields (getColdRow)", async () => {
    const payload = base("cold one", { ...POL, polarity: "directive", polarity_source: "regex" });
    const { cold } = await recallWith([{ id: uid(406), score: 0.75, content: "cold one", payload }]);
    expect(cold.queries.some((q) => /WHERE qdrant_id = \$1/.test(q.text))).toBe(true);   // getColdRow ran
    const [warm] = putsTo("memories_warm");
    expectCarried(warm, payload);
    expect(warm).toMatchObject({ tier: "warm", promoted_from: "cold", content: "cold one" });
  });
});

// ── engine stubs ─────────────────────────────────────────────────────────────
interface Stored { collection: string; id: string; payload: Payload }
function engineDeps(over: Partial<FrontierDeps> = {}): { deps: FrontierDeps & MemoryEnhancementDeps; stored: Stored[]; updates: Array<{ collection: string; ids: string[]; payload: Payload }> } {
  const stored: Stored[] = [];
  const updates: Array<{ collection: string; ids: string[]; payload: Payload }> = [];
  const gone = new Set<string>();
  let n = 9000;
  const deps = {
    generateEmbedding: async () => new Array(8).fill(0.1),
    storePoint: async (collection: string, id: string, _v: number[], payload: Payload) => { stored.push({ collection, id, payload }); },
    scrollPoints: async () => [], searchPoints: async () => [],
    deletePoints: async (collection: string, ids: string[]) => { for (const id of ids) gone.add(`${collection}/${id}`); },
    updatePayload: async (collection: string, ids: string[], payload: Payload) => { updates.push({ collection, ids, payload }); },
    rewriteStored: async (collection: string, id: string, _read: Payload, payload: Payload) => { updates.push({ collection, ids: [id], payload }); return true; },
    logAudit: async () => null, qdrantRequest: async () => ({}), generateUUID: () => uid(n++),
    getPoint: async () => null, ollamaGenerate: async () => null, computeTemporalScore: () => 1,
    ...over,
  } as unknown as FrontierDeps & MemoryEnhancementDeps;
  withCreate(deps);
  const read = deps.getPoint;   // a deleted point is gone
  // A stored point can be read back and changed, and there is no note of a delete.
  const kept = (collection: string, id: string) => stored.find((s) => s.collection === collection && s.id === id);
  deps.getPoint = (async (collection: string, id: string) => {
    if (collection === "audit_log" || gone.has(`${collection}/${id}`)) return null;
    const own = kept(collection, id);
    return own ? { id, payload: own.payload } : read(collection, id);
  }) as typeof read;
  deps.changePayload ??= async (collection: string, id: string, fields: Payload) => {
    const own = kept(collection, id);
    if (own) own.payload = Object.fromEntries(Object.entries({ ...own.payload, ...fields }).filter(([, v]) => v !== null));
  };
  return { deps, stored, updates };
}

// ── hippocampal reorganisation and tierTransfer (§5.1 rows 4-5) ─────────────
describe("HippocampalConsolidation tier moves", () => {
  it("hot → warm and warm → long_term spread the payload", async () => {
    const { HippocampalConsolidation } = await import("../src/frontier-capabilities.js");
    const old = new Date(Date.now() - 10 * 86_400_000).toISOString();
    const hotP: Payload = { content: "hot rule", created_at: old, recall_count: 3, ...POL };
    const warmP: Payload = { content: "warm rule", created_at: old, last_consolidated: old, ...POL, polarity: "preference", polarity_source: "derived" };
    const { deps, stored } = engineDeps({
      scrollPoints: (async (collection: string) => collection === "memories_hot" ? [{ id: uid(71), payload: hotP }]
        : collection === "memories_warm" ? [{ id: uid(72), payload: warmP }] : []) as FrontierDeps["scrollPoints"],
    });
    await new HippocampalConsolidation(deps).runConsolidationCycle();
    const toWarm = stored.find((s) => s.collection === "memories_warm" && s.id === uid(71));
    expectCarried(toWarm?.payload, hotP);
    expect(toWarm?.payload).toMatchObject({ tier: "warm", transferred_from: "hot" });
    const toLong = stored.find((s) => s.collection === "claude_memories" && s.id === uid(72));
    expectCarried(toLong?.payload, warmP);
    expect(toLong?.payload).toMatchObject({ tier: "long_term", transferred_from: "warm" });
  });

  it("tierTransfer spreads the payload, including to pruned (cold)", async () => {
    const { HippocampalConsolidation } = await import("../src/frontier-capabilities.js");
    const src: Payload = { content: "transfer me", ...POL };
    for (const [from, to, coll] of [["warm", "long_term", "claude_memories"], ["long_term", "pruned", "memories_cold"]] as const) {
      const { deps, stored } = engineDeps({
        getPoint: (async (c: string) => (c === coll ? null : { id: uid(81), payload: src, vector: [0.1, 0.2] })) as FrontierDeps["getPoint"],
      });
      await new HippocampalConsolidation(deps).tierTransfer(uid(81), from, to, "test");
      const [w] = stored.filter((s) => s.collection === coll);
      expectCarried(w?.payload, src);
      expect(w?.payload).toMatchObject({ tier: to, transferred_from: from, original_id: uid(81) });
    }
  });
});

// ── active pruning to cold (§5.1 row 6) ──────────────────────────────────────
describe("PruningEngine.executePrune", () => {
  it("the cold copy spreads the payload", async () => {
    const { PruningEngine } = await import("../src/memory-enhancements.js");
    const src: Payload = { content: "prune me", ...POL };
    const { deps, stored } = engineDeps({
      getPoint: (async () => ({ id: uid(91), payload: src, vector: [0.1] })) as FrontierDeps["getPoint"],
    });
    await new PruningEngine(deps).executePrune(uid(91), "claude_memories", "stale");
    const [c] = stored.filter((s) => s.collection === "memories_cold");
    expectCarried(c?.payload, src);
    expect(c?.payload).toMatchObject({ cold_status: "soft_deleted", original_id: uid(91) });
  });
});

// ── federation sync (§5.1 row 7) ─────────────────────────────────────────────
describe("FederationManager.syncCollections", () => {
  const local = { federation_id: uid(1), instance_name: "local", endpoint: "http://127.0.0.1:1", jurisdiction: "us", type: "federation_instance" };
  const target = { federation_id: uid(2), instance_name: "target", endpoint: "http://127.0.0.1:2", jurisdiction: "us", type: "federation_instance" };

  async function sync(existing: Array<{ id: string; score: number; payload: Payload }>) {
    const { FederationManager } = await import("../src/advanced-memory.js");
    const mem: Payload = { content: "federate me", created_at: "2026-10-09T00:00:00.000Z", ...POL };
    const { deps, stored, updates } = engineDeps({
      scrollPoints: (async (collection: string) => collection === "federation_registry"
        ? [{ id: uid(1), payload: local }] : [{ id: uid(101), payload: mem }]) as FrontierDeps["scrollPoints"],
      getPoint: (async (collection: string, id: string) => collection === "federation_registry" ? { id: uid(2), payload: target } : id === uid(101) ? { id, payload: mem } : null) as FrontierDeps["getPoint"],
      searchPoints: (async () => existing) as FrontierDeps["searchPoints"],
    });
    await new FederationManager(deps as unknown as AdvancedMemoryDeps).syncCollections(uid(2), "private");
    return { mem, stored, updates };
  }

  it("a new memory is stored with the payload spread", async () => {
    const { mem, stored } = await sync([]);
    const [w] = stored.filter((s) => s.collection === "claude_memories");
    expectCarried(w?.payload, mem);
    expect(w?.payload).toMatchObject({ sync_source: uid(1), sync_target: uid(2) });
  });

  it("a similar memory that is there already is not written over", async () => {
    const { stored, updates } = await sync([{ id: uid(102), score: 0.99, payload: { created_at: "2026-01-01T00:00:00.000Z" } }]);
    expect([...stored, ...updates].filter((x) => x.collection === "claude_memories")).toEqual([]);
  });
});

// ── Postgres mirror (§5.1 row 8) ─────────────────────────────────────────────
describe("mirrorMemoryCold", () => {
  it("writes the whole payload, polarity fields included, to memory.memories_cold.payload", async () => {
    process.env.STAGE_11_DUAL_WRITE = "true";
    vi.resetModules();
    const pgCold = await import("../src/postgres-cold.js");
    const rec = recordingPool();
    pgCold.setPoolForTests(rec.pool);
    const src: Payload = { content: "mirror me", type: "fact", ...POL };
    await pgCold.mirrorMemoryCold(uid(111), src);
    const insert = rec.queries.find((q) => /INSERT INTO memory\.memories_cold/.test(q.text));
    expect(insert).toBeDefined();
    const jsonParam = insert!.params.find((p) => typeof p === "string" && p.startsWith("{")) as string;
    expectCarried(JSON.parse(jsonParam), src);
  });
});
