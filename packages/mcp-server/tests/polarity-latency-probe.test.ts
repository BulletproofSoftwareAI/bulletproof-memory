// T15 — scripts/polarity-latency-probe.ts (spec 2026-10-10-memory-polarity rev 3.6 §10.6 rev 3.5
// bullets, §4.5; QA-3, QA-19, QA-22, OD-27, OD-28, OD-32; BT-3/BT-4).
//
// Hermetic. Ollama, Qdrant and the reranker are a stub NETWORK beneath the probe's own fetch guard,
// so every assertion about "what reached the network" is about the guard the live probe installs.
// The D1 and store-e2e cases drive the real handleMemoryRecall / handleMemoryStore of this build.

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { classifyPolarity, _resetPolarityForTests, type PolarityResult } from "../src/polarity.js";
import {
  percentile, summarize, regexShare, evaluateBudgets, classifyRequest, isWriteShaped, createFetchGuard,
  isReadOnlySql, denyPool, readOnlyPool, makeRecorders, RECALL_WRITE_MEMBERS, D1_ORDERS, D1_SCORING,
  DEFAULT_D1_QUERIES, diffShare, instabilityCount, runD1, runStoreWarm, runStoreE2E, abbaModes, runBurst,
  runContention, gateShapedBody, parseArgs, loadQueries, maskPath, readOnlyPgConfig, main, STUB_UPSERT_RESPONSE,
  type GuardBases, type D1Observation, type RecallFn, type StoreFn, type GateCall,
} from "../scripts/polarity-latency-probe.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
// Code lines only: the header names what is NOT built (llama3.2, keep_alive:0), and that is allowed.
const PROBE_SRC = readFileSync(join(__dirname, "..", "scripts", "polarity-latency-probe.ts"), "utf8")
  .split("\n").filter((l) => !/^\s*(\/\/|\/\*\*?|\*)/.test(l)).join("\n");

const BASES: GuardBases = { qdrant: "http://127.0.0.1:59979", ollama: "http://127.0.0.1:59977", rerank: "http://127.0.0.1:59978" };
const ENV_KEYS = [
  "QDRANT_URL", "OLLAMA_URL", "RERANK_URL", "RERANK_ENABLED", "STAGE_8_DUAL_WRITE", "STAGE_11_DUAL_WRITE", "STAGE_13_DUAL_WRITE",
  "CLAUDE_MEMORY_PG_USER", "CLAUDE_MEMORY_PG_DB", "CLAUDE_MEMORY_PG_PASSWORD", "CLAUDE_MEMORY_PG_HOST", "CLAUDE_MEMORY_PG_PORT",
  "CLAUDE_MEMORY_POLARITY_KEEP_ALIVE",
] as const;
const savedEnv: Record<string, string | undefined> = {};
const realFetch = globalThis.fetch;

beforeEach(() => {
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  _resetPolarityForTests();
});
afterEach(() => {
  globalThis.fetch = realFetch;
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  vi.restoreAllMocks();
});

const req = (method: string, url: string, body?: unknown) => ({ method, url, body });
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "Content-Type": "application/json" } });

// ── statistics and budgets ──────────────────────────────────────────────────
describe("statistics", () => {
  it("nearest-rank percentiles", () => {
    const v = Array.from({ length: 20 }, (_, i) => i + 1);
    expect(percentile(v, 50)).toBe(10);
    expect(percentile(v, 95)).toBe(19);
    expect(percentile([7], 95)).toBe(7);
    expect(percentile([], 50)).toBeNull();
    expect(summarize([3, 1, 2])).toEqual({ n: 3, p50: 2, p95: 3, max: 3 });
  });

  it("the B2 share excludes mode_regex and empty_content (S-4)", () => {
    const r = (s: "ollama" | "regex", f?: string) => ({ polarity_source: s, fallback_reason: f as PolarityResult["fallback_reason"] });
    expect(regexShare([r("ollama"), r("regex", "timeout"), r("regex", "mode_regex"), r("regex", "empty_content")]))
      .toEqual({ n: 2, regex: 1, share: 0.5 });
    expect(regexShare([r("regex", "mode_regex")]).share).toBeNull();
  });
});

