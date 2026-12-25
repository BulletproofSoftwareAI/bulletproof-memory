// The scheduled workflows in team mode, from their start to the store: the published copies of workflows/*.json against
// the server's real request handler. Two people with private and shared memories; no text may cross from one group to another.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanEnvironment, createStore, put, restoreEnvironment, serve as twoPeople, uuid, type Server, type Store } from "./helpers/two-people.js";
import { CONSOLIDATION, PRUNING, runWorkflow, serve, TRANSFER, type Bridge, type Options } from "./helpers/workflow-run.js";

type Json = Record<string, any>;
const REHYDRATION = "memory-hot-rehydration-weekly-sun-2am.json", COMPACTION = "memory-compaction-workflow.json", VERIFY = "memory-memory-verify-sweep-daily-630am.json";
const CAUSAL = "memory-causal-pattern-extraction-daily-530am.json", ABSTRACTION = "memory-hierarchical-abstraction-llm.json", PREDICTIVE = "memory-predictive-pattern-extraction-daily-2am.json";
const SKILLS = "memory-skill-discovery.json", TRAILS = "memory-stigmergy-auto-reinforce-daily-430am.json", RECORDINGS = "memory-session-recording-sync-daily-6am.json", ASSESSMENT = "memory-self-assessment-report-weekly-tue-6am.json";
const CONFLICTS = "memory-daily-conflict-resolver-130am.json", CONTRADICTIONS = "memory-contradiction-check-daily-100am.json", CLUSTERS = "memory-memory-organize-clusters-weekly-sun-230am.json";
const key = () => randomBytes(24).toString("hex");
const KEYS = { operator: key(), workflows: key(), ann: key(), ben: key() };
const grants = ["read", "write", "forget", "all_projects"];
const policyFile = join(mkdtempSync(join(tmpdir(), "team-workflows-")), "policy.json");
writeFileSync(policyFile, JSON.stringify({ version: 1, name: "team", principals: { ann: { grants, person: "ann", key_env: "ANN_KEY" }, ben: { grants, person: "ben", key_env: "BEN_KEY" } } }), { mode: 0o600 });

let store: Store, server: Server, bridge: Bridge;
beforeAll(async () => {
  cleanEnvironment();
  store = createStore(); store.install();
  server = await twoPeople({ GOVERNANCE_API_KEY: KEYS.operator, BPM_WORKFLOW_KEY: KEYS.workflows, ANN_KEY: KEYS.ann, BEN_KEY: KEYS.ben, BPM_ACCESS_POLICY: policyFile });
  bridge = await serve(server.idx as any, KEYS.operator);
}, 60_000);
afterAll(async () => { await bridge.close(); await server.close(); restoreEnvironment(); });
beforeEach(() => store.empty());

const ago = (days: number): string => new Date(Date.now() - days * 86_400_000).toISOString();
/** Everybody a record can belong to. The name of each stands in its texts. */
const PEOPLE: Array<[string, Json]> = [
  ["ANN-PRIVATE", { owner: "ann", owner_assurance: "verified", visibility: "private" }], ["ANN-SHARED", { owner: "ann", owner_assurance: "verified", visibility: "project" }],
  ["BEN-PRIVATE", { owner: "ben", owner_assurance: "verified", visibility: "private" }], ["BEN-SHARED", { owner: "ben", owner_assurance: "verified", visibility: "project" }],
  ["ZOE-LEFT", { owner: "zoe", owner_assurance: "verified", visibility: "private" }], ["NOBODY", {}],
];
const ACTIVE = 4;
const id = (who: number, n: number): string => uuid((who + 1) * 1000 + n);
const each = (collection: string, count: number, payload: (n: number) => Json): void => PEOPLE.forEach(([mark, stamp], who) => {
  for (let n = 0; n < count; n++) put(store, collection, id(who, n), { ...stamp, project: "alpha", content: `${mark} number ${n}`, ...payload(n) });
});
const run = (name: string, opts: Options = {}) => runWorkflow(name, bridge, { ...opts, env: { BPM_TEAM: "on", BPM_WORKFLOW_KEY: KEYS.workflows, ...opts.env } });
const all = (collection: string): Json[] => Object.values(store.dump()[collection] ?? {});
const audits = (action: string): Json[] => all("audit_log").filter((p) => p.action === action);
const marks = PEOPLE.map(([m]) => m);
/** Whose record it is, as the server stamped it. */
const whose = (p: Json): string => PEOPLE.find(([, s]) => s.owner === p.owner && s.visibility === p.visibility)?.[0] ?? "?";
/** Every record with a text of somebody belongs to exactly that somebody. */
const nothingCrossed = (): void => {
  for (const [collection, records] of Object.entries(store.dump())) for (const p of Object.values(records as Json)) {
    const text = JSON.stringify(p), found = marks.filter((m) => text.includes(m));
    if (found.length > 0) expect({ collection, found }).toEqual({ collection, found: [whose(p as Json)] });
  }
};
const activeMarks = marks.slice(0, ACTIVE).sort();

