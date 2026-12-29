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
    q.searchHits[collection] = [A, B];
  };
  it.each([
    ["learnings", "learning", { operation: "search", query: "x" }], ["learnings", "learning", { operation: "apply", query: "x" }],
    ["episodes", "episode", { operation: "search", query: "x" }], ["procedures", "procedure", { operation: "search", query: "x" }],
    ["trajectories", "trajectory", { operation: "recall", query: "x", task_description: "x" }],
  ])("is in no answer of a search: %s, %s %j", async (collection, tool, args) => {
    fill(collection);
    const r = await callTool(tool, args);
    expect([r.isError ?? false, r.text.includes("shown "), r.text.includes("held ")], r.text).toEqual([false, true, false]);
  });
  it("gives no error pattern", async () => {
    const { SelfAssessment } = await import("../src/advanced-memory.js");
    for (const c of ["learnings", "trajectories"]) fill(c);
    const patterns = JSON.stringify(await new SelfAssessment({ ...q.deps(), logAudit: async () => null } as any).preloadErrorPatterns("x"));
    expect([patterns.includes("shown "), patterns.includes("held ")], patterns).toEqual([true, false]);
  });
});

describe("a causal analysis", () => {
  const debuggerWith = async (more: Json) => {
    const { CausalDebugger } = await import("../src/dx-tooling.js");
    return new CausalDebugger({ ...q.deps(), logAudit: async () => null, ollamaGenerate: async () => null, storeDeps: q.deps(), mayShow: () => true, ...more } as any);
  };
  const QUOTE = `the agent did not know that ${TEXT}`;
  it.each([["deleted", null], ["not available", undefined], ["there", TEXT]])("shows what the model wrote from a memory only while that one may be shown: %s", async (name, text) => {
    q.col("causal_analysis").set(B, { id: B, memories_in_context: [{ id: A, score: 1 }], memories_available_not_recalled: [], divergence_assessment: QUOTE, counterfactual_outcome: QUOTE });
    const prompts: string[] = [];
    const d = await debuggerWith({ lookUpTexts: async () => new Map(text === undefined ? [] : [[A, text]]), ollamaGenerate: async (p: string) => { prompts.push(p); return null; } });
    const r = await d.runCounterfactual({ original_analysis_id: B, include_memory_ids: [], exclude_memory_ids: [], decision_context: "x" });
    expect([r.original_analysis!.divergence_assessment === QUOTE, r.original_analysis!.counterfactual_outcome === QUOTE, prompts.join().includes(TEXT)]).toEqual(Array(3).fill(name === "there"));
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