describe("budgets B1-B5 (OD-28: as written)", () => {
  const byId = (rows: ReturnType<typeof evaluateBudgets>) => Object.fromEntries(rows.map((r) => [r.id, r.status]));

  it("B1 boundary is 650 ms of added p95", () => {
    expect(byId(evaluateBudgets({ b1: { p95Ollama: 900, p95Regex: 250 } })).B1).toBe("PASS");
    expect(byId(evaluateBudgets({ b1: { p95Ollama: 901, p95Regex: 250 } })).B1).toBe("FAIL");
  });
  it("B2 boundary is 20%", () => {
    expect(byId(evaluateBudgets({ b2: { share: 0.2, n: 50 } })).B2).toBe("PASS");
    expect(byId(evaluateBudgets({ b2: { share: 0.21, n: 50 } })).B2).toBe("FAIL");
  });
  it("B3 is max(1.25 x p95(C), p95(C) + 50)", () => {
    expect(byId(evaluateBudgets({ b3: { p95A: 150, p95C: 100 } })).B3).toBe("PASS");      // +50 arm
    expect(byId(evaluateBudgets({ b3: { p95A: 151, p95C: 100 } })).B3).toBe("FAIL");
    expect(byId(evaluateBudgets({ b3: { p95A: 500, p95C: 400 } })).B3).toBe("PASS");      // 1.25x arm
    expect(byId(evaluateBudgets({ b3: { p95A: 501, p95C: 400 } })).B3).toBe("FAIL");
  });
  it("B4 needs both the +2000 ms p95 bound and no call over 30 s", () => {
    expect(byId(evaluateBudgets({ b4: { idleP95: 4450, burstP95: 6450, burstMax: 7000 } })).B4).toBe("PASS");
    expect(byId(evaluateBudgets({ b4: { idleP95: 4450, burstP95: 6451, burstMax: 7000 } })).B4).toBe("FAIL");
    expect(byId(evaluateBudgets({ b4: { idleP95: 4450, burstP95: 5000, burstMax: 30_001 } })).B4).toBe("FAIL");
  });
  it("unmeasured budgets say so; B5 always points at the replica smoke", () => {
    const rows = evaluateBudgets({});
    expect(rows.map((r) => r.id)).toEqual(["B1", "B2", "B3", "B4", "B5"]);
    expect(rows.every((r) => r.status === "NOT_MEASURED")).toBe(true);
    expect(rows[4].detail).toMatch(/mcp-smoke\.mjs/);
    expect(byId(evaluateBudgets({ b1: { p95Ollama: null, p95Regex: 10 } })).B1).toBe("NOT_MEASURED");
  });
});

