// What a merge, a tier move and a tool update keep: the text somebody else wrote or removed
// meanwhile, the pin of the copy, and the event of a guard decision. Hermetic:
// tests/helpers/qdrant-erasure-stub.ts.
import { randomBytes } from "node:crypto";
import { createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { callTool, createQdrantStub, OLLAMA_URL, QDRANT_URL, type Json, type QdrantStub } from "./helpers/qdrant-erasure-stub.js";
import { eraseMemory } from "../src/erasure.js";
import { HippocampalConsolidation } from "../src/frontier-capabilities.js";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const [A, B, C] = [1, 2, 3].map((n) => id(900 + n));
const LT = "claude_memories", HOT = "memories_hot", WARM = "memories_warm";
const OLD = new Date(Date.now() - 10 * 86_400_000).toISOString();
let q: QdrantStub;

beforeEach(() => {
  for (const k of ["USER", "DB", "PASSWORD", "HOST", "PORT"]) vi.stubEnv(`CLAUDE_MEMORY_PG_${k}`, undefined);
  for (const k of ["STAGE_8_DUAL_WRITE", "STAGE_11_DUAL_WRITE", "STAGE_13_DUAL_WRITE"]) vi.stubEnv(k, undefined);
  vi.stubEnv("QDRANT_URL", QDRANT_URL);
  vi.stubEnv("OLLAMA_URL", OLLAMA_URL);
  vi.spyOn(console, "error").mockImplementation(() => {});
  q = createQdrantStub();
  q.install();
});
afterEach(() => { q.restore(); vi.restoreAllMocks(); vi.unstubAllEnvs(); });

/** Run act before the first request that matches is applied. */
const before = (match: (url: string, body: string) => boolean, act: () => Promise<void> | void) => {
  const inner = globalThis.fetch;
  let done = false;
  globalThis.fetch = (async (input: any, init?: any) => {
    if (!done && match(String(input), String(init?.body ?? ""))) { done = true; await act(); }
    return inner(input, init);
  }) as typeof fetch;
};
const firstRemoval = (url: string) => url.includes(`/collections/${LT}/points/delete`);
const change = (x: string, content: string) => q.col(LT).set(x, { ...q.col(LT).get(x)!, content });

describe("a merge", () => {
  const merge = () => callTool("memory_organize", { operation: "cluster", action: "merge", query: "q", min_cluster_size: 2 });
  const stored = () => JSON.stringify([...q.col(LT)]);
  beforeEach(() => {
    for (const [x, t] of [[A, "alpha"], [B, "beta text"], [C, "gamma"]]) q.col(LT).set(x, { content: t, created_at: OLD });
    q.searchHits[LT] = [A, B, C];
  });
  it.each([[A], [C]])("keeps out a memory that is deleted while it is made, also when another one is edited (%s)", async (edited) => {
    before(firstRemoval, async () => {
      expect((await eraseMemory(B, q.deps())).still_present).toEqual([]);
      change(edited, "edited meanwhile");
    });
    await merge();
    expect(stored()).not.toContain("beta text");
  });
  it("keeps an edit of the merge itself, also when an original is edited", async () => {
    before(firstRemoval, () => {
      for (const [k, p] of q.col(LT)) if ((p as Json).is_merged) change(k, "somebody wrote the merge anew");
      change(C, "edited meanwhile");
    });
    await merge();
    expect(stored()).toContain("somebody wrote the merge anew");
  });
  it("is made again without an original that was edited, also when the write screen masked its text", async () => {
    q.col(LT).set(B, { content: `the deploy uses ${"AKIA" + "IOSFODNN7" + "EXAMPLE"} today`, created_at: OLD });
    const was = String(q.col(LT).get(C)?.content);
    before(firstRemoval, () => { change(C, "edited meanwhile"); });
    await merge();
    const m = [...q.col(LT).values()].find((p) => (p as Json).is_merged) as Json;
    expect(m.content).toContain("the deploy uses");
    expect(m.content).not.toContain("EXAMPLE");
    expect(m.content).not.toContain(was);
  });
  it("stays evidence only when the write screen restricted it", async () => {
    q.col(LT).set(B, { content: "The plan is to spawn new agents without limit.", created_at: OLD });
    before(firstRemoval, () => { change(A, "edited meanwhile"); });
    await merge();
    const m = [...q.col(LT).values()].find((p) => (p as Json).is_merged) as Json;
    expect([m.can_use_as_instruction, m.requires_user_confirmation, m.guard?.outcome]).toEqual([false, true, "restrict"]);
  });
});

describe("a copy in another tier", () => {
  it("keeps its pin when its source is edited while it moves", async () => {
    const p = { content: "text", type: "fact", created_at: OLD, last_consolidated: OLD };
    q.col(WARM).set(A, { ...p });
    q.col(LT).set(A, { ...p, tier: "long_term", pinned: true, pinned_at: OLD });
    let done = false;
    q.onChange = (c, o) => { if (!done && c === WARM && o === "delete") { done = true; q.col(WARM).set(A, { ...p, content: "edited" }); } };
    await new HippocampalConsolidation({ ...q.deps(), qdrantRequest: async () => ({ result: { points_count: 25 } }) } as any).runConsolidationCycle();
    expect(q.col(LT).get(A)).toMatchObject({ pinned: true, pinned_at: OLD });
  });
  // The recall itself, so that its writes run as they do for a user: a confirmed memory recalled often goes to hot.
  const TRUSTED = { created_at: OLD, type: "fact", provenance_status: "user_confirmed", can_use_as_instruction: true, access_count: 9 };
  const recall = async () => {
    const r = await callTool("memory_recall", { query: "text" });
    expect(r.isError, r.text).toBeFalsy();
    await vi.waitFor(() => expect(q.col(HOT).get(A)?.promoted_from).toBe("long_term"));
    await new Promise((done) => setTimeout(done, 20));
  };
  beforeEach(() => { q.searchHits[LT] = [A]; });
  it("that was there before a recall refreshed it stays when its source goes meanwhile", async () => {
    q.col(LT).set(A, { content: "text", ...TRUSTED });
    q.col(HOT).set(A, { content: "text", ...TRUSTED, tier: "hot" });
    before((url) => url.includes(`/collections/${HOT}/points/payload`) || url.endsWith(`/collections/${HOT}/points?wait=true`), () => { q.col(LT).delete(A); });
    await recall();
    expect(q.col(HOT).get(A)?.content).toBe("text");
  });
  it("gets the text its memory was given in an edit when a recall refreshes it", async () => {
    q.col(LT).set(A, { content: "edited text", ...TRUSTED, updated_at: new Date().toISOString() });
    q.col(HOT).set(A, { content: "text", ...TRUSTED, tier: "hot" });
    await recall();
    expect(q.col(HOT).get(A)?.content).toBe("edited text");
  });
  it("is not made again by a recall when the memory is deleted meanwhile", async () => {
    q.col(LT).set(A, { content: "edited text", ...TRUSTED, updated_at: new Date().toISOString() });
    q.col(HOT).set(A, { content: "text", ...TRUSTED, tier: "hot" });
    let ran = 0;
    before((url) => url.includes(`/collections/${HOT}/points/payload`) || url.endsWith(`/collections/${HOT}/points?wait=true`), async () => {
      expect((await eraseMemory(A, q.deps())).still_present).toEqual([]);
      ran++;
    });
    await callTool("memory_recall", { query: "text" });
    await vi.waitFor(() => expect(ran).toBe(1));
    await new Promise((done) => setTimeout(done, 30));
    expect([q.col(HOT).size, q.col(LT).size]).toEqual([0, 0]);
  });
});

it("a reject removes every copy of the id, whatever it reads, and names where", async () => {
  const key = randomBytes(12).toString("hex"), held = { content: "one text", quarantine_status: "quarantined" };
  vi.stubEnv("GOVERNANCE_API_KEY", key);
  vi.resetModules();
  const { governanceRequestHandler } = await import("../src/index.js");
  q.col(LT).set(A, held);
  q.col(WARM).set(A, { ...held, content: "another text" });
  q.col(HOT).set(A, { content: "a third text, not held" });
  const server = createServer((req, res) => { void governanceRequestHandler(req, res); });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  try {
    const answer = await new Promise<string>((done, fail) => { // node:http: the store stub replaces fetch
      const req = request({ port: (server.address() as AddressInfo).port, host: "127.0.0.1", path: "/memory/quarantine", method: "POST", agent: false, headers: { "x-api-key": key } }, (res) => {
        let text = "";
        res.on("data", (d) => { text += d; }).on("end", () => done(text));
      });
      req.on("error", fail).end(JSON.stringify({ operation: "reject", id: A, actor: "op", reason: "r" }));
    });
    expect([...new Set(JSON.parse(answer).removed_from)].sort(), answer).toEqual([LT, HOT, WARM].sort());
    expect([LT, WARM, HOT].map((c) => q.col(c).size)).toEqual([0, 0, 0]);
  } finally { await new Promise((done) => server.close(done)); }
});

describe("a guard decision", () => {
  it.each([
    ["episode", "episodes", { task: "t", started_at: OLD, updated_at: OLD }, (v: string) => ({ operation: "update", episode_id: A, learnings: [v] })],
    ["episode", "episodes", { task: "t", started_at: OLD, updated_at: OLD, status: "active" }, (v: string) => ({ operation: "complete", episode_id: A, outcome: "completed", learnings: [v] })],
    ["procedure", "procedures", { name: "n", steps: [], times_used: 0, updated_at: OLD }, (v: string) => ({ operation: "feedback", procedure_id: A, success: true, improvement_notes: v })],
  ])("on an update of %s is reported as an event", async (tool, coll, payload, args) => {
    q.col(coll).set(A, payload);
    const lines: string[] = [];
    vi.mocked(console.error).mockImplementation((...a) => { lines.push(a.join(" ")); });
    const w = vi.spyOn(process.stderr, "write").mockImplementation(((s: unknown) => { lines.push(String(s)); return true; }) as any);
    const r = await callTool(tool, args(`the value is ${"ghp_"}a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8`));
    w.mockRestore();
    expect(r.isError, r.text).toBeFalsy();
    expect(lines.filter((l) => l.includes("[security-event]") && l.includes("\"redact\"") && l.includes(coll)), JSON.stringify(q.col(coll).get(A))).toHaveLength(1);
  });
});
