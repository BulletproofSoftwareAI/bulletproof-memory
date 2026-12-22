// Rollback: retire memories by predicate, with undo (OWASP AMG P2 item 15; spec
// docs/specs/2026-12-19-amg-rollback-spec.md). Ledger done check (D6.1):
//   "retire-by-predicate then undo returns the same id set; recall excludes retired memories"
//
// Drives the real governance bridge handler (POST /memory/rollback) over a loopback
// socket against the stateful in-memory Qdrant stub, then memory_recall against the
// same store. Postgres env is cleared, so the cold tier is off here; the cold branch is
// covered with a fake cold store at the bottom.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createServer, request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { randomBytes } from "node:crypto";
import { createQdrantStub, OLLAMA_URL, QDRANT_URL, type QdrantStub } from "./helpers/qdrant-erasure-stub.js";

type Index = typeof import("../src/index.js");
const KEY = `test-governance-${randomBytes(12).toString("hex")}`;
const ENV_KEYS = [
  "GOVERNANCE_API_KEY", "QDRANT_URL", "OLLAMA_URL", "RERANK_ENABLED", "CLAUDE_PROJECT",
  "CLAUDE_MEMORY_PG_USER", "CLAUDE_MEMORY_PG_DB", "CLAUDE_MEMORY_PG_PASSWORD", "CLAUDE_MEMORY_PG_HOST",
  "STAGE_8_DUAL_WRITE", "CLAUDE_MEMORY_POLARITY_MODE",
] as const;
const saved: Record<string, string | undefined> = {};

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const PROJECT = "rollback-test";
const IN_WINDOW = "2026-12-18T10:00:00.000Z";

let stub: QdrantStub;
let idx: Index;
let server: Server;
let base = "";

function seed(): void {
  const mem = (n: number, extra: Record<string, unknown>) => ({
    content: `memory ${n}`, project: PROJECT, type: "fact", created_at: IN_WINDOW, source: "tool:web", ...extra,
  });
  stub.col("claude_memories").set(id(1), mem(1, {}));
  stub.col("claude_memories").set(id(2), mem(2, { created_at: "2026-12-18T11:00:00Z" }));
  stub.col("memories_hot").set(id(2), mem(2, { created_at: "2026-12-18T11:00:00Z", tier: "hot" }));  // a second copy
  stub.col("claude_memories").set(id(3), mem(3, { created_at: "2026-12-01T00:00:00Z" }));            // before the window
  stub.col("claude_memories").set(id(4), mem(4, { source: "user" }));                                // another source
  stub.col("claude_memories").set(id(5), mem(5, { status: "superseded", superseded_by: id(4) }));   // already retired by supersession
  stub.col("short_term_memory").set(id(6), mem(6, { created_at: "2026-12-18T12:30:00+00:00" }));    // another tier, other ISO spelling
  stub.col("claude_memories").set(id(7), mem(7, { created_at: "not a date" }));                      // unparseable: never time-matched
}

// node:http, not fetch: the Qdrant stub replaces globalThis.fetch.
const post = (body: unknown, key: string | null = KEY): Promise<{ status: number; body: any }> =>
  new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = httpRequest(`${base}/memory/rollback`, {
      method: "POST",
      headers: { "content-type": "application/json", "content-length": Buffer.byteLength(data), ...(key === null ? {} : { "x-api-key": key }) },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let parsed: any = text;
        try { parsed = JSON.parse(text); } catch { /* keep text */ }
        resolve({ status: res.statusCode ?? 0, body: parsed });
      });
    });
    req.on("error", reject);
    req.end(data);
  });
const call = post;

const PRED = { source: "tool:web", created_after: "2026-12-18T00:00:00Z" };
const retire = (extra: Record<string, unknown> = {}) =>
  call({ operation: "retire", predicate: PRED, actor: "agentdr:playbook-7", reason: "poisoned web tool output", ...extra });

const auditRows = (action: string) => [...stub.col("audit_log").values()].filter((p) => p.action === action);
const snapshot = () => JSON.stringify(Object.fromEntries(
  ["claude_memories", "memories_hot", "short_term_memory"].map((c) => [c, [...stub.col(c)].sort()]),
));