// ── fetch guard ─────────────────────────────────────────────────────────────
describe("fetch guard: classifyRequest and the independent write-shape check", () => {
  const q = (p: string) => `${BASES.qdrant}${p}`;
  it("recall policy passes exactly search, scroll, embeddings, rerank (+ /health)", () => {
    const pass = (r: ReturnType<typeof req>) => classifyRequest("recall", BASES, r).action;
    expect(pass(req("POST", q("/collections/claude_memories/points/search")))).toBe("pass");
    expect(pass(req("POST", q("/collections/memory_links/points/scroll")))).toBe("pass");
    expect(pass(req("POST", `${BASES.ollama}/api/embeddings`))).toBe("pass");
    expect(pass(req("POST", `${BASES.rerank}/rerank`))).toBe("pass");
    expect(pass(req("GET", `${BASES.rerank}/health`))).toBe("pass");
    for (const r of [
      req("PUT", q("/collections/memories_hot/points"), { points: [] }),
      req("POST", q("/collections/claude_memories/points/payload"), { payload: {} }),
      req("POST", q("/collections/claude_memories/points/delete"), { points: [] }),
      req("POST", q("/collections/claude_memories/points"), { ids: ["x"] }),       // retrieve: off by default
      req("GET", q("/collections/memories_hot")),
      req("POST", `${BASES.ollama}/api/generate`, { model: "m" }),                   // no model call on recall
      req("POST", "http://203.0.113.9/anything"),
    ]) expect(pass(r)).toBe("block");
  });

  it("--allow-retrieve adds only the ids-only retrieve and collection info", () => {
    const c = (r: ReturnType<typeof req>) => classifyRequest("recall", BASES, r, { allowRetrieve: true }).action;
    expect(c(req("POST", q("/collections/claude_memories/points"), { ids: ["a"], with_payload: true, with_vector: true }))).toBe("pass");
    expect(c(req("GET", q("/collections/memories_hot")))).toBe("pass");
    expect(c(req("POST", q("/collections/claude_memories/points"), { ids: ["a"], points: [] }))).toBe("block");
    expect(c(req("PUT", q("/collections/claude_memories/points"), { points: [] }))).toBe("block");
  });

  it("store policy stubs upserts, passes generate, never passes keep_alive:0", () => {
    expect(classifyRequest("store", BASES, req("PUT", q("/collections/claude_memories/points"), { points: [] })).action).toBe("stub");
    expect(classifyRequest("store", BASES, req("POST", `${BASES.ollama}/api/generate`, { keep_alive: "24h" })).action).toBe("pass");
    for (const ka of [0, "0", "0s", "0m"]) {
      expect(classifyRequest("store", BASES, req("POST", `${BASES.ollama}/api/generate`, { keep_alive: ka })).action).toBe("block");
    }
    expect(classifyRequest("store", BASES, req("DELETE", q("/collections/claude_memories"))).action).toBe("block");
    expect(classifyRequest("store", BASES, req("POST", q("/collections/claude_memories/points/delete"), {})).action).toBe("block");
  });

  it("isWriteShaped flags every Qdrant mutation shape and any unknown origin", () => {
    expect(isWriteShaped(BASES, req("PUT", q("/collections/c/points"), { points: [] }))).toBe(true);
    expect(isWriteShaped(BASES, req("POST", q("/collections/c/points/payload"), {}))).toBe(true);
    expect(isWriteShaped(BASES, req("POST", q("/collections/c/points/delete"), {}))).toBe(true);
    expect(isWriteShaped(BASES, req("POST", q("/collections/c/points"), { points: [] }))).toBe(true);
    expect(isWriteShaped(BASES, req("DELETE", q("/collections/c")))).toBe(true);
    expect(isWriteShaped(BASES, req("POST", `${BASES.ollama}/api/generate`, { keep_alive: 0 }))).toBe(true);
    expect(isWriteShaped(BASES, req("GET", "http://203.0.113.9/"))).toBe(true);
    expect(isWriteShaped(BASES, req("POST", q("/collections/c/points/search"), {}))).toBe(false);
    expect(isWriteShaped(BASES, req("POST", q("/collections/c/points"), { ids: ["a"] }))).toBe(false);
    expect(isWriteShaped(BASES, req("POST", `${BASES.ollama}/api/embeddings`, {}))).toBe(false);
  });

  it("the guard throws on block, answers stubs locally, and counts an escape (negative control)", async () => {
    const seen: string[] = [];
    const network = (async (u: RequestInfo | URL, i?: RequestInit) => { seen.push(`${i?.method ?? "GET"} ${String(u)}`); return json({ ok: 1 }); }) as typeof fetch;
    const g = createFetchGuard({ network, bases: BASES, policy: "store" });
    await expect(g.fetch(q("/collections/c/points/delete"), { method: "POST", body: "{}" })).rejects.toThrow(/probe-guard/);
    const stub = await g.fetch(q("/collections/c/points"), { method: "PUT", body: JSON.stringify({ points: [] }) });
    expect(await stub.json()).toEqual(STUB_UPSERT_RESPONSE);
    await g.fetch(q("/collections/c/points/search"), { method: "POST", body: "{}" });
    expect(seen).toEqual([`POST ${q("/collections/c/points/search")}`]);
    expect(g.stats.escapes).toBe(0);
    expect(g.stats.stubbed).toEqual({ "qdrant:upsert": 1 });
    expect(Object.keys(g.stats.blocked)).toEqual(["POST qdrant/collections/c/points/delete"]);

    // Negative control: an allowlist that wrongly passes a write is caught by the independent check.
    const leaky = createFetchGuard({ network, bases: BASES, policy: "recall", classify: () => ({ action: "pass", kind: "bug" }) });
    await leaky.fetch(q("/collections/c/points/payload"), { method: "POST", body: "{}" });
    expect(leaky.stats.escapes).toBe(1);
    expect(leaky.stats.escapeKinds).toEqual(["POST /collections/c/points/payload"]);
  });

  it("blocked-request kinds never carry a memory id", () => {
    expect(maskPath("/collections/c/points/00000000-0000-0000-0000-000000000042")).toBe("/collections/c/points/:id");
    expect(maskPath("/collections/c/points/42")).toBe("/collections/c/points/:n");
  });
});

