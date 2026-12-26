// Strict MCP tool input (CHANGELOG 1.1.0), plus the
// verification_test / unverified fields added to memory_store by a later ruling that day.
//
// Under zod 3 the SDK advertised additionalProperties:false for every tool with a
// non-empty input shape (80 of 81 since memory_share, memory_supersede, memory_journal, sessions_search/list/read and memory_quarantine; session_recalled has no inputs) while the
// runtime silently stripped unknown keys. With zod 4 the server registers each
// such tool with a strict object, so:
//   1. an unknown key is REJECTED with an MCP tool error and nothing is written;
//   2. every documented memory_store key is still accepted and stored;
//   3. the advertised JSON schema says additionalProperties:false again.
//
// Hermetic: Qdrant and Ollama go through a global fetch stub on dead loopback
// ports; Postgres env is cleared so no pool is built.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const QDRANT_URL = "http://127.0.0.1:59989";   // never dialed: the stub intercepts
const OLLAMA_URL = "http://127.0.0.1:59987";

const ENV_KEYS = [
  "QDRANT_URL", "OLLAMA_URL",
  "CLAUDE_MEMORY_PG_USER", "CLAUDE_MEMORY_PG_DB", "CLAUDE_MEMORY_PG_PASSWORD",
  "CLAUDE_MEMORY_PG_HOST", "CLAUDE_MEMORY_PG_PORT", "STAGE_8_DUAL_WRITE",
  "CLAUDE_MEMORY_POLARITY_MODE",
] as const;

// The documented memory_store keys. If a key is added to StoreMemorySchema this
// list must be updated too, so the "all documented keys" case stays complete.
const DOCUMENTED_STORE_KEYS = [
  "can_use_as_evidence", "can_use_as_instruction", "content", "deadline_date",
  "decay_halflife_days", "gov_approval_status", "last_verified_date", "polarity",
  "project", "provenance_status", "requires_user_confirmation", "sector",
  "sensitivity", "source", "supersedes", "tags", "temporal_class", "type", "unverified",
  "verification_test", "visibility",
];

interface Put { collection: string; points: Array<{ id: string; payload: Record<string, unknown> }> }

const realFetch = globalThis.fetch;
const savedEnv: Record<string, string | undefined> = {};
let puts: Put[] = [];
let fetchCalls = 0;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function installFetchStub(): void {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    fetchCalls++;
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : String(input);
    if (url.startsWith(`${OLLAMA_URL}/api/embeddings`)) return json({ embedding: new Array(768).fill(0.01) });
    if (url.startsWith(`${OLLAMA_URL}/api/generate`)) return json({ response: "internal" });
    // Searches return what this file stored in that collection, so recall can round-trip it.
    const search = url.match(/\/collections\/([^/?]+)\/points\/search$/);
    if (search) {
      const hits = puts.filter((p) => p.collection === search[1])
        .flatMap((p) => p.points.map((pt) => ({ id: pt.id, score: 0.9, payload: pt.payload })));
      return json({ result: hits });
    }
    const put = url.match(/\/collections\/([^/?]+)\/points(?:\?wait=true)?$/);
    if (put && init?.method === "PUT") {
      const body = JSON.parse(String(init.body ?? "{}"));
      puts.push({ collection: put[1], points: body.points ?? [] });
      return json({ result: { status: "acknowledged" } });
    }
    return json({ result: [] });
  }) as typeof fetch;
}

const flush = async (): Promise<void> => {
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setTimeout(r, 50));
};

type IndexModule = typeof import("../src/index.js");
type ClientT = InstanceType<typeof import("@modelcontextprotocol/sdk/client/index.js").Client>;
type ToolResult = { isError?: boolean; content: Array<{ type: string; text: string }> };

let idx: IndexModule;
let client: ClientT;

beforeAll(async () => {
  for (const k of ENV_KEYS) { savedEnv[k] = process.env[k]; delete process.env[k]; }
  vi.resetModules();
  process.env.QDRANT_URL = QDRANT_URL;
  process.env.OLLAMA_URL = OLLAMA_URL;
  installFetchStub();
  idx = await import("../src/index.js");
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await idx._connectServerForTests(serverT);
  client = new Client({ name: "tool-input-strict-test", version: "0.0.0" });
  await client.connect(clientT);
});

afterAll(async () => {
  await client?.close();
  await flush();
  globalThis.fetch = realFetch;
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k];
  }
});

beforeEach(() => {
  puts = [];
  fetchCalls = 0;
  installFetchStub();
});

const memoryPuts = () => puts.filter((p) => p.collection === "claude_memories");

