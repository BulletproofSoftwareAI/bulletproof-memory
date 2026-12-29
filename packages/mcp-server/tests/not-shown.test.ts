// What a search or a stored analysis shows of a record that is held in quarantine, deleted or hidden: not its text.
// Hermetic: tests/helpers/qdrant-erasure-stub.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { callTool, createQdrantStub, OLLAMA_URL, QDRANT_URL, type Json, type QdrantStub } from "./helpers/qdrant-erasure-stub.js";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const [A, B] = [id(1), id(2)];
const LT = "claude_memories", TEXT = "the vault code of the north door is blue";
let q: QdrantStub;
beforeEach(() => {
  for (const k of ["USER", "DB", "PASSWORD", "HOST", "PORT"]) vi.stubEnv(`CLAUDE_MEMORY_PG_${k}`, undefined);
  vi.stubEnv("QDRANT_URL", QDRANT_URL);
  vi.stubEnv("OLLAMA_URL", OLLAMA_URL);
  vi.stubEnv("RERANK_ENABLED", "false");
  vi.stubEnv("CLAUDE_PROJECT", "p");
  vi.spyOn(console, "error").mockImplementation(() => {});
  q = createQdrantStub();
  q.install();
});
afterEach(() => { q.restore(); vi.restoreAllMocks(); vi.unstubAllEnvs(); });

describe("a record that an earlier version held in place", () => {
  const record = (word: string, more: Json = {}): Json => ({
    content: `${word} text`, name: `${word} name`, task_description: `${word} task`, type: "error", status: "failed", steps: [], execution_trace: [], success: true,
    project: "p", created_at: "2026-01-01T00:00:00.000Z", ...more,
  });
  const fill = (collection: string) => {
    q.col(collection).set(A, record("shown"));
    q.col(collection).set(B, record("held", { quarantine_status: "quarantined" }));
    q.col(collection).set(id(3), record("retired", { retired_by_rollback: "rb" }));
    const more = Array.from({ length: 19 }, (_, i) => id(100 + i)); // more than any of the limits, and before the one to show
    for (const x of more) q.col(collection).set(x, record("held", { quarantine_status: "quarantined" }));
    q.searchHits[collection] = [B, ...more, A, id(3)];
  };
  it.each([
    ["learnings", "learning", { operation: "search", query: "x" }], ["learnings", "learning", { operation: "apply", query: "x" }],
    ["episodes", "episode", { operation: "search", query: "x" }], ["procedures", "procedure", { operation: "search", query: "x" }],
    ["trajectories", "trajectory", { operation: "recall", query: "x", task_description: "x" }],
  ])("is in no answer of a search: %s, %s %j", async (collection, tool, args) => {
    fill(collection);
    const r = await callTool(tool, args);
    expect([r.isError ?? false, r.text.includes("shown "), r.text.includes("held "), r.text.includes("retired ")], r.text).toEqual([false, true, false, false]);
  });
  it("does not make the answer longer than asked for", async () => {
    for (let n = 1; n <= 9; n++) q.col("learnings").set(id(n), record("shown"));
    q.searchHits.learnings = Array.from({ length: 9 }, (_, i) => id(i + 1));
    expect((await callTool("learning", { operation: "search", query: "x", limit: 2 })).json?.learnings).toHaveLength(2);
  });
  it("gives no error pattern", async () => {
    const { SelfAssessment } = await import("../src/advanced-memory.js");
    for (const c of ["learnings", "trajectories"]) fill(c);
    const patterns = JSON.stringify(await new SelfAssessment({ ...q.deps(), logAudit: async () => null } as any).preloadErrorPatterns("x"));
    expect([patterns.includes("shown "), patterns.includes("held "), patterns.includes("retired ")], patterns).toEqual([true, false, false]);
  });
});