describe("Postgres guards", () => {
  it("isReadOnlySql admits only the COLD read statements", () => {
    expect(isReadOnlySql("SELECT id FROM memory.memories_cold WHERE x = $1")).toBe(true);
    expect(isReadOnlySql({ text: "WITH c AS (SELECT 1) SELECT * FROM c" })).toBe(true);
    expect(isReadOnlySql("SET LOCAL statement_timeout = '500ms'")).toBe(true);
    expect(isReadOnlySql("SELECT last_updated FROM t")).toBe(true);
    for (const s of ["UPDATE memory.memories_cold SET access_count = 1", "INSERT INTO audit.recall_trace VALUES ($1)",
      "WITH d AS (DELETE FROM t RETURNING *) SELECT * FROM d", "DELETE FROM t", "SET search_path = x", "", "TRUNCATE t"]) {
      expect(isReadOnlySql(s)).toBe(false);
    }
  });

  it("readOnlyPool forwards reads and refuses writes; denyPool refuses everything", async () => {
    const forwarded: string[] = [];
    const client = { query: async (s: string) => { forwarded.push(s); return { rows: [] }; }, release: () => {} };
    const real = { connect: async () => client, query: async (s: string) => { forwarded.push(s); return { rows: [] }; }, on() { return this; }, end: async () => {} };
    const stats = { reads: 0, refused: 0 };
    const p = readOnlyPool(real as any, stats);
    const c = await p.connect();
    await c.query("SET LOCAL statement_timeout = '500ms'");
    await c.query("SELECT 1");
    expect(() => c.query("UPDATE t SET a = 1")).toThrow(/refused/);
    expect(() => p.query("INSERT INTO t VALUES (1)")).toThrow(/refused/);
    expect(forwarded).toEqual(["SET LOCAL statement_timeout = '500ms'", "SELECT 1"]);
    expect(stats).toEqual({ reads: 2, refused: 2 });
    const d = denyPool(stats);
    await expect(d.query("SELECT 1")).rejects.toThrow(/refused/);
    await expect(d.connect()).rejects.toThrow(/refused/);
    expect(stats.refused).toBe(4);
  });

  it("the COLD config is read-only server-side and absent without credentials", () => {
    expect(readOnlyPgConfig({})).toBeNull();
    const cfg = readOnlyPgConfig({ CLAUDE_MEMORY_PG_USER: "u", CLAUDE_MEMORY_PG_DB: "d", CLAUDE_MEMORY_PG_PASSWORD: "p" });
    expect(cfg?.options).toBe("-c default_transaction_read_only=on");
    expect(cfg?.port).toBe(5432); // default is Postgres' standard port; set CLAUDE_MEMORY_PG_PORT to override
  });
});

