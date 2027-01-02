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
import { deletedIds } from "./helpers/deleted-ids.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import {
  OPERATIONS, TOOL_RULES, authorize, bridgeKeys, loadAccessPolicy, parseAccessPolicy, stdioPrincipal,
  stdioProject, toolAccessRequest, type Principal,
} from "../src/access-control.js";

const QDRANT_URL = "http://127.0.0.1:59871";
const OLLAMA_URL = "http://127.0.0.1:59873";
const ENV_KEYS = [
  "QDRANT_URL", "OLLAMA_URL", "GOVERNANCE_API_KEY", "BPM_ACCESS_POLICY", "BPM_ACCESS_DEFAULT", "BPM_PRINCIPAL",
  "BPM_AUTHZ", "BPM_MEMORY_WRITE_RATE_PER_MIN", "TEST_N8N_BRIDGE_KEY", "TEST_ADMIN_BRIDGE_KEY", "RERANK_ENABLED",
  "CLAUDE_PROJECT", "PWD", "SESSIONS_JSONL_DIR",
  "CLAUDE_MEMORY_PG_USER", "CLAUDE_MEMORY_PG_DB", "CLAUDE_MEMORY_PG_PASSWORD", "CLAUDE_MEMORY_PG_HOST", "CLAUDE_MEMORY_PG_PORT",
  "STAGE_8_DUAL_WRITE", "STAGE_11_DUAL_WRITE", "STAGE_13_DUAL_WRITE",
] as const;

