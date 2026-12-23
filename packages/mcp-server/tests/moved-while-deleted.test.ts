// A memory that is deleted while it is copied or moved. Hermetic: tests/helpers/qdrant-erasure-stub.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { callTool, createQdrantStub, OLLAMA_URL, QDRANT_URL, type Json, type QdrantStub } from "./helpers/qdrant-erasure-stub.js";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const [A, B, C] = [1, 2, 3].map((n) => id(900 + n));
const TEXT = "the text that was read", OTHER = "another memory", LT = "claude_memories", HOT = "memories_hot";
const OLD = new Date(Date.now() - 10 * 86_400_000).toISOString();
let q: QdrantStub;

beforeEach(() => {
  for (const k of ["USER", "DB", "PASSWORD", "HOST", "PORT"]) vi.stubEnv(`CLAUDE_MEMORY_PG_${k}`, undefined);
  vi.stubEnv("QDRANT_URL", QDRANT_URL);
  vi.stubEnv("OLLAMA_URL", OLLAMA_URL);
  vi.spyOn(console, "error").mockImplementation(() => {});
  q = createQdrantStub();
  q.install();
});
afterEach(() => { q.restore(); vi.restoreAllMocks(); vi.unstubAllEnvs(); });

describe("a memory that is erased while it is copied", () => {
  /** Erases A completely while the text of the copy is embedded. */
  const whileCopying = async (match: string, run: () => Promise<any>) => {
    const inner = globalThis.fetch;
    let erased: any;
    globalThis.fetch = (async (input: any, init?: any) => {
      if (!erased && /embed/.test(String(input)) && String(init?.body).includes(match)) { erased = {}; erased = (await callTool("memory_forget", { mode: "delete", memory_ids: [A], confirm: true })).json; }
      return inner(input, init);
    }) as typeof fetch;
    try { const r = await run(); expect(erased?.success).toBe(true); return r; } finally { globalThis.fetch = inner; }
  };
  const everywhere = () => JSON.stringify(Object.entries(q.store).map(([c, m]) => [c, [...(m as Map<string, Json>)]]));

  it("a promote leaves no copy of it", async () => {
    q.col("short_term_memory").set(A, { content: TEXT, type: "fact", created_at: OLD, polarity: "neutral" });
    const r = await whileCopying(TEXT, () => callTool("memory_promote", { memory_id: A, from_tier: "short_term", to_tier: "long_term", type: "fact" }));
    expect(everywhere()).not.toContain(TEXT);
    expect(r.isError, r.text).toBe(true);
  });
  it("a merge is made without it", async () => {
    q.col(LT).set(A, { content: TEXT, created_at: OLD }).set(B, { content: OTHER, created_at: OLD }).set(C, { content: "a third", created_at: OLD });
    q.searchHits[LT] = [A, B, C];
    const r = await whileCopying(OTHER, () => callTool("memory_organize", { operation: "cluster", action: "merge", query: "q", min_cluster_size: 2 }));
    expect(everywhere()).not.toContain(TEXT);
    const merged = q.col(LT).get(r.json?.merged_id);
    expect(merged?.content, r.text).toContain(OTHER);
    expect(merged?.source_ids).toEqual([B, C]);
  });
  it.each([["1.20.0", true], ["1.15.5", false], ["", false]])("with Qdrant %s a recall makes its copy, and only if there is none: %s", async (version, conditional) => {
    vi.resetModules();
    q.version = version as string;
    q.col(LT).set(A, { content: TEXT, type: "fact", project: "global", created_at: OLD, polarity: "neutral", provenance_status: "user_confirmed", access_count: 9 });
    q.searchHits[LT] = [A];
    const inner = globalThis.fetch, sent: Json[] = [];
    globalThis.fetch = (async (u: any, i?: any) => { if (i?.method === "PUT" && String(u).includes(`/collections/${HOT}/points?`)) sent.push(JSON.parse(String(i.body))); return inner(u, i); }) as typeof fetch;
    try {
      await callTool("memory_recall", { query: "anything", limit: 5, include_all_projects: true });
      if (conditional) await vi.waitFor(() => expect(sent.length).toBe(1));
      else await new Promise((r) => setTimeout(r, 50)); // the promotion is fire-and-forget
    } finally { globalThis.fetch = inner; }
    expect(sent.map((s) => Boolean(s.update_filter))).toEqual(conditional ? [true] : []);
    expect(q.col(HOT).get(A)?.content).toBe(conditional ? TEXT : undefined);
    expect(q.col(LT).get(A)?.content).toBe(TEXT);
  });
  it.each([["1.15.5", /Update Qdrant to 1\.16/], ["", /could not be read.*next try asks again/]])("with Qdrant '%s' a copy under the memory's id is refused with the reason, and log and health say what to do", async (version, advice) => {
    vi.resetModules();
    q.version = version;
    const { _storeDepsForTests: deps, movesHealth } = await import("../src/index.js"), { storeOver } = await import("../src/stored-text.js");
    q.col(LT).set(A, { content: TEXT, created_at: OLD });
    await expect(storeOver(deps, HOT, A, new Array(768).fill(0.1), { content: TEXT, created_at: OLD }, "m")).rejects.toThrow(/Qdrant 1\.16 or later.*nothing was copied/);
    expect([q.col(LT).get(A)?.content, q.col(HOT).has(A)]).toEqual([TEXT, false]);
    expect(vi.mocked(console.error).mock.calls.flat().join("\n")).toMatch(advice);
    expect(await movesHealth()).toEqual({ ok: false, detail: expect.stringMatching(advice) });
  });
  it("a version that could not be read is asked again: the next try copies, and nothing is lost meanwhile", async () => {
    vi.resetModules();
    q.version = "";
    q.col(LT).set(A, { content: TEXT, type: "fact", project: "global", created_at: OLD, polarity: "neutral", provenance_status: "user_confirmed", access_count: 9 });
    q.searchHits[LT] = [A];
    const { movesHealth } = await import("../src/index.js");
    const recall = () => callTool("memory_recall", { query: "anything", limit: 5, include_all_projects: true });
    await recall();
    await new Promise((r) => setTimeout(r, 60)); // the promotion is fire-and-forget
    expect([q.col(LT).get(A)?.content, q.col(HOT).has(A), (await movesHealth()).ok]).toEqual([TEXT, false, false]);
    q.version = "1.20.0";
    q.searchHits[LT] = [A];
    await recall();
    await vi.waitFor(() => expect(q.col(HOT).get(A)?.content).toBe(TEXT));
    expect(await movesHealth()).toEqual({ ok: true });
  });
  it("a recall leaves no copy of it in the hot tier, also when it is pinned", async () => {
    q.col(LT).set(A, { content: TEXT, type: "fact", project: "global", created_at: OLD, polarity: "neutral", provenance_status: "user_confirmed", access_count: 9, pinned: true, pinned_at: OLD });
    q.searchHits[LT] = [A];
    let erased: any;
    const inner = globalThis.fetch;
    globalThis.fetch = (async (input: any, init?: any) => {
      if (!erased && init?.method === "PUT" && String(input).includes(`/collections/${HOT}/points`)) { erased = {}; erased = (await callTool("memory_forget", { mode: "delete", memory_ids: [A], confirm: true })).json; }
      return inner(input, init);
    }) as typeof fetch;
    try {
      await callTool("memory_recall", { query: "anything", limit: 5, include_all_projects: true });
      await vi.waitFor(() => expect(erased?.success).toBe(true));
      await new Promise((r) => setTimeout(r, 50)); // the promotion is fire-and-forget
    } finally { globalThis.fetch = inner; }
    expect(q.col(HOT).has(A)).toBe(false);
  });
  describe("an expired memory that a recall meets", () => {
    const audits = () => [...q.col("audit_log").values()].filter((p: Json) => p.action === "expire").length;
    const recall = async () => { await callTool("memory_recall", { query: "anything", limit: 5, include_all_projects: true }); await new Promise((r) => setTimeout(r, 80)); };
    beforeEach(() => {
      q.col(LT).set(A, { content: TEXT, type: "fact", project: "global", created_at: OLD, polarity: "neutral", provenance_status: "user_confirmed", expires_at: "2020-01-01T00:00:00Z" });
      q.searchHits[LT] = [A];
    });
    it("is noted as expired when it is gone", async () => {
      await recall();
      expect([q.col(LT).has(A), audits()]).toEqual([false, 1]);
    });
    it("is not when it was pinned meanwhile and stays", async () => {
      let done = false;
      q.onChange = (c, op) => { if (!done && c === LT && op === "delete") { done = true; q.col(LT).get(A)!.pinned = true; } };
      await recall();
      expect([done, q.col(LT).has(A), audits()]).toEqual([true, true, 0]);
    });
  });
});
