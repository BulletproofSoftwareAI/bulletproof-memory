// The calls of the scheduled workflows in team mode, over the server's real request handler
// (src/workflow-groups.ts): what their key opens, and that a call stays inside its group.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type Server as Http } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanEnvironment, createStore, put, restoreEnvironment, serve, uuid, type Server, type Store } from "./helpers/two-people.js";
import { WORKFLOW_PATHS, workflowKey, WRITE_KINDS } from "../src/workflow-groups.js";

type Json = Record<string, any>;
const key = () => randomBytes(24).toString("hex");
const KEYS = { operator: key(), workflows: key(), ann: key(), ben: key() };
const RUN = { workflow: "Memory: test", version: "1.0.0" };
const OLD = "2026-01-05T10:00:00.000Z";

const policy = (principals: Json): string => {
  const file = join(mkdtempSync(join(tmpdir(), "workflow-groups-")), "policy.json");
  writeFileSync(file, JSON.stringify({ version: 1, name: "team", principals }), { mode: 0o600 });
  return file;
};
const TEAM = {
  ann: { grants: ["read", "write", "forget", "all_projects"], person: "ann", key_env: "ANN_KEY" },
  ben: { grants: ["read", "write", "forget", "all_projects"], person: "ben", key_env: "BEN_KEY" },
};
const settings = (more: Record<string, string> = {}) => ({
  GOVERNANCE_API_KEY: KEYS.operator, BPM_WORKFLOW_KEY: KEYS.workflows, ANN_KEY: KEYS.ann, BEN_KEY: KEYS.ben, BPM_ACCESS_POLICY: policy(TEAM), ...more,
});

let store: Store;
const open: Array<{ server: Server; http: Http }> = [];
interface Caller { post: (path: string, body: unknown, k?: string, method?: string) => Promise<{ status: number; json: any; text: string }>; server: Server }
async function start(env: Record<string, string>): Promise<Caller> {
  const server = await serve(env);
  const http = createServer((req, res) => { void server.idx.governanceRequestHandler(req, res); });
  await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
  open.push({ server, http });
  const url = `http://127.0.0.1:${(http.address() as AddressInfo).port}`, real = realFetch;
  return {
    server,
    post: async (path, body, k = KEYS.workflows, method = "POST") => {
      const res = await real(`${url}${path}`, { method, headers: { "x-api-key": k, "content-type": "application/json" }, ...(method === "GET" ? {} : { body: JSON.stringify(body) }) });
      const text = await res.text();
      let json: any; try { json = JSON.parse(text); } catch { json = null; }
      return { status: res.status, json, text };
    },
  };
}
const realFetch = globalThis.fetch;

const of = (owner: string | null, project: string, more: Json = {}): Json => ({ ...(owner ? { owner, owner_assurance: "verified", visibility: "private" } : {}), project, created_at: OLD, ...more });
const shared = { visibility: "project" };
const group = (owner: string | null, project: string | null, more: Json = {}): Json => ({ kind: "owner", owner, assurance: owner ? "verified" : "self-declared", visibility: "private", project, ...more });
const readers = (project: string): Json => ({ kind: "readers", owner: null, assurance: "self-declared", visibility: "project", project });

let team: Caller;
beforeAll(async () => {
  cleanEnvironment();
  store = createStore(); store.install();
  team = await start(settings());
}, 60_000);
afterAll(async () => {
  for (const { server, http } of open) { http.close(); await server.close(); }
  globalThis.fetch = realFetch;
  restoreEnvironment();
});
beforeEach(() => {
  store.empty();
  put(store, "claude_memories", uuid(1), of("ann", "alpha", { content: "ANN-PRIVATE one" }));
  put(store, "claude_memories", uuid(2), of("ann", "alpha", { content: "ANN-PRIVATE two" }));
  put(store, "claude_memories", uuid(3), of("ann", "beta", { content: "ANN-BETA" }));
  put(store, "claude_memories", uuid(4), of("ann", "alpha", { content: "ANN-SHARED", ...shared }));
  put(store, "claude_memories", uuid(5), of("ben", "alpha", { content: "BEN-PRIVATE" }));
  put(store, "claude_memories", uuid(6), of("ben", "alpha", { content: "BEN-SHARED", ...shared }));
  put(store, "claude_memories", uuid(7), of(null, "alpha", { content: "NOBODY" }));
  put(store, "claude_memories", uuid(8), of("zoe", "alpha", { content: "ZOE-LEFT" }));
});
const read = async (g: Json, collection = "claude_memories", c = team) => c.post("/workflow/read", { ...RUN, group: g, collection, limit: 100 });
const sourcesOf = async (g: Json, collection: string): Promise<Array<{ id: string; digest: string }>> =>
  (await read(g, collection)).json.records.map((r: Json) => ({ id: r.id, digest: r.digest }));
