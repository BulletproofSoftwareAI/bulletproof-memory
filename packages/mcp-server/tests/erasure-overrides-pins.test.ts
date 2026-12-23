// Erasure overrides pins. An explicit erasure (memory_forget delete,
// data_sovereignty cascading_delete) must remove every copy of a memory, pinned
// or not: the same id in every memory collection memory_forget covers, plus
// every copy made under a new id that records the memory as its `original_id`
// (hippocampal tier_transfer, memory_prune), and copies of those copies.
//
// Before 1.1.8, cascading_delete deleted the id from `claude_memories` only and
// reported gdpr_compliant: true while pinned hot/warm/cold copies stayed
// readable, and memory_forget left `original_id` copies behind.
//
// Hermetic: memory_forget runs as the registered tool over an in-memory MCP
// transport with a stateful Qdrant fetch stub; DataSovereignty and
// HippocampalConsolidation are instantiated directly on deps backed by the same
// in-memory store (the server builds them only in main()).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const QDRANT_URL = "http://127.0.0.1:59969"; // never dialed: the stub intercepts
const OLLAMA_URL = "http://127.0.0.1:59967";
const ENV_KEYS = [
  "QDRANT_URL", "OLLAMA_URL",
  "CLAUDE_MEMORY_PG_USER", "CLAUDE_MEMORY_PG_DB", "CLAUDE_MEMORY_PG_PASSWORD",
  "CLAUDE_MEMORY_PG_HOST", "CLAUDE_MEMORY_PG_PORT",
  "STAGE_8_DUAL_WRITE", "STAGE_11_DUAL_WRITE", "STAGE_13_DUAL_WRITE",
] as const;

const OLD = new Date(Date.now() - 400 * 86_400_000).toISOString();
const X = "11111111-2222-4333-8444-555555555555";
const D = "11111111-2222-4333-8444-dddddddddddd";
const KEEP = "11111111-2222-4333-8444-999999999999";
const MEMORY_COLLECTIONS = [
  "claude_memories", "short_term_memory", "working_memory", "memories_hot", "memories_warm",
  "memories_cold", "learnings", "procedures", "trajectories", "episodes", "heuristics",
];

type Json = Record<string, any>;
let store: Record<string, Map<string, Json>>;
let missing: Set<string>;
let failing: Set<string>;
let uuidSeq = 0;
const realFetch = globalThis.fetch;
const savedEnv: Record<string, string | undefined> = {};
const col = (c: string): Map<string, Json> => (store[c] ??= new Map());

class QdrantStubError extends Error {
  constructor(readonly status: number, body: string) { super(body); }
}

/** Qdrant has_id / match.value / is_empty with must, should and must_not (a condition may be a nested filter). */
function matches(id: string, p: Json, filter: Json | undefined): boolean {
  if (!filter) return true;
  const holds = (cond: Json): boolean => {
    if ("must" in cond || "should" in cond || "must_not" in cond) return matches(id, p, cond);
    if ("has_id" in cond) return cond.has_id.includes(id);
    if ("is_empty" in cond) { const v = p?.[cond.is_empty.key]; return v === undefined || v === null || (Array.isArray(v) && v.length === 0); }
    // As Qdrant: a match on an array field holds when any element matches.
    const field = (pred: (v: unknown) => boolean) => (Array.isArray(p?.[cond.key]) ? p[cond.key].some(pred) : pred(p?.[cond.key]));
    if (typeof cond.key === "string" && cond.match && "value" in cond.match) return field((v) => v === cond.match.value);
    if (typeof cond.key === "string" && cond.match && Array.isArray(cond.match.any)) return field((v) => cond.match.any.includes(v));
    throw new Error(`unsupported condition ${JSON.stringify(cond)}`);
  };
  return (filter.must ?? []).every(holds)
    && (!(filter.should ?? []).length || filter.should.some(holds))
    && !(filter.must_not ?? []).some(holds);
}

