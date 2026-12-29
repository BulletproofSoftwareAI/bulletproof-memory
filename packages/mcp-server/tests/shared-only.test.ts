// A team server that keeps shared memories only (BPM_SHARED_ONLY, src/shared-only.ts), through the
// bridge as a person's key uses it: what it refuses, that a refused text reaches nothing, what
// keeps working, and on which stores it starts.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { DASHBOARD, MAIN, owned, personBridge, type Reply } from "./helpers/person-bridge.js";
import { fakePostgres, PG_SETTINGS } from "./helpers/fake-postgres.js";
import { PROJECT, put, serve, uuid } from "./helpers/two-people.js";
import { OPERATIONS, TEAM_RULES, teamRefusal, type AccessRequest, type Principal } from "../src/access-control.js";
import { assertStaysShared } from "../src/shared-only.js";
import { loadTeamSettings } from "../src/visibility.js";

type Json = Record<string, any>;
const ON = { BPM_SHARED_ONLY: "on" }, MARKER = "quokka-seventeen";
const b = personBridge({
  alice: { grants: ["read", "write", "verify", "forget", "all_projects"], person: "alice" },
  "alice-dashboard": { grants: DASHBOARD, person: "alice", sign_in: true },
  bob: { grants: ["read", "write"], person: "bob" },
});
const sha = (text: string): string => createHash("sha256").update(text).digest("hex");
const tool = (as: string, name: string, args: Json): Promise<Reply> => b.ask(as, "/tools/call", { tool: name, args });
const change = (as: string, body: Json): Promise<Reply> => b.ask(as, "/memory/change", body);
const shared = (content: string): Json => ({ content, type: "context", visibility: "project", project: PROJECT });

let logged: string[];
beforeEach(() => {
  logged = [];
  for (const out of ["error", "log", "warn"] as const) vi.spyOn(console, out).mockImplementation((...a: unknown[]) => { logged.push(a.map(String).join(" ")); });
});
afterEach(() => { vi.restoreAllMocks(); vi.doUnmock("pg"); });
/** Where the server put this word: its store with the audit log, a model, its log. */
const reached = (word: string): string[] => [
  ...(JSON.stringify(b.store.dump()).includes(word) ? ["store"] : []),
  ...(JSON.stringify(b.store.ollamaBodies).includes(word) ? ["model"] : []),
  ...(logged.join("\n").includes(word) ? ["log"] : []),
];