const audits = (): Json[] => Object.values(store.dump().audit_log ?? {});

describe("the workflows' key", () => {
  it("is refused when it is missing, short, or also another key", () => {
    expect(workflowKey(undefined, [])).toMatchObject({ matches: expect.any(Function) });
    expect(workflowKey(undefined, []).matches("")).toBe(false);
    const short = workflowKey("k".repeat(31), []);
    expect(short.matches("k".repeat(31))).toBe(false);
    expect(short.problem).toContain("BPM_WORKFLOW_KEY is shorter than 32");
    const same = workflowKey(KEYS.ann, [{ name: "WEBHOOK_API_KEY", value: Buffer.from(KEYS.ann) }]);
    expect(same.matches(KEYS.ann)).toBe(false);
    expect(same.problem).toContain("equals WEBHOOK_API_KEY");
    expect(same.problem).not.toContain(KEYS.ann);
    const good = workflowKey(KEYS.workflows, [{ name: "GOVERNANCE_API_KEY", value: KEYS.operator }, { name: "QDRANT_API_KEY", value: undefined }]);
    expect([good.matches(KEYS.workflows), good.matches(KEYS.operator), good.matches(undefined), good.matches("")]).toEqual([true, false, false, false]);
  });

  it("opens only the fixed calls", async () => {
    for (const path of ["/memory/recall", "/memory/store", "/memory/rollback", "/guard/screen", "/governance/report", "/person", "/memory/reveal", "/workflow", "/workflow/groups?x=1"]) {
      const r = await team.post(path, {});
      expect([path, r.status]).toEqual([path, 403]);
    }
    for (const path of ["/metrics", "/governance/health", "/person", ...WORKFLOW_PATHS]) expect([path, (await team.post(path, null, KEYS.workflows, "GET")).status]).toEqual([path, 403]);
  });

  it("is the only key for the workflow calls", async () => {
    const body = { kind: "owner", collections: ["claude_memories"] };
    for (const k of [KEYS.operator, KEYS.ann]) for (const path of ["/workflow/groups", "/workflow/read", "/workflow/write", "/workflow/system"]) {
      const r = await team.post(path, body, k);
      expect([path, r.status]).toEqual([path, 404]);
    }
    expect((await team.post("/workflow/groups", body, "wrong")).status).toBe(401);
    // A group is no way for another key to act for somebody.
    const move = { ...RUN, group: group("ann", "alpha"), move: "to_warm", items: [{ id: uuid(1), reason: "often_used" }] };
    expect((await team.post("/memory/move", move, KEYS.ben)).status).toBe(400);
  });

  it("cannot be a principal's key, and works in team mode only", async () => {
    const { parseAccessPolicy } = await import("../src/access-control.js");
    expect(() => parseAccessPolicy({ version: 1, name: "x", principals: { n8n: { grants: ["read"], key_env: "BPM_WORKFLOW_KEY" } } }, "test", "0")).toThrow("belongs to the workflows");
    const single = await start({ GOVERNANCE_API_KEY: KEYS.operator, BPM_WORKFLOW_KEY: KEYS.workflows });
    const r = await single.post("/workflow/groups", { kind: "owner", collections: ["claude_memories"] });
    expect([r.status, r.json.error]).toEqual([409, "BPM_WORKFLOW_KEY works in team mode only"]);
    const shared = await start(settings({ BPM_WORKFLOW_KEY: KEYS.ann }));
    expect((await shared.post("/workflow/groups", { kind: "owner", collections: ["claude_memories"] }, KEYS.ann)).status).toBe(404); // still ann's own key
  }, 60_000);
});