/** The Qdrant REST subset the server uses, over `store`. */
function qdrant(method: string, url: string, body: any): Json {
  const path = url.replace(/^https?:\/\/[^/]+/, "").split("?")[0];
  if (path.endsWith("/points/vectors")) return { result: { status: "completed" } }; // vectors are not kept here
  const m = path.match(/^\/collections\/([^/]+)\/points(?:\/(scroll|delete|payload))?$/);
  if (!m) return { result: [] };
  const c = decodeURIComponent(m[1]);
  const op = m[2] ?? "";
  if (missing.has(c)) throw new QdrantStubError(404, `{"status":{"error":"Not found: Collection \`${c}\` doesn't exist!"}}`);
  if (failing.has(c)) throw new QdrantStubError(500, `{"status":{"error":"Service internal error"}}`);
  if (op === "scroll") {
    // In id order; the offset is inclusive, as Qdrant's.
    const pts = [...col(c)].filter(([id, p]) => matches(id, p, body?.filter)).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .filter(([id]) => body?.offset === undefined || body?.offset === null || id >= String(body.offset));
    return { result: { points: pts.slice(0, body?.limit ?? 100).map(([id, payload]) => ({ id, payload: structuredClone(payload) })) } };
  }
  if (op === "delete") {
    const ids: string[] = Array.isArray(body.points) ? body.points
      : [...col(c)].filter(([id, p]) => matches(id, p, body.filter)).map(([id]) => id);
    for (const id of ids) col(c).delete(id);
    return { result: { status: "completed" } };
  }
  if (op === "payload") {
    // By id, or every point the filter matches; a null takes the field away, as in Qdrant.
    const ids: string[] = body.points ?? [...col(c)].filter(([id, p]) => matches(id, p, body.filter)).map(([id]) => id);
    for (const id of ids) { const p = col(c).get(id); if (p) col(c).set(id, Object.fromEntries(Object.entries({ ...p, ...body.payload }).filter(([, v]) => v !== null))); }
    return { result: { status: "completed" } };
  }
  if (method === "PUT") {
    for (const p of body.points) col(c).set(String(p.id), structuredClone(p.payload ?? {}));
    return { result: { status: "completed" } };
  }
  if (Array.isArray(body?.ids)) {
    return {
      result: body.ids.filter((id: string) => col(c).has(id)).map((id: string) => ({
        id, payload: structuredClone(col(c).get(id)), ...(body.with_vector ? { vector: [0.1, 0.2] } : {}),
      })),
    };
  }
  return { result: {} };
}

function installFetchStub(): void {
  const json = (b: unknown, status = 200) =>
    new Response(typeof b === "string" ? b : JSON.stringify(b), { status, headers: { "Content-Type": "application/json" } });
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : String(input);
    let body: any = null;
    try { body = init?.body ? JSON.parse(String(init.body)) : null; } catch { body = null; }
    if (url.startsWith(`${OLLAMA_URL}/`)) return json({ embedding: new Array(768).fill(0.01) });
    try {
      return json(qdrant(init?.method ?? "GET", url, body));
    } catch (e) {
      if (e instanceof QdrantStubError) return json(e.message, e.status);
      throw e;
    }
  }) as typeof fetch;
}

async function callTool(name: string, args: Record<string, unknown>): Promise<{ text: string; isError?: boolean; json?: any }> {
  vi.resetModules();
  const idx = await import("../src/index.js");
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await idx._connectServerForTests(serverT);
  const client = new Client({ name: "erasure-test", version: "0.0.0" });
  await client.connect(clientT);
  try {
    const res: any = await client.callTool({ name, arguments: args });
    const text = res.content?.[0]?.text ?? "";
    let parsed: any;
    try { parsed = JSON.parse(text); } catch { parsed = undefined; }
    return { text, isError: res.isError, json: parsed };
  } finally {
    await client.close();
  }
}