// ── D1 structure ────────────────────────────────────────────────────────────
describe("D1 structure (QA-22: one build, three runs, counterbalanced)", () => {
  it("orders are A-B-C, B-C-A, C-A-B: each variant once in each position", () => {
    expect(D1_ORDERS).toEqual([["A", "B", "C"], ["B", "C", "A"], ["C", "A", "B"]]);
    for (let pos = 0; pos < 3; pos++) expect(new Set(D1_ORDERS.map((o) => o[pos])).size).toBe(3);
    expect(D1_SCORING).toEqual({
      A: { polarityBoost: true, polarityOverfetch: true },
      B: { polarityBoost: false, polarityOverfetch: true },
      C: { polarityBoost: false, polarityOverfetch: false },
    });
    expect(DEFAULT_D1_QUERIES).toHaveLength(30);
    expect(new Set(DEFAULT_D1_QUERIES).size).toBe(30);
  });

  it("recorders cover every RecallDeps.writes member", () => {
    const { writes, counts } = makeRecorders();
    expect(Object.keys(writes).sort()).toEqual([...RECALL_WRITE_MEMBERS].sort());
    expect(Object.keys(counts).sort()).toEqual([...RECALL_WRITE_MEMBERS].sort());
  });

  it("runD1 makes 270 recalls with recorder writes and the variant's scoring on every call", async () => {
    const seen: Array<{ query: string; scoring: unknown; writeKeys: string[] }> = [];
    const recall: RecallFn = async (args, deps) => {
      seen.push({ query: args.query, scoring: deps?.scoring, writeKeys: Object.keys(deps?.writes ?? {}).sort() });
      await deps!.writes!.updatePayload!("c", ["x"], {});
      return { content: [{ type: "text", text: JSON.stringify({ memories: [{ id: "1", tier: "long_term", payload: { access_count: 1 } }] }) }] };
    };
    const r = await runD1({ recall, queries: DEFAULT_D1_QUERIES, limit: 5, project: "p" });
    expect(seen).toHaveLength(270);
    expect(seen.every((s) => s.writeKeys.join() === [...RECALL_WRITE_MEMBERS].sort().join())).toBe(true);
    // rep 1, query 1 runs A, B, C; rep 2 starts with B; rep 3 with C.
    expect(seen.slice(0, 3).map((s) => s.scoring)).toEqual([D1_SCORING.A, D1_SCORING.B, D1_SCORING.C]);
    expect(seen[90].scoring).toEqual(D1_SCORING.B);
    expect(seen[180].scoring).toEqual(D1_SCORING.C);
    expect(r.recorderCounts.updatePayload).toBe(270);
    expect(r.latency.A.n).toBe(90);
    expect(r.diff).toEqual({ AC: 0, AB: 0, BC: 0 });
    expect(r.payloadDrift).toBe(0);
  });

  it("diff shares and instability are computed per query on top-5 id SETS", () => {
    const o = (variant: "A" | "B" | "C", query: number, ids: string[], rep = 0): D1Observation => ({ variant, rep, query, ms: 1, ok: true, ids });
    const obs = [o("A", 0, ["1", "2"]), o("C", 0, ["2", "1"]), o("A", 1, ["1", "3"]), o("C", 1, ["1", "4"]), o("A", 1, ["1", "5"], 1)];
    expect(diffShare(obs, "A", "C")).toBe(0.5);       // order alone is not a change
    expect(instabilityCount(obs, "A")).toBe(1);
    expect(diffShare([], "A", "C")).toBeNull();
  });
});

// ── D1 against this build's handleMemoryRecall, under the guard ─────────────
type Payload = Record<string, unknown>;
const FIXED_ISO = "2026-10-01T00:00:00.000Z";
const uid = (n: number) => `00000000-0000-0000-0000-${String(n).padStart(12, "0")}`;
const pl = (content: string, extra: Payload = {}): Payload => ({
  content, project: "global", created_at: FIXED_ISO, last_accessed_at: FIXED_ISO, decay_halflife_days: 30, access_count: 4,
  provenance_status: "user_confirmed", // AMG P1 item 9: only operator trust earns recall promotion
  ...extra,
});

interface NetCall { method: string; path: string; url: string; body: any }

/** The stub network beneath the guard: Qdrant search honours `limit`; everything that reaches it is recorded. */
function stubNetwork(longHits: Array<{ id: string; score: number; payload: Payload }>, generate: (body: any) => string = () => "internal") {
  const calls: NetCall[] = [];
  const network = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const u = new URL(url);
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ method: (init?.method ?? "GET").toUpperCase(), path: u.pathname, url, body });
    if (u.pathname === "/api/embeddings") return json({ embedding: new Array(768).fill(0.01) });
    if (u.pathname === "/api/generate") return json({ response: generate(body), load_duration: 1_000_000 });
    const s = u.pathname.match(/^\/collections\/([^/]+)\/points\/search$/);
    if (s) return json({ result: s[1] === "claude_memories" ? longHits.slice(0, body.limit) : [] });
    if (/\/points\/scroll$/.test(u.pathname)) return json({ result: { points: [], next_page_offset: null } });
    return json({ result: { status: "acknowledged" } });
  }) as typeof fetch;
  return { network, calls };
}

async function loadIndexUnderGuard(policy: "recall" | "store", net: typeof fetch) {
  for (const k of ["CLAUDE_MEMORY_PG_USER", "CLAUDE_MEMORY_PG_DB", "CLAUDE_MEMORY_PG_PASSWORD", "STAGE_8_DUAL_WRITE", "STAGE_11_DUAL_WRITE", "STAGE_13_DUAL_WRITE"]) delete process.env[k];
  process.env.QDRANT_URL = BASES.qdrant;
  process.env.OLLAMA_URL = BASES.ollama;
  process.env.RERANK_URL = BASES.rerank;
  process.env.RERANK_ENABLED = "false";
  const guard = createFetchGuard({ network: net, bases: BASES, policy });
  globalThis.fetch = guard.fetch;                 // installed BEFORE src/index.ts loads, as main() does
  vi.resetModules();
  const index = await import("../src/index.js");
  const trace = await import("../src/recall-trace.js");
  const mirror = await import("../src/postgres-mirror.js");
  const pg = { reads: 0, refused: 0 };
  trace.setPoolForTests(denyPool(pg));
  mirror.setPoolForTests(denyPool(pg));
  return { index, guard, pg, trace, mirror };
}