type Payload = Record<string, unknown>;
interface Call { method: string; path: string; collection: string | null; body: any }
let calls: Call[] = [];
let searchHits: Record<string, Array<{ id: string; score: number; payload: Payload }>> = {};
let retrieveProject = "alpha";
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
    if (/\/points\/scroll$/.test(path)) { // by id: as a read of the points
      const ids = body?.filter?.must?.[0]?.has_id;
      const found = ids ? (await (await fetch(url.replace("/scroll", ""), { method: "POST", body: JSON.stringify({ ids }) })).json()).result : [];
      return json({ result: { points: found, next_page_offset: null } });
    }
    if (/\/points\/count$/.test(path)) return json({ result: { count: 0 } });
    // Retrieve by id: every id asked for exists (so an erasure finds something to delete).
    if (method === "POST" && /^\/collections\/[^/]+\/points$/.test(path)) {
      // A point stored in this test is read back as it was stored.
      const stored = new Map(calls.filter((c) => c.collection === collection && c.method === "PUT").flatMap((c) => (c.body?.points ?? []).map((p: any) => [p.id, p.payload])));
      // ... with the changes made to it since.
      for (const c of calls) if (c.collection === collection && /\/points\/payload$/.test(c.path)) {
        for (const id of c.body?.points ?? deletedIds(c.body)) if (stored.has(id)) stored.set(id, { ...stored.get(id), ...c.body.payload });
      }
      const gone = new Set(calls.filter((c) => c.collection === collection && /\/points\/delete$/.test(c.path)).flatMap((c) => deletedIds(c.body)));
      return json({ result: (body?.ids ?? []).filter((id: string) => !gone.has(id)).map((id: string) => ({ id, payload: stored.get(id) ?? { content: "alpha one", project: retrieveProject } })) });
    }
    if (method === "GET" && /^\/collections\/[^/]+$/.test(path)) return json({ result: { points_count: 0, config: { params: { vectors: { size: 768 } } } } });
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
    "proj-bulk": { grants: ["agent", "bulk", "global_write"], projects: ["alpha"] },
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
  process.env.PWD = "/work/home-project";
  tmp = mkdtempSync(join(tmpdir(), "bpm-access-"));
  calls = [];
  searchHits = {};
  retrieveProject = "alpha";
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

  it("without a file the stdio principal may read and write; BPM_ACCESS_DEFAULT=admin gives it every grant", () => {
    for (const env of [{}, { BPM_ACCESS_DEFAULT: "" }, { BPM_ACCESS_DEFAULT: "  " }]) {
      expect(loadAccessPolicy(env)).toMatchObject({ name: "default-agent", defaultUnset: true });
      expect([...stdioPrincipal(loadAccessPolicy(env)).grants].sort()).toEqual(["read", "write"]);
    }
    const admin = loadAccessPolicy({ BPM_ACCESS_DEFAULT: "admin" });
    expect([admin.name, admin.defaultUnset, stdioPrincipal(admin).hint]).toEqual(["default", undefined, undefined]);
    expect([...stdioPrincipal(admin).grants].sort()).toEqual([...OPERATIONS].sort());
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

describe("memory_organize: only cluster is project-scoped (traverse, link, unlink, prune ignore project)", () => {
  // Both hold global_write, so a refusal below is about project scope, not the grant.
  const scoped: Principal = { id: "p", via: "stdio", grants: new Set(["read", "write", "bulk", "global_write"]), projects: ["alpha"] };
  const anyProject: Principal = { id: "a", via: "stdio", grants: new Set(["read", "write", "bulk", "global_write"]), projects: ["*"] };
  const req = (args: Record<string, unknown>) => toolAccessRequest("memory_organize", args, "alpha");

  it.each([
    ["traverse", { operation: "traverse", start_id: "x", project: "alpha" }],
    ["link", { operation: "link", source_id: "x", target_id: "y", relationship: "r", project: "alpha" }],
    ["unlink", { operation: "unlink", source_id: "x", target_id: "y", project: "alpha" }],
    ["prune (dry run)", { operation: "prune", criteria: { older_than_days: 1 }, project: "alpha" }],
    ["prune (dry_run false)", { operation: "prune", criteria: { older_than_days: 1 }, dry_run: false, project: "alpha" }],
  ])("%s: refused for a project-limited principal even naming its own project; allowed for an any-project one", (_n, args) => {
    expect(req(args).scope).toBe("none");
    expect(authorize(scoped, req(args)).reason).toMatch(/limited to projects alpha and memory_organize has no project scope/);
    expect(authorize(anyProject, req(args)).allowed).toBe(true);
  });

  it("cluster stays project-scoped: allowed in the principal's project, refused elsewhere or without project", () => {
    const merge = (extra: Record<string, unknown>) => req({ operation: "cluster", action: "merge", query: "q", ...extra });
    expect(merge({ project: "alpha" }).scope).toBe("explicit");
    expect(authorize(scoped, merge({ project: "alpha" })).allowed).toBe(true);
    expect(authorize(scoped, merge({ project: "beta" })).reason).toMatch(/may not act in project "beta"/);
    // No project: the cluster searches every project, an all-projects call.
    expect(merge({}).includeAllProjects).toBe(true);
    expect(authorize(scoped, merge({})).allowed).toBe(false);
    expect(authorize(scoped, merge({ project: "alpha", include_all_projects: true })).allowed).toBe(false);
  });

  it("every explicit-scope rule left is a handler that confines itself to project", () => {
    // graph_* go through graphDepsFor (tests/graph-tools*.test.ts cover the confinement);
    // memory_organize is explicit only for cluster, whose search is filtered by project.
    const explicit = Object.entries(TOOL_RULES)
      .filter(([, r]) => (typeof r.scope === "function" ? r.scope({ operation: "cluster" }) : r.scope) === "explicit")
      .map(([name]) => name).sort();
    expect(explicit).toEqual(["graph_neighbors", "graph_path", "graph_store", "graph_traverse", "memory_organize"]);
  });
});

describe("review round 1: destructive modes, verification, outbound tools, global_write, unbound calls", () => {
  const need = (tool: string, args: Record<string, unknown>) => toolAccessRequest(tool, args, "alpha").operation;

  it.each([
    ["memory_forget", { mode: "purge" }, "forget"],
    ["data_sovereignty", { operation: "rewrite" }, "forget"],
    ["memory_prune", { operation: "execute" }, "read"],
    ["memory_prune", { operation: "sweep" }, "bulk"],
    ["memory_organize", { operation: "prune" }, "read"],
    ["memory_organize", { operation: "cluster", action: "dissolve" }, "bulk"],
    ["memory_organize", { operation: "cluster" }, "read"],
  ])("a mode that is not listed as a read gets the destructive grant: %s %j -> %s", (tool, args, op) => {
    expect(need(tool, args)).toBe(op);
  });

  it("memory_verify needs the verify grant (agents cannot stamp their own memories verified); a2a delegate and agent installs need admin", () => {
    expect(need("memory_verify", { memory_id: "x" })).toBe("verify");
    expect(authorize({ id: "a", via: "stdio", grants: new Set(["read", "write"]), projects: ["*"] }, toolAccessRequest("memory_verify", {}, "alpha")).reason)
      .toMatch(/no "verify" grant/);
    expect(need("a2a_protocol", { operation: "delegate" })).toBe("admin");
    expect(need("a2a_protocol", { operation: "discover" })).toBe("read");
    expect(need("agent_marketplace", { operation: "install" })).toBe("admin");
    expect(need("agent_marketplace", { operation: "search" })).toBe("read");
  });

  it("global_write: a forget or bulk edit not confined to one other project needs it; one confined to a project does not", () => {
    const p: Principal = { id: "b", via: "stdio", grants: new Set(["read", "write", "forget", "bulk", "all_projects"]), projects: ["*"] };
    const decide = (tool: string, args: Record<string, unknown>) => authorize(p, toolAccessRequest(tool, args, "alpha"));
    // No project scope: it can reach memories in global.
    expect(decide("memory_forget", { mode: "delete", memory_ids: ["x"] }).reason).toMatch(/no "global_write" grant/);
    expect(decide("memory_organize", { operation: "cluster", action: "merge", query: "q" }).reason).toMatch(/no "global_write" grant/);
    expect(decide("memory_organize", { operation: "prune", dry_run: false, project: "alpha" }).reason).toMatch(/no "global_write" grant/);
    expect(decide("memory_organize", { operation: "cluster", action: "merge", query: "q", project: "global" }).reason).toMatch(/no "global_write" grant/);
    // Confined to one other project: no global_write needed.
    expect(decide("memory_organize", { operation: "cluster", action: "merge", query: "q", project: "alpha" }).allowed).toBe(true);
    // A plain write with no project is not a global write.
    expect(decide("pin_memory", { memory_id: "x" }).allowed).toBe(true);
  });

  it("a call with no principal bound runs as the unbound principal and is refused everything", async () => {
    const idx = await load({});
    // Outside any transport message or bridge request.
    expect(idx.currentPrincipal()).toMatchObject({ id: "unbound", denyAll: "no principal is bound to this call" });
    expect(idx._runAsStdioPrincipalForTests(() => idx.currentPrincipal().id)).toBe("local");
    const d = await idx.checkAccess(idx.currentPrincipal(), toolAccessRequest("memory_recall", { query: "q" }, "alpha"));
    expect(d).toMatchObject({ allowed: false, reason: "no principal is bound to this call" });
  });
});

describe("review round 2: unscoped cluster, memory_boost, supersedes, empty project", () => {
  const p = (grants: string[], projects = ["*"]): Principal => ({ id: "r2", via: "stdio", grants: new Set(grants as any), projects });
  const req = (tool: string, args: Record<string, unknown>) => toolAccessRequest(tool, args, "alpha");

  it("cluster with no project, or with include_all_projects, needs all_projects; its summarize or merge also needs global_write", () => {
    const writer = p(["read", "write", "bulk", "all_projects"]);
    expect(authorize(p(["read"]), req("memory_organize", { operation: "cluster", action: "identify", query: "q" })).reason).toMatch(/no "all_projects" grant/);
    expect(authorize(writer, req("memory_organize", { operation: "cluster", action: "summarize", query: "q" })).reason).toMatch(/no "global_write" grant/);
    expect(authorize(writer, req("memory_organize", { operation: "cluster", action: "merge", query: "q", project: "alpha", include_all_projects: true })).reason)
      .toMatch(/no "global_write" grant/);
    // Control: scoped to one project, no all_projects or global_write needed.
    expect(authorize(p(["read", "write", "bulk"]), req("memory_organize", { operation: "cluster", action: "merge", query: "q", project: "alpha" })).allowed).toBe(true);
  });

  it("memory_boost needs verify (it stamps last_verified_date); memory_supersede link and undo need global_write", () => {
    expect(req("memory_boost", { memory_id: "x" }).operation).toBe("verify");
    expect(authorize(p(["read", "write"]), req("memory_boost", { memory_id: "x" })).reason).toMatch(/no "verify" grant/);
    expect(authorize(p(["read", "write"]), req("memory_supersede", { operation: "link", new_id: "a", old_ids: ["b"] })).reason).toMatch(/no "global_write" grant/);
    expect(authorize(p(["read", "write", "global_write"]), req("memory_supersede", { operation: "link", new_id: "a", old_ids: ["b"] })).allowed).toBe(true);
    expect(authorize(p(["read"]), req("memory_supersede", { operation: "history", memory_id: "a" })).allowed).toBe(true);
  });

  it("an empty project means the active project, as in the handlers", () => {
    const r = toolAccessRequest("memory_store", { content: "c", project: "" }, "global");
    expect(r.project).toBeUndefined();
    expect(authorize(p(["read", "write"]), r).reason).toMatch(/no "global_write" grant/);
  });
});

describe("review round 3: contradiction resolve, writes stamped with the active project, stigmergy decay", () => {
  const p = (grants: string[]): Principal => ({ id: "r3", via: "stdio", grants: new Set(grants as any), projects: ["*"] });

  it("contradiction_check resolve retires a memory by id: it needs global_write; detect is a read", () => {
    const resolve = toolAccessRequest("contradiction_check", { operation: "resolve", memory_ids: ["a", "b"] }, "alpha");
    expect(authorize(p(["read", "write"]), resolve).reason).toMatch(/no "global_write" grant/);
    expect(authorize(p(["read", "write", "global_write"]), resolve).allowed).toBe(true);
    expect(authorize(p(["read"]), toolAccessRequest("contradiction_check", { operation: "detect" }, "alpha")).allowed).toBe(true);
  });

  it.each(["episode", "learning", "procedure", "trajectory"])("%s writing into global (the active project) needs global_write", (tool) => {
    const writer = p(["read", "write"]);
    expect(authorize(writer, toolAccessRequest(tool, { operation: "start" }, "global")).reason).toMatch(/no "global_write" grant/);
    // Control: another project.
    expect(authorize(writer, toolAccessRequest(tool, { operation: "start" }, "alpha")).allowed).toBe(true);
  });

  it("episode takes a project argument: project global needs global_write", () => {
    expect(authorize(p(["read", "write"]), toolAccessRequest("episode", { operation: "start", project: "global" }, "alpha")).reason).toMatch(/no "global_write" grant/);
  });

  it.each(["learning", "procedure", "trajectory"])("%s has no project argument: one passed anyway does not count", (tool) => {
    // The handler stamps the active project and ignores `project`.
    expect(authorize(p(["read", "write"]), toolAccessRequest(tool, { operation: "start", project: "global" }, "alpha")).allowed).toBe(true);
  });

  it("memory_scratch clear deletes every scratch of a task or of all tasks: bulk (and global_write); read and list read", () => {
    const op = (operation: string) => toolAccessRequest("memory_scratch", { operation }, "alpha").operation;
    expect([op("read"), op("list"), op("create"), op("update"), op("delete"), op("clear"), op("wipe")])
      .toEqual(["read", "read", "write", "write", "write", "bulk", "bulk"]);
    const agent = p(["read", "write"]);
    expect(authorize(agent, toolAccessRequest("memory_scratch", { operation: "clear" }, "alpha")).reason).toMatch(/no "bulk" grant/);
    expect(authorize(agent, toolAccessRequest("memory_scratch", { operation: "clear", task_id: "t1" }, "alpha")).allowed).toBe(false);
    expect(authorize(p(["read", "write", "bulk"]), toolAccessRequest("memory_scratch", { operation: "clear" }, "alpha")).reason).toMatch(/no "global_write" grant/);
    expect(authorize(p(["read", "write", "bulk", "global_write"]), toolAccessRequest("memory_scratch", { operation: "clear" }, "alpha")).allowed).toBe(true);
    // Control: create stays an agent's write.
    expect(authorize(agent, toolAccessRequest("memory_scratch", { operation: "create", key: "k" }, "alpha")).allowed).toBe(true);
  });

  it("stigmergy decay is a bulk edit like stigmergy_decay; guidance reads", () => {
    expect(toolAccessRequest("stigmergy", { operation: "decay" }, "alpha").operation).toBe("bulk");
    expect(toolAccessRequest("stigmergy", { operation: "guidance" }, "alpha").operation).toBe("read");
    expect(toolAccessRequest("stigmergy", { operation: "reinforce" }, "alpha").operation).toBe("write");
  });

  it("a role name that is an inherited object key is an unknown grant", () => {
    expect(() => parseAccessPolicy({ version: 1, principals: { a: { grants: ["constructor"] } } }, "/x", "0")).toThrow(/unknown grant/);
  });
});

describe("every registered tool is classified", () => {
  it("every tool goes through the access check: a deny-all stdio principal gets AccessDenied from all of them", async () => {
    // The smallest arguments each tool's own schema accepts, so the call reaches the handler.
    const sample = (schema: any): unknown => {
      if (!schema || typeof schema !== "object") return "x";
      if (schema.const !== undefined) return schema.const;
      if (Array.isArray(schema.enum)) return schema.enum[0];
      if (Array.isArray(schema.anyOf)) return sample(schema.anyOf[0]);
      const t = Array.isArray(schema.type) ? schema.type[0] : schema.type;
      if (t === "object") {
        const out: Record<string, unknown> = {};
        for (const k of schema.required ?? []) out[k] = sample(schema.properties?.[k]);
        return out;
      }
      if (t === "array") return Array.from({ length: schema.minItems ?? 0 }, () => sample(schema.items));
      if (t === "number" || t === "integer") return schema.minimum ?? 1;
      if (t === "boolean") return false;
      if (schema.format === "uuid") return ID(1);
      return "x".repeat(Math.max(1, schema.minLength ?? 1));
    };
    const idx = await load({ BPM_ACCESS_POLICY: policyFile({ version: 2 }) });
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    await idx._connectServerForTests(serverT);
    const client = new Client({ name: "access-control-sweep", version: "0.0.0" });
    await client.connect(clientT);
    const { tools } = await client.listTools();
    const notDenied: string[] = [];
    for (const t of tools) {
      const res: any = await client.callTool({ name: t.name, arguments: sample(t.inputSchema) as Record<string, unknown> });
      if (!/AccessDenied: access policy unusable/.test(res.content?.[0]?.text ?? "")) notDenied.push(`${t.name}: ${(res.content?.[0]?.text ?? "").slice(0, 80)}`);
    }
    await client.close();
    expect(tools.length).toBe(81);
    expect(notDenied).toEqual([]);
    expect(memoryCalls()).toEqual([]);
  });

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
    expect(accessAudits()).toContainEqual(expect.objectContaining({ principal: "admin-a", target: "memory_forget", allowed: true, operations: "forget,global_write" }));
  });

  it("negative control: the same merge by admin-a writes the merged memory and deletes the originals", async () => {
    searchHits.claude_memories = [hit(1, "alpha one"), hit(2, "alpha two")];
    const idx = await load({ BPM_ACCESS_POLICY: policyFile(POLICY), BPM_PRINCIPAL: "admin-a" });
    const res = await callTool(idx, "memory_organize", { operation: "cluster", action: "merge", query: "q", min_cluster_size: 2 });
    await settle();
    expect(res.isError, res.text).toBeFalsy();
    expect(deleteCalls().length).toBeGreaterThan(0);
  });

  it.each([
    ["traverse", { operation: "traverse", start_id: ID(1), project: "alpha" }],
    ["link", { operation: "link", source_id: ID(1), target_id: ID(2), relationship: "related", project: "alpha" }],
    ["unlink", { operation: "unlink", source_id: ID(1), target_id: ID(2), project: "alpha" }],
    ["prune", { operation: "prune", criteria: { older_than_days: 1 }, dry_run: false, project: "alpha" }],
  ])("memory_organize %s: refused for a project-limited principal holding the grant; nothing touched", async (_n, args) => {
    const idx = await load({ BPM_ACCESS_POLICY: policyFile(POLICY), BPM_PRINCIPAL: "proj-bulk" });
    const res = await callTool(idx, "memory_organize", args);
    await settle();
    expect(JSON.parse(res.text).error).toMatch(/AccessDenied: principal "proj-bulk" is limited to projects alpha and memory_organize has no project scope/);
    expect(memoryCalls()).toEqual([]);
  });

  it("negative control: the same prune by an any-project admin scrolls and deletes", async () => {
    calls = [];
    const idx = await load({ BPM_ACCESS_POLICY: policyFile(POLICY), BPM_PRINCIPAL: "admin-a" });
    const res = await callTool(idx, "memory_organize", { operation: "prune", criteria: { older_than_days: 1 }, dry_run: false, project: "alpha" });
    await settle();
    expect(res.isError, res.text).toBeFalsy();
    expect(memoryCalls().some((c) => /\/points\/scroll$/.test(c.path))).toBe(true);
  });

  it("negative control: the project-limited principal may still merge a cluster in its own project", async () => {
    searchHits.claude_memories = [hit(1, "alpha one", { project: "alpha" }), hit(2, "alpha two", { project: "alpha" })];
    const idx = await load({ BPM_ACCESS_POLICY: policyFile(POLICY), BPM_PRINCIPAL: "proj-bulk" });
    const res = await callTool(idx, "memory_organize", { operation: "cluster", action: "merge", query: "q", min_cluster_size: 2, project: "alpha" });
    await settle();
    expect(res.isError, res.text).toBeFalsy();
    expect(deleteCalls().length).toBeGreaterThan(0);
    const beta = await callTool(idx, "memory_organize", { operation: "cluster", action: "merge", query: "q", min_cluster_size: 2, project: "beta" });
    expect(JSON.parse(beta.text).error).toMatch(/may not act in project "beta"/);
  });

  it("memory_store supersedes: a target in another project is refused for a project-limited principal; nothing is written", async () => {
    const target = "00000000-0000-4000-8000-000000000077";
    // The stub's point lookup answers any id with a memory in project "beta".
    retrieveProject = "beta";
    const idx = await load({ BPM_ACCESS_POLICY: policyFile(POLICY), BPM_PRINCIPAL: "proj-a" });
    const res = await callTool(idx, "memory_store", { content: "A newer note.", project: "alpha", supersedes: [target] });
    await settle();
    // Answered like a missing id: neither the memory nor its project is revealed.
    expect(JSON.parse(res.text).error).toBe(`SupersedesNotFound: no memory with id ${target}`);
    expect(memoryWrites()).toEqual([]);
    // The audit log keeps the real reason.
    expect(accessAudits()).toContainEqual(expect.objectContaining({ principal: "proj-a", allowed: false, project: "beta" }));
    // Control: a target in its own project is retired.
    retrieveProject = "alpha";
    const ok = await callTool(idx, "memory_store", { content: "A newer note.", project: "alpha", supersedes: [target] });
    await settle();
    expect(ok.isError, ok.text).toBeFalsy();
    expect(memoryWrites().length).toBeGreaterThan(0);
  });

  it("memory_store ignores a caller-chosen last_verified_date without the verify grant", async () => {
    const idx = await load({ BPM_ACCESS_POLICY: policyFile(POLICY), BPM_PRINCIPAL: "agent-a" });
    await callTool(idx, "memory_store", { content: "An agent note.", last_verified_date: "2999-01-01T00:00:00.000Z" });
    const stored = calls.filter((c) => c.collection === "claude_memories" && c.method === "PUT").flatMap((c) => c.body.points.map((pt: any) => pt.payload));
    expect(stored).toHaveLength(1);
    expect(stored[0].last_verified_date).not.toBe("2999-01-01T00:00:00.000Z");
    // Control: admin-a holds verify, so its stamp is kept.
    calls = [];
    const admin = await load({ BPM_ACCESS_POLICY: policyFile(POLICY), BPM_PRINCIPAL: "admin-a" });
    await callTool(admin, "memory_store", { content: "An admin note.", last_verified_date: "2999-01-01T00:00:00.000Z" });
    const stored2 = calls.filter((c) => c.collection === "claude_memories" && c.method === "PUT").flatMap((c) => c.body.points.map((pt: any) => pt.payload));
    expect(stored2[0].last_verified_date).toBe("2999-01-01T00:00:00.000Z");
  });

  it("agent-a may still recall and store (read and write)", async () => {
    const idx = await load({ BPM_ACCESS_POLICY: policyFile(POLICY), BPM_PRINCIPAL: "agent-a" });
    expect((await callTool(idx, "memory_recall", { query: "q" })).text).not.toMatch(/AccessDenied/);
    const stored = await callTool(idx, "memory_store", { content: "A plain fact about the build." });
    expect(stored.isError, stored.text).toBeFalsy();
  });

  it("no policy file, BPM_ACCESS_DEFAULT=admin: the stdio principal keeps every grant, as before 4.0.0", async () => {
    const idx = await load({ BPM_ACCESS_DEFAULT: "admin" });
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

// ── What a session without all_projects reads ──────────────────────────────

describe("without the all_projects grant a project is one project", () => {
  const AGENTS: Array<[string, () => Record<string, string>]> = [
    ["nothing set", () => ({})],
    ["BPM_ACCESS_DEFAULT=agent", () => ({ BPM_ACCESS_DEFAULT: "agent" })],
    ["a policy file", () => ({ BPM_ACCESS_POLICY: policyFile(POLICY), BPM_PRINCIPAL: "agent-a" })],
  ];
  const sessions = (): string => {
    const dir = join(tmp, "sessions");
    mkdirSync(join(dir, "all"), { recursive: true });
    const said = (n: number, cwd: string) => {
      const sessionId = `aaaaaaaa-0000-4000-8000-00000000000${n}`;
      writeFileSync(join(dir, "all", `${sessionId}.jsonl`), JSON.stringify({
        type: "user", sessionId, cwd, timestamp: new Date(Date.now() - 86_400_000).toISOString(), message: { role: "user", content: `quokka number ${n}` },
      }) + "\n");
    };
    said(1, "/work/acme"); said(2, "/work/acme/api"); said(3, "/work/other");
    return dir;
  };
  const found = (text: string): string[] => {
    const r = JSON.parse(text);
    return (r.hits ?? r.sessions).map((h: { session_id: string }) => h.session_id.slice(-1)).sort();
  };

  it.each(AGENTS)("%s: sessions_search and sessions_list refuse the root folder and name the setting", async (_n, env) => {
    const idx = await load({ ...env(), SESSIONS_JSONL_DIR: sessions() });
    for (const project of ["/", "//", "/.", " / ", "\\"]) {
      for (const [tool, args] of [["sessions_search", { query: "quokka" }], ["sessions_list", {}]] as const) {
        const res = await callTool(idx, tool, { ...args, project });
        expect(res.isError, `${tool} ${project}`).toBe(true);
        expect(JSON.parse(res.text).error).toMatch(/has no "all_projects" grant.*BPM_ACCESS_(DEFAULT|POLICY)/);
      }
    }
  });

  it.each(AGENTS)("%s: a named folder is exactly that folder; the start of one finds nothing", async (_n, env) => {
    const idx = await load({ ...env(), SESSIONS_JSONL_DIR: sessions() });
    for (const [tool, args] of [["sessions_search", { query: "quokka" }], ["sessions_list", {}]] as const) {
      expect(found((await callTool(idx, tool, { ...args, project: "/work/acme" })).text), tool).toEqual(["1"]);
      for (const project of ["/w", "/work", "/work/"]) expect(found((await callTool(idx, tool, { ...args, project })).text), `${tool} ${project}`).toEqual([]);
    }
  });

  it("with the grant the start of a folder still matches, and \"/\" is every project", async () => {
    const idx = await load({ BPM_ACCESS_DEFAULT: "admin", SESSIONS_JSONL_DIR: sessions() });
    const search = async (project: string) => found((await callTool(idx, "sessions_search", { query: "quokka", project })).text);
    expect(await search("/work/acme")).toEqual(["1", "2"]);
    expect(await search("/")).toEqual(["1", "2", "3"]);
  });

  const searches = () => calls.filter((c) => /\/points\/search$/.test(c.path));
  it.each(AGENTS)("%s: every search of memory_forget is limited to the session's project and global", async (_n, env) => {
    const idx = await load({ ...env(), CLAUDE_PROJECT: "alpha" });
    const res = await callTool(idx, "memory_forget", { mode: "search", query: "q" });
    expect(JSON.parse(res.text)).toMatchObject({ success: true, searched_projects: ["alpha", "global"] });
    expect(searches().length).toBeGreaterThan(5);
    for (const c of searches()) {
      expect(c.body.filter, c.path).toEqual({ should: [{ key: "project", match: { value: "alpha" } }, { key: "project", match: { value: "global" } }] });
    }
  });

  it("with the grant memory_forget searches every project, as before", async () => {
    const idx = await load({ BPM_ACCESS_DEFAULT: "admin", CLAUDE_PROJECT: "alpha" });
    const res = await callTool(idx, "memory_forget", { mode: "search", query: "q" });
    expect(JSON.parse(res.text).searched_projects).toBeUndefined();
    expect(searches().length).toBeGreaterThan(5);
    for (const c of searches()) expect(c.body.filter, c.path).toBeUndefined();
  });

  it("a refusal names what decides: the setting, or the policy file", () => {
    const why = (env: Record<string, string>) => authorize(stdioPrincipal(loadAccessPolicy(env)), toolAccessRequest("sessions_list", { include_all_projects: true }, "p")).reason;
    expect(why({})).toMatch(/BPM_ACCESS_DEFAULT is not set/);
    expect(why({ BPM_ACCESS_DEFAULT: "agent" })).toMatch(/BPM_ACCESS_DEFAULT=agent decides this/);
    const byFile = why({ BPM_ACCESS_POLICY: policyFile(POLICY), BPM_PRINCIPAL: "agent-a" });
    expect(byFile).toMatch(/BPM_ACCESS_POLICY/);
    expect(byFile).not.toContain("BPM_ACCESS_DEFAULT");
  });
});

// ── The default since 4.0.0 (issue #124) ───────────────────────────────────

describe("neither BPM_ACCESS_POLICY nor BPM_ACCESS_DEFAULT is set", () => {
  const FORGET = { mode: "delete", memory_ids: [ID(1)], confirm: true };
  const NOTE = { content: "The staging host is rebuilt every Monday morning.", type: "fact" };
  /** The projects of the memories written since `calls` was emptied. */
  const storedIn = (): unknown[] => memoryCalls().filter((c) => c.method === "PUT")
    .flatMap((c) => c.body?.points ?? []).filter((p: any) => p.payload?.content === NOTE.content).map((p: any) => p.payload.project);
  async function started(env: Record<string, string>): Promise<{ idx: Index; log: string[] }> {
    for (const k of ["BPM_ACCESS_DEFAULT", "BPM_ACCESS_POLICY", "BPM_PRINCIPAL", "CLAUDE_PROJECT"]) delete process.env[k];
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const idx = await load(env);
      return { idx, log: err.mock.calls.map((c) => c.join(" ")) };
    } finally {
      err.mockRestore();
    }
  }

  it("one line at start names the change and the setting; none when somebody decided", async () => {
    const said = (log: string[]) => log.filter((l) => l.startsWith("Access default"));
    expect(said((await started({})).log)).toEqual([expect.stringMatching(/since 4\.0\.0.*read and write only.*BPM_ACCESS_DEFAULT=admin/)]);
    expect(said((await started({ BPM_ACCESS_DEFAULT: "" })).log)).toHaveLength(1);
    for (const env of [{ BPM_ACCESS_DEFAULT: "admin" }, { BPM_ACCESS_DEFAULT: "agent" }, { BPM_ACCESS_POLICY: policyFile(POLICY), BPM_PRINCIPAL: "agent-a" }]) {
      expect(said((await started(env)).log), JSON.stringify(env)).toEqual([]);
    }
  });

  it("a refused delete names the setting; BPM_ACCESS_DEFAULT=agent refuses without it, and admin deletes", async () => {
    const unset = await callTool((await started({})).idx, "memory_forget", FORGET);
    expect(unset.isError).toBe(true);
    expect(JSON.parse(unset.text).error).toMatch(/^AccessDenied: principal "local" has no "forget" grant.*BPM_ACCESS_DEFAULT=admin/);
    const agent = await callTool((await started({ BPM_ACCESS_DEFAULT: "agent" })).idx, "memory_forget", FORGET);
    expect(JSON.parse(agent.text).error).toMatch(/has no "forget" grant.*BPM_ACCESS_DEFAULT=agent decides this/);
    await settle();
    expect(deleteCalls()).toEqual([]);
    await callTool((await started({ BPM_ACCESS_DEFAULT: "admin" })).idx, "memory_forget", FORGET);
    await settle();
    expect(deleteCalls().length).toBeGreaterThan(0);
  });

  it("a session nobody gave a project stores in no-project, and recalls that and global", async () => {
    const { idx } = await started({ PWD: "/" });
    const r = await callTool(idx, "memory_store", NOTE);
    expect(r.isError, r.text).toBeFalsy();
    await settle();
    expect(storedIn()).toEqual(["no-project"]);
    calls = [];
    const back = await callTool(idx, "memory_recall", { query: "staging host" });
    expect(back.isError, back.text).toBeFalsy();
    const filters = JSON.stringify(calls.filter((c) => /\/points\/search$/.test(c.path)).map((c) => c.body?.filter));
    expect(filters).toContain('"no-project"');
    expect(filters).toContain('"global"');
  });

  it.each([
    ["episode", "episodes", { operation: "start", task: "Rebuild the staging host" }],
    ["learning", "learnings", { operation: "store", content: "The staging host needs a rebuild after an upgrade." }],
    ["procedure", "procedures", { operation: "capture", name: "Rebuild the staging host", steps: [{ step: 1, action: "run the build" }] }],
    ["trajectory", "trajectories", {
      operation: "store", task_description: "Rebuild the staging host", execution_trace: [{ step: 1, action: "run the build", result: "done" }], outcome: { success: true },
    }],
  ])("%s of a session nobody gave a project is stored in no-project too", async (tool, collection, args) => {
    const r = await callTool((await started({ PWD: "/" })).idx, tool, args);
    expect(r.isError, r.text).toBeFalsy();
    await settle();
    const written = calls.filter((c) => c.collection === collection && c.method === "PUT").flatMap((c) => c.body?.points ?? []);
    expect(written.map((p: any) => p.payload.project), r.text).toEqual(["no-project"]);
  });

  it("the administrator guide names every tool and operation that an agent session is refused", async () => {
    const { idx } = await started({});
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    await idx._connectServerForTests(serverT);
    const client = new Client({ name: "access-control-test", version: "0.0.0" });
    await client.connect(clientT);
    const { tools } = await client.listTools();
    await client.close();
    const guide = readFileSync(join(import.meta.dirname, "../../../docs/ADMINISTRATOR.md"), "utf8");
    const list = /An `agent` session is refused:\n([\s\S]*?)\nDo those operations/.exec(guide)![1].split(/^- /m);
    const agent: Principal = { id: "x", via: "stdio", grants: new Set(["read", "write"]), projects: ["*"] };
    const refused = (name: string, use: unknown) => !authorize(agent, toolAccessRequest(name, use, "mine")).allowed;
    const missing: string[] = [];
    for (const { name, inputSchema } of tools) {
      const props = (inputSchema.properties ?? {}) as Record<string, { enum?: string[] }>;
      let uses: Array<Record<string, unknown>> = [{ project: "mine", dry_run: false }];
      for (const key of ["operation", "mode", "action"]) {
        const values = props[key]?.enum;
        if (values) uses = uses.flatMap((u) => values.map((v) => ({ ...u, [key]: v })));
      }
      const line = list.find((l) => l.includes(`\`${name}\``)) ?? "";
      const whole = uses.every((u) => refused(name, u)) || line.includes(`\`${name}\` (all but`);
      for (const use of uses.filter((u) => refused(name, u))) {
        const named = [use.operation, use.mode].some((v) => line.includes(`\`${v}\``));
        if (line === "" || !(whole || named)) missing.push(`${name} ${JSON.stringify(use)}`);
      }
    }
    expect(missing).toEqual([]);
  });

  it("with admin that session stores in global, as before; a named global is refused and not moved", async () => {
    const r = await callTool((await started({ PWD: "/", BPM_ACCESS_DEFAULT: "admin" })).idx, "memory_store", NOTE);
    expect(r.isError, r.text).toBeFalsy();
    await settle();
    expect(storedIn()).toEqual(["global"]);
    calls = [];
    const named = await callTool((await started({ CLAUDE_PROJECT: "global" })).idx, "memory_store", NOTE);
    expect(JSON.parse(named.text).error).toMatch(/has no "global_write" grant.*BPM_ACCESS_DEFAULT=admin/);
    await settle();
    expect(storedIn()).toEqual([]);
  });

  it("only a session that may write in every project but global moves", () => {
    const p = (grants: readonly (typeof OPERATIONS)[number][], projects = ["*"]): Principal => ({ id: "x", via: "stdio", grants: new Set(grants), projects });
    expect(stdioProject("global", false, p(["read", "write"]))).toBe("no-project");
    expect(stdioProject("global", true, p(["read", "write"]))).toBe("global");
    expect(stdioProject("website", false, p(["read", "write"]))).toBe("website");
    expect(stdioProject("global", false, p(["read", "write"], ["alpha"]))).toBe("global");
    expect(stdioProject("global", false, p(["read"]))).toBe("global");
    expect(stdioProject("global", false, p(OPERATIONS))).toBe("global");
  });

  it("the bridge is as before: the operator merges memories, and its store without a project goes to global", async () => {
    const key = randomBytes(24).toString("hex");
    searchHits.claude_memories = [hit(1, "alpha one"), hit(2, "alpha two")];
    const { idx } = await started({ PWD: "/", GOVERNANCE_API_KEY: key });
    const server = createServer((req, res) => { void idx.governanceRequestHandler(req, res); });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const post = async (tool: string, args: unknown) => (await realFetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/tools/call`, {
        method: "POST", headers: { "content-type": "application/json", "x-api-key": key }, body: JSON.stringify({ tool, args }),
      })).json();
      const merged = await post("memory_organize", { operation: "cluster", action: "merge", query: "q", min_cluster_size: 2 });
      expect([merged.error, merged.isError], JSON.stringify(merged)).toEqual([undefined, undefined]);
      const kept = await post("memory_store", NOTE);
      expect([kept.error, kept.isError], JSON.stringify(kept)).toEqual([undefined, undefined]);
      await settle();
      expect(deleteCalls().length).toBeGreaterThan(0);
      expect(storedIn()).toEqual(["global"]);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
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

  it("concurrent requests keep their own principals: n8n's merge is refused while the operator's runs", async () => {
    searchHits.claude_memories = [hit(1, "alpha one"), hit(2, "alpha two")];
    await start();
    const args = { operation: "cluster", action: "merge", query: "q", min_cluster_size: 2 };
    const results = await Promise.all([
      post("/tools/call", N8N, { tool: "memory_organize", args }),
      post("/tools/call", OPERATOR, { tool: "memory_organize", args }),
      post("/tools/call", N8N, { tool: "memory_organize", args }),
      post("/tools/call", OPERATOR, { tool: "memory_recall", args: { query: "q" } }),
    ]);
    expect(results.map((r) => r.status)).toEqual([403, 200, 403, 200]);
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