/** Deps for the directly instantiated engines, over the same in-memory store (errors as qdrantRequest raises them). */
function stubDeps(): any {
  const call = (method: string, path: string, body: unknown) => {
    try {
      return qdrant(method, `${QDRANT_URL}${path}`, body);
    } catch (e) {
      if (e instanceof QdrantStubError) throw new Error(`Qdrant error: ${e.status} - ${e.message}`);
      throw e;
    }
  };
  return {
    generateEmbedding: async () => [0.1, 0.2],
    storePoint: async (c: string, id: string, _v: number[], payload: Json) => { call("PUT", `/collections/${c}/points`, { points: [{ id, payload }] }); },
    scrollPoints: async (c: string, filter?: Json, limit = 100, offset?: string) => call("POST", `/collections/${c}/points/scroll`, { filter, limit, offset }).result.points,
    searchPoints: async () => [],
    deletePoints: async (c: string, ids: string[]) => { call("POST", `/collections/${c}/points/delete`, { points: ids }); },
    changePayload: async (c: string, id: string, payload: Json) => { const p = col(c).get(id); if (p) col(c).set(id, Object.fromEntries(Object.entries({ ...p, ...payload }).filter(([, v]) => v !== null)) as Json); },
    updatePayload: async () => {},
    logAudit: async () => null,
    qdrantRequest: async () => ({}),
    generateUUID: () => `00000000-0000-4000-8000-${String(++uuidSeq).padStart(12, "0")}`,
    getPoint: async (c: string, id: string, withVector = false) =>
      call("POST", `/collections/${c}/points`, { ids: [id], with_vector: withVector }).result[0] ?? null,
    ollamaGenerate: async () => null,
    computeTemporalScore: () => 1,
    gatewayRequest: async () => ({ status: 0 }),
  };
}

/** Every point that is the memory `id` or carries it as original_id, as "collection:id". */
const copiesOf = (id: string) => MEMORY_COLLECTIONS.flatMap((c) =>
  [...col(c)].filter(([pid, p]) => pid === id || p.original_id === id).map(([pid]) => `${c}:${pid}`));

const pinnedCopy = (extra: Json = {}) => ({ content: "erase me", created_at: OLD, pinned: true, pinned_at: OLD, ...extra });

