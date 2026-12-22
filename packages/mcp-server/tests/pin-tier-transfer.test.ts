// memory-tier-transfer (daily 03:30) copies week-old warm points back into
// claude_memories under the same id with PUT (an upsert that replaces the whole
// payload). The warm snapshot can predate a pin, so the write-back wiped
// `pinned` from the original and memory_organize prune then deleted it
// (re-verify round 4, F1 E). Its cold-tier "Find Expired" / "Delete Expired"
// also deleted memories_cold points with no pinned test at all.
//
// Fixed in both copies of the workflow (the published activeVersion nodes that
// workflows/prepare-import.mjs imports, and the draft "Tier Transfer" node):
// - the write-back keeps pinned/pinned_at from the long-term copy it replaces;
// - cold expiry skips an id that is pinned in any tier collection, and the
//   delete request itself re-checks `pinned` at delete time.
//
// The Code nodes run in node:vm with $input/$json/$('<node>') and a
// helpers.httpRequest backed by an in-memory Qdrant; memory_organize runs as the
// registered tool over an in-memory MCP transport with fetch stubbed.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import vm from "node:vm";

const __dirname = dirname(fileURLToPath(import.meta.url));
const WORKFLOWS = join(__dirname, "..", "..", "..", "workflows");
const TT = "memory-tier-transfer-daily-330am.json";
const HIPPO = "memory-hippocampal-consolidation-daily-3am.json";

const QDRANT_URL = "http://127.0.0.1:59969"; // never dialed: the stub intercepts
const OLLAMA_URL = "http://127.0.0.1:59967";
const ENV_KEYS = [
  "QDRANT_URL", "OLLAMA_URL",
  "CLAUDE_MEMORY_PG_USER", "CLAUDE_MEMORY_PG_DB", "CLAUDE_MEMORY_PG_PASSWORD",
  "CLAUDE_MEMORY_PG_HOST", "CLAUDE_MEMORY_PG_PORT",
  "STAGE_8_DUAL_WRITE", "STAGE_11_DUAL_WRITE", "STAGE_13_DUAL_WRITE",
] as const;

const OLD = new Date(Date.now() - 400 * 86_400_000).toISOString();
const PAST = new Date(Date.now() - 86_400_000).toISOString();
const X = "11111111-2222-4333-8444-555555555555";

type Json = Record<string, any>;
let store: Record<string, Map<string, Json>>;
const realFetch = globalThis.fetch;
const savedEnv: Record<string, string | undefined> = {};
const col = (c: string): Map<string, Json> => (store[c] ??= new Map());

/** Qdrant has_id / match.value / must / must_not selection (throws on anything else). */
function select(filter: Json, c: string): string[] {
  for (const k of Object.keys(filter)) if (k !== "must" && k !== "must_not") throw new Error(`unsupported clause ${k}`);
  const holds = (id: string, p: Json, cond: Json): boolean => {
    if ("has_id" in cond) return cond.has_id.includes(id);
    if ("is_empty" in cond) return p?.[cond.is_empty.key] === undefined || p?.[cond.is_empty.key] === null;
    if (typeof cond.key === "string" && cond.match && "value" in cond.match) return p?.[cond.key] === cond.match.value;
    throw new Error(`unsupported condition ${JSON.stringify(cond)}`);
  };
  return [...col(c)].filter(([id, p]) =>
    (filter.must ?? []).every((x: Json) => holds(id, p, x)) && !(filter.must_not ?? []).some((x: Json) => holds(id, p, x)),
  ).map(([id]) => id);
}

/** The Qdrant REST subset the server and the workflows use, over `store`. */
function qdrant(method: string, url: string, body: any): Json {
  const path = url.replace(/^https?:\/\/[^/]+/, "").split("?")[0];
  const m = path.match(/^\/collections\/([^/]+)\/points(?:\/(scroll|delete|payload))?$/);
  if (!m) return { result: [] };
  const c = decodeURIComponent(m[1]);
  const op = m[2] ?? "";
  if (op === "scroll") return { result: { points: [...col(c)].map(([id, payload]) => ({ id, payload: structuredClone(payload) })) } };
  if (op === "delete") {
    const ids: string[] = Array.isArray(body.points) ? body.points : select(body.filter, c);
    for (const id of ids) col(c).delete(id);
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
    const pick = (p: Json) => Array.isArray(body.with_payload)
      ? Object.fromEntries(body.with_payload.filter((k: string) => k in p).map((k: string) => [k, p[k]]))
      : structuredClone(p);
    return { result: body.ids.filter((id: string) => col(c).has(id)).map((id: string) => ({ id, payload: pick(col(c).get(id)!) })) };
  }
  return { result: {} };
}

