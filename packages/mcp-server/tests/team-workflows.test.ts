// The scheduled workflows in team mode, from their start to the store: the published copies of workflows/*.json against
// the server's real request handler. Two people with private and shared memories; no text may cross from one group to another.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanEnvironment, createStore, put, restoreEnvironment, serve as twoPeople, uuid, type Server, type Store } from "./helpers/two-people.js";
import { groupKey, groupOf } from "../src/visibility.js";
import { CONSOLIDATION, loadWorkflow, PRUNING, runNode, runWorkflow, serve, TRANSFER, type Bridge, type Options } from "./helpers/workflow-run.js";

type Json = Record<string, any>;
const REHYDRATION = "memory-hot-rehydration-weekly-sun-2am.json", COMPACTION = "memory-compaction-workflow.json", VERIFY = "memory-memory-verify-sweep-daily-630am.json";
const CAUSAL = "memory-causal-pattern-extraction-daily-530am.json", ABSTRACTION = "memory-hierarchical-abstraction-llm.json", PREDICTIVE = "memory-predictive-pattern-extraction-daily-2am.json";
const SKILLS = "memory-skill-discovery.json", TRAILS = "memory-stigmergy-auto-reinforce-daily-430am.json", RECORDINGS = "memory-session-recording-sync-daily-6am.json", ASSESSMENT = "memory-self-assessment-report-weekly-tue-6am.json";
const CONFLICTS = "memory-daily-conflict-resolver-130am.json", CONTRADICTIONS = "memory-contradiction-check-daily-100am.json", CLUSTERS = "memory-memory-organize-clusters-weekly-sun-230am.json";
const BENCHMARKS = "memory-benchmark-regression.json", IDENTITIES = "memory-identity-auto-register-weekly-mon-7am.json", LIFECYCLE = "memory-nhi-lifecycle-tracker-weekly-mon-730am.json";
const PERMISSIONS = "memory-permission-review-weekly-mon-6am.json", WORLD = "memory-world-model-sync-daily-5am.json", RECORD = "memory-benchmark-auto-record-weekly-sun-6am.json", REPORT = "memory-compliance-report.json";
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

  it("pruning: a confidence of 0 is the lowest, not none", async () => {
    each("claude_memories", 1, () => ({ created_at: ago(5), confidence: 0 }));
    await run(PRUNING);
    expect(audits("MEMORY_PRUNED_BATCH").map((a) => a.details.reasons.low_confidence)).toEqual(activeMarks.map(() => 1));
  });

  it("pruning: an empty confidence is none, and the memory stays", async () => {
    each("claude_memories", 1, () => ({ created_at: ago(5), confidence: "" }));
    await run(PRUNING);
    expect(audits("MEMORY_PRUNED_BATCH").filter((a) => a.details.reasons.low_confidence)).toEqual([]);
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

  it.each<[string, Json]>([["as a rollback writes it", { status: "retired", retired_by_rollback: "rb-1" }], ["with another status since", { status: "superseded", retired_by_rollback: "rb-1" }], ["by its status only", { status: "retired" }]])(
    "tier transfer: a retired memory of anybody stays, %s, also when it is retired during the run", async (_shape, retired) => {
      const expired = (n: number) => ({ created_at: ago(90), retention_expires: ago(1), ...(n === 1 ? retired : {}) });
      each("memories_cold", 3, expired);
      each("memories_warm", 1, () => ({ created_at: ago(30), ...retired }));
      const inner = globalThis.fetch;
      globalThis.fetch = (async (u: any, o: any) => {
        if (String(u).includes("/collections/memories_cold/points/delete")) PEOPLE.forEach((_, who) => Object.assign(store.col("memories_cold").get(id(who, 2))!, retired));
        return inner(u, o);
      }) as typeof fetch;
      try { await run(TRANSFER); } finally { globalThis.fetch = inner; }
      const cold = Object.keys(store.dump().memories_cold ?? {});
      for (let who = 0; who < PEOPLE.length; who++) expect([0, 1, 2].map((n) => cold.includes(id(who, n)))).toEqual([false, true, true]);
      expect(all("claude_memories")).toEqual([]);
      nothingCrossed();
    });

  it("tier transfer: retired copies take no place on the page of expired ones", async () => {
    for (let n = 0; n < 120; n++) put(store, "memories_cold", uuid(n + 1), { content: "x", created_at: ago(90), retention_expires: ago(1), ...(n < 110 ? { status: "retired", retired_by_rollback: "rb-1" } : {}) });
    await run(TRANSFER);
    expect(all("memories_cold")).toHaveLength(110);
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

  it("compaction: a memory with an expiry date or a broken character stays, and does not count", async () => {
    const [mark, stamp] = PEOPLE[0]!, put1 = (n: number, more: Json = {}) => put(store, "claude_memories", id(0, n), { ...stamp, project: "alpha", type: "fact", content: `${mark} number ${n}`, created_at: ago(2000 - n), ...more });
    for (let n = 0; n < 50; n++) put1(n);
    put1(50, { expires_at: "2999-01-01T00:00:00.000Z" }); put1(51, { content: `${mark} \uD83D` });
    await run(COMPACTION);
    expect(all("claude_memories")).toHaveLength(52);
  });

  it("compaction: whole texts only; long ones and earlier summaries stay, and do not keep the short ones waiting", async () => {
    const [mark, stamp] = PEOPLE[0]!, put1 = (n: number, content: string, more: Json = {}) => put(store, "claude_memories", id(0, n), { ...stamp, project: "alpha", type: "fact", content, created_at: ago(2000 - n), ...more });
    for (let n = 0; n < 600; n++) put1(n, `${mark} long ${n} `.padEnd(201, "y"));
    for (let n = 600; n < 1200; n++) put1(n, n % 2 ? `[COMPACTED: 3 fact memories from alpha]\n\n1. ${mark} ${n}` : `${mark} summary ${n}`, n % 2 ? {} : { is_compacted: true });
    const whole = (n: number) => `${mark} short ${n} `.padEnd(n % 2 ? 200 : 40, "z");
    for (let n = 1200; n < 1250; n++) put1(n, whole(n));
    await run(COMPACTION);
    expect(all("claude_memories")).toHaveLength(1250); // 50 that can be taken are no reason to begin
    put1(1250, whole(1250)); put1(1251, whole(1251));
    await run(COMPACTION);
    const made = all("claude_memories").filter((p) => p.is_compacted && p.source_count);
    expect(made.map((p) => p.content)).toEqual([`[COMPACTED: 26 fact memories from alpha]\n\n${Array.from({ length: 26 }, (_, i) => `${i + 1}. ${whole(1200 + i)}`).join("\n")}`]);
    expect(all("claude_memories")).toHaveLength(1252 - 26 + 1);
  });

  it("verify sweep: old warm ones of each group", async () => {
    each("memories_warm", 2, (n) => ({ created_at: ago(n === 0 ? 40 : 2) }));
    each("claude_memories", 1, () => ({ created_at: ago(40) }));
    await run(VERIFY);
    expect(audits("MEMORY_VERIFY_SWEEP").map((a) => [whose(a), a.details.verified_count, a.details.failed]).sort()).toEqual(activeMarks.map((m) => [m, 1, 0]));
    nothingCrossed();
    const verified = (collection: string) => all(collection).filter((p) => p.last_verified_date).map(whose).sort();
    expect([verified("memories_warm"), verified("claude_memories")]).toEqual([activeMarks, []]);
    await run(VERIFY); // not again before 30 days are over; the report of the day is replaced
    expect(audits("MEMORY_VERIFY_SWEEP").map((a) => a.details.verified_count)).toEqual([0, 0, 0, 0]);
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

describe("the workflows about agents and runs", () => {
  it.each([["on", 7], ["off", 7]])("weekly benchmark: counts the whole audit log, not its first page (team mode %s)", async (team, older) => {
    for (let n = 0; n < 2300; n++) put(store, "audit_log", uuid(n), { action: n % 2 ? "store" : "recall", project: "alpha", timestamp: ago(n < 1000 ? older + 1 : 1), ...(n >= 2290 ? { error: "x" } : {}) });
    await run(RECORD, { env: { BPM_TEAM: team } });
    expect(all("benchmarks").map((p) => p.metrics)).toEqual([expect.objectContaining({ total_operations: 1300, stores: 650, recalls: 650, errors: 10, error_rate_pct: 0.77 })]);
  });

  it("regression: the newest run against the one before, of one group", async () => {
    each("benchmark_runs", 2, (n) => ({ timestamp: ago(n), avg_cost: n === 0 ? 3 : 2, completion_rate: 0.9 }));
    await run(BENCHMARKS);
    const found = all("audit_log").filter((p) => JSON.stringify(p).includes("change_pct"));
    expect(found.map(whose).sort()).toEqual(activeMarks);
    for (const p of found) expect(JSON.stringify(p)).toContain('"metric":"cost_per_task","current":3,"previous":2,"change_pct":50');
    nothingCrossed();
  });

  it("identities, their activity, permissions and projects: from the log of one group", async () => {
    each("audit_log", 3, () => ({ action: "store", caller: "builder", timestamp: ago(0.5) }));
    each("nhi_lifecycle", 1, () => ({ state: "ACTIVE", permissions: ["read", "write"], permission_usage: { read: ago(2), write: ago(60) } }));
    await run(PERMISSIONS);
    expect(audits("PERMISSION_REVIEW").map((a) => [whose(a), a.details.agents_checked, a.details.unused_count]).sort()).toEqual(activeMarks.map((m) => [m, 1, 1]));
    await run(WORLD);
    expect(all("world_model").map((p) => [whose(p), p.name]).sort()).toEqual(activeMarks.map((m) => [m, "alpha"]));
    await run(IDENTITIES); await run(IDENTITIES);
    const builders = all("agent_identities").filter((p) => p.name === "builder");
    expect(builders.map((p) => [whose(p), p.action_count]).sort()).toEqual(activeMarks.map((m) => [m, 3]));
    await run(LIFECYCLE);
    const lives = all("nhi_lifecycle").filter((p) => p.name === "builder");
    expect(lives.map((p) => [whose(p), p.lifecycle_status, p.weekly_actions]).sort()).toEqual(activeMarks.map((m) => [m, "active", 3]));
    nothingCrossed();
  });
});

describe("the workflows that only count", () => {
  const ownerless = (p: Json) => { expect(p.owner).toBeUndefined(); for (const m of [...marks, "SECRET-PROJECT"]) expect(JSON.stringify(p)).not.toContain(m); };
  it("weekly numbers and the monthly report: counts of everything, owned by nobody, without a name or a text", async () => {
    each("audit_log", 2, (n) => ({ action: "store", timestamp: ago(1), project: "SECRET-PROJECT", ...(n === 0 ? { error: "ANN-PRIVATE failed" } : {}) }));
    for (const c of ["benchmarks", "compliance_trends"]) put(store, c, uuid(1), { seed: true });
    await run(RECORD); await run(REPORT);
    const [numbers] = all("benchmarks").filter((p) => !p.seed), [report] = all("compliance_trends").filter((p) => !p.seed), [note] = audits("compliance_report_generated");
    expect(numbers.metrics).toEqual({ total_operations: 12, stores: 12, recalls: 0, errors: 6, error_rate_pct: 50, project_count: 1 });
    expect(report).toMatchObject({ total_events: 12, action_breakdown: { store: 12 } });
    for (const p of [numbers, report, note]) ownerless(p);
  });

  it.each(["memory-compliance-dashboard-weekly-fri-7am.json", "memory-formal-verify-weekly-sat-4am.json", "memory-red-team-scan-weekly-wed-2am.json"])("%s: the server makes the report", async (name) => {
    each("claude_memories", 1, () => ({ created_at: ago(1) }));
    const asked: Options["asked"] = [], direct: string[] = [];
    await run(name, { asked, direct });
    expect(asked!.map((a) => [a.path, a.status])).toEqual([["/workflow/system", 200]]); expect(direct).toEqual([]);
    for (const p of all("audit_log")) ownerless(p);
  });
});

describe("a start by web address", () => {
  const webhooks = [CAUSAL, IDENTITIES, LIFECYCLE, RECORDINGS, TRAILS, WORLD, RECORD];
  it("needs WEBHOOK_API_KEY in team mode, in all seven, and changes nothing without it", async () => {
    const hook = key();
    each("audit_log", 3, () => ({ action: "store", caller: "builder", error: "disk full", timestamp: ago(0.5) }));
    for (const name of webhooks) {
      expect(loadWorkflow(name).activeVersion.nodes.some((n: Json) => n.type.endsWith(".webhook")), name).toBe(true);
      const before = JSON.stringify(store.dump());
      const go = (headers: Json, more: Json = {}) => runNode(name, "Team Mode Check 2", { headers }, bridge, { env: { BPM_TEAM: "on", BPM_WORKFLOW_KEY: KEYS.workflows, WEBHOOK_API_KEY: hook, ...more } });
      await expect(go({}), name).rejects.toThrow(/no valid x-api-key/);
      await expect(go({ "x-api-key": KEYS.ann }), name).rejects.toThrow(/no valid x-api-key/);
      await expect(go({ "x-api-key": "" }, { WEBHOOK_API_KEY: "" }), name).rejects.toThrow(/needs WEBHOOK_API_KEY/);
      expect(JSON.stringify(store.dump()), name).toBe(before);
    }
    await runNode(CAUSAL, "Team Mode Check 2", { headers: { "x-api-key": hook } }, bridge, { env: { BPM_TEAM: "on", BPM_WORKFLOW_KEY: KEYS.workflows, WEBHOOK_API_KEY: hook } });
    expect(all("causal_analysis").map(whose).sort()).toEqual(activeMarks);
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

  it("conflicts: an empty answer of the model is counted as unreadable", async () => {
    each("claude_memories", 2, () => ({ created_at: ago(5), type: "fact" }));
    await withModel(() => "", () => run(CONFLICTS).catch(() => undefined));
    expect(audits("CONFLICT_RESOLUTION_CYCLE").map((a) => a.details.unreadable_answers)).toEqual([1, 1, 1]);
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

  // The server takes the groups in another order every day (workflow-groups.ts), so each order gets a day that has it.
  it.each([["last", false], ["first", true]] as const)("a memory shared while a summary of it is made: no private summary, and no text is lost, when the private group comes %s", async (_when, privateFirst) => {
    const DAY = 86_400_000, start = Math.floor(Date.now() / DAY);
    const place = (day: number, who: number) => createHash("sha256").update(`${day} ${groupKey(groupOf("owner", { ...PEOPLE[who]![1], project: "alpha" })!)}`).digest("hex");
    const day = Array.from({ length: 200 }, (_, k) => start + k).find((d) => (place(d, 0) < place(d, 1)) === privateFirst)!;
    vi.useFakeTimers({ toFake: ["Date"], now: day * DAY + DAY / 2 });
    try {
    PEOPLE.forEach(([mark, stamp], who) => {
      for (let n = 0; n < 52; n++) put(store, "claude_memories", id(who, n), { ...stamp, project: "alpha", type: "fact", content: `${mark} number ${n}`, created_at: ago(100 - n) });
    });
    let shared = false;
    const asked = { push: (a: { path: string; body: Json }) => {
      if (shared || !a.path.endsWith("/read") || a.body.group.owner !== "ann" || a.body.group.visibility !== "private") return;
      const mine = PEOPLE.findIndex(([m]) => m === "ANN-PRIVATE");
      for (let n = 0; n < 52; n++) put(store, "claude_memories", id(mine, n), { ...PEOPLE[mine]![1], visibility: "project", project: "alpha", type: "fact", content: `ANN-PRIVATE number ${n}`, created_at: ago(100 - n) });
      shared = true;
    } } as unknown as Options["asked"];
    await expect(run(COMPACTION, { asked })).rejects.toThrow(/groups were not finished/);
    expect(shared).toBe(true);
    const made = all("claude_memories").filter((p) => String(p.content).startsWith("[COMPACTED"));
    // Taken after the private group, the shared one rightly has the memories that are shared by then.
    expect(made.filter((p) => p.content.includes("ANN-PRIVATE")).map(whose)).toEqual(privateFirst ? ["ANN-SHARED"] : []);
    const left = all("claude_memories").map((p) => String(p.content));
    for (let n = 0; n < 52; n++) expect(left.some((t) => t === `ANN-PRIVATE number ${n}` || (t.startsWith("[COMPACTED") && t.split("\n").some((l) => l.endsWith(` ANN-PRIVATE number ${n}`))))).toBe(true);
    if (!privateFirst) expect(left.filter((t) => t.startsWith("ANN-PRIVATE number"))).toHaveLength(52);
    } finally { vi.useRealTimers(); }
  });

  it("no time left: nothing is changed and the run says so; work that waits for its turn is no failure", async () => {
    some();
    const before = JSON.stringify(store.dump().claude_memories);
    const env = { N8N_RUNNERS_TASK_TIMEOUT: "1" };
    await expect(run(PRUNING, { env })).rejects.toThrow(/^4 of 4 groups were not finished.*raise N8N_RUNNERS_TASK_TIMEOUT/);
    await run(CONFLICTS, { env });
    expect(JSON.stringify(store.dump().claude_memories)).toBe(before);
  });
});
