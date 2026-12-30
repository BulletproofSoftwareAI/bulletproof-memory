// memory_recall hides a memory that a rollback retired; other tools and jobs of the server read
// such a memory too. Their answers named its text, a sync copied it, and prune and the
// consolidation cycle deleted it, so no undo could restore it. The rule is isRetired
// (src/rollback.ts), as in memory_recall. What promotes, summarises or supersedes has its own
// tests (memory-copies, rollback, workflow-routes).
//
// Hermetic: the registered tools run over an in-memory transport; Qdrant and Ollama are the
// stateful stub. Its search takes no filter, so a search is answered here as a filtered scroll.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { callTool, createQdrantStub, OLLAMA_URL, QDRANT_URL, type Json, type QdrantStub } from "./helpers/qdrant-erasure-stub.js";

const LT = "claude_memories", HOT = "memories_hot", COLD = "memories_cold", WM = "working_memory";
const OLD = new Date(Date.now() - 400 * 86_400_000).toISOString();
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const [A, B, C] = [id(1), id(2), id(3)];
// The three shapes isRetired knows.
const RETIRED: Record<string, Json> = {
  "as a rollback writes it": { status: "retired", retired_by_rollback: "rb-1" },
  "with its status overwritten": { status: "superseded", retired_by_rollback: "rb-1" },
  "with the status alone": { status: "retired" },
};
const MARKS = RETIRED["as a rollback writes it"];