describe("the workflows that move records", () => {
  it("pruning: each group by the rule, with a report of numbers", async () => {
    each("claude_memories", 3, (n) => ({ created_at: ago(5), ...(n === 0 ? { status: "superseded" } : n === 1 ? { confidence: 0.1 } : {}) }));
    const asked: Options["asked"] = [], direct: string[] = [];
    await run(PRUNING, { asked, direct });
    expect(audits("MEMORY_PRUNED_BATCH").map(whose).sort()).toEqual(activeMarks);
    for (const a of audits("MEMORY_PRUNED_BATCH")) expect(a.details).toMatchObject({ candidates: 2, pruned: 2, reasons: { superseded: 1, low_confidence: 1, unused: 0 } });
    expect(direct).toEqual([]);
    expect(asked!.filter((a) => a.path === "/memory/move")).toHaveLength(ACTIVE);
    nothingCrossed();
  });

  it("rehydration: the most used of each group, not of all together", async () => {
    each("memories_warm", 25, (n) => ({ created_at: ago(9), access_count: n }));
    await run(REHYDRATION);
    expect(audits("HOT_REHYDRATION").map((a) => [whose(a), a.details.from_warm]).sort()).toEqual(activeMarks.map((m) => [m, 20]));
    nothingCrossed();
  });

  it("tier transfer: old ones of each group; expired copies go by date, pinned ones stay", async () => {
    each("memories_warm", 2, (n) => ({ created_at: ago(n === 0 ? 30 : 1) }));
    each("memories_cold", 3, (n) => ({ created_at: ago(90), ...(n < 2 ? { retention_expires: ago(1) } : {}), ...(n === 1 ? { pinned: true } : {}) }));
    for (const c of ["claude_memories", "memories_hot", "short_term_memory"]) put(store, c, uuid(1), { content: "x", created_at: ago(1) });
    await run(TRANSFER);
    expect(audits("TIER_TRANSFER").map((a) => [whose(a), a.details.moved]).sort()).toEqual(activeMarks.map((m) => [m, 1]));
    const cold = Object.keys(store.dump().memories_cold ?? {});
    for (let who = 0; who < PEOPLE.length; who++) expect([0, 1, 2].map((n) => cold.includes(id(who, n)))).toEqual([false, true, true]);
    nothingCrossed();
  });

  it("consolidation: counts, promotes and prunes inside a group", async () => {
    each("episodes", 2, (n) => ({ created_at: ago(n === 0 ? 1 : 5) }));
    each("claude_memories", 3, (n) => ({ created_at: ago(10), access_count: n === 0 ? 3 : n === 1 ? 0 : 1 }));
    await run(CONSOLIDATION);
    const cycles = all("consolidation_cycles");
    expect(cycles.map(whose).sort()).toEqual(activeMarks);
    for (const c of cycles) expect(c).toMatchObject({ episodes_reviewed: 1, transferred_to_warm: 1, pruned: 1, failed: 0 });
    nothingCrossed();
  });

  it("compaction: one summary per group of its own memories; a group of 50 stays", async () => {
    PEOPLE.forEach(([mark, stamp], who) => {
      for (let n = 0; n < (mark === "BEN-SHARED" ? 50 : 52); n++) put(store, "claude_memories", id(who, n), { ...stamp, project: "alpha", type: "fact", content: `${mark} number ${n}`, created_at: ago(100 - n) });
    });
    await run(COMPACTION);
    const made = all("claude_memories").filter((p) => String(p.content).startsWith("[COMPACTED"));
    expect(made.map(whose).sort()).toEqual(["ANN-PRIVATE", "ANN-SHARED", "BEN-PRIVATE"]);
    for (const m of made) expect(m.content).toMatch(/^\[COMPACTED: 26 fact memories from alpha\]\n\n1\. /);
    expect(all("claude_memories").filter((p) => whose(p) === "ANN-PRIVATE")).toHaveLength(27);
    expect(all("claude_memories").filter((p) => whose(p) === "ZOE-LEFT")).toHaveLength(52);
    nothingCrossed();
  });

  it("verify sweep: old warm ones of each group", async () => {
    each("memories_warm", 2, (n) => ({ created_at: ago(n === 0 ? 40 : 2) }));
    each("claude_memories", 1, () => ({ created_at: ago(40) }));
    await run(VERIFY);
    expect(audits("MEMORY_VERIFY_SWEEP").map((a) => [whose(a), a.details.verified_count, a.details.failed]).sort()).toEqual(activeMarks.map((m) => [m, 1, 0]));
    nothingCrossed();
  });
});