describe("the group list", () => {
  it("counts per group, without texts, and leaves out who is not in the policy", async () => {
    const r = await team.post("/workflow/groups", { kind: "owner", collections: ["claude_memories", "memories_warm"] });
    expect(r.status).toBe(200);
    const seen = Object.fromEntries(r.json.groups.map((g: Json) => [`${g.group.owner}/${g.group.project}/${g.group.visibility}`, g.counts]));
    expect(seen).toEqual({
      "ann/alpha/private": { claude_memories: 2 }, "ann/beta/private": { claude_memories: 1 }, "ann/alpha/project": { claude_memories: 1 },
      "ben/alpha/private": { claude_memories: 1 }, "ben/alpha/project": { claude_memories: 1 },
    });
    expect(r.json.inactive).toBe(2); // zoe, and the memories without an owner
    expect(r.text).not.toMatch(/ANN-|BEN-|NOBODY|zoe/);
  });

  it("puts what a project shares together for the readers", async () => {
    const r = await team.post("/workflow/groups", { kind: "readers", collections: ["claude_memories"] });
    expect(r.json.groups.find((g: Json) => g.group.visibility === "project")).toEqual({ group: readers("alpha"), counts: { claude_memories: 2 } });
  });

  it("fails when the store cannot be read, and never answers a part of the groups", async () => {
    const inner = globalThis.fetch;
    globalThis.fetch = (async (url: any, init: any) => (String(url).includes("memories_cold/points/scroll") ? new Response("down", { status: 500 }) : inner(url, init))) as typeof fetch;
    try {
      const r = await team.post("/workflow/groups", { kind: "owner", collections: ["claude_memories", "memories_cold"] });
      expect([r.status, r.json.groups]).toEqual([502, undefined]);
    } finally { globalThis.fetch = inner; }
  });

  it("includes the memories without an owner once somebody is named for them", async () => {
    const named = await start(settings({ BPM_UNOWNED_OWNER: "ann" }));
    const r = await named.post("/workflow/groups", { kind: "owner", collections: ["claude_memories"] });
    expect(r.json.groups.map((g: Json) => g.group)).toContainEqual(group(null, "alpha"));
    expect((await read(group(null, "alpha"), "claude_memories", named)).json.records.map((x: Json) => x.payload.content)).toEqual(["NOBODY"]);
  }, 60_000);
});

describe("reading a group", () => {
  it("shows this group's records and nothing else", async () => {
    const texts = async (g: Json) => (await read(g)).json.records.map((r: Json) => r.payload.content).sort();
    expect(await texts(group("ann", "alpha"))).toEqual(["ANN-PRIVATE one", "ANN-PRIVATE two"]);
    expect(await texts(group("ann", "alpha", shared))).toEqual(["ANN-SHARED"]);
    expect(await texts(group("ben", "alpha"))).toEqual(["BEN-PRIVATE"]);
    expect(await texts(readers("alpha"))).toEqual(["ANN-SHARED", "BEN-SHARED"]);
    expect(await texts({ ...group("ann", null), kind: "readers" })).toEqual(["ANN-BETA", "ANN-PRIVATE one", "ANN-PRIVATE two"]);
    expect(await texts(group("ann", "alpha", { assurance: "self-declared" }))).toEqual([]);
  });

  it("refuses a group that nobody is active for, a group written another way, and a collection outside the list", async () => {
    expect((await read(group("zoe", "alpha"))).status).toBe(403);
    expect((await read(group(null, "alpha"))).status).toBe(403);
    expect((await read({ ...group("ann", "alpha"), kind: "readers" })).status).toBe(400);
    expect((await read(group("_workflows", "alpha"))).status).toBe(400);
    expect((await read(group("ann", "alpha"), "memory_quarantine")).status).toBe(400);
    expect((await team.post("/workflow/read", { ...RUN, collection: "claude_memories", limit: 5 })).status).toBe(400);
  });

  it("leaves out what is retired, held, unfinished or being deleted", async () => {
    const { noteId } = await import("../src/deletion-note.js");
    put(store, "claude_memories", uuid(11), of("ann", "alpha", { content: "RETIRED", retired_by_rollback: "x" }));
    put(store, "claude_memories", uuid(12), of("ann", "alpha", { content: "HELD", quarantine_status: "quarantined" }));
    put(store, "claude_memories", uuid(13), of("ann", "alpha", { content: "UNFINISHED", unfinished_until: "2099-01-01T00:00:00Z" }));
    put(store, "claude_memories", uuid(14), of("ann", "alpha", { content: "GOING" }));
    put(store, "claude_memories", uuid(15), of("ann", "alpha", { content: "SUMMARY OF GOING", source_ids: [uuid(14)] }));
    put(store, "audit_log", noteId(uuid(14)), { action: "delete_started", started_at: "2026-06-01T00:00:00Z", details: { memory_id: uuid(14) }, owner: "ann", visibility: "private" });
    const texts = (await read(group("ann", "alpha"))).json.records.map((r: Json) => r.payload.content).sort();
    expect(texts).toEqual(["ANN-PRIVATE one", "ANN-PRIVATE two"]);
  });

  it("reads page by page to the end", async () => {
    const seen: string[] = [];
    for (let offset: unknown = undefined, n = 0; n < 10; n++) {
      const r = await team.post("/workflow/read", { ...RUN, group: group("ann", "alpha"), collection: "claude_memories", limit: 1, ...(offset === undefined ? {} : { offset }) });
      seen.push(...r.json.records.map((x: Json) => x.id));
      if (r.json.next_offset === null) break;
      offset = r.json.next_offset;
    }
    expect(seen).toEqual([uuid(1), uuid(2)]);
  });

  it("notes the access in the person's own audit entries, without a text", async () => {
    await read(group("ann", "alpha"));
    const [entry] = audits();
    expect(entry).toMatchObject({ action: "workflow_read", owner: "ann", owner_assurance: "verified", visibility: "private", project: "alpha", details: { principal: "_workflows", collection: "claude_memories" } });
    expect(JSON.stringify(entry)).not.toContain("ANN-PRIVATE");
    expect((await read(group("ann", "alpha"), "audit_log")).json.records).toEqual([]); // not a person's activity
  });
});

