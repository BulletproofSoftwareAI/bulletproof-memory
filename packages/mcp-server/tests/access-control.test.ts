// Per-principal access control (OWASP Agent Memory Guard P2 item 16, D6.7; spec
// docs/specs/2026-12-21-amg-access-control-spec.md).
//
// Done check: a principal without a grant cannot forget, roll back or bulk-edit. Proven over
// both transports: the registered MCP tools through an SDK client (the stdio principal named
// by BPM_PRINCIPAL), and the governance bridge over a real loopback socket (a principal's own
// bridge key). Each refusal is paired with the same call by a principal that holds the grant,
// which does reach Qdrant (negative control). Also: the policy file fails closed, every
// registered tool is classified, and memory_store's rate limit is keyed on the principal.
//
// Hermetic: Qdrant and Ollama sit behind a fetch stub on dead loopback ports; bridge keys are
// random per run; every CLAUDE_MEMORY_PG_* variable is cleared.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import {
  OPERATIONS, TOOL_RULES, authorize, bridgeKeys, loadAccessPolicy, parseAccessPolicy, stdioPrincipal,
  toolAccessRequest, type Principal,
} from "../src/access-control.js";

const QDRANT_URL = "http://127.0.0.1:59871";
const OLLAMA_URL = "http://127.0.0.1:59873";
const ENV_KEYS = [
  "QDRANT_URL", "OLLAMA_URL", "GOVERNANCE_API_KEY", "BPM_ACCESS_POLICY", "BPM_ACCESS_DEFAULT", "BPM_PRINCIPAL",
  "BPM_AUTHZ", "BPM_MEMORY_WRITE_RATE_PER_MIN", "TEST_N8N_BRIDGE_KEY", "TEST_ADMIN_BRIDGE_KEY", "RERANK_ENABLED",
  "CLAUDE_MEMORY_PG_USER", "CLAUDE_MEMORY_PG_DB", "CLAUDE_MEMORY_PG_PASSWORD", "CLAUDE_MEMORY_PG_HOST", "CLAUDE_MEMORY_PG_PORT",
  "STAGE_8_DUAL_WRITE", "STAGE_11_DUAL_WRITE", "STAGE_13_DUAL_WRITE",
] as const;

type Payload = Record<string, unknown>;
interface Call { method: string; path: string; collection: string | null; body: any }
let calls: Call[] = [];
let searchHits: Record<string, Array<{ id: string; score: number; payload: Payload }>> = {};
const realFetch = globalThis.fetch;
const saved: Record<string, string | undefined> = {};

const ID = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const hit = (n: number, content: string, extra: Payload = {}) =>
  ({ id: ID(n), score: 0.95, payload: { content, created_at: "2025-01-01T00:00:00.000Z", ...extra } });

function installStub(): void {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : String(input);
    if (!url.startsWith(QDRANT_URL) && !url.startsWith(OLLAMA_URL)) return realFetch(input, init);
    const json = (b: unknown): Response => new Response(JSON.stringify(b), { status: 200, headers: { "Content-Type": "application/json" } });
    let body: any = null;
    try { body = init?.body ? JSON.parse(String(init.body)) : null; } catch { body = null; }
    if (url.startsWith(`${OLLAMA_URL}/api/embeddings`)) return json({ embedding: new Array(768).fill(0.01) });
    if (url.startsWith(`${OLLAMA_URL}/`)) return json({ response: "internal" });
    const method = (init?.method ?? "GET").toUpperCase();
    const path = url.replace(/^https?:\/\/[^/]+/, "").split("?")[0];
    const m = path.match(/^\/collections\/([^/]+)/);
    const collection = m ? decodeURIComponent(m[1]) : null;
    calls.push({ method, path, collection, body });
    if (/\/points\/search$/.test(path)) return json({ result: collection ? searchHits[collection] ?? [] : [] });
    if (/\/points\/scroll$/.test(path)) return json({ result: { points: [], next_page_offset: null } });
    if (/\/points\/count$/.test(path)) return json({ result: { count: 0 } });
    // Retrieve by id: every id asked for exists (so an erasure finds something to delete).
    if (method === "POST" && /^\/collections\/[^/]+\/points$/.test(path)) {
      return json({ result: (body?.ids ?? []).map((id: string) => ({ id, payload: { content: "alpha one" } })) });
    }
    if (method === "GET" && /^\/collections\/[^/]+$/.test(path)) return json({ result: { points_count: 0 } });
    return json({ result: { status: "acknowledged", operation_id: 1 } });
  }) as typeof fetch;
}