describe("D1 on this build: zero writes reach the network; A, B and C rank as specified", () => {
  // Five preferences at 0.80..0.76 and an eligible (legacy) constraint at rank 6 (0.75).
  const hits = [
    ...[0.80, 0.79, 0.78, 0.77, 0.76].map((s, i) => ({ id: uid(i + 1), score: s, payload: pl(`plain preference ${i}`, { polarity: "preference" }) })),
    { id: uid(6), score: 0.75, payload: pl("plain constraint six", { polarity: "constraint" }) },
  ];

  afterEach(async () => {
    const trace = await import("../src/recall-trace.js");
    const mirror = await import("../src/postgres-mirror.js");
    trace.setPoolForTests(null);
    mirror.setPoolForTests(null);
  });

  it("runs 270 recalls with no write request at the network, 0 escapes, and recorder counts", async () => {
    const { network, calls } = stubNetwork(hits);
    const { index, guard, pg } = await loadIndexUnderGuard("recall", network);
    const queries = Array.from({ length: 30 }, (_, i) => `plain lookup number ${i}`);
    const r = await runD1({ recall: (a, d) => index.handleMemoryRecall(a, d) as any, queries, limit: 5, project: "claude-memory-mcp" });
    await new Promise((res) => setTimeout(res, 25));        // let the fire-and-forget tail run

    expect(r.errors).toEqual({ A: 0, B: 0, C: 0 });
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.filter((c) => isWriteShaped(BASES, c))).toEqual([]);
    expect(calls.every((c) => c.path === "/api/embeddings" || /\/points\/(search|scroll)$/.test(c.path))).toBe(true);
    expect(guard.stats.escapes).toBe(0);
    expect(guard.stats.stubbed).toEqual({});
    expect(pg.refused).toBe(0);                             // trace and mirror pools never asked

    // Every recall's would-be writes went to the recorders (5 results each, access_count 4 -> 5).
    expect(r.recorderCounts.updatePayload).toBe(270 * 5);
    expect(r.recorderCounts.recordCoactivation).toBe(270);
    expect(r.recorderCounts.writeTrace).toBe(270);
    expect(r.recorderCounts.logAudit).toBe(270);
    // Auto-promote needs getPoint (a retrieve); the spec allowlist blocks it, so the hot copy is never attempted.
    expect(r.recorderCounts.upsertHot).toBe(0);
    expect(Object.keys(guard.stats.blocked).some((k) => k.startsWith("POST qdrant/collections/claude_memories/points"))).toBe(true);

    // A: the constraint at vector rank 6 enters via the 2x over-fetch and wins with 1.5x.
    // B: fetched but not boosted -> stays out. C: never fetched (limit 5).
    expect(r.diff.AC).toBe(1);
    expect(r.diff.AB).toBe(1);
    expect(r.diff.BC).toBe(0);
    expect(r.instability).toEqual({ A: 0, B: 0, C: 0 });
    expect(r.payloadDrift).toBe(0);
    const searchLimits = calls.filter((c) => c.path === "/collections/claude_memories/points/search").map((c) => c.body.limit);
    expect(new Set(searchLimits)).toEqual(new Set([10, 5]));
  });

  it("negative control: the same recall without recorder writes is blocked at the guard, not written", async () => {
    const { network, calls } = stubNetwork(hits);
    const { index, guard } = await loadIndexUnderGuard("recall", network);
    const res: any = await index.handleMemoryRecall({ query: "plain lookup", limit: 5, include_short_term: true,
      include_all_projects: false, verify_top: false } as any);
    expect(res.isError).toBeFalsy();
    await new Promise((r) => setTimeout(r, 25));
    expect(Object.keys(guard.stats.blocked).some((k) => k.includes("/points/payload"))).toBe(true);   // the access write
    expect(calls.filter((c) => isWriteShaped(BASES, c))).toEqual([]);
    expect(guard.stats.escapes).toBe(0);
  });
});