describe("what the bridge refuses", () => {
  beforeEach(() => b.start(true, ON));

  it.each<[string, Json]>([
    ["nothing said about who sees it", { project: PROJECT }],
    ["private", { project: PROJECT, visibility: "private" }],
    ["shared, but no project named", { visibility: "project" }],
    ["shared, with an empty project", { visibility: "project", project: "  " }],
  ])("memory_store, %s: refused before the text goes anywhere", async (_name, args) => {
    const calls = b.store.calls.length, r = await tool("alice", "memory_store", { content: `my ${MARKER} note`, type: "context", ...args });
    expect(r.text).toMatch(/shared memories only/);
    expect(reached(MARKER)).toEqual([]);
    expect(b.store.calls.slice(calls)).toEqual([]);
  });

  it("control: the same text for a project is stored, and seen by the check above", async () => {
    const r = await tool("alice", "memory_store", shared(`our ${MARKER} note`));
    expect(r.status, r.text).toBe(200);
    expect(reached(MARKER)).toEqual(expect.arrayContaining(["store", "model"]));
    expect([...b.store.col(MAIN).values()]).toEqual([expect.objectContaining({ owner: "alice", visibility: "project", project: PROJECT })]);
  });

  it("making a shared memory private: by the tool and by /memory/change, with the way out", async () => {
    put(b.store, MAIN, uuid(1), owned("alice", "project"));
    const before = b.store.dump()[MAIN];
    for (const r of [await tool("alice", "memory_share", { memory_id: uuid(1), visibility: "private" }), await change("alice-dashboard", { action: "take_back", id: uuid(1) })]) {
      expect(r.text).toMatch(/delete the memory instead/);
    }
    expect(b.store.dump()[MAIN]).toEqual(before);
    // The dashboard shows the button only where it works.
    const may = await b.ask("alice-dashboard", "/person/rights", { collection: MAIN, ids: [uuid(1)] });
    expect(may.status, may.text).toBe(200);
    expect(may.text).toMatch(/"take_back":false/);
    expect(may.text).toMatch(/"forget":true/);
  });

  it.each(["/memory/move", "/memory/derive", "/guard/screen"])("%s, which takes a text", async (path) => {
    put(b.store, MAIN, uuid(1), owned("alice", "project"));
    const r = await b.ask("alice", path, { id: uuid(1), content: MARKER, text: MARKER });
    expect(r.status, r.text).toBe(403);
    expect(r.text).toMatch(/shared memories only/);
    expect(reached(MARKER)).toEqual([]);
  });

  it("every other tool that a person's key could use: new ones are closed until they are listed", async () => {
    const alice: Principal = { id: "alice", via: "bridge", grants: new Set(OPERATIONS), projects: ["*"], person: { id: "alice", assurance: "verified" } };
    const ask = (target: string): AccessRequest => ({ operation: "read", target, scope: "none", activeProject: PROJECT });
    const open = Object.keys(TEAM_RULES).filter((t) => teamRefusal(alice, true, ask(t), true) === null);
    expect(open.sort()).toEqual(["compliance_dashboard", "memory_recall", "memory_share", "memory_store", "rag_search"]);
    expect(teamRefusal(alice, true, ask("/a/new/route"), true)).toMatch(/shared memories only/);
    expect(teamRefusal(alice, true, ask("/a/new/route"))).toBeNull(); // control
    for (const [name, args] of [["memory_verify", { memory_id: uuid(1), method: "manual", notes: MARKER }], ["contradiction_check", { content: MARKER }], ["self_assess", { operation: MARKER }], ["red_team", { operation: MARKER }]] as const) {
      const r = await tool("alice", name, args);
      expect([name, r.status], r.text).toEqual([name, expect.any(Number)]);
      expect(r.status, r.text).toBeGreaterThanOrEqual(400);
    }
    expect(reached(MARKER)).toEqual([]);
  });

  it("the last look at a write: a private record does not get into the store by any other way", async () => {
    const write = (payload: Json): Promise<unknown> => b.server.idx._runAsStdioPrincipalForTests(async () => {
      const { asSystem } = await import("../src/visibility.js");
      return asSystem(() => b.server.idx._qdrantRequestForTests("PUT", `/collections/${MAIN}/points`, { points: [{ id: uuid(9), vector: new Array(768).fill(0.1), payload }] }));
    });
    await expect(write(owned("alice", "private"))).rejects.toThrow(/shared memories only/);
    expect(b.store.col(MAIN).size).toBe(0);
    await write(owned("alice", "project"));
    expect(b.store.col(MAIN).size).toBe(1);
  });
});

describe("what keeps working", () => {
  beforeEach(() => b.start(true, ON));

  it("a teammate finds a shared memory; its owner edits and deletes it in the dashboard", async () => {
    put(b.store, MAIN, uuid(1), owned("alice", "project", { content: "deploy: port 8443" }));
    expect((await tool("bob", "memory_recall", { query: "deploy" })).text).toContain("port 8443");
    const edit = await change("alice-dashboard", { action: "edit", id: uuid(1), content_sha256: sha("deploy: port 8443"), fields: { content: "deploy: port 9443" } });
    expect(edit.status, edit.text).toBe(200);
    expect(b.store.col(MAIN).get(uuid(1))).toMatchObject({ content: "deploy: port 9443", visibility: "project", project: PROJECT, owner: "alice" });
    const gone = await change("alice-dashboard", { action: "forget", id: uuid(1), content_sha256: sha("deploy: port 9443") });
    expect(gone.status, gone.text).toBe(200);
    expect(b.store.col(MAIN).size).toBe(0);
  });

  it("the health answer says what kind of server it is", async () => {
    expect((await b.ask("alice", "/governance/health")).json).toMatchObject({ team: true, shared_only: true });
  });
});

