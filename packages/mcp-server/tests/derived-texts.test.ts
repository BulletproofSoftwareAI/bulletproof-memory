// Every job that stores a text built from memories, while one of them is deleted, and when the job dies on the way.
// The delete runs as a whole before each request of the job, and the job as a whole before each request of the delete;
// the job goes on to its end or dies after any of its requests. Hermetic: tests/helpers/qdrant-erasure-stub.ts.
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DERIVED_LINK_FIELDS, eraseMemory } from "../src/erasure.js";
import { HippocampalConsolidation } from "../src/frontier-capabilities.js";
import { AbstractionEngine } from "../src/memory-enhancements.js";
import { releaseQuarantined } from "../src/quarantine.js";
import { dropUnfinished } from "../src/stored-text.js";
import { callTool, createQdrantStub, OLLAMA_URL, QDRANT_URL, type Json, type QdrantStub } from "./helpers/qdrant-erasure-stub.js";
import { storeSites } from "./helpers/store-sites.js";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const [A, B, C] = [1, 2, 3].map((n) => id(900 + n));
const TEXT = "the vault code of the north door", LT = "claude_memories";
const COLLECTIONS = [LT, "memories_warm", "memories_hot", "memories_cold", "heuristics", "episodes", "memory_quarantine", "short_term_memory"];
let q: QdrantStub;
const start = () => {
  q?.restore();
  q = createQdrantStub();
  q.install();
};
beforeEach(() => {
  for (const k of ["USER", "DB", "PASSWORD", "HOST", "PORT"]) vi.stubEnv(`CLAUDE_MEMORY_PG_${k}`, undefined);
  vi.stubEnv("QDRANT_URL", QDRANT_URL);
  vi.stubEnv("OLLAMA_URL", OLLAMA_URL);
  vi.spyOn(console, "error").mockImplementation(() => {});
  start();
});
afterEach(() => { q.restore(); vi.restoreAllMocks(); vi.unstubAllEnvs(); });

/** Called before every request of the job and of the delete. */
let gate: () => Promise<void> = async () => {};
/** The store as the two engines use it, with the gate and the model. */
const engine = (): any => {
  const d = q.deps();
  for (const k of ["getPoint", "scrollPoints", "storePoint", "createPoint", "deletePoints", "changePayload", "updatePayload"]) { const f = d[k]; d[k] = async (...a: unknown[]) => { await gate(); return f(...a); }; }
  return { ...d, ollamaGenerate: async (prompt: string) => { await gate(); return answer(prompt); } };
};
const now = () => new Date(Date.now() - 60_000).toISOString();
const three = (c: string, more: Json = {}) => { [[A, TEXT], [B, "another memory"], [C, "a third memory"]].forEach(([x, content]) => q.col(c).set(x, { content, created_at: now(), ...more })); q.searchHits[LT] = [A, B, C]; };
const JOBS: Record<string, { set: () => void; run: () => Promise<any> }> = {
  "memory_summarize": { set: () => three(LT), run: () => callTool("memory_summarize", { memory_ids: [A, B], tier: "long_term" }) },
  "memory_summarize of a summary of it": {
    set: () => { three(LT); q.col(LT).set(id(955), { content: `[SUMMARIZED from 1 memories]\n\n[1] ${TEXT}`, is_summary: true, summarized_from: [A], created_at: now() }); },
    run: () => callTool("memory_summarize", { memory_ids: [id(955), B], tier: "long_term" }),
  },
  "a cluster summary": { set: () => three(LT), run: () => callTool("memory_organize", { operation: "cluster", action: "summarize", query: "q", min_cluster_size: 2 }) },
  "a merge": { set: () => three(LT), run: () => callTool("memory_organize", { operation: "cluster", action: "merge", query: "q", min_cluster_size: 2 }) },
  "facts, principles and heuristics": { set: () => three("episodes", { status: "completed" }), run: async () => {
    const d = engine(), read = [];
    for (const x of [A, B, C]) { const e = await d.getPoint("episodes", x); if (e) read.push({ id: x, content: e.payload.content }); }
    return new AbstractionEngine(d).consolidate(read);
  } },
  "a release from quarantine": {
    set: () => { q.col("memory_quarantine").set(A, { content: TEXT, quarantine_status: "quarantined", quarantined_from: LT, created_at: now() }); },
    run: async () => {
      const { quarantineDeps } = await import("../src/index.js");
      return releaseQuarantined(quarantineDeps(), { id: A, actor: "operator:a", via: "test", content_sha256: createHash("sha256").update(TEXT).digest("hex") });
    },
  },
  "facts of a consolidation cycle": { set: () => three("episodes"), run: () => new HippocampalConsolidation(engine()).runConsolidationCycle() },
};