beforeAll(async () => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  for (const k of ENV_KEYS) delete process.env[k];
  process.env.GOVERNANCE_API_KEY = KEY;
  process.env.QDRANT_URL = QDRANT_URL;
  process.env.OLLAMA_URL = OLLAMA_URL;
  process.env.RERANK_ENABLED = "false";
  process.env.CLAUDE_PROJECT = PROJECT;
  stub = createQdrantStub();
  stub.install();
  vi.resetModules();
  idx = await import("../src/index.js");
  server = createServer((req, res) => { void idx.governanceRequestHandler(req, res); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  stub.restore();
  for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  vi.resetModules();
});

beforeEach(() => { for (const c of Object.keys(stub.store)) stub.store[c].clear(); seed(); });
afterEach(() => { stub.searchHits = {}; });

describe("POST /memory/rollback: retire by predicate, then undo (ledger D6.1)", () => {
  it("retire then undo returns the same id set, across tiers, and undo restores every copy", async () => {
    const before = snapshot();
    const r = await retire();
    expect(r.status).toBe(200);
    expect(r.body.success).toBe(true);
    expect(r.body.retired).toEqual([id(1), id(2), id(6)]);
    expect(r.body.rollback_id).toMatch(/^[0-9a-f-]{36}$/);
    // every copy is retired, including the hot copy of id 2
    for (const [c, n] of [["claude_memories", 1], ["claude_memories", 2], ["memories_hot", 2], ["short_term_memory", 6]] as const) {
      const p = stub.col(c).get(id(n))!;
      expect(p.status, `${c}/${n}`).toBe("retired");
      expect(p.retired_by_rollback).toBe(r.body.rollback_id);
      expect(p.retired_by).toBe("agentdr:playbook-7");
      expect(p.retired_reason).toBe("poisoned web tool output");
    }
    expect(r.body.copies).toEqual({ claude_memories: 2, memories_hot: 1, short_term_memory: 1 });

    const u = await call({ operation: "undo", rollback_id: r.body.rollback_id, actor: "operator:alice" });
    expect(u.status).toBe(200);
    expect(u.body.restored).toEqual(r.body.retired);       // the done check: same id set
    for (const [c, n] of [["claude_memories", 1], ["claude_memories", 2], ["memories_hot", 2], ["short_term_memory", 6]] as const) {
      const p = stub.col(c).get(id(n))!;
      for (const k of ["status", "retired_by_rollback", "retired_at", "retired_by", "retired_reason"]) expect(p[k], `${c}/${n} ${k}`).toBeUndefined();
      expect(p.restored_by).toBe("operator:alice");
      expect(p.restored_from_rollback).toBe(r.body.rollback_id);
    }
    // apart from the restored_* stamps, the store is back where it started
    const strip = (s: string) => JSON.stringify(JSON.parse(s), (k, v) => (k.startsWith("restored_") ? undefined : v));
    expect(strip(snapshot())).toBe(strip(before));
  });

  it("negative controls: other sources, memories before the window, superseded and undated memories are untouched", async () => {
    const r = await retire();
    for (const n of [3, 4, 7]) expect(stub.col("claude_memories").get(id(n))!.status, `id ${n}`).toBeUndefined();
    const sup = stub.col("claude_memories").get(id(5))!;
    expect(sup.status).toBe("superseded");
    expect(sup.retired_by_rollback).toBeUndefined();
    await call({ operation: "undo", rollback_id: r.body.rollback_id, actor: "operator:alice" });
    expect(stub.col("claude_memories").get(id(5))!.status).toBe("superseded"); // undo never revives a superseded memory
  });

  it("recall excludes a retired memory and returns it again after undo", async () => {
    stub.searchHits = { claude_memories: [id(1), id(3)] };
    const recallIds = async () => {
      const res: any = await idx.handleMemoryRecall({ query: "memory", limit: 10, project: PROJECT } as any);
      const body = JSON.parse(res.content[0].text);
      return (body.memories ?? []).map((m: any) => String(m.id));
    };
    expect(await recallIds()).toEqual(expect.arrayContaining([id(1), id(3)]));
    const r = await retire();
    const during = await recallIds();
    expect(during).not.toContain(id(1));
    expect(during).toContain(id(3));                       // control: an unretired hit still returns
    // include_superseded does not bring a rolled-back memory back
    const withSup: any = await idx.handleMemoryRecall({ query: "memory", limit: 10, project: PROJECT, include_superseded: true } as any);
    expect(JSON.parse(withSup.content[0].text).memories.map((m: any) => String(m.id))).not.toContain(id(1));
    await call({ operation: "undo", rollback_id: r.body.rollback_id, actor: "operator:alice" });
    expect(await recallIds()).toContain(id(1));
  });

  it("dry_run lists what would be retired and changes nothing", async () => {
    const before = snapshot();
    const r = await retire({ dry_run: true });
    expect(r.status).toBe(200);
    expect(r.body.dry_run).toBe(true);
    expect(r.body.rollback_id).toBeNull();
    expect(r.body.retired).toEqual([id(1), id(2), id(6)]);
    expect(snapshot()).toBe(before);
  });

  it("more matches than max is refused with nothing retired (409)", async () => {
    const before = snapshot();
    const r = await retire({ max: 2 });
    expect(r.status).toBe(409);
    expect(r.body.error).toMatch(/TooMany/);
    expect(snapshot()).toBe(before);
  });

  it("an explicit id list retires exactly those ids", async () => {
    const r = await call({ operation: "retire", predicate: { ids: [id(4), id(3)] }, actor: "agentdr", reason: "planted memory" });
    expect(r.status).toBe(200);
    expect(r.body.retired).toEqual([id(3), id(4)]);
    expect(stub.col("claude_memories").get(id(1))!.status).toBeUndefined();
  });

  it("a second rollback never re-retires a memory, and undoing one leaves the other's retirements in place", async () => {
    const a = await call({ operation: "retire", predicate: { ids: [id(1)] }, actor: "agentdr", reason: "a" });
    const b = await retire();
    expect(b.body.retired).toEqual([id(2), id(6)]);       // id 1 is already retired by a
    expect(stub.col("claude_memories").get(id(1))!.retired_by_rollback).toBe(a.body.rollback_id);
    const ub = await call({ operation: "undo", rollback_id: b.body.rollback_id, actor: "op" });
    expect(ub.body.restored).toEqual([id(2), id(6)]);
    expect(stub.col("claude_memories").get(id(1))!.status).toBe("retired");
  });

  it("get and list report a rollback; undo twice is 404 the second time", async () => {
    const r = await retire();
    const g = await call({ operation: "get", rollback_id: r.body.rollback_id });
    expect(g.status).toBe(200);
    expect(g.body.retired).toEqual(r.body.retired);
    expect(g.body.retired_by).toBe("agentdr:playbook-7");
    const l = await call({ operation: "list" });
    expect(l.body.rollbacks.map((x: any) => x.rollback_id)).toContain(r.body.rollback_id);
    expect((await call({ operation: "undo", rollback_id: r.body.rollback_id, actor: "op" })).status).toBe(200);
    const again = await call({ operation: "undo", rollback_id: r.body.rollback_id, actor: "op" });
    expect(again.status).toBe(404);
    expect((await call({ operation: "get", rollback_id: r.body.rollback_id })).status).toBe(404);
  });

  it("writes an audit record naming the actor, the predicate and the ids, for retire and for undo", async () => {
    const r = await retire();
    await call({ operation: "undo", rollback_id: r.body.rollback_id, actor: "operator:alice" });
    const [ret] = auditRows("rollback_retire");
    expect(ret.details).toMatchObject({ rollback_id: r.body.rollback_id, actor: "agentdr:playbook-7", memory_ids: r.body.retired, count: 3 });
    expect(ret.details.predicate).toEqual(PRED);
    const [und] = auditRows("rollback_undo");
    expect(und.details).toMatchObject({ rollback_id: r.body.rollback_id, actor: "operator:alice", memory_ids: r.body.retired });
  });

  it.each([
    ["an empty predicate", { operation: "retire", predicate: {}, actor: "a", reason: "r" }],
    ["only an upper time bound", { operation: "retire", predicate: { created_before: "2026-12-18T00:00:00Z" }, actor: "a", reason: "r" }],
    ["a reversed window", { operation: "retire", predicate: { source: "x", created_after: "2026-12-19T00:00:00Z", created_before: "2026-12-18T00:00:00Z" }, actor: "a", reason: "r" }],
    ["no actor", { operation: "retire", predicate: PRED, reason: "r" }],
    ["a blank actor", { operation: "retire", predicate: PRED, actor: "  ", reason: "r" }],
    ["no reason", { operation: "retire", predicate: PRED, actor: "a" }],
    ["an unknown predicate key", { operation: "retire", predicate: { ...PRED, content: "x" }, actor: "a", reason: "r" }],
    ["a malformed id", { operation: "retire", predicate: { ids: ["not-an-id"] }, actor: "a", reason: "r" }],
    ["a bad date", { operation: "retire", predicate: { source: "x", created_after: "yesterday" }, actor: "a", reason: "r" }],
    ["max over the hard ceiling", { operation: "retire", predicate: PRED, actor: "a", reason: "r", max: 10_001 }],
    ["an unknown operation", { operation: "purge" }],
    ["undo without an actor", { operation: "undo", rollback_id: id(9) }],
    ["undo with a non-uuid id", { operation: "undo", rollback_id: "x", actor: "a" }],
  ])("refuses %s with 400 and changes nothing", async (_name, body) => {
    const before = snapshot();
    const r = await call(body);
    expect(r.status).toBe(400);
    expect(snapshot()).toBe(before);
  });

  it("refuses a request without the governance key (401) and changes nothing", async () => {
    const before = snapshot();
    for (const key of [null, "wrong"]) {
      const r = await post({ operation: "retire", predicate: PRED, actor: "a", reason: "r" }, key);
      expect(r.status).toBe(401);
    }
    expect(snapshot()).toBe(before);
  });

  it("is not an MCP tool: a model cannot drive a bulk retirement", async () => {
    const { callTool } = await import("./helpers/qdrant-erasure-stub.js");
    // The SDK answers an unregistered tool with an error result (or a thrown McpError).
    const r = await callTool("memory_rollback", { operation: "list" }).catch((e: Error) => ({ isError: true, text: e.message }));
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/memory_rollback/);
  });
});

