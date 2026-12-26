// The audit log keeps no memory text: a marker in what a tool is given appears in no entry, in no text that an entry's
// vector is made from, and in no recall record. Reasons that a person typed stay readable.
// Hermetic: tests/helpers/qdrant-erasure-stub.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { callTool, createQdrantStub, OLLAMA_URL, QDRANT_URL, type Json, type QdrantStub } from "./helpers/qdrant-erasure-stub.js";
import { stripAuditText } from "../src/erasure.js";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const A = id(701), B = id(702), LOG = "audit_log", LT = "claude_memories";
const MARK = "zanzibar-lantern", TEXT = `the ${MARK} hangs behind the blue door`;
const PRINT = /^hmac-sha256:[0-9a-f]{64}$/;
let q: QdrantStub;

beforeEach(() => {
  for (const k of ["USER", "DB", "PASSWORD", "HOST", "PORT"]) vi.stubEnv(`CLAUDE_MEMORY_PG_${k}`, undefined);
  for (const k of ["STAGE_8_DUAL_WRITE", "STAGE_11_DUAL_WRITE", "STAGE_13_DUAL_WRITE"]) vi.stubEnv(k, undefined);
  vi.stubEnv("QDRANT_URL", QDRANT_URL);
  vi.stubEnv("OLLAMA_URL", OLLAMA_URL);
  vi.stubEnv("BPM_AUDIT_KEY", "k".repeat(32));
  vi.spyOn(console, "error").mockImplementation(() => {});
  q = createQdrantStub();
  q.install();
  q.col(LT).set(A, { content: TEXT, tags: [MARK], created_at: "2026-12-01T00:00:00Z", project: "default" });
});
afterEach(() => { q.restore(); vi.restoreAllMocks(); vi.unstubAllEnvs(); });

const log = () => [...q.col(LOG).values()];
const entry = (action: string): Json => log().filter((p) => p.action === action).at(-1)!;
/** The texts that audit entries got their vectors from: they begin with an action's name. */
const embeddedFor = (action: string) => q.ollamaBodies.map((b) => String(b.prompt ?? b.input ?? "")).filter((t) => t === action || t.startsWith(`${action} `) || t.endsWith(`: ${action}`));

describe("no entry has the text that a tool was given", () => {
  it.each<[string, Json, string]>([
    ["memory_store", { content: `${TEXT} at noon`, type: "fact", tags: [MARK], source: `a talk about the ${MARK}` }, "store"],
    ["episode", { operation: "start", task: TEXT }, "store"],
    ["learning", { operation: "store", content: TEXT }, "store"],
    ["procedure", { operation: "capture", name: TEXT, task_type: "deploy", steps: [{ step: 1, action: TEXT }] }, "store"],
    ["trajectory", { operation: "store", task_description: TEXT, task_type: "deploy", execution_trace: [{ step: 1, action: TEXT }], outcome: { success: true } }, "store"],
    ["memory_recall", { query: `where is the ${MARK}` }, "recall"],
    ["memory_boost", { memory_id: A, boost_reason: `told me of the ${MARK}` }, "noguchi_boost"],
    ["memory_verify", { memory_id: A, notes: `saw the ${MARK}` }, "verify"],
    ["pin_memory", { memory_id: A, pinned: true }, "pin"],
  ])("%s", async (tool, args, action) => {
    const r = await callTool(tool, args);
    await vi.waitFor(() => expect(entry(action), r.text).toBeDefined());
    expect(JSON.stringify(log())).not.toContain(MARK);
    expect(embeddedFor(action)).toEqual([action]);
    expect(entry(action).content_free).toBe(true);
  });
});