/** The model answers with the text it was given, as a real one may. */
const answer = (prompt: string): string => {
  const said = prompt.includes(TEXT) ? TEXT : "something else that was said";
  if (prompt.includes('"facts"')) return JSON.stringify({ facts: [said], patterns: [], decisions: [] });
  if (prompt.includes("JSON array of strings")) return JSON.stringify([said, `${said}, too`]);
  if (prompt.includes('"principle"')) return JSON.stringify([{ principle: `${said} as a principle`, source_indices: [0, 1] }, { principle: `${said} as another one`, source_indices: [0, 1] }]);
  if (prompt.includes('"heuristic"')) return JSON.stringify([{ heuristic: `${said} as a heuristic`, source_indices: [0, 1] }]);
  return "internal";
};

type Who = "job" | "delete";
/** DERIVED_STEP=1 tries every request; the suite takes some of them. */
const STEP = Number(process.env.DERIVED_STEP ?? 6);
/** `other` runs as a whole before request `at` of `first`; the job stops for good after `dies` of its requests. */
async function play(name: string, first: Who, at: number, dies: number, deletes = true) {
  start();
  JOBS[name].set();
  const who = new AsyncLocalStorage<Who>(), count = { job: 0, delete: 0 }, inner = globalThis.fetch;
  const asked = { said: undefined as any, died: false };
  let done!: () => void;
  const jobOver = new Promise<void>((r) => { done = r; });
  const act = { job: async () => { await Promise.race([who.run("job", () => JOBS[name].run()).then((r) => { asked.said ??= r; }, () => {}), jobOver]); },
    // Not as a tool: a check of the model that both wait for would stop them for good here.
    delete: async () => { const r = await who.run("delete", () => eraseMemory(A, engine())); deleted = { success: r.errors.length + r.still_present.length === 0 }; } };
  let deleted: any, met = false;
  gate = async () => {
    const w = who.getStore();
    if (!w) return;
    if (w === first && !met && count[w]++ === at) { met = true; await act[first === "job" ? "delete" : "job"](); }
    else if (w !== first || met) count[w]++;
    if (w === "job" && count.job > dies) { asked.died = true; done(); await new Promise<void>(() => {}); }
  };
  globalThis.fetch = (async (u: any, i?: any) => {
    await gate();
    if (String(u).includes("/api/generate")) return new Response(JSON.stringify({ response: answer(JSON.parse(i.body).prompt) }), { status: 200 });
    return inner(u, i);
  }) as typeof fetch;
  await act[first]();
  if (!met && deletes) await act[first === "job" ? "delete" : "job"]();
  gate = async () => {};
  const points = () => COLLECTIONS.flatMap((c) => [...q.col(c)].map(([x, p]) => ({ c, x, p }))).filter(({ p }) => JSON.stringify(p).includes(TEXT));
  const shown = points().filter(({ p }) => !p.unfinished_until).map(({ c, x }) => `${c}/${x}`);
  await dropUnfinished(q.deps(), COLLECTIONS, Date.now() + 3_600_000);
  return { deleted, shown, later: points().map(({ c, x }) => `${c}/${x}`), reached: met, count, said: asked.said, died: asked.died };
}

describe.each(Object.keys(JOBS))("%s", (name) => {
  it("does what it did before when nothing is deleted", async () => {
    JOBS[name].set();
    const inner = globalThis.fetch;
    globalThis.fetch = (async (u: any, i?: any) => (String(u).includes("/api/generate") ? new Response(JSON.stringify({ response: answer(JSON.parse(i.body).prompt) }), { status: 200 }) : inner(u, i))) as typeof fetch;
    const r = await JOBS[name].run();
    expect(r?.isError, r?.text).toBeFalsy();
    const made = COLLECTIONS.flatMap((c) => [...q.col(c)]).filter(([x, p]) => (name.startsWith("a release") ? p.quarantine_status === "released" : ![A, B, C, id(955)].includes(x)) && String(p.content).includes(TEXT));
    expect(made.length).toBeGreaterThan(0);
    expect(made.filter(([, p]) => p.unfinished_until)).toEqual([]);
  });
  it.each(["job", "delete"] as const)("leaves no text of a deleted memory, wherever it dies: the %s is interrupted", { timeout: 300_000 }, async (first) => {
    const bad: string[] = [];
    let runs = 0, successes = 0;
    for (let at = 0, more = true; more; at += first === "job" ? 1 : STEP * 3) {
      const whole = await play(name, first, at, Infinity);
      more = whole.reached;
      const check = (r: typeof whole, dies: number) => { runs++; if (r.deleted?.success) successes++; if (r.deleted?.success && (r.shown.length || r.later.length)) bad.push(`at ${at}, dies after ${dies}: ${[...r.shown, ...r.later]}`); };
      check(whole, Infinity);
      for (let dies = first === "job" ? at : at % STEP; dies < whole.count.job; dies += STEP) check(await play(name, first, at, dies), dies);
    }
    if (process.env.DERIVED_STEP) process.stdout.write(`DERIVED ${name} | ${first} interrupted | ${runs} runs | ${successes} deletes said done | ${bad.length} bad ${bad.slice(0, 2).join(" || ")}\n`);
    expect(successes).toBeGreaterThan(runs / 2);
    expect(bad.slice(0, 3), `${bad.length} of ${runs}`).toEqual([]);
  });
});