it("control: a team server without the setting takes a private memory, and makes a shared one private", async () => {
  await b.start(true);
  expect((await tool("alice", "memory_store", { content: `my ${MARKER} note`, type: "context", project: PROJECT })).status).toBe(200);
  expect(reached(MARKER)).toContain("store");
  put(b.store, MAIN, uuid(1), owned("alice", "project"));
  expect((await change("alice-dashboard", { action: "take_back", id: uuid(1) })).status).toBe(200);
  expect((await b.ask("alice", "/governance/health")).json).not.toHaveProperty("shared_only");
});

describe("the start", () => {
  /** Start another server on the same store; null when it runs, else what it said when it ended itself. */
  async function startAgain(env: Json): Promise<string | null> {
    vi.spyOn(process, "exit").mockImplementation(((code?: number) => { throw new Error(`exit ${code}`); }) as never);
    logged = [];
    try { await (await serve(env)).close(); return null; } catch (err) {
      expect(String(err)).toContain("exit 1");
      return logged.filter((l) => l.includes("refusing to start")).join("\n");
    }
  }
  const TEAM = { ...ON, BPM_TEAM: "on" };
  beforeEach(() => b.start(true, ON));

  it("restarts after normal use: store, recall, share, edit, delete, a held memory", async () => {
    for (const text of ["deploy: port 8443", "the rota is on the wiki", "release notes live in the docs folder"]) expect((await tool("alice", "memory_store", shared(text))).status).toBe(200);
    const [one, two] = [...b.store.col(MAIN).keys()];
    b.store.searchHits[MAIN] = [one, two];
    await tool("bob", "memory_recall", { query: "deploy" });
    await tool("alice", "memory_share", { memory_id: two, visibility: "project" });
    const text = (id: string): string => b.store.col(MAIN).get(id)!.content;
    expect((await change("alice-dashboard", { action: "edit", id: one, content_sha256: sha(text(one)), fields: { content: "deploy: port 9443" } })).status).toBe(200);
    expect((await change("alice-dashboard", { action: "forget", id: two, content_sha256: sha(text(two)) })).status).toBe(200);
    put(b.store, "memory_quarantine", uuid(7), owned("alice", "project", { quarantine_status: "pending" }));
    // The server's own notes are private to whoever caused them: they are there, and do not count.
    const notes = Object.entries(b.store.dump()).filter(([, r]) => Object.values(r).some((p) => p.visibility !== "project")).map(([c]) => c);
    expect(notes).toContain("audit_log");
    expect(await startAgain(TEAM)).toBeNull();
  });

  it.each<[string, string, Json]>([
    ["a private memory", MAIN, owned("alice", "private", { content: MARKER })],
    ["a memory of nobody", MAIN, { content: MARKER, project: PROJECT }],
    ["a shared one without a project", "memories_hot", owned("alice", "project", { project: "", content: MARKER })],
    ["a private held memory", "memory_quarantine", owned("alice", "private", { content: MARKER })],
    ["a private one in the cold tier", "memories_cold", owned("alice", "private", { content: MARKER })],
  ])("refuses a store with %s, and says how many and where, never the text", async (_name, collection, payload) => {
    put(b.store, collection, uuid(1), payload);
    const said = await startAgain(TEAM);
    expect(said).toContain(`1 in ${collection}`);
    expect(said).not.toContain(MARKER);
  });

  it("finds a private memory behind the first thousand", async () => {
    for (let n = 1; n <= 1001; n++) b.store.col(MAIN).set(uuid(n), owned("alice", n === 1001 ? "private" : "project"));
    expect(await startAgain(TEAM)).toContain(`1 in ${MAIN}`);
  });

  it("refuses one in the cold tier in Postgres, and starts when all rows there are shared", async () => {
    const pg = fakePostgres();
    vi.doMock("pg", () => pg.module);
    Object.assign(process.env, PG_SETTINGS); // read at the start, not at the import
    pg.rows.set(uuid(1), { content: "ours", payload: owned("alice", "project") });
    expect(await startAgain(TEAM)).toBeNull();
    pg.rows.set(uuid(2), { content: MARKER, payload: owned("alice", "private") });
    const said = await startAgain(TEAM);
    expect(said).toContain("1 in the cold tier in Postgres");
    expect(said).not.toContain(MARKER);
  });

  it("refuses a store it cannot read", async () => {
    b.store.failing.add("memories_warm");
    expect(await startAgain(TEAM)).toContain("could not be read");
  });

  it.each<[string, Json, RegExp]>([
    ["team mode off", { BPM_SHARED_ONLY: "on" }, /team mode is off/],
    ["a person for the whole server", { ...TEAM, BPM_PERSON: "alice" }, /BPM_PERSON must be empty/],
    ["a value it does not know", { BPM_TEAM: "on", BPM_SHARED_ONLY: "yes" }, /must be "on" or "off"/],
    ["another unusable setting", { BPM_TEAM: "maybe", BPM_SHARED_ONLY: "on" }, /BPM_TEAM/],
  ])("refuses %s", async (_name, env, why) => {
    expect(await startAgain(env)).toMatch(why);
  });

  it("refuses a policy that gives the server's own session a person", async () => {
    const file = join(mkdtempSync(join(tmpdir(), "shared-only-")), "policy.json");
    writeFileSync(file, JSON.stringify({ version: 1, name: "team", principals: { me: { grants: ["read", "write"], person: "alice" } } }), { mode: 0o600 });
    expect(await startAgain({ ...ON, BPM_ACCESS_POLICY: file, BPM_PRINCIPAL: "me" })).toMatch(/stdio entry must not name a person/);
  });
});

