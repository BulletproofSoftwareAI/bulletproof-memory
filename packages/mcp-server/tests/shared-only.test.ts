// A team server that keeps shared memories only (BPM_SHARED_ONLY, src/shared-only.ts), through the
// bridge as a person's key uses it: what it refuses, that a refused text reaches nothing, what
// keeps working, and on which stores it starts.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { DASHBOARD, MAIN, owned, personBridge, type Reply } from "./helpers/person-bridge.js";
import { fakePostgres, PG_SETTINGS } from "./helpers/fake-postgres.js";
import { QDRANT_URL } from "./helpers/qdrant-erasure-stub.js";
import { PROJECT, put, serve, uuid } from "./helpers/two-people.js";
import { OPERATIONS, TEAM_RULES, teamRefusal, type AccessRequest, type Principal } from "../src/access-control.js";
import { assertStaysShared, MARK, NOT_FOR_PROJECT, withMark, withoutMark } from "../src/shared-only.js";
import { loadTeamSettings } from "../src/visibility.js";

type Json = Record<string, any>;
const WORKFLOWS = "w".repeat(40), ON = { BPM_SHARED_ONLY: "on", BPM_WORKFLOW_KEY: WORKFLOWS }, MARKER = "quokka-seventeen";
const b = personBridge({
  alice: { grants: ["read", "write", "verify", "forget", "all_projects"], person: "alice" },
  "alice-dashboard": { grants: [...DASHBOARD, "quarantine"], person: "alice", sign_in: true },
  bob: { grants: ["read", "write"], person: "bob" },
  local: { grants: ["read", "write", "verify", "forget", "admin", "all_projects"] }, // the server's own session, which has no person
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
    expect(r.text).toContain(JSON.stringify(NOT_FOR_PROJECT).slice(1, 60));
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

  /** The refusal itself, word for word: another reason to refuse would hide that this one is gone. */
  const closed = (target: string): string => `AccessDenied: ${target} is not available on a server that keeps shared memories only`;
  /** Tools of the bridge that take a text, each with input that it accepts. */
  const ON_THE_BRIDGE: Array<[string, Json]> = [
    ["memory_verify", { memory_id: uuid(1), notes: MARKER }],
    ["contradiction_check", { operation: "detect", content: MARKER }],
  ];
  /** Tools that only the server's own session has. */
  const OF_THE_SESSION: Array<[string, Json]> = [
    ["episode", { operation: "start", task: MARKER }],
    ["memory_supersede", { operation: "link", new_id: uuid(1), old_ids: [uuid(2)] }],
    ["graph_store", { node_type: "memory", node_id: uuid(1), edges: [{ target_id: uuid(2), relationship: MARKER }] }],
    ["memory_scratch", { operation: "create", key: "note", content: MARKER }],
  ];
  const errorOf = (text: string): unknown => { const j = JSON.parse(text); return j.content ? JSON.parse(j.content[0].text).error : j.error; };

  it.each<[string, Json]>([
    ["/memory/move", { workflow: "compaction", run_id: "r1", move: "hot_to_warm", items: [] }],
    ["/memory/derive", { workflow: "compaction", run_id: "r1", kind: "summary", text: MARKER, sources: [] }],
    ["/guard/screen", { content: MARKER }],
  ])("%s, which takes a text", async (path, body) => {
    const r = await b.ask("alice", path, body);
    expect([r.status, r.json.error]).toEqual([403, closed(path)]);
    expect(reached(MARKER)).toEqual([]);
  });

  it("every tool that is not listed, for every caller: new ones are closed until they are listed", async () => {
    const person = { id: "alice", assurance: "verified" }, all = { grants: new Set(OPERATIONS), projects: ["*"] };
    const callers = [{ id: "alice", via: "bridge", person, ...all }, { id: "local", via: "stdio", person, ...all }, { id: "workflows", via: "bridge", group: { kind: "owner", owner: "alice" }, ...all }] as unknown as Principal[];
    const ask = (target: string): AccessRequest => ({ operation: "read", target, scope: "none", activeProject: PROJECT });
    for (const caller of callers) {
      const open = Object.keys(TEAM_RULES).filter((t) => teamRefusal(caller, true, ask(t), true) === null);
      expect([caller.id, open.sort()]).toEqual([caller.id, ["compliance_dashboard", "memory_recall", "memory_share", "memory_store", "rag_search"]]);
      expect(teamRefusal(caller, true, ask("/a/new/route"), true)).toBe("/a/new/route is not available on a server that keeps shared memories only");
      expect(teamRefusal(caller, true, ask("/a/new/route"))).toBeNull(); // control
    }
  });

  it.each(ON_THE_BRIDGE)("%s with valid input, by a person's key", async (name, args) => {
    const r = await tool("alice", name, args);
    expect([r.status, errorOf(r.text)]).toEqual([403, closed(name)]);
    expect(reached(MARKER)).toEqual([]);
  });

  it.each([...ON_THE_BRIDGE, ...OF_THE_SESSION])("%s with valid input, by the server's own session", async (name, args) => {
    const r = await b.server.call(name, args);
    expect(r.text).toContain(closed(name));
    expect(reached(MARKER)).toEqual([]);
  });

  it("the workflows' key, on every path and for every group, before anything is read or written", async () => {
    const calls = b.store.calls.length, group = { kind: "owner", owner: "alice" };
    for (const [path, body] of [
      ["/tools/call", { group, tool: "memory_store", args: shared(MARKER) }],
      ["/tools/call", { group, tool: "contradiction_check", args: { operation: "detect", content: MARKER } }],
      ["/workflow/groups", { kind: "owner", collections: [MAIN] }], ["/workflow/system", { job: "x" }], ["/workflow/read", { group }], ["/workflow/write", { group, text: MARKER }],
      ["/memory/move", { group }], ["/memory/derive", { group, text: MARKER }],
    ] as Array<[string, Json]>) {
      const r = await b.ask(WORKFLOWS, path, body);
      expect([path, r.status, r.json.error]).toEqual([path, 403, "AccessDenied: no workflow works on a server that keeps shared memories only"]);
    }
    expect(b.store.calls.slice(calls)).toEqual([]);
    expect(reached(MARKER)).toEqual([]);
  });

  it("what a person types when deciding on a held memory: no note, and a reason only from the list", async () => {
    const held = (): void => put(b.store, "memory_quarantine", uuid(7), owned("alice", "project", { quarantine_status: "pending" }));
    const decide = (as: string, body: Json): Promise<Reply> => b.ask(as, "/memory/quarantine", { id: uuid(7), actor: `${MARKER} actor`, ...body });
    held();
    // The operator has no person, so no name can be typed in for one.
    expect((await decide("operator", { operation: "reject", reason: "duplicate" })).text).toContain("no person is known for this caller");
    {
      const note = await decide("alice-dashboard", { operation: "release", note: `${MARKER} note` }), reason = await decide("alice-dashboard", { operation: "reject", reason: `${MARKER} reason` });
      expect([note.status, note.json.error]).toEqual([400, "This server keeps shared memories only, so a release takes no note. Nothing was done."]);
      expect([reason.status, reason.json.error]).toEqual([400, "This server keeps shared memories only, so a reason is one of: unsafe, untrue, duplicate, not_for_the_team, other. Nothing was done."]);
    }
    expect(b.store.col("memory_quarantine").get(uuid(7))).toMatchObject({ quarantine_status: "pending" });
    const done = await decide("alice-dashboard", { operation: "reject", reason: "duplicate" });
    expect(done.status, done.text).toBe(200);
    expect(JSON.stringify(b.store.dump().audit_log)).toContain("duplicate");
    held();
    const released = await decide("alice-dashboard", { operation: "release", content_sha256: sha(owned("alice", "project").content) });
    expect(released.status, released.text).toBe(200);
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

it.each<[string, Json, boolean]>([["with the setting", ON, false], ["control: without it", {}, true]])("the words of a project's name in the audit log and the record of a search, %s", async (_name, env, kept) => {
  const pg = fakePostgres(), project = `my ${MARKER} diary`;
  vi.doMock("pg", () => pg.module);
  Object.assign(process.env, PG_SETTINGS);
  await b.start(true, env as Record<string, string>);
  expect((await tool("alice", "memory_recall", { query: "deploy", project })).status).toBe(200);
  const trace = (): any => pg.calls.find((c: any) => JSON.stringify(c).includes("INSERT INTO audit.recall_trace"));
  await vi.waitFor(() => expect(trace()).toBeDefined());
  expect(JSON.stringify(trace()).includes(MARKER)).toBe(kept);
  await b.server.idx.logAudit("test_entry", {}, "internal", project);
  const written = pg.calls.filter((c: any) => /^\s*INSERT/.test(c.sql)); // a search itself names the project
  expect(JSON.stringify([written, b.store.dump().audit_log]).includes(MARKER)).toBe(kept);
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
    put(b.store, "memory_quarantine", uuid(7), owned("alice", "project", { quarantine_status: "pending", [MARK]: true }));
    // The server's own notes are private to whoever caused them: they are there, written with the setting on.
    const notes = Object.entries(b.store.dump()).filter(([, r]) => Object.values(r).some((p) => p.visibility !== "project")).map(([c]) => c);
    expect(notes).toContain("audit_log");
    expect(Object.values(b.store.dump()).flatMap((r) => Object.values(r)).filter((p) => p[MARK] !== true)).toEqual([]);
    expect((await tool("bob", "memory_recall", { query: "deploy" })).text).not.toContain(MARK);
    expect(await startAgain(TEAM)).toBeNull();
  });

  it.each<[string, string, Json]>([
    ["a private memory", MAIN, owned("alice", "private", { content: MARKER })],
    ["a memory of nobody", MAIN, { content: MARKER, project: PROJECT }],
    ["a shared one without a project", "memories_hot", owned("alice", "project", { project: "", content: MARKER })],
    ["a private held memory", "memory_quarantine", owned("alice", "private", { content: MARKER })],
    ["a private one in the cold tier", "memories_cold", owned("alice", "private", { content: MARKER })],
    ["a shared one from before the setting", MAIN, owned("alice", "project", { content: MARKER, [MARK]: undefined })],
    ["a past session", "session_transcripts", { content: MARKER, session_id: "s-1" }],
    ["an earlier wording", "earlier_wordings", { content: MARKER, owner: "alice" }],
    ["an audit entry from before the setting", "audit_log", { action: "store", details: { reason: MARKER } }],
    ["a record in a collection nobody knows", "something_new", { note: MARKER }],
  ])("refuses a store with %s, and says how many and where, never the text", async (_name, collection, payload) => {
    b.store.missing.delete(collection);
    b.store.col(collection).set(uuid(1), JSON.parse(JSON.stringify({ [MARK]: !("session_id" in payload || "details" in payload || "note" in payload || collection === "earlier_wordings"), ...payload })));
    const said = await startAgain(TEAM);
    expect(said).toContain(`1 in ${collection}`);
    expect(said).not.toContain(MARKER);
  });

  it("finds a private memory behind the first thousand", async () => {
    for (let n = 1; n <= 1001; n++) b.store.col(MAIN).set(uuid(n), owned("alice", n === 1001 ? "private" : "project", { [MARK]: true }));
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
    expect(said).toContain("1 in memory.memories_cold in Postgres");
    expect(said).not.toContain(MARKER);
  });

  it("the cold tier is judged like every other: a project that is not a text is none", async () => {
    const pg = fakePostgres();
    vi.doMock("pg", () => pg.module);
    Object.assign(process.env, PG_SETTINGS);
    pg.rows.set(uuid(1), { content: MARKER, payload: owned("alice", "project", { project: { name: PROJECT } }) });
    expect(await startAgain(TEAM)).toContain("1 in memory.memories_cold in Postgres");
  });

  it("asks every table that Postgres has: one without a rule must be empty", async () => {
    const pg = fakePostgres(), holds: Record<string, number> = { "memory.session_transcripts": 0, "memory.something_new": 0, "operational.audit_log": 0 };
    vi.doMock("pg", () => pg.module);
    Object.assign(process.env, PG_SETTINGS);
    pg.other = (sql) => sql.includes("FROM pg_class") ? Object.keys(holds).map((name) => ({ name })) : Object.entries(holds).filter(([t]) => sql.startsWith("SELECT count") && sql.includes(`FROM ${t}`)).map(([, n]) => ({ n }));
    expect(await startAgain(TEAM)).toBeNull();
    for (const table of Object.keys(holds)) {
      holds[table] = 2;
      expect(await startAgain(TEAM)).toContain(`2 in ${table} in Postgres`);
      holds[table] = 0;
    }
    expect(pg.calls.map((c: any) => c.sql)).toContain("SELECT count(*)::int AS n FROM memory.something_new");
    pg.other = (sql) => sql.includes("FROM pg_class") ? [{ name: "memory.something_new" }] : []; // no count is not zero
    expect(await startAgain(TEAM)).toContain("could not be read");
    pg.other = () => { throw new Error("no"); };
    expect(await startAgain(TEAM)).toContain("could not be read");
  });

  const without = (name: string): Json => Object.fromEntries(Object.entries(PG_SETTINGS).filter(([n]) => n !== name));
  const PORT = "CLAUDE_MEMORY_PG_PORT";
  it.each<[string, Json, RegExp]>([
    ...Object.keys(PG_SETTINGS).map((n): [string, Json, RegExp] => [`without ${n}`, without(n), new RegExp(`Missing: ${n}`)]),
    ["with an empty name of the database", { ...PG_SETTINGS, CLAUDE_MEMORY_PG_DB: "" }, /Missing: CLAUDE_MEMORY_PG_DB/],
    ["with the port alone", { [PORT]: "5432" }, /Missing: CLAUDE_MEMORY_PG_HOST, /],
    ...["0", "65536", "5432x", " 5432", "0x15", "-1"].map((p): [string, Json, RegExp] => [`with the port "${p}"`, { ...PG_SETTINGS, [PORT]: p }, /not the number of a port/]),
  ])("refuses Postgres settings %s, before it looks at anything", async (_name, env, why) => {
    const pg = fakePostgres();
    vi.doMock("pg", () => pg.module);
    Object.assign(process.env, env);
    expect(await startAgain(TEAM)).toMatch(why);
    expect(pg.pools).toEqual([]);
  });

  it("control: without the setting a server with such settings starts", async () => {
    vi.doMock("pg", () => fakePostgres().module);
    Object.assign(process.env, without(PORT));
    expect(await startAgain({ BPM_TEAM: "on" })).toBeNull();
  });

  it("looks at one database, the one in the settings", async () => {
    const pg = fakePostgres();
    vi.doMock("pg", () => pg.module);
    Object.assign(process.env, PG_SETTINGS, { [PORT]: "6543" });
    expect(await startAgain(TEAM)).toBeNull();
    expect(pg.pools.length).toBeGreaterThan(1);
    expect(new Set(pg.pools.map((p) => `${p.host}:${p.port}/${p.database}`))).toEqual(new Set(["postgres.invalid:6543/d"]));
  });

  it("the command for the backup says the same as the start, and needs Postgres", async () => {
    const said: string[] = [], env = { QDRANT_URL: "http://qdrant.invalid" };
    vi.resetModules();
    vi.doMock("pg", () => fakePostgres().module);
    Object.assign(process.env, TEAM, env, PG_SETTINGS);
    const { check } = await import("../src/shared-only-check.js");
    const real = globalThis.fetch, seen: string[] = [];
    globalThis.fetch = ((to: string, init?: RequestInit) => { seen.push(String(to)); return real(String(to).replace(env.QDRANT_URL, QDRANT_URL), init); }) as typeof fetch;
    try {
      expect([await check((l) => said.push(l)), said.pop()]).toEqual([0, "Shared memories only: nothing else was found."]);
      b.store.col("session_transcripts").set(uuid(1), { content: MARKER });
      expect(await check((l) => said.push(l))).toBe(1);
      expect(said.pop()).toContain("1 in session_transcripts");
      b.store.failing.add("memories_warm"); b.store.col("memories_warm");
      expect([await check((l) => said.push(l)), said.pop()]).toEqual([1, "the stores could not be read, so it is not known what they hold"]);
      b.store.failing.clear(); b.store.col("session_transcripts").clear();
      delete process.env[PORT];
      expect([await check((l) => said.push(l)), said.pop()]).toEqual([1, expect.stringContaining(`Missing: ${PORT}`)]);
      for (const name of Object.keys(PG_SETTINGS)) delete process.env[name];
      expect([await check((l) => said.push(l)), said.pop()]).toEqual([1, expect.stringContaining("Postgres is not set up here")]);
      process.env.BPM_SHARED_ONLY = "off";
      expect(await check((l) => said.push(l))).toBe(1);
      expect(said.pop()).toContain("BPM_SHARED_ONLY is not on");
    } finally { globalThis.fetch = real; delete process.env.BPM_SHARED_ONLY; delete process.env.QDRANT_URL; }
    expect(seen.every((u) => u.startsWith(env.QDRANT_URL))).toBe(true);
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

describe("the mark on what is written with the setting on", () => {
  const at = "/collections/audit_log/points";
  it("is on every record, whatever the caller says, and in no answer", () => {
    expect(withMark("PUT", `${at}?wait=true`, { points: [{ id: 1, payload: { a: 1, [MARK]: false } }, { id: 2 }] })).toEqual({ points: [{ id: 1, payload: { a: 1, [MARK]: true } }, { id: 2, payload: { [MARK]: true } }] });
    expect(withMark("PUT", `${at}/payload`, { payload: { a: 1 }, points: [1] })).toEqual({ payload: { a: 1, [MARK]: true }, points: [1] });
    expect(withMark("POST", `${at}/scroll`, { limit: 1 })).toEqual({ limit: 1 });
    const p = (): Json => ({ id: 1, payload: { a: 1, [MARK]: true } }), q = { id: 1, payload: { a: 1 } };
    expect([withoutMark({ result: [p()] }), withoutMark({ result: { points: [p()] } }), withoutMark({ result: p() }), withoutMark({ result: true }), withoutMark(null)]).toEqual([{ result: [q] }, { result: { points: [q] } }, { result: q }, { result: true }, null]);
  });
  it.each<[string, string, unknown]>([["PUT", at, { batch: {} }], ["POST", `${at}/batch`, {}], ["POST", `${at}/payload/clear?wait=true`, {}]])("refuses a request that would leave it out: %s %s", (method, path, body) => {
    expect(() => withMark(method, path, body)).toThrow(/shared memories only/);
  });
});

describe("n8n and the canary", () => {
  const ROOT = join(import.meta.dirname, "..", "..", ".."), WORKFLOWS = join(ROOT, "workflows");
  const ALL = readdirSync(WORKFLOWS).filter((f) => f.endsWith(".json")).map((f) => JSON.parse(readFileSync(join(WORKFLOWS, f), "utf8")).id as string);
  /** Run a script with a fake docker whose container has these settings. */
  async function run(script: string, here: Json, container: Json, n8n: { list?: string; active?: string; update?: number; exec?: number } = {}): Promise<{ code: number; out: string; off: string }> {
    const dir = mkdtempSync(join(tmpdir(), "shared-only-n8n-")), docker = join(dir, "docker"), off = join(dir, "off");
    writeFileSync(join(dir, "all"), `a line of its log\n${ALL.map((id) => `${id}|x`).join("\n")}\n`);
    // n8n itself: which are on is what the updates made of it.
    writeFileSync(join(dir, "n8n"), ["#!/usr/bin/env bash", `case "$1 \${2:-}" in`,
      `  "list:workflow --active=true") ${n8n.active ?? `cat "${dir}/on" 2>/dev/null; exit 0`} ;;`,
      `  list:workflow*) ${n8n.list ?? `cat "${dir}/all"`} ;;`,
      `  update:workflow*) [ "$3" = --active=true ] && echo "\${2#--id=}|x" >> "${dir}/on" || printf '%s ' "\${2#--id=}" >> "${off}"; exit ${n8n.update ?? 0} ;;`, "esac", ""].join("\n"), { mode: 0o755 });
    writeFileSync(docker, [
      "#!/usr/bin/env bash",
      `if [ "$1" = compose ]; then [ "$4" = n8n ] && echo n8n-id || echo pg-id; exit 0; fi`, "shift 2",
      `case "$*" in`,
      `  *BPM_SHARED_ONLY*) exec env BPM_SHARED_ONLY="${container.BPM_SHARED_ONLY ?? ""}" "$@" ;;`,
      `  *BPM_WORKFLOW_KEY*) ;;`,
      `  *BPM_PERSON*) echo team ;;`,
      `  *update:workflow*) ${n8n.exec ? `exit ${n8n.exec}` : `PATH="${dir}:$PATH" exec "$@"`} ;;`,
      `  *prepare-import*) echo "${dir}/none" ;;`, "esac", "exit 0", "",
    ].join("\n"));
    chmodSync(docker, 0o755);
    const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: dir, DOCKER: docker, BPM_TEAM: "on", ...here };
    const r = await promisify(execFile)("bash", [join(ROOT, script)], { cwd: dir, env }).then((x) => ({ code: 0, out: x.stdout + x.stderr }), (e) => ({ code: e.code as number, out: `${e.stdout}${e.stderr}` }));
    return { ...r, off: existsSync(off) ? readFileSync(off, "utf8") : "" };
  }

  it("every shipped workflow is switched off", async () => {
    const r = await run("workflows/import-workflows.sh", ON, ON);
    expect(r.code, r.out).toBe(0);
    expect(r.off.trim().split(" ").sort()).toEqual([...ALL].sort());
    expect(r.out).toContain("Shared memories only");
    const team = await run("workflows/import-workflows.sh", {}, {}); // control: a team server that keeps private memories
    expect(team.code, team.out).toBe(0);
    expect(team.off.trim().split(" ").length).toBeLessThan(ALL.length);
  });

  it.each<[string, Parameters<typeof run>[3], RegExp]>([
    ["the list fails", { list: "exit 1" }, /did not say which workflows/],
    ["the list of the active ones fails", { active: "exit 1" }, /did not say which workflows/],
    ["the list is empty", { list: "echo 'a line of its log'" }, /is not in n8n after the import/],
    ["docker exec fails", { exec: 1 }, /did not say which workflows/],
    ["a workflow is still on although n8n said it was switched off", { active: `echo "${ALL[0]}|x"` }, new RegExp(`${ALL[0]} could not be switched off`)],
    ["switching off fails", { update: 1 }, /could not be switched off/],
  ])("%s: that is an error, and it does not say done", async (_name, n8n, why) => {
    for (const settings of n8n!.update || n8n!.active?.startsWith("echo") ? [ON] : [ON, {}]) {
      const r = await run("workflows/import-workflows.sh", settings, settings, n8n);
      expect(r.code, r.out).toBe(1);
      expect(r.out).toMatch(why);
      expect(r.out).not.toContain("==> Done.");
    }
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
