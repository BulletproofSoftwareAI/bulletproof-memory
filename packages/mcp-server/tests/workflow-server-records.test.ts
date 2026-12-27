// The scheduled workflows that read trajectories, benchmark runs and the audit log find what they need in the records as
// the server itself writes them: the records here are stored by calls of the server's own tools. Each published workflow
// runs from its start to its end, for one person and in team mode.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import { cleanEnvironment, createStore, put, restoreEnvironment, serve as start, uuid, type Server, type Store } from "./helpers/two-people.js";
import { loadWorkflow, runWorkflow, serve, type Bridge } from "./helpers/workflow-run.js";

type Json = Record<string, any>;
const SKILLS = "memory-skill-discovery.json", TRAILS = "memory-stigmergy-auto-reinforce-daily-430am.json", BENCHMARKS = "memory-benchmark-regression.json", REPORT = "memory-compliance-report.json";
const KEY = randomBytes(24).toString("hex"), WORKFLOWS = randomBytes(24).toString("hex");
let store: Store;
const mode: Record<string, { server: Server; bridge: Bridge; settings: Json }> = {};
beforeAll(async () => {
  cleanEnvironment();
  store = createStore(); store.install();
  for (const [name, settings] of Object.entries({ "one person": {}, "team mode": { BPM_PERSON: "ann", BPM_WORKFLOW_KEY: WORKFLOWS } })) {
    const server = await start({ GOVERNANCE_API_KEY: KEY, ...settings });
    mode[name] = { server, bridge: await serve(server.idx as any, KEY), settings };
  }
}, 60_000);
afterAll(async () => { for (const m of Object.values(mode)) { await m.bridge.close(); await m.server.close(); } store.restore(); restoreEnvironment(); });
beforeEach(() => store.empty());
const all = (collection: string): Json[] => Object.values(store.dump()[collection] ?? {});
const audits = (action: string): Json[] => all("audit_log").filter((p) => p.action === action);
const ago = (days: number): string => new Date(Date.now() - days * 86_400_000).toISOString();

it("the draft and the published version of these workflows have the same code", () => {
  for (const name of [SKILLS, TRAILS, BENCHMARKS, REPORT]) {
    const wf = loadWorkflow(name), code = (nodes: Json[]) => nodes.map((n) => [n.name, n.parameters]);
    expect(code(wf.nodes)).toEqual(code(wf.activeVersion.nodes));
  }
});