describe("advertised schema", () => {
  it("memory_store advertises additionalProperties:false and exactly the documented keys", async () => {
    const { tools } = await client.listTools();
    const schema = tools.find((t) => t.name === "memory_store")!.inputSchema as Record<string, any>;
    expect(schema.additionalProperties).toBe(false);
    expect(Object.keys(schema.properties).sort()).toEqual(DOCUMENTED_STORE_KEYS);
    expect(schema.required).toEqual(["content"]);
  });

  it("keeps zod-3 parity: every tool with inputs advertises additionalProperties:false, session_recalled does not", async () => {
    const { tools } = await client.listTools();
    expect(tools).toHaveLength(81);
    const withInputs = tools.filter((t) => Object.keys((t.inputSchema as any).properties ?? {}).length > 0);
    expect(withInputs).toHaveLength(80);
    const notStrict = withInputs.filter((t) => (t.inputSchema as any).additionalProperties !== false).map((t) => t.name);
    expect(notStrict).toEqual([]);
    const sr = tools.find((t) => t.name === "session_recalled")!.inputSchema as Record<string, any>;
    expect(sr.additionalProperties).toBeUndefined();
  });
});

describe("unknown keys are rejected at runtime", () => {
  it("memory_store with an unknown key returns an MCP error naming the key and writes nothing", async () => {
    const res = (await client.callTool({
      name: "memory_store",
      arguments: { content: "The release uses strict tool input.", type: "fact", zz_unknown_meta: "grep it" },
    })) as ToolResult;
    await flush();
    expect(res.isError).toBe(true);
    const text = res.content[0].text;
    expect(text).toMatch(/Input validation error: Invalid arguments for tool memory_store/);
    expect(text).toMatch(/unrecognized key/i);
    expect(text).toContain("zz_unknown_meta");
    expect(memoryPuts()).toHaveLength(0);
    expect(fetchCalls).toBe(0);
  });

  it("another strict tool (memory_recall) rejects an unknown key the same way", async () => {
    const res = (await client.callTool({
      name: "memory_recall",
      arguments: { query: "strict input", bogus_flag: true },
    })) as ToolResult;
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/Invalid arguments for tool memory_recall/);
    expect(res.content[0].text).toContain("bogus_flag");
    expect(fetchCalls).toBe(0);
  });

  it("strictToolInputSchema rejects unknown keys in-process and skips empty shapes", () => {
    const strict = idx.strictToolInputSchema(idx.StoreMemorySchema.shape)!;
    expect(strict.safeParse({ content: "x" }).success).toBe(true);
    const r = strict.safeParse({ content: "x", extra: 1 });
    expect(r.success).toBe(false);
    expect(idx.strictToolInputSchema({})).toBeUndefined();
    expect(idx.strictToolInputSchema(undefined)).toBeUndefined();
  });
});

describe("documented keys are still accepted", () => {
  it("memory_store accepts every documented key at once and stores them; visibility only in team mode", async () => {
    const args: Record<string, unknown> = {
      content: "Never deploy on a Friday afternoon.",
      type: "decision",
      sector: "reflective",
      tags: ["strict-input", "test"],
      project: "strict-input-test",
      sensitivity: "internal",
      temporal_class: "deadline",
      decay_halflife_days: 42,
      deadline_date: "2026-12-01",
      last_verified_date: "2026-10-29",
      verification_test: "curl -s localhost:8080/health returns 200",
      unverified: false,
      source: "user",
      provenance_status: "user_confirmed",
      can_use_as_instruction: true,
      can_use_as_evidence: true,
      requires_user_confirmation: false,
      polarity: "constraint",
      gov_approval_status: "pending_review",
      supersedes: [],  // accepted; an empty list supersedes nothing (a real id must exist)
    };
    expect([...Object.keys(args), "visibility"].sort()).toEqual(DOCUMENTED_STORE_KEYS);
    // Known to the schema, but this server is not in team mode: refused by name, and nothing is stored.
    const refused = (await client.callTool({ name: "memory_store", arguments: { ...args, visibility: "private" } })) as ToolResult;
    await flush();
    expect(refused.isError).toBe(true);
    expect(JSON.stringify(refused)).toMatch(/team mode/i);
    expect(JSON.stringify(refused)).not.toMatch(/unrecognized key/i);
    expect(memoryPuts()).toHaveLength(0);
    const res = (await client.callTool({ name: "memory_store", arguments: args })) as ToolResult;
    await flush();
    expect(res.isError).not.toBe(true);
    const stored = memoryPuts();
    expect(stored).toHaveLength(1);
    const p = stored[0].points[0].payload;
    for (const k of [
      "content", "type", "sector", "tags", "project", "sensitivity", "temporal_class",
      "decay_halflife_days", "deadline_date", "last_verified_date", "verification_test", "unverified",
      "source", "can_use_as_evidence", "polarity", "gov_approval_status",
    ]) {
      expect(p[k], k).toEqual(args[k]);
    }
    // ASI06 P0 (C1): a tool call cannot grant trust. The request is kept, the
    // memory is stored as observed evidence awaiting operator confirmation.
    expect(p.provenance_status).toBe("observed");
    expect(p.requested_provenance_status).toBe("user_confirmed");
    expect(p.can_use_as_instruction).toBe(false);
    expect(p.requires_user_confirmation).toBe(true);
  });

  it("memory_store still accepts the minimal call (content only) and applies defaults", async () => {
    const res = (await client.callTool({
      name: "memory_store",
      arguments: { content: "Minimal strict-input call.", sensitivity: "internal", polarity: "preference" },
    })) as ToolResult;
    await flush();
    expect(res.isError).not.toBe(true);
    const p = memoryPuts()[0].points[0].payload;
    expect(p.type).toBe("fact");
    expect(p.temporal_class).toBe("permanent");
  });
});

