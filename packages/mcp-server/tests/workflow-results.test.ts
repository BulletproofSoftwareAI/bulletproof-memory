// What the scheduled workflows made from a memory goes when its owner takes the memory back or it is
// deleted (src/workflow-results.ts, docs/TEAM-MEMORY.md), over the server's real handlers.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import { createServer, type Server as Http } from "node:http";
import type { AddressInfo } from "node:net";
import { cleanEnvironment, createStore, put, restoreEnvironment, serve, uuid, type Server, type Store } from "./helpers/two-people.js";
import { RESULT_COLLECTIONS } from "../src/workflow-results.js";
import { WRITE_TARGETS } from "../src/workflow-groups.js";

type Json = Record<string, any>;
const KEYS = { operator: randomBytes(24).toString("hex"), workflows: randomBytes(24).toString("hex") };
const RUN = { workflow: "Memory: test", version: "1.0.0" }, NOW = "2026-01-05T10:00:00.000Z";
const group = { kind: "owner", owner: "ann", assurance: "self-declared", visibility: "project", project: "alpha" };
const realFetch = globalThis.fetch;
let store: Store, ann: Server, ben: Server, http: Http, url = "", broken = "";

const shared = (more: Json): Json => ({ owner: "ann", owner_assurance: "self-declared", visibility: "project", project: "alpha", created_at: NOW, status: "completed", tools_used: ["Read", "Edit"], ...more });
const post = async (path: string, body: Json): Promise<Json> => (await realFetch(`${url}${path}`, {
  method: "POST", headers: { "x-api-key": KEYS.workflows, "content-type": "application/json" }, body: JSON.stringify({ ...RUN, group, ...body }),
})).json() as Promise<Json>;
const write = async (kind: string, from: string, ids: string[], fields: Json = {}): Promise<string> => {
  const { records } = await post("/workflow/read", { collection: from, limit: 100 });
  const answer = await post("/workflow/write", { kind, fields, sources: records.filter((r: Json) => ids.includes(r.id)).map(({ id, digest }: Json) => ({ id, digest })) });
  expect([kind, answer.result]).toEqual([kind, "stored"]);
  return answer.id;
};
const results = (): string[] => RESULT_COLLECTIONS.flatMap((c) => Object.keys(store.dump()[c] ?? {}).map((id) => `${c} ${id}`)).sort();

beforeAll(async () => {
  cleanEnvironment();
  store = createStore(); store.install();
  const inner = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (broken && new RegExp(broken).test(`${init?.method ?? "GET"} ${String(input)}`)) return new Response("{}", { status: 500 });
    return inner(input, init);
  }) as typeof fetch;
  ben = await serve({ BPM_PERSON: "ben" });
  ann = await serve({ GOVERNANCE_API_KEY: KEYS.operator, BPM_WORKFLOW_KEY: KEYS.workflows, BPM_PERSON: "ann" });
  http = createServer((req, res) => { void ann.idx.governanceRequestHandler(req, res); });
  await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
}, 60_000);
afterAll(async () => { http.close(); await ann.close(); await ben.close(); globalThis.fetch = realFetch; restoreEnvironment(); });

const T = [21, 22, 23, 24].map(uuid), EPISODE = uuid(41);
let made: Record<string, string>;
beforeEach(async () => {
  broken = ""; store.empty();
  for (const id of T) put(store, "trajectories", id, shared({ task: `ANN-SECRET ${id}`, content: `ANN-SECRET ${id}` }));
  put(store, "episodes", EPISODE, shared({ task: "ANN-SECRET episode", content: "ANN-SECRET episode" }));
  const three = T.slice(0, 3);
  made = {
    trail: `pheromone_trails ${await write("trail", "trajectories", [T[0]])}`,
    other: `pheromone_trails ${await write("trail", "trajectories", [T[3]])}`,
    recording: `session_recordings ${await write("recording", "episodes", [EPISODE])}`,
    skill: `discovered_skills ${await write("skill", "trajectories", three, { pattern: "ANN-SECRET skill", tool_sequence: ["Read"], occurrence_count: 3 })}`,
    pattern: `predictive_patterns ${await write("predictive_pattern", "trajectories", three, { trigger_context: "ANN-SECRET", occurrence_count: 3, success_rate: 1, top_tools: [], top_decisions: [] })}`,
  };
});