let q: QdrantStub;
let filtering: boolean;
beforeEach(() => {
  for (const k of ["USER", "DB", "PASSWORD", "HOST", "PORT"]) vi.stubEnv(`CLAUDE_MEMORY_PG_${k}`, "");
  vi.stubEnv("QDRANT_URL", QDRANT_URL);
  vi.stubEnv("OLLAMA_URL", OLLAMA_URL);
  vi.spyOn(console, "error").mockImplementation(() => {});
  q = createQdrantStub();
  q.install();
  filtering = true;
  const stub = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: RequestInit) => {
    const url = String(input), body = init?.body ? JSON.parse(String(init.body)) : {};
    const search = url.endsWith("/points/search");
    if (!search && !url.endsWith("/points/scroll")) return stub(input, init);
    const r = await stub(url.replace(/\/search$/, "/scroll"), { ...init, body: JSON.stringify({ limit: body.limit, offset: search ? undefined : body.offset, filter: filtering ? body.filter : undefined }) });
    const { result } = await r.json() as Json;
    return new Response(JSON.stringify({ result: search ? result.points.map((p: Json) => ({ ...p, score: 0.95 })) : result }), { status: r.status, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
});
afterEach(() => { q.restore(); vi.restoreAllMocks(); vi.unstubAllEnvs(); });

const live = (n: number, extra: Json = {}) => q.col(LT).set(id(n), { content: `live ${n}`, created_at: OLD, ...extra });
const retired = (n: number, marks: Json = MARKS) => live(n, { content: `HIDDEN ${n}`, ...marks });
const tool = async (name: string, args: Json) => {
  const r = await callTool(name, args);
  expect(r.isError, r.text).toBeFalsy();
  return r;
};
const cluster = (action: string, more: Json = {}) => tool("memory_organize", { operation: "cluster", action, query: "q", min_cluster_size: 2, ...more });
const prune = (dry_run: boolean) => tool("memory_organize", { operation: "prune", criteria: { older_than_days: 30 }, dry_run });
/** What contradiction_check hands to its detector, and to the audit entry. */
const compared = async (limit = 10) => (await import("../src/index.js") as any).contradictionCandidates(LT, new Array(768).fill(0.01), limit);
const ids = (points: Json[]) => points.map((p) => p.id);
const everything = () => JSON.stringify(Object.entries(q.store).filter(([, m]) => m.size > 0).map(([c, m]) => [c, [...m]]));

describe.each(Object.entries(RETIRED))("a retired memory, %s", (_shape, marks) => {
  // With the store's filters off, isRetired alone decides.
  describe.each([true, false])("store filters %s", (on) => {
    beforeEach(() => { filtering = on; live(1); retired(2, marks); live(3); });

    it("is not in a cluster's answer", async () => {
      const r = await cluster("identify");
      expect([ids(r.json.cluster.members), r.text.includes("HIDDEN")]).toEqual([[A, C], false]);
    });
    it("is neither merged, deleted nor named by a merge", async () => {
      const r = await cluster("merge");
      expect([r.json.memories_merged, r.text.includes(B)]).toEqual([2, false]);
      expect([q.col(LT).has(A), q.col(LT).get(B)?.content, q.col(LT).has(C)]).toEqual([false, "HIDDEN 2", false]);
      expect([...q.col(LT).values()].filter((p) => p.content.includes("HIDDEN"))).toHaveLength(1);
    });
    it("is neither listed nor deleted by prune", async () => {
      const dry = await prune(true);
      expect([ids(dry.json.candidates), dry.text.includes("HIDDEN")]).toEqual([[A, C], false]);
      expect((await prune(false)).json.deleted).toBe(2);
      expect([...q.col(LT).keys()]).toEqual([B]);
    });
    it("is not compared by contradiction_check", async () => {
      expect(ids(await compared())).toEqual([A, C]);
    });
  });

  it("is not sent to the model by the contradiction detector", async () => {
    const { ContradictionDetector } = await import("../src/memory-enhancements.js");
    const asked: string[] = [];
    const d = new ContradictionDetector({ ...q.deps(), ollamaGenerate: async (prompt: string) => { asked.push(prompt); return null; } } as any);
    const r = await d.detect("never use live", [{ id: A, score: 0.95, payload: { content: "always use live" } }, { id: B, score: 0.95, payload: { content: "always use HIDDEN", ...marks } }] as any);
    expect(JSON.stringify(r)).not.toContain(B);
    expect([asked.join().includes("always use live"), asked.join().includes("HIDDEN")]).toEqual([true, false]);
  });
  it("is not deleted from hot by the consolidation cycle", async () => {
    const { HippocampalConsolidation } = await import("../src/frontier-capabilities.js");
    q.col(HOT).set(A, { content: "live", created_at: OLD }).set(B, { content: "HIDDEN", created_at: OLD, ...marks });
    await new HippocampalConsolidation({ ...q.deps(), qdrantRequest: async () => ({ result: { points_count: 25 } }) } as any).runConsolidationCycle();
    expect([...q.col(HOT).keys()]).toEqual([B]);
  });
  it("is no candidate of the pruning engine", async () => {
    const { PruningEngine } = await import("../src/memory-enhancements.js");
    live(1, { confidence: 0.1 }); retired(2, { ...marks, confidence: 0.1 });
    expect((await new PruningEngine(q.deps() as any).identifyCandidates()).map((c) => c.id)).toEqual([A]);
  });
  it("is refused by the pruning engine", async () => {
    const { PruningEngine } = await import("../src/memory-enhancements.js");
    retired(2, marks);
    await expect(new PruningEngine(q.deps() as any).executePrune(B)).rejects.toThrow(/retired by a rollback/);
    expect([q.col(LT).has(B), q.col(COLD).size]).toEqual([true, 0]);
  });
  it("is refused by a tier transfer", async () => {
    const { HippocampalConsolidation } = await import("../src/frontier-capabilities.js");
    retired(2, marks);
    await expect(new HippocampalConsolidation(q.deps() as any).tierTransfer(B, "long_term", "warm", "r")).rejects.toThrow(/retired by a rollback/);
    expect([q.col(LT).has(B), q.col("memories_warm").size]).toEqual([true, 0]);
  });
  it.each([["its id", [A, B], []], ["a query", [A], [B]]])("is not preloaded by %s", async (_by, needed, found) => {
    const { PredictivePreloader } = await import("../src/advanced-memory.js");
    live(1); retired(2, marks);
    const pattern = { id: id(990), payload: { id: id(990), strength: 1, likely_needed_memories: needed, memory_queries: ["q"] }, score: 1 };
    const hits = (found as string[]).map((x) => ({ id: x, score: 0.9, payload: { ...q.col(LT).get(x)! } }));
    await new PredictivePreloader({ ...q.deps(), searchPoints: async (c: string) => (c === LT ? hits : [pattern]) } as any).preloadForSession("anything");
    expect([...q.col(WM).values()].map((p) => p.content)).toEqual(["live 1"]);
  });
  it("is not synced, neither as a new copy nor over a live memory", async () => {
    const { FederationManager } = await import("../src/advanced-memory.js");
    const node = { type: "federation_instance", federation_id: id(991), jurisdiction: "eu" }, d = q.deps() as any;
    const sync = (found: Json[]) => new FederationManager({ ...d, searchPoints: async () => found,
      scrollPoints: async (c: string, ...rest: any[]) => (c === "federation_registry" ? [{ payload: node }] : d.scrollPoints(c, ...rest)),
      getPoint: async (c: string, x: string) => (c === "federation_registry" ? { payload: node } : d.getPoint(c, x)) } as any).syncCollections(id(992), "private");
    retired(2, { ...marks, updated_at: "2026-12-02" });
    const before = everything();
    expect((await sync([])).memories_sent).toBe(0);
    expect((await sync([{ id: C, score: 0.99, payload: { content: "live 3", updated_at: "2026-12-01" } }])).conflicts_resolved).toBe(0);
    expect(everything()).toBe(before);
  });
  it("is not overwritten by a sync with the text of a similar live memory", async () => {
    const { FederationManager } = await import("../src/advanced-memory.js");
    const node = { type: "federation_instance", federation_id: id(991), jurisdiction: "eu" }, d = q.deps() as any;
    live(1, { updated_at: "2026-12-02" }); retired(2, { ...marks, updated_at: "2026-12-01" });
    const before = everything();
    // The store as it answers: the retired one is nearest, unless the search leaves it out.
    let nearest = (filter: unknown) => (filter ? A : B);
    const sync = () => new FederationManager({ ...d, searchPoints: async (_c: string, _v: number[], _n: number, _t: number, filter?: unknown) => [{ id: nearest(filter), score: 0.99, payload: { ...q.col(LT).get(nearest(filter))! } }],
      scrollPoints: async (c: string, ...rest: any[]) => (c === "federation_registry" ? [{ payload: node }] : d.scrollPoints(c, ...rest)),
      getPoint: async (c: string, x: string) => (c === "federation_registry" ? { payload: node } : d.getPoint(c, x)) } as any).syncCollections(id(992), "private");
    await sync();
    expect(everything()).toBe(before);
    nearest = () => B; // whatever the search gave
    await sync();
    expect(q.col(LT).get(B)!.content).toBe("HIDDEN 2");
  });
  it("is not in the answer of a search by jurisdiction", async () => {
    const { DataSovereignty } = await import("../src/advanced-memory.js");
    const hits = [{ id: A, score: 0.9, payload: { content: "live", jurisdiction: "eu" } }, { id: B, score: 0.9, payload: { content: "HIDDEN", ...marks } }];
    const r = await new DataSovereignty({ ...q.deps(), searchPoints: async () => hits } as any).filterByJurisdiction("q", "eu");
    expect([ids(r.memories), r.total_found, r.filtered_out]).toEqual([[A], 1, 0]);
  });
});

it("a memory retired between the read of a prune and its delete stays", async () => {
  live(1); live(2);
  let done = false;
  q.onChange = (c, op) => { if (!done && c === LT && op === "delete") { done = true; Object.assign(q.col(LT).get(B)!, MARKS); } };
  await prune(false);
  expect([done, [...q.col(LT).keys()]]).toEqual([true, [B]]);
});

describe.each(Object.entries(RETIRED))("retired memories take no place from live ones, %s", (_shape, marks) => {
  it("in contradiction_check, whose limit is small", async () => {
    for (const n of [1, 2, 3]) retired(n, marks);
    live(4); live(5);
    expect(ids(await compared(2))).toEqual([id(4), id(5)]);
  });
  it("in a search by jurisdiction, whose limit is small", async () => {
    for (const n of [1, 2, 3, 4]) retired(n, { ...marks, jurisdiction: "eu" });
    live(5, { jurisdiction: "eu" }); live(6, { jurisdiction: "us" });
    const { DataSovereignty } = await import("../src/advanced-memory.js");
    const searchPoints = async (c: string, _vector: number[], limit: number, _least: number, filter?: Json) =>
      (await (await fetch(`${QDRANT_URL}/collections/${c}/points/search`, { method: "POST", body: JSON.stringify({ limit, filter }) })).json() as Json).result;
    const r = await new DataSovereignty({ ...q.deps(), generateEmbedding: async () => new Array(768).fill(0.01), searchPoints } as any).filterByJurisdiction("q", "eu", LT, 2);
    expect([ids(r.memories), r.filtered_out]).toEqual([[id(5)], 1]);
  });
  it("and what the limit of that search leaves out is not counted as of another jurisdiction", async () => {
    const eu = { jurisdiction: "eu" };
    live(1, eu); live(2, eu); retired(3, { ...marks, ...eu }); retired(4, { ...marks, ...eu }); live(5, eu); live(6, { jurisdiction: "global" });
    const { DataSovereignty } = await import("../src/advanced-memory.js");
    const searchPoints = async (c: string, _vector: number[], limit: number, _least: number, filter?: Json) =>
      (await (await fetch(`${QDRANT_URL}/collections/${c}/points/search`, { method: "POST", body: JSON.stringify({ limit, filter }) })).json() as Json).result;
    const r = await new DataSovereignty({ ...q.deps(), generateEmbedding: async () => new Array(768).fill(0.01), searchPoints } as any).filterByJurisdiction("q", "eu", LT, 2);
    expect([r.total_found, r.filtered_out]).toEqual([2, 0]);
  });
  it("in a cluster, which reads 50", async () => {
    for (let n = 1; n <= 50; n++) retired(n, marks);
    live(51); live(52);
    expect(ids((await cluster("identify")).json.cluster?.members ?? [])).toEqual([id(51), id(52)]);
  });
  it("in prune, which reads 1000", async () => {
    for (let n = 1; n <= 1000; n++) retired(n, marks);
    live(1001);
    expect(ids((await prune(true)).json.candidates)).toEqual([id(1001)]);
  });
});

describe("what is not retired stays in", () => {
  it("a restored memory, a null mark and a superseded one", async () => {
    live(1, { restored_from_rollback: "rb-1" }); live(2, { retired_by_rollback: null }); live(3, { status: "superseded" });
    expect(ids((await cluster("identify")).json.cluster.members)).toEqual([A, B, C]);
    expect(ids((await prune(true)).json.candidates)).toEqual([A, B, C]);
  });
  it("a cluster asked for one project still gets only that project", async () => {
    live(1, { project: "a" }); live(2, { project: "b" }); live(3, { project: "a" }); retired(4, { ...MARKS, project: "a" });
    expect(ids((await cluster("identify", { project: "a" })).json.cluster.members)).toEqual([A, C]);
  });
});

it("an erasure still finds and removes a retired memory, in every tier", async () => {
  live(1); retired(2);
  for (const c of [HOT, COLD]) q.col(c).set(B, { ...q.col(LT).get(B)! });
  expect((await tool("memory_forget", { mode: "search", query: "q" })).text).toContain(B);
  await tool("memory_forget", { mode: "delete", memory_ids: [B], confirm: true });
  expect([q.col(LT).has(A), [LT, HOT, COLD].filter((c) => q.col(c).has(B))]).toEqual([true, []]);
});