describe("review fixes (Claude Opus review of PR #111)", () => {
  // BLOCKER-1: supersession must not be a way to revive a rolled-back memory.
  it("memory_supersede link and undo refuse a retired memory, and memory_store cannot supersede one", async () => {
    const { callTool } = await import("./helpers/qdrant-erasure-stub.js");
    const r = await call({ operation: "retire", predicate: { ids: [id(1)] }, actor: "agentdr", reason: "planted" });
    expect(r.status).toBe(200);
    const link = await callTool("memory_supersede", { operation: "link", new_id: id(4), old_ids: [id(1)] });
    expect(link.isError).toBe(true);
    expect(link.text).toMatch(/retired by a rollback/);
    const asSuccessor = await callTool("memory_supersede", { operation: "link", new_id: id(1), old_ids: [id(4)] });
    expect(asSuccessor.isError).toBe(true);
    expect(stub.col("claude_memories").get(id(4))!.status).toBeUndefined(); // the good memory is not hidden
    const undo = await callTool("memory_supersede", { operation: "undo", id: id(1) });
    expect(undo.isError).toBe(true);
    const stored = await callTool("memory_store", { content: "replacement", supersedes: [id(1)], project: PROJECT });
    expect(stored.isError).toBe(true);
    expect(stub.col("claude_memories").get(id(1))).toMatchObject({ status: "retired", retired_by_rollback: r.body.rollback_id });
    // and the rollback still owns it: undo works
    const u = await call({ operation: "undo", rollback_id: r.body.rollback_id, actor: "op" });
    expect(u.body.restored).toEqual([id(1)]);
  });

  it("a retired memory whose status another writer overwrote stays hidden, and undo leaves that status alone", async () => {
    stub.searchHits = { claude_memories: [id(1), id(3)] };
    const r = await call({ operation: "retire", predicate: { ids: [id(1)] }, actor: "agentdr", reason: "planted" });
    // e.g. a contradiction resolution writes status "superseded" over "retired"
    stub.col("claude_memories").set(id(1), { ...stub.col("claude_memories").get(id(1))!, status: "superseded", superseded_by: id(3) });
    const rec: any = await idx.handleMemoryRecall({ query: "memory", limit: 10, project: PROJECT, include_superseded: true } as any);
    expect(JSON.parse(rec.content[0].text).memories.map((m: any) => String(m.id))).not.toContain(id(1));
    expect((await call({ operation: "get", rollback_id: r.body.rollback_id })).body.retired).toEqual([id(1)]);
    const u = await call({ operation: "undo", rollback_id: r.body.rollback_id, actor: "op" });
    expect(u.body.restored).toEqual([id(1)]);
    const p = stub.col("claude_memories").get(id(1))!;
    expect(p.status).toBe("superseded");
    expect(p.retired_by_rollback).toBeUndefined();
  });

  // MAJOR-1: a time-bounded selection that cannot be read to its end is refused, not half-done.
  it("a time-bounded predicate whose scan is cut off is refused (ScanIncomplete) with nothing written", async () => {
    const rb = await import("../src/rollback.js");
    const writes: string[] = [];
    const deps = {
      collections: ["claude_memories"],
      scroll: async () => ({ points: [{ id: id(1), payload: { created_at: IN_WINDOW } }], truncated: true }),
      setPayload: async (c: string) => { writes.push(c); }, deleteKeys: async () => {},
      cold: null, audit: async () => true, journal: () => {}, now: () => IN_WINDOW, newId: () => id(98),
    };
    const err = await rb.retireByPredicate(deps, { predicate: { created_after: "2026-12-18T00:00:00Z" }, actor: "a", reason: "r" }).catch((e) => e);
    expect(err).toBeInstanceOf(rb.RollbackError);
    expect(err.code).toBe("ScanIncomplete");
    expect(writes).toEqual([]);
  });

  // MAJOR-2: a retire that fails part-way answers its rollback id and what it retired, audited, and undo restores it.
  it("a retire that fails part-way answers 500 with the rollback id and the partial set, and undo restores it", async () => {
    const inner = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/collections/memories_hot/points/payload") && !url.includes("/delete") && String(init?.body ?? "").includes("\"retired\"")) {
        return new Response(JSON.stringify({ status: { error: "timeout" } }), { status: 500, headers: { "Content-Type": "application/json" } });
      }
      return inner(input, init);
    }) as typeof fetch;
    let r: { status: number; body: any };
    try { r = await retire(); } finally { globalThis.fetch = inner; }
    expect(r.status).toBe(500);
    expect(r.body.error).toMatch(/Partial/);
    expect(r.body.rollback_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(r.body.retired_so_far).toEqual([id(1), id(2)]); // claude_memories was written before memories_hot failed
    expect(auditRows("rollback_retire_started")[0].details).toMatchObject({ rollback_id: r.body.rollback_id, memory_ids: [id(1), id(2), id(6)] });
    expect(auditRows("rollback_retire_failed")[0].details).toMatchObject({ rollback_id: r.body.rollback_id });
    const u = await call({ operation: "undo", rollback_id: r.body.rollback_id, actor: "op" });
    expect(u.body.restored).toEqual([id(1), id(2)]);
    for (const n of [1, 2]) expect(stub.col("claude_memories").get(id(n))!.status).toBeUndefined();
  });

  it("a successful retire reports that its audit records were written", async () => {
    expect((await retire()).body.audit_recorded).toBe(true);
  });

  // MAJOR-3: retries and overlap.
  it("a retire repeated with the same request_id answers the same rollback instead of an empty one", async () => {
    const a = await retire({ request_id: "case-42/step-3" });
    const b = await retire({ request_id: "case-42/step-3" });
    expect(b.status).toBe(200);
    expect(b.body.replayed).toBe(true);
    expect(b.body.rollback_id).toBe(a.body.rollback_id);
    expect(b.body.retired).toEqual(a.body.retired);
    const u = await call({ operation: "undo", rollback_id: a.body.rollback_id, actor: "op" });
    expect(u.body.restored).toEqual(a.body.retired);
    for (const [c, n] of [["claude_memories", 1], ["memories_hot", 2]] as const) expect(stub.col(c).get(id(n))!.retired_request_id).toBeUndefined();
  });

  it("overlapping retires are serialised: no memory's copies are split between two rollbacks", async () => {
    const [a, b] = await Promise.all([retire(), call({ operation: "retire", predicate: { ids: [id(2), id(4)] }, actor: "b", reason: "b" })]);
    expect([a.status, b.status]).toEqual([200, 200]);
    const owners = (n: number) => new Set(["claude_memories", "memories_hot"].map((c) => stub.col(c).get(id(n))?.retired_by_rollback).filter(Boolean));
    expect(owners(2).size).toBe(1);
    expect(new Set([...a.body.retired, ...b.body.retired]).size).toBe(a.body.retired.length + b.body.retired.length);
  });

  // Minor findings
  it("dry-run previews are credential-masked, ids are canonical, and memories the retired ones superseded are reported", async () => {
    const token = ["ghp_", "ABCDEFGHIJKLMNOPQRSTUVWXYZ", "abcdef12345"].join("");
    stub.col("claude_memories").set(id(10), { content: `token ${token}`, source: "tool:web", created_at: IN_WINDOW, supersedes: [id(4)] });
    const dry = await retire({ dry_run: true });
    expect(JSON.stringify(dry.body)).not.toContain(token);
    expect(dry.body.still_superseded).toEqual([id(4)]);
    const upper = await call({ operation: "retire", predicate: { ids: [id(1).toUpperCase()] }, actor: "a", reason: "r" });
    expect(upper.body.retired).toEqual([id(1)]);
    expect((await call({ operation: "retire", predicate: { ids: ["9007199254740993"] }, actor: "a", reason: "r" })).status).toBe(400);
  });
});