describe("logAudit", () => {
  const written = async (action: string, details: Json) => {
    vi.resetModules();
    const { logAudit } = await import("../src/index.js");
    q.col(LOG).clear();
    expect(await logAudit(action, details)).toEqual(expect.any(String));
    return entry(action).details as Json;
  };
  it("gives the same text the same fingerprint, another text or another key another", async () => {
    const a = (await written("store", { memory_id: B, content_preview: TEXT })).content_preview;
    const b = (await written("store", { memory_id: B, content_preview: TEXT })).content_preview;
    const c = (await written("store", { memory_id: B, content_preview: `${TEXT}.` })).content_preview;
    vi.stubEnv("BPM_AUDIT_KEY", "other".repeat(8));
    const d = (await written("store", { memory_id: B, content_preview: TEXT })).content_preview;
    expect(a).toMatch(PRINT);
    expect([b === a, c === a, d === a]).toEqual([true, false, false]);
  });
  it("without a key makes one for the run, never a digest that can be made again", async () => {
    vi.stubEnv("BPM_AUDIT_KEY", undefined);
    const a = (await written("store", { memory_id: B, content_preview: TEXT })).content_preview;
    const b = (await written("store", { memory_id: B, content_preview: TEXT })).content_preview;
    expect([a, b]).toEqual([expect.stringMatching(PRINT), expect.stringMatching(PRINT)]);
    expect(a).not.toBe(b);
  });
  it.each(["rollback_retire_started", "rollback_retire", "quarantine_reject", "AGENT_IDENTITY_REVOKED", "NHI_ESCALATED", "NHI_DEESCALATED", "NHI_REACTIVATED", "NHI_TERMINATED"])("keeps the reason that a person typed, and nothing else of the text: %s", async (action) => {
    const d = await written(action, { memory_id: B, reason: "wrong customer, see ticket 12", other: TEXT });
    expect(d).toEqual({ memory_id: B, reason: "wrong customer, see ticket 12", other: expect.stringMatching(PRINT) });
  });
  it("keeps the fixed reasons of a delete, the labels, ids, times and numbers", async () => {
    const forget = { memory_id: B, reason: "manual deletion", summary: "rewritten", sensitivity: "internal", collection: LT, note: TEXT };
    expect(await written("forget", forget)).toEqual({ ...forget, note: expect.stringMatching(PRINT) });
    const recall = { strategy: "hybrid", results_count: 3, collections_searched: "claude_memories,memories_hot", degraded: "", top_score: 0.5, project_filter: "all" };
    expect(await written("recall", { ...recall, query: TEXT })).toEqual({ ...recall, query: expect.stringMatching(PRINT) });
    const access = { principal: "ops", via: "http", target: "memory_recall", operations: "memory:read,memory:write", allowed: true };
    expect(await written("access", access)).toEqual(access);
  });
  it.each(["anna.berg@example.org", "auth0|users/anna", "Anna Berg", "operator:Zoë O'Neil"])("keeps who did it: %s", async (name) => {
    expect(await written("rollback_undo", { memory_ids: [B], actor: name })).toEqual({ memory_ids: [B], actor: name });
    expect(await written("access", { principal: name, allowed: true })).toEqual({ principal: name, allowed: true });
  });
  it("does not take a sentence for a name", async () => {
    expect(await written("rollback_undo", { actor: TEXT })).toEqual({ actor: expect.stringMatching(PRINT) });
  });
  it("keeps why the server refused something, without the text that was sent", async () => {
    const { authorize } = await import("../src/access-control.js");
    const { resolveUsePolicy } = await import("../src/index.js");
    const ops = { id: "ops", via: "bridge", grants: new Set(["read"]), projects: ["alpha"] } as any;
    const refused = (project: string) => authorize(ops, { operation: "read", target: "memory_recall", scope: "project", project, activeProject: "alpha" } as any).reason!;
    expect(refused("beta")).toContain('may not act in project "beta"');
    expect((await written("access", { principal: "ops", reason: refused("beta") })).reason).toBe(refused("beta"));
    const said = (await written("access", { principal: "ops", reason: refused(`${TEXT} "x"`) })).reason;
    expect(said).toMatch(/^principal "ops" may not act in project hmac-sha256:[0-9a-f]{64} \(memory_recall\)$/);
    const policy = (resolveUsePolicy({ source: "agent", provenance_status: "inferred", can_use_as_instruction: true }) as any).reason;
    expect(policy).toContain("Memory NOT stored");
    expect(await written("policy_reject", { reason: policy, content_preview: TEXT })).toEqual({ reason: policy, content_preview: expect.stringMatching(PRINT) });
  });
  it("does not keep a reason that may be made from a memory", async () => {
    expect(await written("TIER_TRANSFER", { memory_id: B, from_tier: "HOT", to_tier: "WARM", reason: TEXT })).toEqual({ memory_id: B, from_tier: "HOT", to_tier: "WARM", reason: expect.stringMatching(PRINT) });
  });
});

