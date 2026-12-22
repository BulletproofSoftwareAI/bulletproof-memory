// A pinned memory persists until it is unpinned. Memories are routinely copied
// under the SAME id into other tier collections (recall auto-promote to HOT, the
// published active-pruning cold copy, the published hippocampal warm/cold copy),
// and pin_memory used to pin only the first copy it found (scan order hot, warm,
// cold, long_term, short_term). The claude_memories original stayed unpinned and
// memory_organize prune deleted it (re-verify round 4, F1 A/B).
//
// The fix is pin propagation plus copy-time inheritance: pin_memory sets (or
// clears) the flag on every copy in every tier collection, and every copy path
// spreads the source payload, so a copy made after the pin carries it. Each
// automatic delete path already refuses a point whose own payload is pinned, so
// with the flag on every copy no automatic path deletes a pinned memory.
// memory_forget is the one explicit path that deletes a pinned memory.
//
// Hermetic: the registered tools run through an SDK client over an in-memory
// transport; Qdrant is a stateful global fetch stub on a dead loopback port; the
// published workflow Code nodes run in node:vm. Every CLAUDE_MEMORY_PG_* variable
// is cleared.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import vm from "node:vm";
import type { FrontierDeps } from "../src/frontier-capabilities.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const WORKFLOWS = join(__dirname, "..", "..", "..", "workflows");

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
const TIER_COLLECTIONS = ["memories_hot", "memories_warm", "memories_cold", "claude_memories", "short_term_memory"];

type Json = Record<string, any>;
let store: Record<string, Map<string, Json>>;
let missing: Set<string>;
let failing: Set<string>;
const realFetch = globalThis.fetch;
const savedEnv: Record<string, string | undefined> = {};
const col = (c: string): Map<string, Json> => (store[c] ??= new Map());

class QdrantStubError extends Error {
  constructor(readonly status: number, body: string) { super(body); }
}