describe("writing for a group", () => {
  const trajectories = (owner: string, from: number): void => {
    for (let i = 0; i < 3; i++) put(store, "trajectories", uuid(from + i), of(owner, "alpha", { task: `${owner} task`, tools_used: ["Read", "Edit"], status: "completed" }));
  };
  const skill = async (g: Json, more: Json = {}): Promise<{ status: number; json: any }> => team.post("/workflow/write", {
    ...RUN, group: g, kind: "skill", fields: { pattern: "Read -> Edit", tool_sequence: ["Read", "Edit"], occurrence_count: 3 }, sources: await sourcesOf(g, "trajectories"), ...more,
  });

  it("stores under the group's owner, visibility and project, and once", async () => {
    trajectories("ann", 21); trajectories("ben", 31);
    const first = await skill(group("ann", "alpha")), second = await skill(group("ben", "alpha")), again = await skill(group("ann", "alpha"));
    expect([first.json.result, second.json.result, again.json.result]).toEqual(["stored", "stored", "unchanged"]);
    const skills = store.dump().discovered_skills;
    expect(Object.keys(skills).sort()).toEqual([first.json.id, second.json.id].sort());
    expect(skills[first.json.id]).toMatchObject({ owner: "ann", owner_assurance: "verified", visibility: "private", project: "alpha", pattern: "Read -> Edit", example_trajectories: [uuid(21), uuid(22), uuid(23)] });
    expect(skills[second.json.id]).toMatchObject({ owner: "ben", visibility: "private" });
  });

  it("takes no owner, visibility or project from the caller", async () => {
    trajectories("ann", 21);
    const fields = { pattern: "p", tool_sequence: ["Read"], occurrence_count: 3 };
    for (const extra of [{ owner: "ben" }, { visibility: "project" }, { project: "beta" }, { owner_assurance: "verified" }]) {
      expect((await skill(group("ann", "alpha"), { fields: { ...fields, ...extra } })).status).toBe(400);
      expect((await skill(group("ann", "alpha"), extra)).status).toBe(400);
    }
    expect(store.dump().discovered_skills ?? {}).toEqual({});
  });

  it("refuses sources of another group, and sources that changed", async () => {
    trajectories("ann", 21); trajectories("ben", 31);
    const mine = await sourcesOf(group("ann", "alpha"), "trajectories"), theirs = await sourcesOf(group("ben", "alpha"), "trajectories");
    expect((await skill(group("ann", "alpha"), { sources: [...mine, theirs[0]] })).json).toEqual({ result: "refused" });
    store.col("trajectories").get(uuid(22))!.task = "edited";
    expect((await skill(group("ann", "alpha"), { sources: mine })).json).toEqual({ result: "refused" });
    expect(store.dump().discovered_skills ?? {}).toEqual({});
  });

  it("looks at the sources again after the embedding model answered", async () => {
    trajectories("ann", 21);
    const sources = await sourcesOf(group("ann", "alpha"), "trajectories"), inner = globalThis.fetch;
    globalThis.fetch = (async (url: any, init: any) => {
      if (String(url).includes("/api/embed") && String(init?.body).includes("Read -> Edit")) store.col("trajectories").delete(uuid(22));
      return inner(url, init);
    }) as typeof fetch;
    try { expect((await skill(group("ann", "alpha"), { sources })).json).toEqual({ result: "refused" }); } finally { globalThis.fetch = inner; }
    expect(store.dump().discovered_skills ?? {}).toEqual({});
  });

  it("takes its record back when a source was deleted while it was stored", async () => {
    put(store, "episodes", uuid(41), of("ann", "alpha", { task: "ANN task", status: "completed" }));
    const g = group("ann", "alpha"), sources = await sourcesOf(g, "episodes"), inner = globalThis.fetch;
    let stored = 0;
    globalThis.fetch = (async (url: any, init: any) => {
      const answer = await inner(url, init);
      if (init?.method === "PUT" && String(url).includes("/collections/session_recordings/points")) { stored++; store.col("episodes").delete(uuid(41)); }
      return answer;
    }) as typeof fetch;
    let r: any;
    try { r = await team.post("/workflow/write", { ...RUN, group: g, kind: "recording", fields: {}, sources }); } finally { globalThis.fetch = inner; }
    expect(stored).toBe(1);
    expect(r.json).toEqual({ result: "refused" });
    expect(store.dump().session_recordings ?? {}).toEqual({});
  });

  it("copies a recording's fields itself", async () => {
    put(store, "episodes", uuid(41), of("ann", "alpha", { task: "ANN task", status: "completed", tools_used: ["Read"], files_modified: ["a.ts"], started_at: OLD }));
    const g = group("ann", "alpha"), sources = await sourcesOf(g, "episodes");
    const r = await team.post("/workflow/write", { ...RUN, group: g, kind: "recording", fields: {}, sources });
    expect(store.dump().session_recordings[r.json.id]).toMatchObject({ source_episode_id: uuid(41), task: "ANN task", files_modified: ["a.ts"], owner: "ann", visibility: "private", project: "alpha" });
  });

  it("marks a conflict between two people's shared memories, and changes nothing else", async () => {
    const before = store.dump().claude_memories, sources = await sourcesOf(readers("alpha"), "claude_memories");
    const r = await team.post("/workflow/write", { ...RUN, group: readers("alpha"), kind: "tag_conflict", fields: { action: "tag_conflict", confidence: "high" }, sources });
    expect(r.json).toEqual({ result: "tagged", memory_id: sources[0].id });
    const after = store.dump().claude_memories, tagged = after[sources[0].id];
    expect(tagged).toMatchObject({ ...before[sources[0].id], conflict_status: "tag_conflict", conflict_related_id: sources[1].id, conflict_confidence: "high" });
    expect({ ...after, [sources[0].id]: null }).toEqual({ ...before, [sources[0].id]: null });
    const priv = await sourcesOf(group("ben", "alpha"), "claude_memories");
    const mixed = await team.post("/workflow/write", { ...RUN, group: readers("alpha"), kind: "tag_conflict", fields: { action: "tag_conflict", confidence: "high" }, sources: [sources[1], priv[0]] });
    expect(mixed.json).toEqual({ result: "refused" });
  });

  it("stores a report with numbers for the group, and refuses one with a text", async () => {
    const send = (g: Json, details: Json) => team.post("/workflow/write", { ...RUN, group: g, kind: "report", fields: { action: "CONFLICT_RESOLUTION_CYCLE", details }, sources: [] });
    expect((await send(readers("alpha"), { note: "ANN-PRIVATE one" })).status).toBe(400);
    const r = await send(readers("alpha"), { tagged: 2, memory_ids: [uuid(4)] });
    expect(r.json.result).toBe("stored");
    expect(store.dump().audit_log[r.json.id]).toMatchObject({ action: "CONFLICT_RESOLUTION_CYCLE", owner: "_workflows", visibility: "project", project: "alpha", details: { tagged: 2 } });
    const own = await send(group("ann", "alpha"), { tagged: 0 });
    expect(store.dump().audit_log[own.json.id]).toMatchObject({ owner: "ann", visibility: "private" });
  });

  it("keeps every kind but two to owner groups", async () => {
    for (const kind of WRITE_KINDS.filter((k) => !["tag_conflict", "report"].includes(k))) {
      expect([kind, (await team.post("/workflow/write", { ...RUN, group: readers("alpha"), kind, fields: {}, sources: [] })).status]).toEqual([kind, 403]);
    }
  });
});