describe("review fixes, round 2 (Claude Opus review of PR #111 at cccd8ce)", () => {
  /** Fail the first `retired` payload write to memories_hot, as a store timeout would. */
  async function withHotWriteFailingOnce<T>(fn: () => Promise<T>): Promise<T> {
    const inner = globalThis.fetch;
    let failed = false;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (!failed && url.includes("/collections/memories_hot/points/payload") && !url.includes("/delete") && String(init?.body ?? "").includes("\"retired\"")) {
        failed = true;
        return new Response(JSON.stringify({ status: { error: "timeout" } }), { status: 500, headers: { "Content-Type": "application/json" } });
      }
      return inner(input, init);
    }) as typeof fetch;
    try { return await fn(); } finally { globalThis.fetch = inner; }
  }

  // MAJOR-A: a retry after a part-way failure must finish the job, not report success over live copies.
  it("a retry with the same request_id after a part-way failure retires what is still live, under the same rollback", async () => {
    const first = await withHotWriteFailingOnce(() => retire({ request_id: "case-7" }));
    expect(first.status).toBe(500);
    expect(first.body.retired_so_far).toEqual([id(1), id(2)]);
    expect(stub.col("memories_hot").get(id(2))!.status).toBeUndefined(); // the failure left this copy live

    const retry = await retire({ request_id: "case-7" });
    expect(retry.status).toBe(200);
    expect(retry.body).toMatchObject({ replayed: true, rollback_id: first.body.rollback_id, resumed: [id(2), id(6)], retired: [id(1), id(2), id(6)], matched: 3 });
    for (const [c, n] of [["claude_memories", 1], ["claude_memories", 2], ["memories_hot", 2], ["short_term_memory", 6]] as const) {
      expect(stub.col(c).get(id(n)), `${c} ${n}`).toMatchObject({ status: "retired", retired_by_rollback: first.body.rollback_id });
    }
    stub.searchHits = { claude_memories: [id(1), id(2), id(3)], memories_hot: [id(2)], short_term_memory: [id(6)] };
    const rec: any = await idx.handleMemoryRecall({ query: "memory", limit: 10, project: PROJECT } as any);
    const got = JSON.parse(rec.content[0].text).memories.map((m: any) => String(m.id));
    for (const n of [1, 2, 6]) expect(got).not.toContain(id(n));
    expect(got).toContain(id(3)); // control: recall still answers
    const u = await call({ operation: "undo", rollback_id: first.body.rollback_id, actor: "op" });
    expect(u.body.restored).toEqual([id(1), id(2), id(6)]);
  });

  it("a request_id reused with a different predicate is refused (409 RequestConflict), retiring nothing", async () => {
    const a = await retire({ request_id: "case-8" });
    const before = snapshot();
    const b = await call({ operation: "retire", predicate: { ids: [id(4)] }, actor: "a", reason: "r", request_id: "case-8" });
    expect(b.status).toBe(409);
    expect(b.body.error).toMatch(/RequestConflict/);
    expect(snapshot()).toBe(before);
    // the same predicate spelled differently (key order, array order, instant format) is the same request
    const c = await call({ operation: "retire", predicate: { created_after: "2026-12-18T00:00:00.000+00:00", source: "tool:web" }, actor: "agentdr", reason: "planted", request_id: "case-8" });
    expect(c.status).toBe(200);
    expect(c.body).toMatchObject({ replayed: true, rollback_id: a.body.rollback_id });
  });

  // MAJOR-B (rollback side): a whole-payload write from an older snapshot that lands after the retire.
  it("a stale whole-payload write that drops the retirement during the retire is re-checked and re-retired", async () => {
    const inner = globalThis.fetch;
    let raced = false;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const res = await inner(input, init);
      const url = String(input);
      if (!raced && url.includes("/collections/memories_hot/points/payload") && String(init?.body ?? "").includes("\"retired\"")) {
        raced = true; // a tier job's PUT of a snapshot read before the retire
        const p = { ...stub.col("claude_memories").get(id(1))! };
        for (const k of ["status", "retired_by_rollback", "retired_at", "retired_by", "retired_reason"]) delete p[k];
        stub.col("claude_memories").set(id(1), p);
      }
      return res;
    }) as typeof fetch;
    let r: { status: number; body: any };
    try { r = await retire(); } finally { globalThis.fetch = inner; }
    expect(raced).toBe(true);
    expect(r.status).toBe(200);
    expect(r.body.incomplete).toBeUndefined();
    expect(stub.col("claude_memories").get(id(1))).toMatchObject({ status: "retired", retired_by_rollback: r.body.rollback_id });
  });

  it("a stale write that puts the retirement back during the undo is re-checked and undone", async () => {
    const r = await retire();
    const stale = { ...stub.col("claude_memories").get(id(1))! };
    const inner = globalThis.fetch;
    let raced = false;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const res = await inner(input, init);
      if (!raced && String(input).includes("/collections/short_term_memory/points/payload/delete")) {
        raced = true;
        stub.col("claude_memories").set(id(1), stale);
      }
      return res;
    }) as typeof fetch;
    try { expect((await call({ operation: "undo", rollback_id: r.body.rollback_id, actor: "op" })).status).toBe(200); } finally { globalThis.fetch = inner; }
    expect(raced).toBe(true);
    expect(stub.col("claude_memories").get(id(1))!.retired_by_rollback).toBeUndefined();
    expect(stub.col("claude_memories").get(id(1))!.status).toBeUndefined();
  });

  it("a read-back failure after the writes still answers the rollback id (500 Partial)", async () => {
    const rb = await import("../src/rollback.js");
    const deps = {
      collections: ["c"],
      scroll: async (_c: string, filter: unknown) => {
        const f = JSON.stringify(filter);
        if (f.includes("\"key\":\"retired_by_rollback\",\"match\"")) throw new Error("read timeout");
        if (f.includes("has_id")) return { points: [], truncated: false }; // the re-check: nothing live
        return { points: [{ id: id(1), payload: { source: "s" } }], truncated: false };
      },
      setPayload: async () => {}, deleteKeys: async () => {},
      cold: null, audit: async () => true, journal: () => {}, now: () => IN_WINDOW, newId: () => id(97),
    };
    const err = await rb.retireByPredicate(deps, { predicate: { source: "s" }, actor: "a", reason: "r" }).catch((e) => e);
    expect(err).toBeInstanceOf(rb.RollbackError);
    expect(err.code).toBe("Partial");
    expect(err.detail.rollback_id).toBe(id(97));
  });

  it("time bounds must be ISO 8601 date-times with a zone", async () => {
    for (const bad of ["2026-12-18", "2026-12-18T00:00:00", "Dec 18 2026", "2026-12-18 00:00:00Z"]) {
      const r = await call({ operation: "retire", predicate: { source: "tool:web", created_after: bad }, actor: "a", reason: "r", dry_run: true });
      expect(r.status, bad).toBe(400);
    }
    for (const good of ["2026-12-18T00:00:00Z", "2026-12-18T00:00Z", "2026-12-18T00:00:00.123+05:30"]) {
      const r = await call({ operation: "retire", predicate: { source: "tool:web", created_after: good }, actor: "a", reason: "r", dry_run: true });
      expect(r.status, good).toBe(200);
    }
  });
});