describe("the list of result collections", () => {
  it("has every collection a workflow writes a record to; the audit log holds numbers and ids only", () => {
    expect(WRITE_TARGETS.filter((c) => !RESULT_COLLECTIONS.includes(c) && c !== "consolidation_cycles")).toEqual(["audit_log"]);
  });
});

describe.each([
  ["memory_share", (id: string) => ({ memory_id: id, visibility: "private" })],
  ["memory_forget", (id: string) => ({ mode: "delete", confirm: true, memory_ids: [id] })],
  ["data_sovereignty", (id: string) => ({ operation: "cascading_delete", jurisdiction: "global", memory_id: id, collection: "trajectories" })],
] as const)("%s of a source", (tool, args) => {
  const act = (id: string, who = ann) => who.call(tool, args(id));

  it("removes every result made from it, says how many, and leaves the others", async () => {
    expect(results()).toEqual(Object.values(made).sort());
    const first = await act(T[0]);
    expect([first.isError, first.json?.success, first.json?.workflow_results_deleted]).toEqual([false, true, 3]);
    expect(results()).toEqual([made.other, made.recording].sort());
    if (tool === "data_sovereignty") return; // it takes a collection of trajectories here
    const second = await act(EPISODE);
    expect([second.json?.success, second.json?.workflow_results_deleted]).toEqual([true, 1]);
    expect(results()).toEqual([made.other]);
  });

  it("does not answer success when the results cannot be removed, and a repeat removes them", async () => {
    broken = "POST .*/collections/predictive_patterns/points/delete";
    const failed = await act(T[0]);
    expect(failed.json?.success).toBe(false);
    expect(failed.text).toContain("predictive_patterns");
    expect(results()).toContain(made.pattern);
    broken = "";
    const repeated = await act(T[0]);
    expect(repeated.json?.success).toBe(true);
    expect(results()).toEqual([made.other, made.recording].sort());
  });

  it("does not answer success when they cannot be looked for", async () => {
    broken = "POST .*/collections/pheromone_trails/points/scroll";
    const failed = await act(T[0]);
    expect(failed.json?.success).toBe(false);
    expect(failed.text).toContain("pheromone_trails");
  });
});

describe("limits", () => {
  it("a teammate who asks for a memory they cannot see removes no result", async () => {
    store.col("trajectories").get(T[0])!.visibility = "private";
    await ben.call("memory_forget", { mode: "delete", confirm: true, memory_ids: [T[0]] });
    await ben.call("memory_share", { memory_id: T[0], visibility: "private" });
    expect(results()).toEqual(Object.values(made).sort());
  });

  it("removes a result of a result", async () => {
    put(store, "nhi_lifecycle", uuid(90), shared({ name: "x", workflow_sources: [made.skill.split(" ")[1]] }));
    await ann.call("memory_share", { memory_id: T[0], visibility: "private" });
    expect(Object.keys(store.dump().nhi_lifecycle)).toEqual([]);
  });

  it("sharing a memory removes nothing", async () => {
    await ann.call("memory_share", { memory_id: T[0], visibility: "project" });
    expect(results()).toEqual(Object.values(made).sort());
  });
});