describe("the parts", () => {
  it("the setting: off and empty change nothing, an unknown value counts as on", () => {
    expect(loadTeamSettings({}, false)).toEqual({ team: false, person: null });
    expect(loadTeamSettings({ BPM_SHARED_ONLY: "off" }, false)).toEqual({ team: false, person: null });
    expect(loadTeamSettings({ BPM_SHARED_ONLY: " On ", BPM_TEAM: "on" }, false)).toEqual({ team: true, person: null, sharedOnly: true });
    expect(loadTeamSettings({ BPM_SHARED_ONLY: "true", BPM_TEAM: "on" }, false)).toMatchObject({ sharedOnly: true, problem: expect.any(String) });
  });

  const at = `/collections/${MAIN}/points`, ours = owned("a", "project"), mine = owned("a", "private");
  it.each<[string, string, string, unknown]>([
    ["a private point", "PUT", at, { points: [{ payload: ours }, { payload: mine }] }],
    ["a point without a payload", "PUT", `${at}?wait=true`, { points: [{ id: 1 }] }],
    ["no list of points", "PUT", at, { batch: {} }],
    ["a payload that makes one private", "POST", `${at}/payload`, { payload: { visibility: "private" } }],
    ["a payload that takes the owner away", "POST", `${at}/payload`, { payload: { owner: null } }],
    ["a payload that takes the project away", "POST", `${at}/payload?wait=true`, { payload: { project: "" } }],
    ["a whole payload without a visibility", "PUT", `${at}/payload`, { payload: { content: "x" } }],
    ["taking a field away", "POST", `${at}/payload/delete`, { keys: ["tags", "visibility"] }],
    ["clearing the payload", "POST", `${at}/payload/clear`, { points: [1] }],
    ["a batch", "POST", `${at}/batch`, { operations: [] }],
    ["a held one", "PUT", "/collections/memory_quarantine/points", { points: [{ payload: mine }] }],
  ])("the last look refuses %s", (_name, method, path, body) => {
    expect(() => assertStaysShared(method, path, body)).toThrow(/shared memories only/);
  });
  it.each<[string, string, string, unknown]>([
    ["a shared point", "PUT", `${at}?wait=true`, { points: [{ payload: ours }] }],
    ["a whole shared payload", "PUT", `${at}/payload`, { payload: ours }],
    ["another field", "POST", `${at}/payload`, { payload: { access_count: 2 } }],
    ["the same visibility", "POST", `${at}/payload`, { payload: { visibility: "project" } }],
    ["a search", "POST", `${at}/search`, {}], ["a delete", "POST", `${at}/delete`, { points: [1] }],
    ["the server's own notes", "PUT", "/collections/audit_log/points", { points: [{ payload: mine }] }],
    ["a new collection", "PUT", `/collections/${MAIN}`, {}],
  ])("the last look lets %s through", (_name, method, path, body) => {
    expect(() => assertStaysShared(method, path, body)).not.toThrow();
  });
});