describe("review fixes, round 3 (Claude Opus review of PR #111 at e2720a2)", () => {
  it("MINOR-1: a retry also retires copies of the rollback's ids that the predicate no longer selects", async () => {
    // Copies can differ: id 2's hot copy lacks `source`, so the predicate never selects it.
    const hot = { ...stub.col("memories_hot").get(id(2))! };
    delete hot.source;
    stub.col("memories_hot").set(id(2), hot);
    const inner = globalThis.fetch;
    let failed = false;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (!failed && url.includes("/collections/memories_hot/points/payload") && !url.includes("/delete") && String(init?.body ?? "").includes("\"retired\"")) {
        failed = true;
        return new Response(JSON.stringify({ status: { error: "timeout" } }), { status: 500, headers: { "Content-Type": "application/json" } });
      }
      return inner(input, init);
    }) as typeof fetch;
    let first: { status: number; body: any };
    try { first = await retire({ request_id: "case-r3-1" }); } finally { globalThis.fetch = inner; }
    expect(first.status).toBe(500);
    const retry = await retire({ request_id: "case-r3-1" });
    expect(retry.status).toBe(200);
    expect(retry.body.resumed).toContain(id(2));
    expect(stub.col("memories_hot").get(id(2))).toMatchObject({ status: "retired", retired_by_rollback: first.body.rollback_id });
  });

  it("MINOR-2: a retry of a request that succeeded does not reach memories written since", async () => {
    const a = await retire({ request_id: "case-r3-2" });
    stub.col("claude_memories").set(id(9), { content: "new web note", source: "tool:web", created_at: "2099-01-01T00:00:00.000Z", project: PROJECT });
    const b = await retire({ request_id: "case-r3-2" });
    expect(b.status).toBe(200);
    expect(b.body).toMatchObject({ replayed: true, rollback_id: a.body.rollback_id, resumed: [] });
    expect(stub.col("claude_memories").get(id(9))!.status).toBeUndefined();
  });

  it("MINOR-4: an undo that cannot win its re-checks says which ids are still hidden", async () => {
    const r = await retire();
    const stale = { ...stub.col("claude_memories").get(id(1))! };
    const inner = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const res = await inner(input, init);
      if (String(input).includes("/collections/short_term_memory/points/payload/delete")) stub.col("claude_memories").set(id(1), stale);
      return res;
    }) as typeof fetch;
    let u: { status: number; body: any };
    try { u = await call({ operation: "undo", rollback_id: r.body.rollback_id, actor: "op" }); } finally { globalThis.fetch = inner; }
    expect(u.status).toBe(200);
    expect(u.body.incomplete).toEqual([id(1)]);
    expect(auditRows("rollback_undo")[0].details).toMatchObject({ incomplete: [id(1)] });
  });

  it("carryRetirement: current copies decide; no copy keeps the snapshot; two rollbacks' keys never mix", async () => {
    const rb = await import("../src/rollback.js");
    const old = { content: "x", status: "retired", retired_by_rollback: "rb-1", retired_request_id: "case-1", retired_request_sha256: "h1" };
    expect(rb.carryRetirement(old, [null, null])).toEqual(old); // a missing copy is no proof of an undo
    expect(rb.carryRetirement(old, [{ content: "x" }, null])).toEqual({ content: "x" }); // undone since
    expect(rb.carryRetirement({ content: "x", status: "superseded" }, [{}])).toEqual({ content: "x", status: "superseded" });
    const now = { status: "retired", retired_by_rollback: "rb-2", retired_at: "t2", retired_by: "b", retired_reason: "r2" };
    expect(rb.carryRetirement(old, [null, now])).toEqual({ content: "x", ...now }); // no case-1 request id under rb-2
  });

  it("NITs: duplicate array entries hash alike; impossible dates and sub-millisecond fractions are refused", async () => {
    const a = await call({ operation: "retire", predicate: { ids: [id(1), id(1)] }, actor: "a", reason: "r", request_id: "case-r3-5" });
    const b = await call({ operation: "retire", predicate: { ids: [id(1)] }, actor: "a", reason: "r", request_id: "case-r3-5" });
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(b.body.replayed).toBe(true);
    for (const bad of ["2026-02-30T00:00:00Z", "2026-12-18T00:00:00.123456Z"]) {
      const r = await call({ operation: "retire", predicate: { source: "tool:web", created_after: bad }, actor: "a", reason: "r", dry_run: true });
      expect(r.status, bad).toBe(400);
    }
  });
});