describe("the workflows that find patterns", () => {
  it("errors: repeated ones of one group; the same error of two people is not one pattern", async () => {
    each("audit_log", 2, () => ({ action: "build", error: "disk full", timestamp: ago(1) }));
    put(store, "audit_log", id(0, 7), { ...PEOPLE[0][1], project: "alpha", action: "test", error: "ANN-PRIVATE once", timestamp: ago(1) });
    await run(CAUSAL);
    const found = all("causal_analysis");
    expect(found.map((p) => [whose(p), p.occurrences]).sort()).toEqual(activeMarks.map((m) => [m, 2]));
    nothingCrossed();
  });

  it("principles: from three recent learnings of one group", async () => {
    each("learnings", 3, () => ({ created_at: ago(1) }));
    await run(ABSTRACTION);
    const made = all("procedures");
    expect(made.map(whose).sort()).toEqual(activeMarks);
    nothingCrossed();
  });

  it("predictive patterns, skills and trails: from the trajectories of one group", async () => {
    each("trajectories", 3, () => ({ created_at: ago(1), task_type: "deploy", tool_sequence: ["a", "b", "c"], tools_used: ["a", "b"], execution_trace: [{ tool: "a" }], outcome: { success: true } }));
    PEOPLE.forEach(([mark], who) => { for (let n = 0; n < 3; n++) store.col("trajectories").get(id(who, n))!.key_decisions = [`${mark} decided`]; });
    await run(PREDICTIVE); await run(SKILLS); await run(TRAILS);
    expect(all("predictive_patterns").map((p) => [whose(p), p.occurrence_count, p.top_decisions[0].decision]).sort()).toEqual(activeMarks.map((m) => [m, 3, `${m} decided`]));
    expect(all("discovered_skills").map((p) => [whose(p), p.occurrence_count]).sort()).toEqual(activeMarks.map((m) => [m, 3]));
    expect(all("pheromone_trails").map(whose).sort()).toEqual(activeMarks.flatMap((m) => [m, m, m]));
    nothingCrossed();
  });

  it("recordings: each episode once, for its owner; self-assessment: numbers for each", async () => {
    each("episodes", 2, () => ({ created_at: ago(1) }));
    each("trajectories", 1, () => ({ created_at: ago(1), task_type: "weekly_review" }));
    await run(RECORDINGS); await run(RECORDINGS);
    expect(all("session_recordings").map(whose).sort()).toEqual(activeMarks.flatMap((m) => [m, m]));
    await run(ASSESSMENT);
    const reports = audits("SELF_ASSESSMENT_WEEKLY");
    expect(reports.map(whose).sort()).toEqual(activeMarks);
    for (const r of reports) expect(Object.keys(r.details).length).toBeGreaterThan(0);
    nothingCrossed();
  });
});