describe("results that are found by another way", () => {
  const takeBack = (id = T[0]) => ann.call("memory_share", { memory_id: id, visibility: "private" });
  const skill = () => made.skill.split(" ")[1];

  it.each(["delete", "scroll"])("a result stays while what was made from it cannot be removed (%s), so that a repeat finds both", async (fails) => {
    put(store, "nhi_lifecycle", uuid(90), shared({ name: "x", workflow_sources: [skill()] }));
    broken = `POST .*/collections/nhi_lifecycle/points/${fails}`;
    const failed = await takeBack();
    expect([failed.json?.success, failed.text.includes("nhi_lifecycle")]).toEqual([false, true]);
    expect(results()).toEqual(expect.arrayContaining([made.skill, `nhi_lifecycle ${uuid(90)}`]));
    broken = "";
    expect((await takeBack()).json?.success).toBe(true);
    expect(results()).toEqual([made.other, made.recording].sort());
  });

  it("counts a result once that was made from a source and from another result", async () => {
    put(store, "nhi_lifecycle", uuid(90), shared({ name: "x", workflow_sources: [T[0], skill()] }));
    const r = await takeBack();
    expect([r.json?.success, r.json?.workflow_results_deleted]).toEqual([true, 4]);
  });

  it("removes two results that name each other", async () => {
    put(store, "nhi_lifecycle", uuid(90), shared({ name: "x", workflow_sources: [T[0], uuid(91)] }));
    put(store, "nhi_lifecycle", uuid(91), shared({ name: "y", workflow_sources: [uuid(90)] }));
    expect((await takeBack()).json?.success).toBe(true);
    expect(store.dump().nhi_lifecycle).toEqual({});
  });

  it("a take-back also removes what was made from the memory's copies and summaries", async () => {
    const [memory, copy, summary] = [79, 80, 81].map(uuid);
    put(store, "claude_memories", memory, shared({ content: "ANN memory" }));
    put(store, "memories_cold", copy, shared({ content: "ANN memory", original_id: memory }));
    put(store, "claude_memories", summary, shared({ content: "ANN summary", source_ids: [memory] }));
    put(store, "nhi_lifecycle", uuid(90), shared({ name: "of the copy", workflow_sources: [copy] }));
    put(store, "nhi_lifecycle", uuid(91), shared({ name: "of the summary", workflow_sources: [summary] }));
    const r = await takeBack(memory);
    expect([r.json?.success, r.json?.workflow_results_deleted]).toEqual([true, 2]);
    expect(store.dump().nhi_lifecycle).toEqual({});
  });

  it("removes a result that is held for review", async () => {
    put(store, "memory_quarantine", uuid(92), shared({ task_context: "ANN", quarantine_status: "quarantined", workflow_sources: [T[0]] }));
    expect((await takeBack()).json?.success).toBe(true);
    expect(store.dump().memory_quarantine).toEqual({});
  });

  it("is no success when the store took a delete and the result is still there", async () => {
    store.sticky.add("pheromone_trails");
    const r = await takeBack();
    store.sticky.delete("pheromone_trails");
    expect([r.json?.success, r.json?.workflow_results_deleted]).toEqual([false, 2]);
    expect(r.text).toContain("pheromone_trails");
  });

  it("a collection that does not exist has no results, and is no error", async () => {
    const without = RESULT_COLLECTIONS.filter((c) => !Object.values(made).some((m) => m.startsWith(c)));
    for (const c of without) store.missing.add(c);
    const r = await takeBack();
    for (const c of without) store.missing.delete(c);
    expect(without.length).toBeGreaterThan(0);
    expect([r.json?.success, r.json?.workflow_results_deleted]).toEqual([true, 3]);
  });
});

describe("one person, without team mode", () => {
  it("a delete looks for no results, and does not depend on their collections", async () => {
    const one = await serve({}), bodies: string[] = [], inner = globalThis.fetch;
    globalThis.fetch = (async (u: RequestInfo | URL, init?: RequestInit) => { bodies.push(String(init?.body ?? "")); return inner(u, init); }) as typeof fetch;
    try {
      put(store, "claude_memories", uuid(70), { content: "one person's text about the harbour", type: "fact" });
      broken = "POST .*/collections/(pheromone_trails|session_recordings|world_model)/points/scroll";
      const r = await one.call("memory_forget", { mode: "delete", confirm: true, memory_ids: [uuid(70)] });
      expect([r.json?.success, bodies.filter((b) => b.includes("workflow_sources"))]).toEqual([true, []]);
      expect(Object.keys(store.dump().claude_memories)).not.toContain(uuid(70));
    } finally { globalThis.fetch = inner; await one.close(); }
  }, 60_000);
});