describe.each(["one person", "team mode"])("%s", (which) => {
  const whose = which === "one person" ? {} : { owner: "ann", owner_assurance: "self-declared", visibility: "private", project: "alpha" };
  const call = async (tool: string, args: Json): Promise<void> => { const r = await mode[which].server.call(tool, args); expect(r.isError, r.text).toBe(false); };
  const run = (name: string, more: Json = {}) => runWorkflow(name, mode[which].bridge, { env: { ...mode[which].settings, ...more } });
  const trajectory = (tools: Array<string | undefined>, task = "ship the release") => call("trajectory", {
    operation: "store", task_description: task, outcome: { success: true },
    execution_trace: tools.map((tool, i) => ({ step: i + 1, action: `step ${i + 1}`, ...(tool ? { tool } : {}) })),
  });

  it("skill discovery finds the tools of a stored trajectory", async () => {
    for (let i = 0; i < 3; i++) await trajectory(["Read", undefined, "Edit", "Bash"]);
    await trajectory(["Read", "Bash"]);
    await run(SKILLS);
    expect(all("discovered_skills")).toMatchObject([{ pattern: "Read -> Edit -> Bash", tool_sequence: ["Read", "Edit", "Bash"], occurrence_count: 3 }]);
  });
  it("skill discovery still reads the older fields", async () => {
    for (const n of [1, 2, 3]) put(store, "trajectories", uuid(n), { ...whose, created_at: ago(1), ...(n === 1 ? { steps: ["a", "b", "c"] } : { tool_sequence: ["a", "b", "c"] }) });
    await run(SKILLS);
    expect(all("discovered_skills").map((p) => [p.pattern, p.occurrence_count])).toEqual([["a -> b -> c", 3]]);
  });

  it("the daily trails take the chain, the task and the success from a stored trajectory", async () => {
    await trajectory(["Read", undefined, "Edit"]);
    await trajectory(["Read"], "one tool is no chain");
    await run(TRAILS);
    expect(all("pheromone_trails")).toMatchObject([{ tool_chain: ["Read", "Edit"], task_context: "ship the release", pheromone_strength: 1, source: "auto_trajectory" }]);
  });
  it("the daily trails still read the older fields", async () => {
    for (const [n, status] of [[1, "completed"], [2, "failed"]] as const) put(store, "trajectories", uuid(n), { ...whose, created_at: ago(1), tools_used: ["a", "b"], task: `task ${n}`, status });
    await run(TRAILS);
    expect(all("pheromone_trails").map((p) => [p.tool_chain.join(), p.task_context, p.pheromone_strength]).sort()).toEqual([["a,b", "task 1", 1], ["a,b", "task 2", 0.3]]);
  });

  it("a second run of the trails and of skill discovery adds only what is new, and leaves what is there as it is", async () => {
    for (const n of [1, 2, 3]) await trajectory(["Read", "Edit", "Bash"], `task ${n}`);
    await run(TRAILS); await run(SKILLS);
    const trails = store.col("pheromone_trails"), skills = store.col("discovered_skills");
    expect([trails.size, skills.size]).toEqual([3, 1]);
    const [trail] = trails.keys(), [skill] = skills.keys();
    trails.set(trail, { ...trails.get(trail)!, pheromone_strength: 0.9, reinforcement_count: 7 });
    skills.set(skill, { ...skills.get(skill)!, status: "accepted" });
    const before = JSON.stringify([store.dump().pheromone_trails, store.dump().discovered_skills]);
    await run(TRAILS); await run(SKILLS);
    expect([trails.size, skills.size]).toEqual([3, 1]);
    expect(JSON.stringify([store.dump().pheromone_trails, store.dump().discovered_skills])).toBe(before);
    await trajectory(["Grep", "Edit"], "task 4");
    await run(TRAILS);
    expect(all("pheromone_trails").map((p) => p.task_context).sort()).toEqual(["task 1", "task 2", "task 3", "task 4"]);
    expect(trails.get(trail)).toMatchObject({ pheromone_strength: 0.9, reinforcement_count: 7 });
  });

  const GOOD = { passed: true, duration_ms: 100, steps_used: 10, cost: 1, errors: 1 }, BAD = { passed: false, duration_ms: 300, steps_used: 20, cost: 3, errors: 3 };
  const benchmark = async (result: Json, agent = "builder", suite = "nightly"): Promise<void> => {
    await call("benchmark_suite", { operation: "run", agent_id: agent, suite_name: suite, test_results: [{ name: "t", ...result }, { name: "u", ...GOOD }] });
    await new Promise((r) => setTimeout(r, 5)); // two runs have two times
  };
  const found = () => audits("BENCHMARK_REGRESSION").flatMap((a) => a.details.regressions).map((r: Json) => [r.metric, r.change_pct]);
  it("the benchmark check reports what got worse, whichever direction that is", async () => {
    await benchmark(GOOD);
    await benchmark(BAD);
    await run(BENCHMARKS);
    expect(found()).toEqual(expect.arrayContaining([["completion_rate", -50], ["steps_to_completion", 50], ["cost_per_task", 100], ["error_rate", 100], ["time_to_completion_ms", 100]]));
  });
  it("the benchmark check reports nothing when all got better, or for a run of another agent or suite", async () => {
    await benchmark(BAD);
    await benchmark(GOOD);
    await run(BENCHMARKS);
    await benchmark(BAD, "another agent");
    await run(BENCHMARKS);
    await benchmark(BAD, "builder", "another suite");
    await run(BENCHMARKS);
    expect(all("benchmark_runs")).toHaveLength(4);
    expect(found()).toEqual([]);
  });
  it("the benchmark check reports the same two runs once", async () => {
    await benchmark(GOOD);
    await benchmark(BAD);
    await run(BENCHMARKS); await run(BENCHMARKS);
    expect(audits("BENCHMARK_REGRESSION")).toHaveLength(1);
  });
  if (which === "one person") it("the benchmark check finds the last runs also behind the first page", async () => {
    for (let i = 1; i <= 1100; i++) put(store, "benchmark_runs", uuid(i), { suite_name: "s", agent_id: "a", timestamp: ago(2000 - i), dimensions: { steps_to_completion: i === 1100 ? 30 : 20 } });
    await run(BENCHMARKS);
    expect(found()).toEqual([["steps_to_completion", 50]]);
  });
  it("the benchmark check still reads the older fields", async () => {
    for (const n of [1, 2]) put(store, "benchmark_runs", uuid(n), { ...whose, timestamp: ago(n), avg_steps: n === 1 ? 30 : 20, avg_cost: n === 1 ? 1 : 2, completion_rate: 0.9 });
    await run(BENCHMARKS);
    expect(found()).toEqual([["steps_to_completion", 50]]);
  });

  const governed = ["store", "recall", "classify", "POLICY_DENY", "TRUST_DENY", "DATA_CLASSIFICATION", "episode_start", "episode_complete", "learning_store", "procedure_capture", "benchmark_record", "expire"];
  /** More entries than one page holds, copies of one that the server wrote; most of the actions that count come last. */
  const longLog = async (): Promise<void> => {
    await trajectory(["Read"]);
    const [entry] = audits("store"), log = store.col("audit_log");
    log.clear();
    for (let i = 1; i <= 5200; i++) log.set(uuid(i), { ...entry, action: "recall", timestamp: ago(i % 2 === 0 ? 40 : 2) });
    governed.forEach((action, i) => log.set(uuid(9000 + i), { ...entry, action, timestamp: ago(1) }));
    log.set(uuid(9999), { ...entry, action: "too_old", timestamp: ago(31) });
  };
  const report = (): Json => { const list = all("compliance_trends"); expect(list).toHaveLength(1); return list[0]; };
  it("the compliance report counts the whole log of the period", async () => {
    await longLog();
    await run(REPORT);
    expect(report()).toMatchObject({ compliance_score: 100, total_events: 2612, governed_actions_missing: [], partial: false });
    expect(report().action_breakdown).toEqual({ ...Object.fromEntries(governed.map((a) => [a, 1])), recall: 2601 });
    expect(audits("compliance_report_generated")[0].details).toMatchObject({ score: 100, events: 2612, missing: [], partial: false });
  });
  it.each(["a page fails", "the time runs out"])("the compliance report says that it is partial, and gives no score, when %s", async (why) => {
    await longLog();
    const inner = globalThis.fetch, fails = why === "a page fails";
    let pages = 0;
    globalThis.fetch = (async (url: any, init?: RequestInit) => {
      if (String(url).endsWith("/audit_log/points/scroll") && !String(init?.body).includes("owner") && ++pages === 2 && fails) return new Response("{}", { status: 500 });
      return inner(url, init);
    }) as typeof fetch;
    // With no time at all the first page is still read.
    try { await run(REPORT, fails ? {} : { N8N_RUNNERS_TASK_TIMEOUT: "0.000001" }); } finally { globalThis.fetch = inner; }
    expect(report()).toMatchObject({ partial: true, compliance_score: null, governed_actions_missing: null });
    expect(report().partial_note).toMatch(/could not be read to its end/);
    expect(audits("compliance_report_generated")[0].details).toMatchObject({ partial: true, score: null, missing: null });
  });
  it("the compliance report is not made when the log cannot be read at all", async () => {
    const inner = globalThis.fetch;
    globalThis.fetch = (async (url: any, init?: RequestInit) => (String(url).endsWith("/audit_log/points/scroll") && !String(init?.body).includes("owner")
      ? new Response("{}", { status: 500 }) : inner(url, init))) as typeof fetch;
    try { await expect(run(REPORT)).rejects.toBeDefined(); } finally { globalThis.fetch = inner; }
    expect(all("compliance_trends")).toEqual([]);
  });
});