it("the append-only table in Postgres gets no typed reason and no name with a space: nothing can be taken out of it", async () => {
  const rows: unknown[][] = [];
  const pool = { connect: async () => ({ query: async (sql: string, params: unknown[] = []) => { if (/^INSERT/.test(sql)) rows.push(params); return { rows: [] }; }, release() {} }), on() { return this; }, end: async () => {} };
  for (const [k, v] of [["USER", "app"], ["DB", "memory"], ["PASSWORD", "changeme-EXAMPLE"]]) vi.stubEnv(`CLAUDE_MEMORY_PG_${k}`, v);
  vi.resetModules();
  const mirror: any = await import("../src/postgres-mirror.js");
  mirror.setPoolForTests(pool);
  await mirror.mirrorAuditLog(id(1), { action: "rollback_retire", timestamp: "2026-12-20T00:00:00.000Z", session_id: "s", project: "p", sensitivity: "internal",
    details: { memory_ids: [B], actor: "Anna Berg", reason: `it says: ${TEXT}` } });
  expect(rows.length).toBe(1);
  expect(JSON.stringify(rows)).toContain(B);
  expect(JSON.stringify(rows)).not.toMatch(new RegExp(`${MARK}|Anna Berg`));
});

it("the red team's findings are read back with their words, from new and from old entries", async () => {
  const { RedTeamAgent } = await import("../src/red-team-agent.js");
  const { auditDetails } = await import("../src/audit-text.js");
  const said: Json[] = [];
  const agent = new RedTeamAgent({ ...q.deps(), generateUUID: () => crypto.randomUUID(), ollamaGenerate: async () => null,
    logAudit: async (action: string, details: Json) => { said.push({ id: crypto.randomUUID(), payload: { action, details: auditDetails(action, details) } }); return "x"; },
    scrollPoints: async (c: string) => (c === LOG ? said : []) } as any);
  const run: Json = await agent.runCampaign(["goal_hijacking", "tool_misuse"] as any) as any;
  said.push({ id: "old", payload: { action: "RED_TEAM_FINDING", details: { finding_id: "old", category: "tool_misuse", severity: "LOW", attack_vector: "a vector", content_preview: "what it tests" } } });
  const back: Json[] = await agent.getFindings() as any;
  const words = (f: Json) => [f.id, f.category, f.severity, f.description, f.attack_vector];
  expect(run.findings.length).toBeGreaterThan(1);
  expect(back.map(words)).toEqual([...run.findings.map(words), ["old", "tool_misuse", "LOW", "what it tests", "a vector"]]);
});

describe("a delete and an entry without text", () => {
  const strip = (texts: Json[] = [{ id: A, content: TEXT }]) => stripAuditText(new Set([A]), q.deps() as any, LOG, texts as any);
  const digest = `hmac-sha256:${"a".repeat(64)}`;
  it("leaves the entry as it is: a fingerprint is no text, a typed reason stays", async () => {
    const e = { action: "rollback_retire", content_free: true, details: { memory_ids: [A], reason: "wrong customer, see ticket 12", predicate: { note: digest } } };
    q.col(LOG).set(id(1), structuredClone(e));
    expect(await strip()).toMatchObject({ stripped: 0, errors: [] });
    expect(q.col(LOG).get(id(1))).toEqual(e);
  });
  it("takes the typed reason when it quotes the memory", async () => {
    q.col(LOG).set(id(1), { action: "quarantine_reject", content_free: true, details: { memory_id: A, reason: `it says: ${TEXT}` } });
    expect(await strip()).toMatchObject({ stripped: 1, errors: [] });
    expect(JSON.stringify(log())).not.toContain(MARK);
  });
  it("still takes the text out of an entry that an earlier version wrote", async () => {
    q.col(LOG).set(id(1), { action: "store", details: { memory_id: A, content_preview: TEXT.slice(0, 80), tags: [MARK] } });
    q.col(LOG).set(id(2), { action: "recall", details: { query: `where: ${TEXT}` } });
    expect(await strip()).toMatchObject({ stripped: 2, errors: [] });
    expect(JSON.stringify(log())).not.toContain(MARK);
  });
  it("a delete says that it could not look for a wording of which the log has only a fingerprint", async () => {
    q.col("claude_memories").set(A, { content: "what it says now, after the edit" });
    q.col(LOG).set(id(1), { action: "dashboard_edit", content_free: true, details: { memory_id: A, changes: { content: { from: `hmac-sha256:${"a".repeat(64)}`, to: `hmac-sha256:${"b".repeat(64)}` } } } });
    const r = await callTool("memory_forget", { mode: "delete", memory_ids: [A], confirm: true });
    expect(r.json.earlier_wording_not_checked, r.text).toEqual([A]);
    expect(r.text).toContain("before an edit in the dashboard");
    q.col("claude_memories").set(id(5), { content: "a memory that nobody has edited" });
    expect((await callTool("memory_forget", { mode: "delete", memory_ids: [id(5)], confirm: true })).json).not.toHaveProperty("earlier_wording_not_checked");
  });
});