beforeEach(() => {
  for (const k of ENV_KEYS) { savedEnv[k] = process.env[k]; delete process.env[k]; }
  process.env.QDRANT_URL = QDRANT_URL;
  process.env.OLLAMA_URL = OLLAMA_URL;
  store = {};
  missing = new Set();
  failing = new Set();
  uuidSeq = 0;
  // An unrelated memory that every erasure must leave alone.
  for (const c of ["claude_memories", "memories_hot"]) col(c).set(KEEP, { content: "keep me", created_at: OLD, pinned: true });
  installFetchStub();
});
afterEach(() => {
  globalThis.fetch = realFetch;
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

describe("data_sovereignty cascading erasure removes every copy, pinned or not", () => {
  it("erases the pinned id from every memory collection, not only claude_memories", async () => {
    for (const c of MEMORY_COLLECTIONS) col(c).set(X, pinnedCopy());
    const { DataSovereignty } = await import("../src/advanced-memory.js");
    const res = await new DataSovereignty(stubDeps()).cascadingDelete(X, "eu");
    expect(copiesOf(X)).toEqual([]);
    expect(res.deleted_ids).toEqual([X]);
    expect(res.gdpr_compliant).toBe(true);
    expect(res.still_present).toEqual([]);
    expect(col("claude_memories").has(KEEP) && col("memories_hot").has(KEEP)).toBe(true);
  });

  it("erases copies made under a new id (original_id = X), and copies of those copies", async () => {
    const { HippocampalConsolidation } = await import("../src/frontier-capabilities.js");
    const deps = stubDeps();
    // An (unpinned) memory moved to warm gets a new id that records original_id X ...
    col("claude_memories").set(X, { content: "erase me", created_at: OLD });
    await new HippocampalConsolidation(deps).tierTransfer(X, "long_term", "warm", "test");
    const [moved] = [...col("memories_warm")].find(([, p]) => p.original_id === X)!;
    // ... and recall auto-promote copies that new id to hot under the same new id.
    col("memories_hot").set(moved, { ...col("memories_warm").get(moved)!, pinned: true });
    col("memories_cold").set("11111111-2222-4333-8444-00000000c01d", pinnedCopy({ original_id: X }));
    const { DataSovereignty } = await import("../src/advanced-memory.js");
    const res = await new DataSovereignty(deps).cascadingDelete(X, "eu");
    expect(copiesOf(X)).toEqual([]);
    expect(col("memories_hot").has(moved)).toBe(false);
    expect(res.still_present).toEqual([]);
    expect(res.deleted_copies.map((c: Json) => c.id).sort()).toEqual([moved, moved, "11111111-2222-4333-8444-00000000c01d"].sort());
  });

  it("finds the memory when only a tier copy is left, and erases its derived descendants everywhere", async () => {
    col("memories_hot").set(X, pinnedCopy());
    col("claude_memories").set(D, pinnedCopy({ content: "derived" }));
    col("memories_warm").set(D, pinnedCopy({ content: "derived" }));
    col("memory_links").set("11111111-2222-4333-8444-00000000a11c", { source_id: D, target_id: X, edge_type: "derived_from" });
    const { DataSovereignty } = await import("../src/advanced-memory.js");
    const res = await new DataSovereignty(stubDeps()).cascadingDelete(X, "eu");
    expect(copiesOf(X)).toEqual([]);
    expect(copiesOf(D)).toEqual([]);
    expect(res.flagged_descendants).toEqual([D]);
    expect([...res.deleted_ids].sort()).toEqual([X, D].sort());
  });

  it("a collection that does not exist is skipped; one that fails makes the erasure report not compliant", async () => {
    col("claude_memories").set(X, pinnedCopy());
    col("memories_warm").set(X, pinnedCopy());
    missing.add("trajectories");
    failing.add("memories_cold");
    const { DataSovereignty } = await import("../src/advanced-memory.js");
    const res = await new DataSovereignty(stubDeps()).cascadingDelete(X, "eu");
    expect(col("claude_memories").has(X)).toBe(false);
    expect(col("memories_warm").has(X)).toBe(false);
    expect(res.gdpr_compliant).toBe(false);
    expect(res.errors.map((e: Json) => e.collection)).toContain("memories_cold");
    expect(res.errors.map((e: Json) => e.collection)).not.toContain("trajectories");
  });

  it("an id held nowhere is not found", async () => {
    const { DataSovereignty } = await import("../src/advanced-memory.js");
    await expect(new DataSovereignty(stubDeps()).cascadingDelete(X, "eu")).rejects.toThrow(/not found/);
  });
});

describe("memory_forget erases original_id copies too", () => {
  it("forget of X removes the id everywhere and every copy that records original_id X", async () => {
    col("claude_memories").set(X, pinnedCopy());
    col("memories_hot").set(X, pinnedCopy());
    const C1 = "11111111-2222-4333-8444-0000000000c1";
    const C2 = "11111111-2222-4333-8444-0000000000c2";
    col("memories_warm").set(C1, pinnedCopy({ original_id: X }));
    col("memories_hot").set(C1, pinnedCopy({ original_id: X }));
    col("memories_cold").set(C2, pinnedCopy({ original_id: X, cold_status: "soft_deleted" }));
    const r = await callTool("memory_forget", { mode: "delete", memory_ids: [X], confirm: true });
    expect(r.json?.success, r.text).toBe(true);
    expect(copiesOf(X)).toEqual([]);
    expect(col("memories_hot").has(C1)).toBe(false);
    expect(r.json.deleted_from[X].sort()).toEqual(["hot", "long_term"]);
    expect(r.json.copies_deleted[X].map((c: Json) => `${c.collection}:${c.id}`).sort())
      .toEqual([`cold:${C2}`, `hot:${C1}`, `warm:${C1}`]);
    expect(col("claude_memories").has(KEEP) && col("memories_hot").has(KEEP)).toBe(true);
  });

  it("an id held only by original_id copies is still erased (the move deleted the source)", async () => {
    const C1 = "11111111-2222-4333-8444-0000000000c1";
    col("memories_cold").set(C1, pinnedCopy({ original_id: X }));
    const r = await callTool("memory_forget", { mode: "delete", memory_ids: [X], confirm: true });
    expect(r.json?.success, r.text).toBe(true);
    expect(copiesOf(X)).toEqual([]);
    expect(r.json.deleted).toEqual([X]);
    expect(r.json.failed).toEqual([]);
  });

  it("a collection that fails is reported, and the forget is not reported as a success", async () => {
    col("claude_memories").set(X, pinnedCopy());
    failing.add("memories_warm");
    const r = await callTool("memory_forget", { mode: "delete", memory_ids: [X], confirm: true });
    expect(col("claude_memories").has(X)).toBe(false);
    expect(r.json?.success, r.text).toBe(false);
    expect(r.json.errors.map((e: Json) => e.collection)).toContain("warm");
  });
});