describe("a causal analysis", () => {
  const debuggerWith = async (more: Json) => {
    const { CausalDebugger } = await import("../src/dx-tooling.js");
    return new CausalDebugger({ ...q.deps(), logAudit: async () => null, ollamaGenerate: async () => null, storeDeps: q.deps(), mayShow: () => true, ...more } as any);
  };
  const QUOTE = `the agent did not know that ${TEXT}`;
  it.each<[string, Json | null, Json, boolean]>([
    ["it is there", {}, { collection: LT, point: A }, true],
    ["it is deleted", null, { collection: LT, point: A }, false],
    ["it is held", { quarantine_status: "quarantined" }, { collection: LT, point: A }, false],
    ["another memory is at that point now", { id_str: "note-8" }, { collection: LT, point: A }, false],
    ["the reference does not say which copy it was", {}, {}, false],
    ["the reference does not say which point it was", {}, { collection: LT }, false],
  ])("shows what the model wrote from a memory only while that copy may be shown: %s", async (_name, there, ref, shown) => {
    const memory = { content: TEXT, type: "fact", project: "p" };
    if (there) q.col(LT).set(A, { ...memory, ...there });
    q.col("memories_warm").set(A, { ...memory, content: "another copy" }); // it may be shown, and is not the one that was read
    q.col("causal_analysis").set(B, { id: B, memories_in_context: [{ id: A, score: 1, ...ref }], memories_available_not_recalled: [], divergence_assessment: QUOTE, counterfactual_outcome: QUOTE });
    const prompts: string[] = [];
    const d = await debuggerWith({ mayShow: (p: Json) => p.quarantine_status !== "quarantined", ollamaGenerate: async (p: string) => { prompts.push(p); return null; } });
    const r = await d.runCounterfactual({ original_analysis_id: B, include_memory_ids: [], exclude_memory_ids: [], decision_context: "x" });
    const o = r.original_analysis!;
    expect([o.divergence_assessment === QUOTE, o.counterfactual_outcome === QUOTE, o.memories_in_context[0].content === TEXT, prompts.join().includes(TEXT)]).toEqual(Array(4).fill(shown));
    expect(JSON.stringify(r)).not.toContain("another copy");
  });
  it("stores with each memory the collection and the point it was read from", async () => {
    q.col("memories_warm").set(A, { content: TEXT, type: "fact", project: "p", id_str: A });
    q.searchHits.memories_warm = [A, B];
    q.col("memories_warm").set(B, { content: "the other", type: "fact", project: "p" });
    const d = await debuggerWith({});
    const made = await d.analyzeDecision({ decision_point: "a door", recalled_memory_ids: [A], query_used: "door", outcome: "opened", collection: "memories_warm" });
    const [stored] = [...q.col("causal_analysis").values()] as Json[];
    expect([...stored.memories_in_context, ...stored.memories_available_not_recalled]).toEqual([expect.objectContaining({ id: A, collection: "memories_warm", point: A }), expect.objectContaining({ id: B, collection: "memories_warm", point: B })]);
    const o = (await d.runCounterfactual({ original_analysis_id: made.id, include_memory_ids: [], exclude_memory_ids: [], decision_context: "x" })).original_analysis!;
    expect([o.memories_in_context[0].content, o.memories_available_not_recalled[0].content]).toEqual([TEXT, "the other"]);
  });
  it("follows the point that was read when the memory is named by another id", async () => {
    const memory = { type: "fact", project: "p", created_at: "2026-01-01T00:00:00.000Z" };
    const analyze = async (more: Json = {}) => (await debuggerWith(more)).analyzeDecision({ decision_point: "a door", recalled_memory_ids: ["note-7"], query_used: "door", outcome: "opened" }) as Promise<Json>;
    q.col(LT).set(A, { ...memory, id_str: "note-7", content: TEXT });
    const made = await analyze();
    q.store[LT] = new Map([[B, { ...memory, id_str: "note-7", content: "of another point" }], ...q.col(LT)]);
    const again = (await (await debuggerWith({})).runCounterfactual({ original_analysis_id: made.id, include_memory_ids: [], exclude_memory_ids: [], decision_context: "x" })).original_analysis!;
    expect(again.memories_in_context.map((m) => [m.id, m.content])).toEqual([["note-7", TEXT]]);
    q.col(LT).delete(B); q.col("causal_analysis").clear();
    const r = await analyze({ ollamaGenerate: async () => {
      expect((await callTool("memory_forget", { mode: "delete", memory_ids: [A], confirm: true })).json?.success).toBe(true);
      return JSON.stringify({ divergence_assessment: QUOTE, counterfactual_outcome: QUOTE });
    } });
    expect([r.left_out_being_deleted, q.col("causal_analysis").size, JSON.stringify(r).includes(TEXT)]).toEqual([["note-7"], 0, false]);
  });
  it("is not stored from a copy of a memory that is deleted while the model writes", async () => {
    const memory = { content: TEXT, type: "fact", project: "p", created_at: "2026-01-01T00:00:00.000Z" };
    q.col("memories_warm").set(B, memory);
    q.col(LT).set(A, { ...memory, id_str: A, original_id: B });
    const d = await debuggerWith({ ollamaGenerate: async () => {
      expect((await callTool("memory_forget", { mode: "delete", memory_ids: [B], confirm: true })).json?.success).toBe(true);
      return JSON.stringify({ divergence_assessment: QUOTE, counterfactual_outcome: QUOTE });
    } });
    const r = await d.analyzeDecision({ decision_point: "a door", recalled_memory_ids: [A], query_used: "door", outcome: "opened" }) as Json;
    expect(r.left_out_being_deleted).toEqual([A]);
    expect(JSON.stringify(r)).not.toContain(TEXT);
    expect(JSON.stringify([...q.col("causal_analysis").values()])).not.toContain(TEXT);
  });
});

it("recall by links falls back to the search when every memory it reached is retired", async () => {
  const memory = (content: string, more: Json = {}): Json => ({ content, type: "fact", project: "p", created_at: "2026-06-01T00:00:00.000Z", ...more });
  q.col(LT).set(A, memory("the anchor", { created_at: "2026-01-01T00:00:00.000Z" })); // before created_after
  q.col(LT).set(B, memory("the retired one", { retired_by_rollback: "rb" }));
  q.col(LT).set(id(3), memory("the door decision"));
  q.col("memory_links").set(id(4), { source_id: A, target_id: B, edge_type: "related", strength: 1, project: "p" });
  q.searchHits[LT] = [A, id(3)];
  const r = await callTool("memory_recall", { query: "what is connected to the door decision", project: "p", created_after: "2026-05-01T00:00:00.000Z" });
  expect([r.json?.strategy, r.json?.memories?.some((m: Json) => m.id === id(3)), r.text.includes("the retired one")], r.text).toEqual(["vector-first", true, false]); // the stub searches without the filter
});