/** Qdrant calls that touch memories (the audit log is where refusals are recorded). */
const memoryCalls = (): Call[] => calls.filter((c) => c.collection !== null && c.collection !== "audit_log");
const deleteCalls = (): Call[] => memoryCalls().filter((c) => /\/points\/delete$/.test(c.path));
const memoryWrites = (): Call[] => memoryCalls().filter((c) => c.method === "PUT" || /\/points\/(delete|payload)$/.test(c.path));
const accessAudits = (): Payload[] => calls
  .filter((c) => c.collection === "audit_log" && c.method === "PUT")
  .flatMap((c) => (c.body?.points ?? []).map((p: any) => p.payload))
  .filter((p: Payload) => p.action === "access")
  .map((p: Payload) => p.details as Payload);

let tmp = "";
function policyFile(doc: unknown, mode = 0o600): string {
  const p = join(tmp, `policy-${randomBytes(4).toString("hex")}.json`);
  writeFileSync(p, JSON.stringify(doc));
  chmodSync(p, mode);
  return p;
}

const POLICY = {
  version: 1,
  name: "test",
  principals: {
    "agent-a": { grants: ["agent"] },
    "admin-a": { grants: ["*"] },
    "proj-a": { grants: ["agent"], projects: ["alpha"] },
    n8n: { grants: ["agent"], key_env: "TEST_N8N_BRIDGE_KEY", write_rate_per_min: 2 },
    "bridge-admin": { grants: ["admin"], key_env: "TEST_ADMIN_BRIDGE_KEY" },
  },
};

type Index = typeof import("../src/index.js");
async function load(env: Record<string, string>): Promise<Index> {
  vi.resetModules();
  for (const [k, v] of Object.entries(env)) process.env[k] = v;
  return import("../src/index.js");
}

async function callTool(idx: Index, name: string, args: Record<string, unknown>): Promise<{ text: string; isError?: boolean }> {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await idx._connectServerForTests(serverT);
  const client = new Client({ name: "access-control-test", version: "0.0.0" });
  await client.connect(clientT);
  try {
    const res: any = await client.callTool({ name, arguments: args });
    return { text: res.content?.[0]?.text ?? "", isError: res.isError };
  } finally {
    await client.close();
  }
}

const settle = () => new Promise((r) => setTimeout(r, 80));

beforeEach(() => {
  for (const k of ENV_KEYS) { saved[k] = process.env[k]; delete process.env[k]; }
  process.env.QDRANT_URL = QDRANT_URL;
  process.env.OLLAMA_URL = OLLAMA_URL;
  process.env.RERANK_ENABLED = "false";
  tmp = mkdtempSync(join(tmpdir(), "bpm-access-"));
  calls = [];
  searchHits = {};
  installStub();
});
afterEach(() => {
  globalThis.fetch = realFetch;
  for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
});

// ── The policy ─────────────────────────────────────────────────────────────