describe("moving, deriving and tools for a group", () => {
  it("moves a memory of the group, and answers a hidden one like one that does not exist", async () => {
    const move = (g: Json, id: string) => team.post("/memory/move", { ...RUN, group: g, move: "to_warm", items: [{ id, reason: "often_used" }] });
    expect((await move(group("ann", "alpha"), uuid(1))).json.results[0]).toMatchObject({ result: "moved" });
    const strip = (r: Json) => ({ ...r.json.results[0], id: "" });
    expect(strip(await move(group("ann", "alpha"), uuid(5)))).toEqual(strip(await move(group("ann", "alpha"), uuid(99))));
    expect(store.dump().memories_warm).toMatchObject({ [uuid(1)]: { owner: "ann", owner_assurance: "verified", visibility: "private", project: "alpha" } });
    expect(Object.keys(store.dump().memories_warm)).toEqual([uuid(1)]);
    expect(audits().find((e) => e.action === "workflow_move")).toMatchObject({ owner: "ann", details: { principal: "_workflows", group: group("ann", "alpha") } });
    expect((await move(readers("alpha"), uuid(4))).status).toBe(403);
  });

  it("stores one text for the same sources, however often the run is repeated", async () => {
    for (const n of [51, 52, 53]) put(store, "learnings", uuid(n), of("ann", "alpha", { content: `learning ${n}`, type: "learning" }));
    const g = group("ann", "alpha"), sources = (await read(g, "learnings")).json.records.map((r: Json) => ({ id: r.id, content_sha256: r.content_sha256 }));
    const derive = (text: string) => team.post("/memory/derive", { ...RUN, group: g, kind: "principle", text, sources });
    const first = await derive("Principle A"), again = await derive("Principle B");
    expect([first.json.result, again.json.result]).toEqual(["stored", "stored"]);
    expect(again.json.id).toBe(first.json.id);
    expect(Object.values(store.dump().procedures)).toEqual([expect.objectContaining({ content: "Principle A", owner: "ann", visibility: "private", project: "alpha" })]);
  });

  it("runs only the workflows' tools, with only their arguments", async () => {
    const call = (tool: string, args: Json, g = group("ann", "alpha")) => team.post("/tools/call", { ...RUN, group: g, tool, args });
    expect((await call("memory_forget", { memory_id: uuid(1) })).status).toBe(400);
    expect((await call("memory_organize", { operation: "prune", criteria: { older_than_days: 180 }, dry_run: false })).status).toBe(400);
    expect((await call("memory_organize", { operation: "merge", query: "x" })).status).toBe(400);
    const prune = await call("memory_organize", { operation: "prune", criteria: { older_than_days: 180 } });
    expect(prune.status).toBe(200);
    expect(prune.text).toContain("ANN-PRIVATE");
    expect(prune.text).not.toMatch(/BEN-|ANN-SHARED|ANN-BETA|NOBODY/);
    for (const [tool, args] of [["contradiction_check", { operation: "detect", content: "x" }], ["memory_verify", { memory_id: uuid(1) }], ["self_assess", { operation: "assess", task_type: "weekly_review" }], ["memory_organize", { operation: "cluster", query: "all" }]] as const) {
      const r = await call(tool, args);
      expect([tool, r.status, r.json?.isError ?? false]).toEqual([tool, 200, false]);
    }
    expect(audits().filter((e) => e.action === "workflow_tool").every((e) => e.owner === "ann")).toBe(true);
  });
});

describe("numbers about the whole store", () => {
  it("are stored without an owner, a name or a text", async () => {
    for (const job of ["red_team", "compliance", "formal_verify"]) {
      const r = await team.post("/workflow/system", { ...RUN, job });
      expect([job, r.status, r.json?.result]).toEqual([job, 200, "stored"]);
      expect(r.text).not.toMatch(/ANN-|BEN-|"(ann|ben|zoe)"/);
    }
    const failed = await team.post("/workflow/system", { ...RUN, job: "run_failed", step: "Write reports", failed_groups: 1, groups: 4 });
    expect(failed.json).toMatchObject({ result: "stored", details: { failed_groups: 1 } });
    const written = audits().filter((e) => ["RED_TEAM_SCAN", "COMPLIANCE_DASHBOARD", "FORMAL_VERIFY_LIST", "WORKFLOW_RUN_FAILED"].includes(e.action));
    expect(written.map((e) => [e.action, e.owner])).toHaveLength(4);
    expect(written.every((e) => e.owner === undefined && e.details.workflow === RUN.workflow)).toBe(true);
    expect((await team.post("/workflow/system", { ...RUN, job: "run_failed", step: "{\"x\":1}", failed_groups: 1, groups: 4 })).status).toBe(400);
  });
});