describe("verification_test and unverified", () => {
  const base = { content: "The health endpoint answers 200.", type: "fact", sensitivity: "internal", polarity: "preference" };

  it("a write with both fields is accepted, stored next to last_verified_date, and returned on recall", async () => {
    const vt = "curl -s -o /dev/null -w '%{http_code}' http://localhost:8080/health prints 200";
    const res = (await client.callTool({
      name: "memory_store",
      arguments: { ...base, project: "verify-fields", last_verified_date: "2026-10-29", verification_test: vt, unverified: true },
    })) as ToolResult;
    await flush();
    expect(res.isError, res.content[0]?.text).not.toBe(true);
    const p = memoryPuts()[0].points[0].payload;
    expect(p.verification_test).toBe(vt);
    expect(p.unverified).toBe(true);
    const keys = Object.keys(p);
    expect(keys.slice(keys.indexOf("last_verified_date"), keys.indexOf("last_verified_date") + 3))
      .toEqual(["last_verified_date", "verification_test", "unverified"]);

    const rec = (await client.callTool({
      name: "memory_recall",
      arguments: { query: "health endpoint", project: "verify-fields", include_short_term: false },
    })) as ToolResult;
    expect(rec.isError, rec.content[0]?.text).not.toBe(true);
    const body = JSON.parse(rec.content[0].text) as { memories: Array<{ payload: Record<string, unknown> }> };
    const hit = body.memories.find((m) => m.payload?.content === base.content);
    expect(hit, "stored memory not recalled").toBeDefined();
    expect(hit!.payload.verification_test).toBe(vt);
    expect(hit!.payload.unverified).toBe(true);
    expect(hit!.payload.last_verified_date).toBe("2026-10-29");
  });

  it("omitting both leaves the payload without them (existing payloads unchanged)", async () => {
    const res = (await client.callTool({ name: "memory_store", arguments: { ...base } })) as ToolResult;
    await flush();
    expect(res.isError).not.toBe(true);
    const p = memoryPuts()[0].points[0].payload;
    expect("verification_test" in p).toBe(false);
    expect("unverified" in p).toBe(false);
  });

  it("advertises both with their types", async () => {
    const { tools } = await client.listTools();
    const props = (tools.find((t) => t.name === "memory_store")!.inputSchema as any).properties;
    expect(props.verification_test.type).toBe("string");
    expect(props.verification_test.maxLength).toBe(idx.VERIFICATION_TEST_MAX_CHARS);
    expect(idx.VERIFICATION_TEST_MAX_CHARS).toBe(2000);
    expect(props.unverified.type).toBe("boolean");
  });

  it.each([
    ["verification_test as a number", { verification_test: 123 }, "verification_test"],
    ["verification_test as an array", { verification_test: ["a"] }, "verification_test"],
    ["unverified as a string", { unverified: "true" }, "unverified"],
    ["unverified as a number", { unverified: 1 }, "unverified"],
    ["verification_test over the length cap", { verification_test: "x".repeat(2001) }, "verification_test"],
  ])("rejects %s and writes nothing", async (_label, extra, key) => {
    const res = (await client.callTool({ name: "memory_store", arguments: { ...base, ...extra } })) as ToolResult;
    await flush();
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/Invalid arguments for tool memory_store/);
    expect(res.content[0].text).toContain(key);
    expect(memoryPuts()).toHaveLength(0);
  });

  it("accepts verification_test at exactly the length cap", async () => {
    const res = (await client.callTool({
      name: "memory_store", arguments: { ...base, verification_test: "x".repeat(2000) },
    })) as ToolResult;
    await flush();
    expect(res.isError).not.toBe(true);
    expect((memoryPuts()[0].points[0].payload.verification_test as string).length).toBe(2000);
  });

  it("a random unknown key next to the new fields is still rejected", async () => {
    const res = (await client.callTool({
      name: "memory_store",
      arguments: { ...base, verification_test: "ok", unverified: false, proof_url: "https://example.com" },
    })) as ToolResult;
    await flush();
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/Unrecognized key: "proof_url"/);
    expect(memoryPuts()).toHaveLength(0);
  });
});