describe("follow-up: a retry after a part-way failure retires undated memories too (round-4 minor)", () => {
  it("a memory with no created_at named by the predicate is retired by the retry", async () => {
    // id 8: no created_at (legacy or imported), only copy in short_term_memory.
    stub.col("short_term_memory").set(id(8), { content: "poison, no created_at", source: "tool:web", project: PROJECT });
    const inner = globalThis.fetch;
    let failed = false;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (!failed && url.includes("/collections/memories_hot/points/payload") && !url.includes("/delete") && String(init?.body ?? "").includes("\"retired\"")) {
        failed = true;
        return new Response(JSON.stringify({ status: { error: "timeout" } }), { status: 500, headers: { "Content-Type": "application/json" } });
      }
      return inner(input, init);
    }) as typeof fetch;
    const pred = { ids: [id(1), id(8)] };
    let first: { status: number; body: any };
    try { first = await call({ operation: "retire", predicate: pred, actor: "agentdr", reason: "planted", request_id: "case-undated" }); } finally { globalThis.fetch = inner; }
    expect(first.status).toBe(500);
    expect(stub.col("short_term_memory").get(id(8))!.status).toBeUndefined();

    const retry = await call({ operation: "retire", predicate: pred, actor: "agentdr", reason: "planted", request_id: "case-undated" });
    expect(retry.status).toBe(200);
    expect(retry.body.resumed).toContain(id(8));
    expect(stub.col("short_term_memory").get(id(8))).toMatchObject({ status: "retired", retired_by_rollback: first.body.rollback_id });
  });

  it("control: a dated memory written after the first attempt is still not reached by the retry", async () => {
    const a = await retire({ request_id: "case-undated-2" });
    stub.col("claude_memories").set(id(9), { content: "new web note", source: "tool:web", created_at: "2099-01-01T00:00:00.000Z", project: PROJECT });
    stub.col("claude_memories").set(id(10), { content: "undated web note", source: "tool:web", project: PROJECT }); // no created_at: the time-bounded predicate never selects it
    const b = await retire({ request_id: "case-undated-2" });
    expect(b.body).toMatchObject({ replayed: true, rollback_id: a.body.rollback_id, resumed: [] });
    expect(stub.col("claude_memories").get(id(9))!.status).toBeUndefined();
    expect(stub.col("claude_memories").get(id(10))!.status).toBeUndefined();
  });
});