it("a release that dies on the way leaves the memory held or live, and shows no half one", async () => {
  const seen = new Set<string>();
  for (let dies = 0, died = true; died; dies++) {
    const r = await play("a release from quarantine", "job", 10_000, dies, false);
    died = r.died;
    const where = COLLECTIONS.filter((c) => q.col(c).has(A));
    expect(where.length, `dies after ${dies}`).toBeGreaterThan(0);
    seen.add(where.join("+"));
  }
  expect([...seen].sort()).toEqual(["claude_memories", "claude_memories+memory_quarantine", "memory_quarantine"]);
});

// A text built from a memory goes through storeDerived, a copy of one through storeOver or storeNew (src/stored-text.ts).
// Anything else that stores a point is named here, with the reason. A new line in this list needs the same question:
// can the text be that of a memory that is being deleted?
describe("every place that stores a point", () => {
  const OWN = "what the caller gives it, or records of its own";
  const ALLOWED: Record<string, [number, string]> = {
    "stored-text.ts collection": [2, "storeOver"], "stored-text.ts to.collection": [2, "storeNew and storeDerived"],
    "index.ts collection": [4, "storePoint itself, what workflow-groups.ts w.to gives it, the rewrite of a point as it was read, and the create of a release, which looks at the note itself"],
    "index.ts c": [3, "what the shared functions are given: store, create, hold"],
    "index.ts raw PUT collection": [1, "storePointLanded"], "index.ts raw PUT COLLECTIONS.QUARANTINE": [1, "holdText: unfinished until the notes were looked at (quoted-text.test.ts deletes right before it)"],
    "index.ts COLLECTIONS.LONG_TERM": [1, "memory_store: " + OWN],
    "index.ts COLLECTIONS.WORKING": [1, "a scratch entry: " + OWN],
    "index.ts COLLECTIONS.EPISODES": [1, OWN], "index.ts COLLECTIONS.LEARNINGS": [1, OWN], "index.ts COLLECTIONS.BENCHMARKS": [1, OWN],
    "index.ts COLLECTIONS.PROCEDURES": [1, OWN], "index.ts COLLECTIONS.TRAJECTORIES": [1, OWN],
    "index.ts COLLECTIONS.LINKS": [4, "a link: ids and a type"], "memgraph-link-import.ts raw PUT links": [1, "links"],
    "index.ts COLLECTIONS.AUDIT_LOG": [2, "an audit entry"],
    "workflow-groups.ts w.to": [2, "a record made from sources of one group, and the earlier one put back when a source was only edited; both read the sources again before and after: workflow-groups.test.ts"],
    "erasure.ts c.name": [1, "the delete rewrites a summary"], "erasure.ts c": [1, "the same, for a caller that gives no rewriteStored"], "erasure.ts collection": [1, "the delete takes text out of an audit entry"],
    "advanced-memory.ts c": [2, "handed to the delete"],
    "earlier-wordings.ts EARLIER_WORDINGS": [1, "what a memory said before an edit: only the delete code reads it, and removes it with the memory"],
    "shared-only.ts raw PUT undefined": [1, "stores nothing: the pattern that recognises such a request, to put the mark on it"],
    "memory-handover.ts raw PUT AUDIT": [1, "an audit entry of a hand-over: two names and counts, no text"],
    "open-delete.ts OPEN_DELETES": [1, "what an unfinished delete still has to look for: only the delete code reads it, and removes it"],
  };
  const calls = () => {
    const found: Record<string, number> = {};
    for (const { key } of storeSites()) found[key] = (found[key] ?? 0) + 1;
    return found;
  };
  it("names what a text was built from in a field that a delete follows", () => {
    // The same list as in the design of the rollback: what makes an entry a derived text.
    for (const f of ["source_ids", "summarized_from", "member_ids", "source_episode_ids", "source_fact_ids", "source_principle_ids"]) expect(DERIVED_LINK_FIELDS, f).toContain(f);
  });
  it("is the shared function or is named with its reason", () => {
    expect(calls()).toEqual(Object.fromEntries(Object.entries(ALLOWED).map(([k, [n]]) => [k, n])));
  });
});
