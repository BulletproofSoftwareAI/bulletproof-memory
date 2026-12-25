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