/** The Qdrant REST subset the server and the workflows use, over `store`. */
function qdrant(method: string, url: string, body: any): Json {
  const path = url.replace(/^https?:\/\/[^/]+/, "").split("?")[0];
  const m = path.match(/^\/collections\/([^/]+)\/points(?:\/(scroll|delete|payload))?$/);
  if (!m) return { result: [] };
  const c = decodeURIComponent(m[1]);
  const op = m[2] ?? "";
  if (missing.has(c)) throw new QdrantStubError(404, `{"status":{"error":"Not found: Collection \`${c}\` doesn't exist!"}}`);
  if (failing.has(c)) throw new QdrantStubError(500, `{"status":{"error":"Service internal error"}}`);
  if (op === "scroll") return { result: { points: [...col(c)].map(([id, payload]) => ({ id, payload })) } };
  if (op === "delete") {
    // A move deletes its source by id and rollback state (rollback-move.ts); none is set here.
    for (const id of body.points ?? body.filter.must[0].has_id) col(c).delete(id);
    return { result: { status: "completed" } };
  }
  if (op === "payload") {
    for (const id of body.points) { const p = col(c).get(id); if (p) col(c).set(id, { ...p, ...body.payload }); }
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
  const client = new Client({ name: "pin-every-copy-test", version: "0.0.0" });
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

/** The PUBLISHED (activeVersion) Code node, which workflows/prepare-import.mjs imports. */
function publishedCode(file: string, name: string): string {
  const wf = JSON.parse(readFileSync(join(WORKFLOWS, file), "utf8"));
  const n = wf.activeVersion.nodes.find((x: Json) => x.name === name);
  expect(n, `${file} :: ${name}`).toBeTruthy();
  return n.parameters.jsCode;
}

/** Run an n8n Code node in node:vm with $input/$json/$('<node>') and helpers.httpRequest on the stub. */
async function runNode(code: string, input: Json, refs: Record<string, Json> = {}): Promise<any> {
  const $input = { first: () => ({ json: input }), all: () => [{ json: input }] };
  const $ = (n: string) => {
    if (!(n in refs)) throw new Error(`no output for node ${n}`);
    return { first: () => ({ json: refs[n] }), all: () => [{ json: refs[n] }] };
  };
  const helpers = {
    httpRequest: async (req: Json) =>
      qdrant(req.method, req.url, typeof req.body === "string" ? JSON.parse(req.body) : req.body),
  };
  const ctx = vm.createContext({ $input, $, $json: input, $env: {}, helpers, console });
  return vm.runInContext(`(async () => {\n${code}\n})()`, ctx);
}

const scrollOf = (c: string) => ({ result: { points: [...col(c)].map(([id, payload]) => ({ id, payload: structuredClone(payload) })) } });
const pinnedIn = () => TIER_COLLECTIONS.filter((c) => col(c).get(X)?.pinned === true);

beforeEach(() => {
  for (const k of ENV_KEYS) { savedEnv[k] = process.env[k]; delete process.env[k]; }
  process.env.QDRANT_URL = QDRANT_URL;
  process.env.OLLAMA_URL = OLLAMA_URL;
  store = {};
  missing = new Set();
  failing = new Set();
  col("claude_memories").set(X, { content: "the user pinned this", created_at: OLD, recall_count: 0, access_count: 0 });
  installFetchStub();
});
afterEach(() => {
  globalThis.fetch = realFetch;
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

describe("pin_memory pins every copy of the id", () => {
  it("A: after the published active-pruning cold copy, pin without tier pins both copies and organize prune keeps the original", async () => {
    const PRUNE = "memory-active-pruning-weekly-sun-5am.json";
    const cands = await runNode(publishedCode(PRUNE, "Find Prune Candidates"), scrollOf("claude_memories"));
    expect(cands.map((c: Json) => c.json.point_id)).toEqual([X]);
    const built = await runNode(publishedCode(PRUNE, "Build Cold Point"), { embedding: [0.1] }, { "Loop Candidates": cands[0].json });
    expect(built.json.point.id).toBe(X);
    qdrant("PUT", `${QDRANT_URL}/collections/memories_cold/points`, { points: [built.json.point] }); // Store to Cold

    const pin = await callTool("pin_memory", { memory_id: X, pinned: true });
    expect(pin.isError).toBeFalsy();
    expect(pin.json.success).toBe(true);
    expect(pinnedIn()).toEqual(["memories_cold", "claude_memories"]);

    const prune = await callTool("memory_organize", { operation: "prune", criteria: { older_than_days: 30 }, dry_run: false });
    expect(prune.json.deleted).toBe(0);
    expect(col("claude_memories").has(X)).toBe(true);
  });

  it("B: after the published hippocampal warm copy, pin without tier pins both copies and organize prune keeps the original", async () => {
    const HIPPO = "memory-hippocampal-consolidation-daily-3am.json";
    col("claude_memories").set(X, { content: "the user pinned this", created_at: OLD, access_count: 3 });
    const cands = await runNode(publishedCode(HIPPO, "Classify Memories"), scrollOf("claude_memories"), { "Extract Episodes": { episode_count: 0 } });
    expect(cands[0].json.action).toBe("warm");
    const built = await runNode(publishedCode(HIPPO, "Build Point"), { embedding: [0.1] }, { "Loop Candidates": cands[0].json });
    qdrant("PUT", built.json.destination_url, { points: [built.json.point] }); // Store Point
    qdrant("POST", `${QDRANT_URL}/collections/claude_memories/points/payload`, { points: [X], payload: { tier: "warm" } }); // Mark Source Tiered

    const pin = await callTool("pin_memory", { memory_id: X, pinned: true });
    expect(pin.json.success).toBe(true);
    expect(pinnedIn()).toEqual(["memories_warm", "claude_memories"]);

    const prune = await callTool("memory_organize", { operation: "prune", criteria: { older_than_days: 30 }, dry_run: false });
    expect(prune.json.deleted).toBe(0);
    expect(col("claude_memories").has(X)).toBe(true);
  });

  it("C: with a tier hint the pin still goes on every copy", async () => {
    col("memories_hot").set(X, { ...col("claude_memories").get(X)!, tier: "hot" });
    col("memories_cold").set(X, { ...col("claude_memories").get(X)!, tier: "cold" });
    const pin = await callTool("pin_memory", { memory_id: X, pinned: true, tier: "long_term" });
    expect(pin.json.success).toBe(true);
    expect(pinnedIn()).toEqual(["memories_hot", "memories_cold", "claude_memories"]);
    await callTool("memory_organize", { operation: "prune", criteria: { older_than_days: 30 }, dry_run: false });
    expect(col("claude_memories").has(X)).toBe(true);
  });

  it("unpin clears the flag on every copy", async () => {
    for (const c of ["memories_hot", "memories_warm", "claude_memories"]) {
      col(c).set(X, { content: "x", created_at: OLD, pinned: true, pinned_at: OLD });
    }
    const r = await callTool("pin_memory", { memory_id: X, pinned: false });
    expect(r.json.success).toBe(true);
    expect(pinnedIn()).toEqual([]);
    for (const c of ["memories_hot", "memories_warm", "claude_memories"]) {
      expect(col(c).get(X)).toMatchObject({ pinned: false, pinned_at: null, content: "x" });
    }
  });

  it("a tier hint naming a tier that does not hold the id is not found, and nothing is written", async () => {
    const r = await callTool("pin_memory", { memory_id: X, pinned: true, tier: "warm" });
    expect(r.isError).toBe(true);
    expect(pinnedIn()).toEqual([]);
  });

  it("a tier collection that does not exist is skipped; one that fails is an error and nothing is pinned", async () => {
    missing.add("memories_hot");
    const ok = await callTool("pin_memory", { memory_id: X, pinned: true });
    expect(ok.json.success).toBe(true);
    expect(pinnedIn()).toEqual(["claude_memories"]);

    col("claude_memories").set(X, { content: "x", created_at: OLD });
    col("memories_cold").set(X, { content: "x", created_at: OLD });
    failing.add("memories_warm");
    const bad = await callTool("pin_memory", { memory_id: X, pinned: true });
    expect(bad.isError).toBe(true);
    expect(bad.text).not.toContain("\"success\": true");
    expect(pinnedIn()).toEqual([]);
  });

  it("D: memory_forget is the explicit path that deletes a pinned memory, from every copy", async () => {
    col("claude_memories").set(X, { content: "pinned", created_at: OLD, pinned: true });
    col("memories_cold").set(X, { content: "pinned", created_at: OLD, pinned: true });
    const r = await callTool("memory_forget", { mode: "delete", memory_ids: [X], confirm: true });
    expect(r.json.deleted_from[X].sort()).toEqual(["cold", "long_term"]);
    expect(col("claude_memories").has(X)).toBe(false);
    expect(col("memories_cold").has(X)).toBe(false);
  });
});

describe("copies inherit pinned from their source", () => {
  it("the published copy nodes carry pinned and pinned_at into the copy", async () => {
    const src = { content: "c", created_at: OLD, access_count: 3, pinned: true, pinned_at: OLD };
    const cold = await runNode(publishedCode("memory-active-pruning-weekly-sun-5am.json", "Build Cold Point"),
      { embedding: [0.1] }, { "Loop Candidates": { point_id: X, content: "c", payload: src } });
    expect(cold.json.point.payload).toMatchObject({ pinned: true, pinned_at: OLD });
    for (const action of ["warm", "cold"]) {
      const p = await runNode(publishedCode("memory-hippocampal-consolidation-daily-3am.json", "Build Point"),
        { embedding: [0.1] }, { "Loop Candidates": { point_id: X, content: "c", payload: src, action } });
      expect(p.json.point.payload).toMatchObject({ pinned: true, pinned_at: OLD });
    }
    for (const node of ["Mark as Hot (Warm Source)", "Mark as Hot (Cold Source)"]) {
      const h = await runNode(publishedCode("memory-hot-rehydration-weekly-sun-2am.json", node),
        { result: [{ id: X, vector: [0.1], payload: src }] });
      expect(h[0].json.upsertBody.points[0].payload).toMatchObject({ pinned: true, pinned_at: OLD });
    }
  });
});

describe("memory_promote moves the pin with the memory", () => {
  it("the promoted long-term copy keeps pinned and pinned_at; the short-term source is deleted", async () => {
    store = {};
    col("short_term_memory").set(X, {
      content: "promote me", created_at: OLD, pinned: true, pinned_at: OLD,
      polarity: "preference", polarity_source: "regex",
    });
    const r = await callTool("memory_promote", { memory_id: X, from_tier: "short_term", to_tier: "long_term", type: "fact" });
    expect(r.isError).toBeFalsy();
    expect(r.json.success).toBe(true);
    expect(col("short_term_memory").has(X)).toBe(false);
    const promoted = col("claude_memories").get(r.json.new_id);
    expect(promoted).toMatchObject({ content: "promote me", pinned: true, pinned_at: OLD, tier: "long_term" });
  });
});

describe("hippocampal_consolidation (tool) warm -> long-term write-back", () => {
  it("never clears a pin on the long-term copy", async () => {
    const { HippocampalConsolidation } = await import("../src/frontier-capabilities.js");
    const old = new Date(Date.now() - 10 * 86_400_000).toISOString();
    const Y = "11111111-2222-4333-8444-666666666666";
    // X: the long-term copy is pinned, the warm snapshot predates the pin.
    col("claude_memories").set(X, { content: "w", created_at: old, pinned: true, pinned_at: OLD });
    col("memories_warm").set(X, { content: "w", created_at: old, last_consolidated: old });
    // Y: unpinned everywhere; its write-back stays as before.
    col("memories_warm").set(Y, { content: "y", created_at: old, last_consolidated: old });
    const deps = {
      generateEmbedding: async () => [0.1, 0.2],
      storePoint: async (c: string, id: string, _v: number[], payload: Json) => {
        qdrant("PUT", `${QDRANT_URL}/collections/${c}/points`, { points: [{ id, payload }] });
      },
      scrollPoints: async (c: string) => scrollOf(c).result.points,
      searchPoints: async () => [],
      deletePoints: async (c: string, ids: string[]) => { qdrant("POST", `${QDRANT_URL}/collections/${c}/points/delete`, { points: ids }); },
      updatePayload: async () => {},
      logAudit: async () => null,
      qdrantRequest: async () => ({}),
      generateUUID: () => "00000000-0000-4000-8000-000000000001",
      getPoint: async (c: string, id: string) => (qdrant("POST", `${QDRANT_URL}/collections/${c}/points`, { ids: [id] }).result[0] ?? null),
      ollamaGenerate: async () => null,
      computeTemporalScore: () => 1,
    } as unknown as FrontierDeps;
    await new HippocampalConsolidation(deps).runConsolidationCycle();
    expect(col("claude_memories").get(X)).toMatchObject({ pinned: true, pinned_at: OLD, tier: "long_term" });
    expect(col("claude_memories").get(Y)).toMatchObject({ tier: "long_term" });
    expect(col("claude_memories").get(Y)?.pinned).toBeUndefined();
  });
});