function installFetchStub(): void {
  const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { "Content-Type": "application/json" } });
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : String(input);
    let body: any = null;
    try { body = init?.body ? JSON.parse(String(init.body)) : null; } catch { body = null; }
    if (url.startsWith(`${OLLAMA_URL}/`)) return json({ embedding: new Array(768).fill(0.01) });
    return json(qdrant(init?.method ?? "GET", url, body));
  }) as typeof fetch;
}

async function callTool(name: string, args: Record<string, unknown>): Promise<{ text: string; json?: any }> {
  vi.resetModules();
  const idx = await import("../src/index.js");
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await idx._connectServerForTests(serverT);
  const client = new Client({ name: "pin-tier-transfer-test", version: "0.0.0" });
  await client.connect(clientT);
  try {
    const res: any = await client.callTool({ name, arguments: args });
    const text = res.content?.[0]?.text ?? "";
    let parsed: any;
    try { parsed = JSON.parse(text); } catch { parsed = undefined; }
    return { text, json: parsed };
  } finally {
    await client.close();
  }
}

function workflow(file: string): Json {
  return JSON.parse(readFileSync(join(WORKFLOWS, file), "utf8"));
}
function publishedNode(file: string, name: string): Json {
  const n = workflow(file).activeVersion.nodes.find((x: Json) => x.name === name);
  expect(n, `${file} :: ${name}`).toBeTruthy();
  return n;
}
function draftNode(file: string, name: string): Json {
  const n = workflow(file).nodes.find((x: Json) => x.name === name);
  expect(n, `${file} :: draft ${name}`).toBeTruthy();
  return n;
}

/** Run an n8n Code node in node:vm. Records every helpers.httpRequest call. */
async function runNode(code: string, input: Json, refs: Record<string, Json> = {}, onEmbed?: () => void): Promise<{ out: any; calls: Json[] }> {
  const calls: Json[] = [];
  const $input = { first: () => ({ json: input }), all: () => [{ json: input }] };
  const $ = (n: string) => {
    if (!(n in refs)) throw new Error(`no output for node ${n}`);
    return { first: () => ({ json: refs[n] }), all: () => [{ json: refs[n] }] };
  };
  const helpers = {
    httpRequest: async (req: Json) => {
      if (String(req.url).includes("/api/embed")) { onEmbed?.(); return { embeddings: [[0.1, 0.2]], embedding: [0.1, 0.2] }; }
      const body = typeof req.body === "string" ? JSON.parse(req.body) : req.body;
      calls.push({ method: req.method, url: req.url, body });
      return qdrant(req.method, req.url, body);
    },
  };
  const ctx = vm.createContext({ $input, $, $json: input, $env: {}, helpers, console });
  const out = await vm.runInContext(`(async () => {\n${code}\n})()`, ctx);
  return { out, calls };
}

/** Evaluate an HTTP node's `={{ ... }}` jsonBody with `$json`. */
function evalBody(expr: string, $json: Json): Json {
  expect(expr.startsWith("={{") && expr.endsWith("}}")).toBe(true);
  const out = vm.runInContext(expr.slice(3, -2), vm.createContext({ $json, JSON }));
  return typeof out === "string" ? JSON.parse(out) : out;
}

const scrollOf = (c: string) => ({ result: { points: [...col(c)].map(([id, payload]) => ({ id, payload: structuredClone(payload) })) } });

/** The published warm -> long-term branch for every promotable warm point. */
async function publishedPromote(): Promise<void> {
  const prom = await runNode(publishedNode(TT, "Filter Promotable").parameters.jsCode, scrollOf("memories_warm"));
  for (const item of prom.out) {
    if (item.json._empty) continue;
    const embedded = { embedding: [0.1, 0.2] }; // Embed for Promote
    const built = await runNode(publishedNode(TT, "Build Long-Term Point").parameters.jsCode, embedded,
      { "Loop Promotable": item.json, "Embed for Promote": embedded });
    const body = evalBody(publishedNode(TT, "Store Long-Term").parameters.jsonBody, built.out.json);
    qdrant("PUT", publishedNode(TT, "Store Long-Term").parameters.url, body);
  }
}