describe("access policy file", () => {
  it("roles expand to operations; '*' is every operation", () => {
    const p = parseAccessPolicy(POLICY, "/x/test.json", "0");
    expect([...p.principals.get("agent-a")!.grants].sort()).toEqual(["read", "write"]);
    expect([...p.principals.get("admin-a")!.grants].sort()).toEqual([...OPERATIONS].sort());
    expect(p.principals.get("n8n")).toMatchObject({ keyEnv: "TEST_N8N_BRIDGE_KEY", writeRatePerMin: 2 });
  });

  it.each([
    ["an unknown grant", { version: 1, principals: { a: { grants: ["delete_everything"] } } }, /unknown grant/],
    ["the reserved operator name", { version: 1, principals: { operator: { grants: ["read"] } } }, /reserved/],
    ["a key_env shared by two principals", { version: 1, principals: { a: { grants: ["read"], key_env: "K_ONE" }, b: { grants: ["read"], key_env: "K_ONE" } } }, /already another/],
    ["GOVERNANCE_API_KEY as a principal key", { version: 1, principals: { a: { grants: ["read"], key_env: "GOVERNANCE_API_KEY" } } }, /operator's credential/],
    ["an unknown top-level key", { version: 1, principals: {}, admins: [] }, /Unrecognized key/],
    ["a bad project pattern", { version: 1, principals: { a: { grants: ["read"], projects: ["a b"] } } }, /projects/],
  ])("refuses %s", (_n, doc, re) => {
    expect(() => parseAccessPolicy(doc, "/x", "0")).toThrow(re);
  });

  it("an unreadable, invalid or group-writable file fails closed: the stdio principal is refused everything", () => {
    for (const path of [join(tmp, "missing.json"), policyFile("not a policy"), policyFile(POLICY, 0o666)]) {
      const policy = loadAccessPolicy({ BPM_ACCESS_POLICY: path, BPM_PRINCIPAL: "admin-a" });
      expect(policy.error, path).toBeTruthy();
      const p = stdioPrincipal(policy);
      expect(p.denyAll).toMatch(/access policy unusable/);
      expect(authorize(p, toolAccessRequest("memory_recall", { query: "x" }, "proj")).allowed).toBe(false);
    }
  });

  it("a stdio principal the file does not name is refused everything", () => {
    const p = stdioPrincipal(loadAccessPolicy({ BPM_ACCESS_POLICY: policyFile(POLICY), BPM_PRINCIPAL: "stranger" }));
    expect(p.denyAll).toMatch(/not in the access policy/);
  });

  it("the shipped access-policy.example.json validates", () => {
    const example = JSON.parse(readFileSync(new URL("../access-policy.example.json", import.meta.url), "utf8"));
    const policy = loadAccessPolicy({ BPM_ACCESS_POLICY: policyFile(example) });
    expect(policy.error).toBeUndefined();
    expect(stdioPrincipal(policy)).toMatchObject({ id: "coding-agent" });
    expect([...stdioPrincipal(policy).grants].sort()).toEqual(["read", "write"]);
    expect(policy.principals.get("team-blue-bot")).toMatchObject({ projects: ["team-blue", "team-blue-*"], writeRatePerMin: 30 });
  });

  it("without a file the stdio principal holds every grant; BPM_ACCESS_DEFAULT=agent narrows it to read and write", () => {
    expect([...stdioPrincipal(loadAccessPolicy({})).grants].sort()).toEqual([...OPERATIONS].sort());
    expect([...stdioPrincipal(loadAccessPolicy({ BPM_ACCESS_DEFAULT: "agent" })).grants].sort()).toEqual(["read", "write"]);
    expect(stdioPrincipal(loadAccessPolicy({ BPM_ACCESS_DEFAULT: "everyone" })).denyAll).toMatch(/BPM_ACCESS_DEFAULT/);
  });

  it("bridge keys: a short key, a key equal to GOVERNANCE_API_KEY and a key two principals share are refused", () => {
    const policy = parseAccessPolicy({
      version: 1,
      principals: {
        short: { grants: ["read"], key_env: "K_SHORT" }, gov: { grants: ["read"], key_env: "K_GOV" },
        one: { grants: ["read"], key_env: "K_ONE" }, two: { grants: ["read"], key_env: "K_TWO" },
        ok: { grants: ["read"], key_env: "K_OK" }, unset: { grants: ["read"], key_env: "K_UNSET" },
      },
    }, "/x", "0");
    const shared = randomBytes(24).toString("hex");
    const governance = randomBytes(24).toString("hex");
    const values: Record<string, string> = { K_SHORT: "abc", K_GOV: governance, K_ONE: shared, K_TWO: shared, K_OK: randomBytes(24).toString("hex") };
    const { keys, problems } = bridgeKeys(policy, (n) => values[n], governance);
    expect(keys.map((k) => k.principal.id)).toEqual(["ok"]);
    expect(problems.join("\n")).toMatch(/short: .*shorter/);
    expect(problems.join("\n")).toMatch(/gov: .*equals GOVERNANCE_API_KEY/);
    expect(problems.join("\n")).toMatch(/one: .*shared with two/);
    expect(problems.join("\n")).toMatch(/unset: K_UNSET is not set/);
    expect(problems.join("\n")).not.toContain(shared);
  });
});

describe("what each call needs", () => {
  const agent: Principal = { id: "a", via: "stdio", grants: new Set(["read", "write"]), projects: ["*"] };
  const proj: Principal = { id: "p", via: "stdio", grants: new Set(["read", "write"]), projects: ["alpha", "team-*"] };
  const need = (tool: string, args: Record<string, unknown>) => toolAccessRequest(tool, args, "active-proj");

  it.each([
    ["memory_forget", { mode: "delete", memory_ids: ["x"], confirm: true }, "forget"],
    ["memory_forget", { mode: "search", query: "x" }, "read"],
    ["data_sovereignty", { operation: "cascading_delete" }, "forget"],
    ["memory_organize", { operation: "cluster", action: "merge" }, "bulk"],
    ["memory_organize", { operation: "cluster", action: "identify" }, "read"],
    ["memory_organize", { operation: "prune", dry_run: false }, "bulk"],
    ["memory_organize", { operation: "prune", dry_run: true }, "read"],
    ["memory_prune", { operation: "execute", dry_run: false }, "bulk"],
    ["memory_prune", { operation: "execute", dry_run: true }, "read"],
    ["memory_consolidate", { operation: "consolidate" }, "bulk"],
    ["hippocampal_consolidation", { operation: "run_cycle" }, "bulk"],
    ["hippocampal_consolidation", { operation: "status" }, "read"],
    ["stigmergy_decay", {}, "bulk"],
    ["memory_quarantine", { operation: "release" }, "quarantine"],
    ["agent_identity", { operation: "list" }, "admin"],
    ["a_tool_nobody_classified", {}, "admin"],
  ])("%s %j needs %s", (tool, args, op) => {
    expect(need(tool, args).operation).toBe(op);
  });

  it("an agent (read, write) may recall and store, and may not forget, bulk-edit, write global or read all projects", () => {
    expect(authorize(agent, need("memory_recall", { query: "q" })).allowed).toBe(true);
    expect(authorize(agent, need("memory_store", { content: "c" })).allowed).toBe(true);
    for (const [tool, args, grant] of [
      ["memory_forget", { mode: "delete" }, "forget"],
      ["memory_organize", { operation: "cluster", action: "merge" }, "bulk"],
      ["memory_store", { content: "c", project: "global" }, "global_write"],
      ["memory_recall", { query: "q", include_all_projects: true }, "all_projects"],
    ] as const) {
      const d = authorize(agent, need(tool, args));
      expect(d.allowed, tool).toBe(false);
      expect(d.reason).toContain(`no "${grant}" grant`);
    }
  });

  it("a principal limited to projects acts only there; global stays readable; unscoped tools are refused", () => {
    expect(authorize(proj, need("memory_recall", { query: "q", project: "alpha" })).allowed).toBe(true);
    expect(authorize(proj, need("memory_store", { content: "c", project: "team-blue" })).allowed).toBe(true);
    expect(authorize(proj, need("memory_recall", { query: "q", project: "global" })).allowed).toBe(true);
    expect(authorize(proj, need("memory_recall", { query: "q", project: "beta" })).reason).toMatch(/may not act in project "beta"/);
    // No project given: memory_recall falls back to the active project, which is not allowed.
    expect(authorize(proj, need("memory_recall", { query: "q" })).reason).toMatch(/project "active-proj"/);
    // graph tools have no fallback: the project must be named.
    expect(authorize(proj, need("graph_neighbors", { memory_id: "x" })).reason).toMatch(/name one with project/);
    expect(authorize(proj, need("graph_neighbors", { memory_id: "x", project: "alpha" })).allowed).toBe(true);
    expect(authorize(proj, need("rag_search", { query: "q" })).reason).toMatch(/has no project scope/);
  });
});

describe("every registered tool is classified", () => {
  it("TOOL_RULES lists exactly the server's tools/list", async () => {
    const idx = await load({});
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    await idx._connectServerForTests(serverT);
    const client = new Client({ name: "access-control-tools", version: "0.0.0" });
    await client.connect(clientT);
    const { tools } = await client.listTools();
    await client.close();
    expect(Object.keys(TOOL_RULES).sort()).toEqual(tools.map((t) => t.name).sort());
  });
});

// ── Done check, stdio: a principal without a grant cannot forget or bulk-edit ──

describe("MCP tools refuse a principal without the grant (stdio principal from BPM_PRINCIPAL)", () => {
  const CASES: Array<[string, string, Record<string, unknown>]> = [
    ["forget", "memory_forget", { mode: "delete", memory_ids: [ID(1)], confirm: true }],
    ["forget (cascading)", "data_sovereignty", { operation: "cascading_delete", memory_id: ID(1), jurisdiction: "us" }],
    ["bulk: organize merge", "memory_organize", { operation: "cluster", action: "merge", query: "q", min_cluster_size: 2 }],
    ["bulk: organize prune", "memory_organize", { operation: "prune", criteria: { older_than_days: 1 }, dry_run: false }],
    ["bulk: memory_prune execute", "memory_prune", { operation: "execute", dry_run: false }],
  ];

  it.each(CASES)("%s: refused for agent-a, nothing reaches the memory collections, the refusal is audited", async (_n, tool, args) => {
    searchHits.claude_memories = [hit(1, "alpha one"), hit(2, "alpha two")];
    const idx = await load({ BPM_ACCESS_POLICY: policyFile(POLICY), BPM_PRINCIPAL: "agent-a" });
    const res = await callTool(idx, tool, args);
    await settle();
    expect(res.isError).toBe(true);
    expect(JSON.parse(res.text).error).toMatch(/AccessDenied: principal "agent-a" has no "(forget|bulk)" grant/);
    expect(memoryCalls()).toEqual([]);
    expect(accessAudits()).toContainEqual(expect.objectContaining({ principal: "agent-a", via: "stdio", target: tool, allowed: false }));
  });

  it("negative control: the same forget by admin-a runs and deletes", async () => {
    const idx = await load({ BPM_ACCESS_POLICY: policyFile(POLICY), BPM_PRINCIPAL: "admin-a" });
    const res = await callTool(idx, "memory_forget", { mode: "delete", memory_ids: [ID(1)], confirm: true });
    await settle();
    expect(res.text).not.toMatch(/AccessDenied/);
    expect(deleteCalls().length).toBeGreaterThan(0);
    expect(accessAudits()).toContainEqual(expect.objectContaining({ principal: "admin-a", target: "memory_forget", allowed: true, operations: "forget" }));
  });

  it("negative control: the same merge by admin-a writes the merged memory and deletes the originals", async () => {
    searchHits.claude_memories = [hit(1, "alpha one"), hit(2, "alpha two")];
    const idx = await load({ BPM_ACCESS_POLICY: policyFile(POLICY), BPM_PRINCIPAL: "admin-a" });
    const res = await callTool(idx, "memory_organize", { operation: "cluster", action: "merge", query: "q", min_cluster_size: 2 });
    await settle();
    expect(res.isError, res.text).toBeFalsy();
    expect(deleteCalls().length).toBeGreaterThan(0);
  });

  it("agent-a may still recall and store (read and write)", async () => {
    const idx = await load({ BPM_ACCESS_POLICY: policyFile(POLICY), BPM_PRINCIPAL: "agent-a" });
    expect((await callTool(idx, "memory_recall", { query: "q" })).text).not.toMatch(/AccessDenied/);
    const stored = await callTool(idx, "memory_store", { content: "A plain fact about the build." });
    expect(stored.isError, stored.text).toBeFalsy();
  });

  it("no policy file: the default stdio principal keeps every grant (no behaviour change)", async () => {
    const idx = await load({});
    const res = await callTool(idx, "memory_forget", { mode: "delete", memory_ids: [ID(1)], confirm: true });
    await settle();
    expect(res.text).not.toMatch(/AccessDenied/);
    expect(deleteCalls().length).toBeGreaterThan(0);
  });

  it("a policy file that does not validate refuses every tool over stdio", async () => {
    const idx = await load({ BPM_ACCESS_POLICY: policyFile({ version: 2 }), BPM_PRINCIPAL: "admin-a" });
    const res = await callTool(idx, "memory_recall", { query: "q" });
    expect(JSON.parse(res.text).error).toMatch(/AccessDenied: access policy unusable/);
    expect(memoryCalls()).toEqual([]);
  });
});

// ── Done check, bridge: rollback, quarantine review and bulk tools need the grant ──

describe("governance bridge: each principal's own key, and its grants", () => {
  let server: Server | null = null;
  let base = "";
  const OPERATOR = randomBytes(24).toString("hex");
  const N8N = randomBytes(24).toString("hex");
  const BRIDGE_ADMIN = randomBytes(24).toString("hex");

  async function start(env: Record<string, string> = {}): Promise<void> {
    const idx = await load({
      GOVERNANCE_API_KEY: OPERATOR, TEST_N8N_BRIDGE_KEY: N8N, TEST_ADMIN_BRIDGE_KEY: BRIDGE_ADMIN,
      BPM_ACCESS_POLICY: policyFile(POLICY), ...env,
    });
    server = createServer((req, res) => { void idx.governanceRequestHandler(req, res); });
    await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
  }
  afterEach(async () => {
    if (server) await new Promise<void>((r) => server!.close(() => r()));
    server = null;
  });
  const post = (path: string, key: string, body: unknown) => realFetch(`${base}${path}`, {
    method: "POST", headers: { "content-type": "application/json", "x-api-key": key }, body: JSON.stringify(body),
  });
  const RETIRE = { operation: "retire", predicate: { ids: [ID(7)] }, actor: "test", reason: "planted", dry_run: true };

  it("rollback retire and undo: 403 for n8n (no rollback grant), nothing touched; the operator and bridge-admin reach the handler", async () => {
    await start();
    for (const body of [RETIRE, { operation: "undo", rollback_id: "00000000-0000-4000-8000-000000000099", actor: "test" }]) {
      const r = await post("/memory/rollback", N8N, body);
      expect(r.status).toBe(403);
      expect((await r.json()).error).toMatch(/AccessDenied: principal "n8n" has no "rollback" grant/);
    }
    await settle();
    expect(memoryCalls()).toEqual([]);
    // Negative control: the same retire by a principal holding the grant runs (a dry run, 200).
    for (const key of [OPERATOR, BRIDGE_ADMIN]) {
      const ok = await post("/memory/rollback", key, RETIRE);
      expect(ok.status, await ok.clone().text()).toBe(200);
      expect((await ok.json()).dry_run).toBe(true);
    }
    expect(memoryCalls().length).toBeGreaterThan(0);
  });

  it("rollback list only reads: n8n may list", async () => {
    await start();
    const r = await post("/memory/rollback", N8N, { operation: "list" });
    expect(r.status).not.toBe(403);
  });

  it("quarantine release and reject: 403 for n8n; list is allowed", async () => {
    await start();
    for (const op of ["release", "reject"]) {
      const r = await post("/memory/quarantine", N8N, { operation: op, id: ID(3), actor: "test", ...(op === "reject" ? { reason: "review" } : {}) });
      expect([403, 400]).toContain(r.status);
      if (r.status === 400) throw new Error(`quarantine ${op} request shape rejected: ${await r.text()}`);
    }
    expect((await post("/memory/quarantine", N8N, { operation: "list" })).status).not.toBe(403);
  });

  it("/tools/call memory_organize merge: 403 for n8n and nothing deleted; the operator's merge runs", async () => {
    searchHits.claude_memories = [hit(1, "alpha one"), hit(2, "alpha two")];
    await start();
    const args = { operation: "cluster", action: "merge", query: "q", min_cluster_size: 2 };
    const denied = await post("/tools/call", N8N, { tool: "memory_organize", args });
    expect(denied.status).toBe(403);
    expect(JSON.parse((await denied.json()).content[0].text).error).toMatch(/AccessDenied: principal "n8n" has no "bulk" grant/);
    await settle();
    expect(deleteCalls()).toEqual([]);
    const ok = await post("/tools/call", OPERATOR, { tool: "memory_organize", args });
    expect(ok.status).toBe(200);
    await settle();
    expect(deleteCalls().length).toBeGreaterThan(0);
  });

  it("n8n may recall over /tools/call; an unknown key is 401", async () => {
    await start();
    expect((await post("/tools/call", N8N, { tool: "memory_recall", args: { query: "q" } })).status).toBe(200);
    expect((await post("/tools/call", randomBytes(24).toString("hex"), { tool: "memory_recall", args: { query: "q" } })).status).toBe(401);
  });

  it("the rate limit is keyed on the principal: n8n's own limit (2/min) holds whatever source it names; the operator's bucket is separate", async () => {
    await start();
    const store = (key: string, content: string, source: string) =>
      post("/tools/call", key, { tool: "memory_store", args: { content, source } }).then((r) => r.json());
    expect((await store(N8N, "first n8n fact", "wf-a")).isError).not.toBe(true);
    expect((await store(N8N, "second n8n fact", "wf-b")).isError).not.toBe(true);
    const third = await store(N8N, "third n8n fact", "wf-c");
    expect(third.isError).toBe(true);
    expect(JSON.parse(third.content[0].text).error).toMatch(/RateLimited: .*principal "n8n"/);
    // Negative control: another principal is not limited by n8n's writes.
    expect((await store(OPERATOR, "operator fact", "wf-a")).isError).not.toBe(true);
  });
});