describe("follow-up review fix: a retry reads its whole selection (Opus review of #113 at bd6fb16)", () => {
  it("new matching memories after the first attempt do not crowd out older matches the retry must retire", async () => {
    stub.col("short_term_memory").set(id(8), { content: "poison, no created_at", source: "tool:web", project: PROJECT });
    const inner = globalThis.fetch;
    let failed = false;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (!failed && url.includes("/collections/memories_hot/points/payload") && !url.includes("/delete") && String(init?.body ?? "").includes("\"retired\"")) {
        failed = true;
        return new Response(JSON.stringify({ status: { error: "timeout" } }), { status: 500, headers: { "Content-Type": "application/json" } });
      }
      return inner(input, init);
    }) as typeof fetch;
    const req = { operation: "retire", predicate: { source: "tool:web", project: PROJECT }, actor: "agentdr", reason: "planted", max: 10, request_id: "case-crowd" };
    let first: { status: number; body: any };
    try { first = await call(req); } finally { globalThis.fetch = inner; }
    expect(first.status).toBe(500);
    // Poison keeps arriving: dated after the first attempt, in the first store the retry reads.
    for (const n of [20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30]) stub.col("claude_memories").set(id(n), { content: `new ${n}`, source: "tool:web", project: PROJECT, created_at: "2099-01-01T00:00:00.000Z" });
    const retry = await call(req);
    expect(retry.status).toBe(200);
    expect(retry.body.replayed).toBe(true);
    expect(stub.col("memories_hot").get(id(2))).toMatchObject({ status: "retired", retired_by_rollback: first.body.rollback_id });
    expect(stub.col("short_term_memory").get(id(6))).toMatchObject({ status: "retired" });
    expect(stub.col("short_term_memory").get(id(8))).toMatchObject({ status: "retired" });
    for (const n of [20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30]) expect(stub.col("claude_memories").get(id(n))!.status).toBeUndefined();
  });
});

describe("lookup by request_id, and a deadline on retire (for a caller whose retire got no answer)", () => {
  const RID = "agentxdr:rec_1:nonce";
  const past = () => new Date(Date.now() - 60_000).toISOString();
  const future = () => new Date(Date.now() + 60_000).toISOString();
  const lookup = (request_id = RID) => call({ operation: "lookup", request_id });

  it("names the rollback a retire made, the ids it holds and the bridge's clock, and writes nothing", async () => {
    const r = await retire({ request_id: RID, not_after: future() });
    const before = snapshot();
    const l = await lookup();
    expect(l.status).toBe(200);
    expect(l.body.rollbacks).toEqual([expect.objectContaining({
      rollback_id: r.body.rollback_id, retired: r.body.retired, count: r.body.retired.length, copies: r.body.copies,
      retired_by: "agentdr:playbook-7", retired_reason: "poisoned web tool output",
    })]);
    expect(Math.abs(Date.parse(l.body.now) - Date.now())).toBeLessThan(10_000);
    expect(snapshot()).toBe(before);
  });

  it("answers an empty list, not an error, for a request_id never used, one that matched nothing, and one undone", async () => {
    expect((await lookup("never-sent")).body.rollbacks).toEqual([]);
    await call({ operation: "retire", predicate: { ids: [id(999)] }, actor: "a", reason: "r", request_id: "matched-nothing" });
    expect((await lookup("matched-nothing")).body.rollbacks).toEqual([]);
    const r = await retire({ request_id: RID });
    await call({ operation: "undo", rollback_id: r.body.rollback_id, actor: "a" });
    const l = await lookup();
    expect(l.status).toBe(200);
    expect(l.body.rollbacks).toEqual([]);
  });

  it("a retire past its not_after is refused (409 Expired) with nothing written, also as a replay", async () => {
    const before = snapshot();
    const late = await retire({ request_id: RID, not_after: past() });
    expect(late.status).toBe(409);
    expect(late.body.error).toMatch(/^Expired: /);
    expect(Date.parse(late.body.now)).not.toBeNaN();
    expect(snapshot()).toBe(before);
    expect(auditRows("rollback_retire_started")).toEqual([]);
    const r = await retire({ request_id: RID, not_after: future() });
    await call({ operation: "undo", rollback_id: r.body.rollback_id, actor: "a" });
    const undone = snapshot();
    expect((await retire({ request_id: RID, not_after: past() })).status).toBe(409);  // a late copy cannot hide them again
    expect(snapshot()).toBe(undone);
  });

  it("a lookup that finds nothing after not_after is final: the retire still on its way is refused", async () => {
    const not_after = new Date(Date.now() + 150).toISOString();
    await new Promise((r) => setTimeout(r, 200));
    const l = await lookup();
    expect(l.body.rollbacks).toEqual([]);
    expect(Date.parse(l.body.now)).toBeGreaterThan(Date.parse(not_after));
    expect((await retire({ request_id: RID, not_after })).status).toBe(409);
    expect((await lookup()).body.rollbacks).toEqual([]);
  });

  it("a lookup sent while a retire runs waits for it, and sees all of it", async () => {
    const [r, l] = await Promise.all([retire({ request_id: RID }), new Promise<any>((done) => setImmediate(() => done(lookup())))]);
    expect(l.body.rollbacks.map((x: any) => x.retired)).toEqual([r.body.retired]);
  });

  it("skip_restored: a memory an undo restored is not retired again, by this request or any other, and is named", async () => {
    const first = await retire({ request_id: RID });
    await call({ operation: "undo", rollback_id: first.body.rollback_id, actor: "a" });
    const all = await retire({ request_id: "again", skip_restored: true });
    expect(all.body).toMatchObject({ rollback_id: null, matched: 0, retired: [], skipped_restored: first.body.retired });
    // one restored, one never touched: only the second is retired
    const some = await call({ operation: "retire", predicate: { ids: [id(1), id(4)] }, actor: "a", reason: "r", skip_restored: true });
    expect(some.body).toMatchObject({ retired: [id(4)], skipped_restored: [id(1)] });
    expect(stub.col("claude_memories").get(id(1))!.status).toBeUndefined();
    // control: without it the restored ids are retired again, as before
    const plain = await retire({ request_id: "plain" });
    expect(plain.body.retired).toEqual(first.body.retired);
    expect(plain.body.skipped_restored).toBeUndefined();
  });

  it("skip_restored counts a restore stamped on any copy, in Qdrant or the cold tier", async () => {
    stub.col("memories_hot").set(id(2), { ...stub.col("memories_hot").get(id(2))!, restored_at: "2026-12-19T00:00:00Z" });
    const r = await call({ operation: "retire", predicate: { ids: [id(1), id(2)] }, actor: "a", reason: "r", skip_restored: true });
    expect(r.body).toMatchObject({ retired: [id(1)], skipped_restored: [id(2)] });
    const rb = await import("../src/rollback.js");
    const written: string[] = [];
    const cold = {
      select: async () => ({ points: [{ id: id(20), payload: {} }, { id: id(21), payload: {} }], truncated: false }),
      retire: async (ids: string[]) => { written.push(...ids); return ids; }, retiredBy: async () => [], restore: async () => [],
      retiredByRequest: async () => ({ points: [], truncated: false }), restoredAmong: async (ids: string[]) => ids.filter((i) => i === id(20)),
    };
    const out = await rb.retireByPredicate({
      collections: [], scroll: async () => ({ points: [], truncated: false }), setPayload: async () => {}, deleteKeys: async () => {},
      cold, audit: async () => true, journal: () => {}, now: () => new Date().toISOString(), newId: () => id(99),
    }, { predicate: { ids: [id(20), id(21)] }, actor: "a", reason: "r", skip_restored: true });
    expect(out.skipped_restored).toEqual([id(20)]);
    expect(written).toEqual([id(21)]);
  });

  it("refuses a missing or empty request_id, an unknown key, and a not_after that is not an instant (400)", async () => {
    for (const bad of [{ operation: "lookup" }, { operation: "lookup", request_id: " " }, { operation: "lookup", request_id: RID, rollback_id: id(1) }]) {
      expect((await call(bad)).status).toBe(400);
    }
    expect((await retire({ not_after: "2026-12-19" })).status).toBe(400);
    expect((await call({ operation: "lookup", request_id: RID }, null)).status).toBe(401);
  });

  it("module: a clock set back does not admit a retire a lookup ruled out, and lookup reads the cold tier", async () => {
    const rb = await import("../src/rollback.js");
    const far = Date.now() + 3_600_000;  // ahead of every other clock this module has read
    let now = far;
    const row = { retired_by_rollback: id(77), retired_request_id: RID, retired_at: "t", retired_by: "a", retired_reason: "r" };
    let selected = 0;
    const cold = {
      select: async () => { selected++; return { points: [], truncated: false }; }, retire: async () => [], retiredBy: async () => [], restore: async () => [], restoredAmong: async () => [],
      retiredByRequest: async (r: string) => ({ points: r === RID ? [{ id: id(20), payload: row }] : [], truncated: r === "many" }),
    };
    const deps = {
      collections: [] as string[], scroll: async () => ({ points: [], truncated: false }), setPayload: async () => {}, deleteKeys: async () => {},
      cold, audit: async () => true, journal: () => {}, now: () => new Date(now).toISOString(), newId: () => id(99),
    };
    expect((await rb.lookupRequest(deps, RID)).rollbacks).toEqual([expect.objectContaining({ rollback_id: id(77), retired: [id(20)], copies: { postgres_cold: 1 } })]);
    await expect(rb.lookupRequest(deps, "many")).rejects.toThrow(/^ScanIncomplete/);
    now = far - 30_000;  // set back
    const req = { predicate: { ids: [id(20)] }, actor: "a", reason: "r", request_id: "late" };
    await expect(rb.retireByPredicate(deps, { ...req, not_after: new Date(far - 1_000).toISOString() })).rejects.toThrow(/^Expired/);
    expect(selected).toBe(0);
    await rb.retireByPredicate(deps, { ...req, not_after: new Date(far + 1_000).toISOString() });  // control: in time
    expect(selected).toBe(1);
  });
});