beforeEach(() => {
  for (const k of ENV_KEYS) { savedEnv[k] = process.env[k]; delete process.env[k]; }
  process.env.QDRANT_URL = QDRANT_URL;
  process.env.OLLAMA_URL = OLLAMA_URL;
  store = {};
  installFetchStub();
});
afterEach(() => {
  globalThis.fetch = realFetch;
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

describe("tier-transfer write-back never clears a pin", () => {
  it("E: hippocampal warm copy, pin, published tier-transfer write-back, organize prune: the original survives pinned", async () => {
    col("claude_memories").set(X, { content: "the user pinned this", created_at: OLD, access_count: 3 });
    const cands = await runNode(publishedNode(HIPPO, "Classify Memories").parameters.jsCode, scrollOf("claude_memories"),
      { "Extract Episodes": { episode_count: 0 } });
    const built = await runNode(publishedNode(HIPPO, "Build Point").parameters.jsCode, { embedding: [0.1] },
      { "Loop Candidates": cands.out[0].json });
    qdrant("PUT", built.out.json.destination_url, { points: [built.out.json.point] });
    // The warm snapshot predates the pin: pin only the original, as pin_memory 1.1.5 with tier long_term did.
    qdrant("POST", `${QDRANT_URL}/collections/claude_memories/points/payload`, { points: [X], payload: { tier: "warm", pinned: true, pinned_at: OLD } });
    expect(col("memories_warm").get(X)?.pinned).toBeUndefined();

    await publishedPromote();
    expect(col("claude_memories").get(X)).toMatchObject({ pinned: true, pinned_at: OLD, tier: "long_term" });

    const prune = await callTool("memory_organize", { operation: "prune", criteria: { older_than_days: 30 }, dry_run: false });
    expect(prune.json.deleted).toBe(0);
    expect(col("claude_memories").has(X)).toBe(true);
  });

  it("published: an unpinned original still takes the warm payload (the merge touches only the pin)", async () => {
    const Y = "11111111-2222-4333-8444-666666666666";
    col("memories_warm").set(X, { content: "x", created_at: OLD, note: "warm" });
    col("memories_warm").set(Y, { content: "y", created_at: OLD, note: "warm" });
    col("claude_memories").set(X, { content: "x", created_at: OLD, note: "orig", pinned: true, pinned_at: OLD });
    col("claude_memories").set(Y, { content: "y", created_at: OLD, note: "orig" });
    await publishedPromote();
    expect(col("claude_memories").get(X)).toMatchObject({ note: "warm", pinned: true, pinned_at: OLD, tier: "long_term" });
    expect(col("claude_memories").get(Y)).toMatchObject({ note: "warm", tier: "long_term" });
    expect(col("claude_memories").get(Y)?.pinned).toBeUndefined();
  });

  it("draft Tier Transfer: the write-back keeps the long-term pin", async () => {
    col("memories_warm").set(X, { content: "x", created_at: OLD });
    col("claude_memories").set(X, { content: "x", created_at: OLD, pinned: true, pinned_at: OLD });
    await runNode(draftNode(TT, "Tier Transfer").parameters.jsCode, {});
    expect(col("claude_memories").get(X)).toMatchObject({ pinned: true, pinned_at: OLD, tier: "long_term" });
  });
});

describe("tier-transfer cold expiry never deletes an id pinned in any tier", () => {
  const ids = {
    coldPinned: "11111111-2222-4333-8444-000000000001",
    ltPinned: "11111111-2222-4333-8444-000000000002",
    hotPinned: "11111111-2222-4333-8444-000000000003",
    plain: "11111111-2222-4333-8444-000000000004",
    fresh: "11111111-2222-4333-8444-000000000005",
  };
  function seedCold(): void {
    col("memories_cold").set(ids.coldPinned, { content: "a", retention_expires: PAST, pinned: true });
    col("memories_cold").set(ids.ltPinned, { content: "b", retention_expires: PAST });
    col("memories_cold").set(ids.hotPinned, { content: "c", retention_expires: PAST });
    col("memories_cold").set(ids.plain, { content: "d", retention_expires: PAST });
    col("memories_cold").set(ids.fresh, { content: "e", retention_expires: new Date(Date.now() + 86_400_000).toISOString() });
    col("claude_memories").set(ids.ltPinned, { content: "b", pinned: true });
    col("claude_memories").set(ids.plain, { content: "d" });
    col("memories_hot").set(ids.hotPinned, { content: "c", pinned: true });
  }

  it("published Find Expired lists only the unpinned expired id", async () => {
    seedCold();
    const r = await runNode(publishedNode(TT, "Find Expired").parameters.jsCode, scrollOf("memories_cold"), { "Count Promoted": { promoted: 0 } });
    expect(r.out[0].json.expired_ids).toEqual([ids.plain]);
    expect(r.out[0].json.expired).toBe(1);
  });

  it("published Delete Expired re-checks pinned at delete time", () => {
    seedCold();
    // ids.plain was listed unpinned, then pinned before the delete ran.
    col("memories_cold").set(ids.plain, { ...col("memories_cold").get(ids.plain)!, pinned: true });
    const node = publishedNode(TT, "Delete Expired");
    const other = "11111111-2222-4333-8444-000000000006";
    col("memories_cold").set(other, { content: "f", retention_expires: PAST });
    const body = evalBody(node.parameters.jsonBody, { expired_ids: [ids.plain, other] });
    qdrant("POST", node.parameters.url, body);
    expect(col("memories_cold").has(ids.plain)).toBe(true);
    expect(col("memories_cold").has(other)).toBe(false); // not vacuous: the unpinned listed id goes
  });

  it("draft Tier Transfer expires only the unpinned expired id", async () => {
    seedCold();
    await runNode(draftNode(TT, "Tier Transfer").parameters.jsCode, {});
    expect([...col("memories_cold").keys()].sort()).toEqual([ids.coldPinned, ids.ltPinned, ids.hotPinned, ids.fresh].sort());
  });
});

// Rollback (AMG P2 item 15), round-2 review MAJOR-B: these jobs copy a memory under
// the same id with a whole-payload PUT built from a snapshot read before the embed
// call. A retirement that lands in between was wiped from the copy, putting the
// memory back in recall; an undo that lands in between was reverted. The write-back
// now carries the retirement as the source and target copies hold it at write time.
describe("tier write-backs carry a rollback retirement as it is at write time", () => {
  const PRUNE = "memory-active-pruning-weekly-sun-5am.json";
  const RET = { status: "retired", retired_by_rollback: "rb-1", retired_at: OLD, retired_by: "agentdr", retired_reason: "planted" };
  const retireCopy = (c: string, id: string) => col(c).set(id, { ...col(c).get(id)!, ...RET });
  const undoCopy = (c: string, id: string) => {
    const p = { ...col(c).get(id)! };
    for (const k of Object.keys(RET)) delete p[k];
    col(c).set(id, p);
  };
  const Y = "11111111-2222-4333-8444-666666666666";

  it("published Tier Transfer: a retirement after the warm scroll survives the write-back; an unretired control gets none", async () => {
    col("memories_warm").set(X, { content: "x", created_at: OLD });
    col("claude_memories").set(X, { content: "x", created_at: OLD });
    col("memories_warm").set(Y, { content: "y", created_at: OLD, status: "superseded" });
    col("claude_memories").set(Y, { content: "y", created_at: OLD, status: "superseded" });
    const prom = await runNode(publishedNode(TT, "Filter Promotable").parameters.jsCode, scrollOf("memories_warm"));
    retireCopy("memories_warm", X); retireCopy("claude_memories", X); // the retire lands during the embed
    for (const item of prom.out) {
      const embedded = { embedding: [0.1, 0.2] };
      const built = await runNode(publishedNode(TT, "Build Long-Term Point").parameters.jsCode, embedded, { "Loop Promotable": item.json, "Embed for Promote": embedded });
      qdrant("PUT", publishedNode(TT, "Store Long-Term").parameters.url, evalBody(publishedNode(TT, "Store Long-Term").parameters.jsonBody, built.out.json));
    }
    expect(col("claude_memories").get(X)).toMatchObject({ ...RET, tier: "long_term" });
    expect(col("claude_memories").get(Y)).toMatchObject({ status: "superseded", tier: "long_term" }); // a real status stays
    expect(col("claude_memories").get(Y)?.retired_by_rollback).toBeUndefined();
  });

  it("published Tier Transfer: an undo after the warm scroll is not reverted by the write-back", async () => {
    col("memories_warm").set(X, { content: "x", created_at: OLD, ...RET });
    col("claude_memories").set(X, { content: "x", created_at: OLD, ...RET });
    const prom = await runNode(publishedNode(TT, "Filter Promotable").parameters.jsCode, scrollOf("memories_warm"));
    undoCopy("memories_warm", X); undoCopy("claude_memories", X);
    const embedded = { embedding: [0.1, 0.2] };
    const built = await runNode(publishedNode(TT, "Build Long-Term Point").parameters.jsCode, embedded, { "Loop Promotable": prom.out[0].json, "Embed for Promote": embedded });
    qdrant("PUT", publishedNode(TT, "Store Long-Term").parameters.url, evalBody(publishedNode(TT, "Store Long-Term").parameters.jsonBody, built.out.json));
    const p = col("claude_memories").get(X)!;
    expect(p.retired_by_rollback).toBeUndefined();
    expect(p.status).toBeUndefined();
  });

  it("published Tier Transfer: with neither copy found at write time, the snapshot's retirement is kept; a newer rollback replaces an older one whole", async () => {
    col("memories_warm").set(X, { content: "x", created_at: OLD, ...RET, retired_request_id: "case-1", retired_request_sha256: "h1" });
    const prom = await runNode(publishedNode(TT, "Filter Promotable").parameters.jsCode, scrollOf("memories_warm"));
    col("memories_warm").delete(X); // gone (moved or erased) before the write-back
    const embedded = { embedding: [0.1, 0.2] };
    let built = await runNode(publishedNode(TT, "Build Long-Term Point").parameters.jsCode, embedded, { "Loop Promotable": prom.out[0].json, "Embed for Promote": embedded });
    expect(built.out.json.point.payload).toMatchObject({ ...RET, retired_request_id: "case-1" });

    const RET2 = { status: "retired", retired_by_rollback: "rb-2", retired_at: OLD, retired_by: "b", retired_reason: "r2" };
    col("claude_memories").set(X, { content: "x", created_at: OLD, ...RET2 });
    built = await runNode(publishedNode(TT, "Build Long-Term Point").parameters.jsCode, embedded, { "Loop Promotable": prom.out[0].json, "Embed for Promote": embedded });
    expect(built.out.json.point.payload).toMatchObject(RET2);
    expect(built.out.json.point.payload.retired_request_id).toBeUndefined();
  });

  it("draft Tier Transfer: a retirement during the embed survives the write-back", async () => {
    col("memories_warm").set(X, { content: "x", created_at: OLD });
    col("claude_memories").set(X, { content: "x", created_at: OLD });
    await runNode(draftNode(TT, "Tier Transfer").parameters.jsCode, {}, {}, () => { retireCopy("memories_warm", X); retireCopy("claude_memories", X); });
    expect(col("claude_memories").get(X)).toMatchObject({ ...RET, tier: "long_term" });
  });

  it("published hippocampal Build Point: the warm copy carries a retirement made after the scroll", async () => {
    col("claude_memories").set(X, { content: "x", created_at: OLD, access_count: 3 });
    const cands = await runNode(publishedNode(HIPPO, "Classify Memories").parameters.jsCode, scrollOf("claude_memories"), { "Extract Episodes": { episode_count: 0 } });
    retireCopy("claude_memories", X);
    const built = await runNode(publishedNode(HIPPO, "Build Point").parameters.jsCode, { embedding: [0.1] }, { "Loop Candidates": cands.out[0].json });
    qdrant("PUT", built.out.json.destination_url, { points: [built.out.json.point] });
    expect(col("memories_warm").get(X)).toMatchObject({ ...RET, tier: "warm" });
  });

  it("draft hippocampal Consolidation Cycle: the warm copy carries a retirement made during the embed", async () => {
    col("memories_hot").set(X, { content: "x", created_at: OLD, recall_count: 3 });
    await runNode(draftNode(HIPPO, "Consolidation Cycle").parameters.jsCode, {}, {}, () => { if (col("memories_hot").has(X)) retireCopy("memories_hot", X); });
    expect(col("memories_warm").get(X)).toMatchObject({ ...RET, tier: "warm" });
  });

  it("published and draft active pruning: the cold copy carries a retirement made after the scroll", async () => {
    col("claude_memories").set(X, { content: "x", created_at: OLD });
    const cands = await runNode(publishedNode(PRUNE, "Find Prune Candidates").parameters.jsCode, scrollOf("claude_memories"));
    retireCopy("claude_memories", X);
    const built = await runNode(publishedNode(PRUNE, "Build Cold Point").parameters.jsCode, { embedding: [0.1] }, { "Loop Candidates": cands.out[0].json });
    qdrant("PUT", publishedNode(PRUNE, "Store to Cold").parameters.url, evalBody(publishedNode(PRUNE, "Store to Cold").parameters.jsonBody, built.out.json));
    expect(col("memories_cold").get(X)).toMatchObject(RET);

    store = {};
    col("claude_memories").set(X, { content: "x", created_at: OLD });
    await runNode(draftNode(PRUNE, "Pruning Engine").parameters.jsCode, {}, {}, () => { if (col("claude_memories").has(X)) retireCopy("claude_memories", X); });
    expect(col("memories_cold").get(X)).toMatchObject(RET);
  });
});