describe("n8n and the canary", () => {
  const ROOT = join(import.meta.dirname, "..", "..", ".."), WORKFLOWS = join(ROOT, "workflows");
  const idOf = (name: string): string => JSON.parse(readFileSync(join(WORKFLOWS, `${name}.json`), "utf8")).id;
  /** Run a script with a fake docker whose container has these settings. */
  async function run(script: string, here: Json, container: Json): Promise<{ code: number; out: string; off: string }> {
    const dir = mkdtempSync(join(tmpdir(), "shared-only-n8n-")), docker = join(dir, "docker"), off = join(dir, "off");
    writeFileSync(docker, [
      "#!/usr/bin/env bash",
      `if [ "$1" = compose ]; then [ "$4" = n8n ] && echo n8n-id || echo pg-id; exit 0; fi`, "shift 2",
      `case "$*" in`,
      `  *BPM_SHARED_ONLY*) exec env BPM_SHARED_ONLY="${container.BPM_SHARED_ONLY ?? ""}" "$@" ;;`,
      `  *BPM_WORKFLOW_KEY*) ;;`,
      `  *BPM_PERSON*) echo team ;;`,
      `  *update:workflow*) printf '%s' "$5" > "${off}" ;;`,
      `  *prepare-import*) echo "${dir}/none" ;;`, "esac", "exit 0", "",
    ].join("\n"));
    chmodSync(docker, 0o755);
    const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: dir, DOCKER: docker, BPM_TEAM: "on", ...here };
    const r = await promisify(execFile)("bash", [join(ROOT, script)], { cwd: dir, env }).then((x) => ({ code: 0, out: x.stdout + x.stderr }), (e) => ({ code: e.code as number, out: `${e.stdout}${e.stderr}` }));
    return { ...r, off: existsSync(off) ? readFileSync(off, "utf8") : "" };
  }
  const GATEWAY = idOf("claude-memory-gateway"), FORMATTER = idOf("agent-output-visual-formatter");

  it("the workflows that take a caller's text are switched off", async () => {
    const r = await run("workflows/import-workflows.sh", ON, ON);
    expect(r.code, r.out).toBe(0);
    expect(r.off.split(" ")).toEqual(expect.arrayContaining([GATEWAY, FORMATTER]));
    expect(r.out).toContain("Shared memories only");
    const team = await run("workflows/import-workflows.sh", {}, {}); // control: a team server that keeps private memories
    expect(team.off).not.toBe("");
    expect(team.off).not.toContain(GATEWAY);
  });

  it("nothing is imported while n8n does not have the setting yet", async () => {
    const r = await run("workflows/import-workflows.sh", ON, {});
    expect(r.code).toBe(1);
    expect(r.out).toContain("does not have it yet");
    expect(r.off).toBe("");
  });

  it("the canary is not seeded, also not with a person's key", async () => {
    const r = await run("init/seed-canary-fixtures.sh", { ...ON, MEMORY_PERSON_KEY: "x".repeat(40), MEMORY_GATEWAY_URL: "http://127.0.0.1:9" }, ON);
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain("were not seeded");
  });
});