describe("rollback module: the Postgres cold tier", () => {
  it("retires and restores cold rows, and counts them in the id set", async () => {
    const rb = await import("../src/rollback.js");
    const rows = new Map<string, Record<string, unknown>>([
      [id(20), { content: "cold poison", source: "tool:web", created_at: IN_WINDOW }],
      [id(21), { content: "cold other", source: "user", created_at: IN_WINDOW }],
    ]);
    const cold = {
      async select(p: any) { return { points: [...rows].filter(([, v]) => v.source === p.source && v.status === undefined).map(([k, v]) => ({ id: k, payload: v })), truncated: false }; },
      async retire(ids: string[], f: Record<string, unknown>) { for (const i of ids) if (rows.has(i) && !rows.get(i)!.status) rows.set(i, { ...rows.get(i)!, ...f }); return ids; },
      async retiredBy(rid: string) { return [...rows].filter(([, v]) => v.retired_by_rollback === rid).map(([k, v]) => ({ id: k, payload: v })); },
      async restore(rid: string, f: Record<string, unknown>) {
        const out: string[] = [];
        for (const [k, v] of rows) if (v.retired_by_rollback === rid) {
          const n = { ...v, ...f }; for (const key of rb.RETIRE_KEYS) delete (n as any)[key]; rows.set(k, n); out.push(k);
        }
        return out;
      },
    };
    const deps = {
      collections: [] as string[],
      scroll: async () => ({ points: [], truncated: false }), setPayload: async () => {}, deleteKeys: async () => {},
      cold, audit: async () => true, journal: () => {}, now: () => "2026-12-19T00:00:00Z", newId: () => id(99),
    };
    const r = await rb.retireByPredicate(deps, { predicate: { source: "tool:web" }, actor: "a", reason: "r" });
    expect(r.retired).toEqual([id(20)]);
    expect(r.copies).toEqual({ postgres_cold: 1 });
    expect(rows.get(id(21))!.status).toBeUndefined();
    const u = await rb.undoRollback(deps, { rollback_id: id(99), actor: "b" });
    expect(u.restored).toEqual([id(20)]);
    expect(rows.get(id(20))!.status).toBeUndefined();
  });
});