// ── store latency ───────────────────────────────────────────────────────────
describe("store-warm, store-e2e, burst and contention", () => {
  it("store-warm sends the OD-32 body (num_ctx 8192, keep_alive 24h) and counts reloads", async () => {
    const bodies: any[] = [];
    let n = 0;
    const net = (async (_u: RequestInfo | URL, i?: RequestInit) => {
      bodies.push(JSON.parse(String(i?.body)));
      n++;
      return json({ response: "constraint", load_duration: n === 1 ? 2_750_000_000 : 1_000_000 });
    }) as typeof fetch;
    const w = await runStoreWarm({ n: 4, classify: classifyPolarity, keepAlive: "24h", ollamaUrl: BASES.ollama, fetchImpl: net });
    expect(w.ollama).toBe(4);
    expect(w.reloads).toBe(1);
    expect(w.share).toEqual({ n: 4, regex: 0, share: 0 });
    for (const b of bodies) {
      expect(b.options.num_ctx).toBe(8192);
      expect(b.keep_alive).toBe("24h");
      expect(b.model).toBe("gemma4:26b-32k");
    }
  });

  it("ABBA order gives n per mode", () => {
    expect(abbaModes(2)).toEqual(["ollama", "regex", "regex", "ollama"]);
    const m = abbaModes(20);
    expect(m.filter((x) => x === "ollama")).toHaveLength(20);
    expect(m.filter((x) => x === "regex")).toHaveLength(20);
  });

  it("store-e2e on this build: upserts are stubbed by the guard; regex mode makes no polarity call", async () => {
    // Since OD-33 the sensitivity classifier also sends num_ctx 8192, so tell the two
    // gemma calls apart by prompt: classifyMemory's prompt has a fixed opening line.
    const isPolarityCall = (b: any) =>
      typeof b?.prompt === "string" && !b.prompt.startsWith("Classify this memory's sensitivity level");
    const { network, calls } = stubNetwork([], (b) => (isPolarityCall(b) ? "constraint" : "internal"));
    const { index, guard } = await loadIndexUnderGuard("store", network);
    const store: StoreFn = (a, d) => index.handleMemoryStore(a, d) as any;
    const e = await runStoreE2E({ nPerMode: 2, store, project: "claude-memory-mcp", classify: classifyPolarity, keepAlive: "24h" });
    await new Promise((r) => setTimeout(r, 25));
    expect(e.failures).toBe(0);
    expect(e.ollama.n).toBe(2);
    expect(e.regex.n).toBe(2);
    expect(calls.filter((c) => isWriteShaped(BASES, c))).toEqual([]);
    expect(calls.some((c) => c.method === "PUT")).toBe(false);
    expect(guard.stats.stubbed["qdrant:upsert"]).toBeGreaterThanOrEqual(4 * 3);   // memory + store audit + classify audit
    expect(guard.stats.escapes).toBe(0);
    const polarityCalls = calls.filter((c) => c.path === "/api/generate" && isPolarityCall(c.body));
    expect(polarityCalls).toHaveLength(2);                                         // ollama mode only
    expect(polarityCalls.every((c) => c.body.keep_alive === "24h")).toBe(true);
  });

  it("burst: 5 idle gate calls, a gate call after every 10th polarity call, B4 inputs", async () => {
    const order: string[] = [];
    const gate = (async () => { order.push("gate"); return { ms: 100, loadMs: 0.5, ok: true } as GateCall; }) as any;
    const classify = async (_c: string, d: any): Promise<PolarityResult> => {
      order.push("pol");
      expect(d.bypassCap).toBe(true);
      expect(d.timeoutMs).toBe(10_000);
      return { polarity: "preference", polarity_source: "ollama", latency_ms: 5 };
    };
    const b = await runBurst({ n: 20, gateChars: 100, fetchImpl: realFetch, ollamaUrl: BASES.ollama, keepAlive: "24h", classify, gate });
    expect(order.slice(0, 5)).toEqual(Array(5).fill("gate"));
    expect(order.slice(5)).toEqual([...Array(10).fill("pol"), "gate", ...Array(10).fill("pol"), "gate"]);
    expect(b.gates).toHaveLength(2);
    expect(b.idle.p95).toBe(100);
    expect(b.over30s).toBe(0);
  });

  it("the gate-shaped body is P23's: num_ctx 8192, keep_alive 24h, the pinned model", () => {
    const b = gateShapedBody(500) as any;
    expect(b.options.num_ctx).toBe(8192);
    expect(b.keep_alive).toBe("24h");
    expect(b.model).toBe("gemma4:26b-32k");
    expect(b.prompt.length).toBeGreaterThanOrEqual(500);
  });

  it("contention: stores while the gate call is in flight, then a store after a forced timeout", async () => {
    let gateDone = false;
    const gate = (async () => { await new Promise((r) => setTimeout(r, 20)); gateDone = true; return { ms: 20, loadMs: null, ok: true }; }) as any;
    const during: boolean[] = [];
    const store: StoreFn = async (_a, d) => {
      during.push(gateDone);
      await d!.classifyPolarity!("x", {});
      return { content: [{ type: "text", text: "{}" }] };
    };
    const timeouts: number[] = [];
    const classify = async (_c: string, d: any): Promise<PolarityResult> => {
      if (d.timeoutMs) timeouts.push(d.timeoutMs);
      return d.timeoutMs === 50
        ? { polarity: "preference", polarity_source: "regex", fallback_reason: "timeout", latency_ms: 50 }
        : { polarity: "constraint", polarity_source: "ollama", latency_ms: 1 };
    };
    const c = await runContention({ stores: 3, store, project: "p", gateChars: 100, fetchImpl: realFetch, ollamaUrl: BASES.ollama,
      keepAlive: "24h", classify, gate, stats: () => ({ breaker_opens: 0, breaker_state: "closed" }) });
    expect(during).toEqual([false, false, false, true]);
    expect(c.forced.fallback_reason).toBe("timeout");
    expect(timeouts).toEqual([50]);
    expect(c.afterTimeout.ok).toBe(true);
  });
});