describe("the workflows that compare memories", () => {
  /** What the model is shown and what it answers. */
  const withModel = async (answer: (prompt: string) => string | null, work: () => Promise<unknown>): Promise<string[]> => {
    const inner = globalThis.fetch, prompts: string[] = [];
    globalThis.fetch = (async (u: any, o: any) => {
      if (!String(u).includes("/api/chat")) return inner(u, o);
      const prompt = JSON.parse(o.body).messages[0].content; prompts.push(prompt);
      const content = answer(prompt);
      return content === null ? new Response("{}", { status: 500 }) : new Response(JSON.stringify({ message: { content } }));
    }) as typeof fetch;
    try { await work(); } finally { globalThis.fetch = inner; }
    return prompts;
  };
  const idsIn = (prompt: string): string[] => [...prompt.matchAll(/^\[([0-9a-f-]{36})\]/gm)].map((m) => m[1]);

  it("conflicts: a prompt has only what the same people can see, and only ids from it are tagged", async () => {
    each("claude_memories", 2, () => ({ created_at: ago(5), type: "fact" }));
    const stranger = id(2, 0); // a private memory of ben
    const prompts = await withModel((prompt) => { const [a, b] = idsIn(prompt); return JSON.stringify([
      { action: "tag_duplicate", memory_id: a, related_id: b, confidence: "high" }, { action: "tag_conflict", memory_id: b, related_id: a, confidence: "low" },
      ...(prompt.includes("BEN-PRIVATE") ? [] : [{ action: "tag_outdated", memory_id: stranger, related_id: a, confidence: "high" }])]); }, () => run(CONFLICTS));
    // Ann's own, Ben's own, and what both share with the project.
    expect(prompts.map((p) => marks.filter((m) => p.includes(m)).join("+")).sort()).toEqual(["ANN-PRIVATE", "ANN-SHARED+BEN-SHARED", "BEN-PRIVATE"]);
    const reports = audits("CONFLICT_RESOLUTION_CYCLE").map((a) => [a.details.total_memories, a.details.tagged]).sort();
    expect(reports).toEqual([[2, 1], [2, 1], [4, 1]]);
    expect(JSON.stringify(store.col("claude_memories").get(stranger))).not.toContain("tag_outdated");
    nothingCrossed();
  });

  it("conflicts: no answer of the model fails that group only, and shows no text", async () => {
    each("claude_memories", 2, () => ({ created_at: ago(5), type: "fact" }));
    let e: Error | undefined;
    await withModel((prompt) => (prompt.includes("BEN-PRIVATE") ? null : "[]"), () => run(CONFLICTS).catch((x) => { e = x; }));
    expect(e?.message).toMatch(/^1 of 3 groups were not finished.*The language model gave no answer/);
    for (const m of marks) expect(e!.message).not.toContain(m);
    expect(audits("CONFLICT_RESOLUTION_CYCLE")).toHaveLength(2);
  });

  it("contradictions: at most ten checks a night, each with the texts of one group", async () => {
    each("claude_memories", 130, () => ({ created_at: ago(5), type: "fact" }));
    const asked: Options["asked"] = [];
    await run(CONTRADICTIONS, { asked });
    const checks = asked!.filter((a) => a.path === "/tools/call").map((a) => marks.filter((m) => a.body.args.content.includes(m)));
    expect(checks).toHaveLength(9); // three groups, three each
    for (const found of checks) expect(["ANN-PRIVATE", "BEN-PRIVATE", "ANN-SHARED", "BEN-SHARED", "ANN-SHARED+BEN-SHARED"]).toContain(found.join("+"));
    expect(audits("CONTRADICTION_CHECK_CYCLE")).toHaveLength(3);
    for (const m of marks) expect(JSON.stringify(all("audit_log"))).not.toContain(m);
    nothingCrossed();
  });

  it("clusters: a report of numbers for each group", async () => {
    each("claude_memories", 3, () => ({ created_at: ago(200), type: "fact" }));
    await run(CLUSTERS);
    const reports = audits("MEMORY_ORGANIZE");
    expect(reports.map(whose).sort()).toEqual(activeMarks);
    for (const r of reports) expect(Object.values(r.details).filter((v) => typeof v === "number").length).toBeGreaterThan(0);
    expect(all("claude_memories")).toHaveLength(18);
    nothingCrossed();
  });
});

describe("when something is wrong", () => {
  const some = () => each("claude_memories", 1, () => ({ created_at: ago(5), status: "superseded" }));
  const failure = (opts: Options = {}): Promise<Error> => run(PRUNING, opts).then(() => { throw new Error("it ran"); }, (e) => e);
  const untouched = async (opts: Options, message: RegExp) => {
    some();
    const before = JSON.stringify(store.dump()), direct: string[] = [], e = await failure({ ...opts, direct });
    expect(e.message).toMatch(message);
    for (const m of marks) expect(e.message).not.toContain(m);
    expect(JSON.stringify(store.dump())).toBe(before); expect(direct).toEqual([]);
  };
  it("a missing or wrong key, or no server, stops the run before anything is changed", async () => {
    await untouched({ env: { BPM_WORKFLOW_KEY: "" } }, /needs BPM_WORKFLOW_KEY/);
    await untouched({ env: { BPM_WORKFLOW_KEY: key() } }, /does not take BPM_WORKFLOW_KEY/);
    await untouched({ env: { MEMORY_SERVER_URL: "http://127.0.0.1:9" } }, /could not be reached/);
  });

  it("a group that fails does not stop the others; the run fails with a count and leaves one note", async () => {
    some();
    const inner = globalThis.fetch;
    let broken = 0;
    globalThis.fetch = (async (u: any, o: any) => {
      if (broken === 0 && String(u).includes("/collections/memories_cold/points") && o?.method === "PUT") { broken++; return new Response("{}", { status: 500 }); }
      return inner(u, o);
    }) as typeof fetch;
    let e: Error;
    try { e = await failure(); } finally { globalThis.fetch = inner; }
    expect(broken).toBe(1);
    expect(e.message).toMatch(/^1 of 4 groups were not finished/);
    for (const m of marks) expect(e.message).not.toContain(m);
    const notes = all("audit_log").filter((p) => p.details?.failed_groups !== undefined);
    expect(notes.map((n) => [n.details.failed_groups, n.details.groups, n.owner])).toEqual([[1, 4, undefined]]);
  });
});