// ── CLI and static rules ────────────────────────────────────────────────────
describe("CLI", () => {
  it("defaults and caps", () => {
    const o = parseArgs(["--store-warm"]);
    expect(o).toMatchObject({ storeWarm: true, warmN: 50, e2eN: 20, burstN: 100, contentionStores: 5, project: "claude-memory-mcp", limit: 5, rerank: "env" });
    expect(parseArgs(["--recall", "--rerank", "off", "--allow-retrieve"])).toMatchObject({ recall: true, rerank: "off", allowRetrieve: true });
    expect(() => parseArgs([])).toThrow(/choose at least one/);
    expect(() => parseArgs(["--store-warm", "--warm-n", "201"])).toThrow(/\[1, 200\]/);
    expect(() => parseArgs(["--store-warm", "--warm-n"])).toThrow(/needs a value/);
    expect(() => parseArgs(["--recall", "--project", "a b"])).toThrow(/--project/);
    expect(() => parseArgs(["--bogus"])).toThrow(/unknown flag/);
  });

  it("a usage error returns 2 before anything is imported or dialed", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await main([])).toBe(2);
    expect(spy.mock.calls.flat().join(" ")).toMatch(/choose at least one/);
  });

  it("a queries file must hold exactly 30 queries", () => {
    const thirty = Array.from({ length: 30 }, (_, i) => `q${i}`);
    expect(loadQueries(JSON.stringify(thirty))).toEqual(thirty);
    expect(loadQueries(thirty.join("\n") + "\n# comment\n")).toEqual(thirty);
    expect(() => loadQueries(JSON.stringify(thirty.slice(1)))).toThrow(/30/);
  });
});

describe("static rules (BT-3, BT-4, QA-19, finding 8)", () => {
  it("no llama3.2 measurement, no test-only global, no unload, no runtime import of src/index.ts", () => {
    expect(PROBE_SRC).not.toMatch(/llama3\.2/);
    expect(PROBE_SRC).not.toMatch(/_setPolarityBoostDisabledForTests/);
    expect(PROBE_SRC).not.toMatch(/keep_alive["']?\s*:\s*["']?0\b/);
    expect(PROBE_SRC).not.toMatch(/^import\s+(?!type\b)[^;]*from\s+["']\.\.\/src\/index\.js["']/m);
    expect(PROBE_SRC).toMatch(/await import\("\.\.\/src\/index\.js"\)/);
  });
});
