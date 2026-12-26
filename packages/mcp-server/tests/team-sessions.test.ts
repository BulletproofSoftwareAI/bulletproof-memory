// The rows of memory.session_transcripts and memory.session_concepts, through the tools of a server
// in team mode: with a stdio server per person on one Postgres they hold everybody's sessions, and
// each person gets their own. The session files on the server's own disk are the person's own.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanEnvironment, createStore, PROJECT, put, restoreEnvironment, serve, uuid, type Server, type Store } from "./helpers/two-people.js";

type Json = Record<string, any>;
const TEXT = "the zebra rota is on page seven", FILE_TEXT = "the zebra note of this machine";
const SESSION = "11111111-1111-4111-8111-111111111111", LOCAL = "22222222-2222-4222-8222-222222222222";
const PG = { CLAUDE_MEMORY_PG_USER: "u", CLAUDE_MEMORY_PG_DB: "d", CLAUDE_MEMORY_PG_PASSWORD: "p", CLAUDE_MEMORY_PG_HOST: "127.0.0.1", CLAUDE_MEMORY_PG_PORT: "1" };
let store: Store, server: Server | undefined, statements: string[], owner: Json, retiredRows: Json[];
beforeEach(() => { cleanEnvironment(); store = createStore(); store.install(); statements = []; owner = {}; retiredRows = []; });
afterEach(async () => {
  await server?.close();
  server = undefined;
  delete process.env.SESSIONS_JSONL_DIR;
  store.restore();
  restoreEnvironment();
});

async function start(env: Record<string, string>): Promise<Server> {
  const dir = join(process.env.HOME!, "sessions"), at = new Date(Date.now() - 60_000).toISOString();
  mkdirSync(join(dir, "work"), { recursive: true });
  writeFileSync(join(dir, "work", `${LOCAL}.jsonl`), JSON.stringify({ type: "user", sessionId: LOCAL, cwd: "/work", timestamp: at, message: { role: "user", content: FILE_TEXT } }) + "\n");
  process.env.SESSIONS_JSONL_DIR = dir;
  server = await serve({ ...PG, ...env });
  const query = async (sql: string): Promise<Json> => {
    if (sql.includes("information_schema")) return { rows: [{ column_name: "content" }, { column_name: "project" }] };
    if (/memories_cold/.test(sql) && /retired_by_rollback/.test(sql)) return { rows: retiredRows, rowCount: retiredRows.length };
    if (!/session_(transcripts|concepts)/.test(sql)) return { rows: [], rowCount: 0 };
    statements.push(sql);
    return { rows: [{ session_id: SESSION, project: "/work", started_at: at, created_at: at, content: `[USER]\n${TEXT}`, scr: { decided: TEXT }, score: 1, turns: 1, ...owner }], rowCount: 1 };
  };
  const cold = await import("../src/postgres-cold.js");
  cold.setPoolForTests({ connect: async () => ({ query, release: () => {} }), query, on: () => {}, end: async () => {} } as never);
  return server;
}
const search = { query: "zebra", include_all_projects: true }, list = { include_all_projects: true };

describe("past sessions in Postgres", () => {
  const ALICE = { owner: "alice", owner_assurance: "self-declared" }, BOB = { owner: "bob", owner_assurance: "self-declared" };
  it.each<[string, Json, Record<string, string>]>([
    ["somebody else's row", ALICE, {}], ["a verified person's row, by the same name", { owner: "bob", owner_assurance: "verified" }, {}],
    ["a row without an owner", {}, {}], ["a row without an owner, which belongs to somebody else", {}, { BPM_UNOWNED_OWNER: "alice" }],
  ])("team mode: %s is not shown, whatever Postgres gives back", async (_what, whose, env) => {
    owner = whose;
    const s = await start({ BPM_PERSON: "bob", ...env });
    const found = await s.call("sessions_search", search), listed = await s.call("sessions_list", list);
    const read = await s.call("sessions_read", { session_id: SESSION }), readRow = await s.call("sessions_read", { session_id: SESSION, source: "transcript" });
    for (const a of [found, listed, read, readRow]) { expect(a.text).not.toContain("page seven"); expect(a.text).not.toContain(SESSION); }
    expect(statements.length).toBeGreaterThan(0);
    for (const sql of statements) { expect(sql).toMatch(/owner'? = \$\d::text/); expect(sql).toMatch(/owner_assurance'? IS DISTINCT FROM 'verified'/); }
    expect(readRow.json).toMatchObject({ found: false, reason: "transcript: archived or absent" });
    // The files on this server's disk are the person's own.
    expect(found.json.hits.map((h: Json) => [h.source, h.session_id])).toEqual([["jsonl", LOCAL]]);
    expect(listed.json.sessions.map((x: Json) => x.session_id)).toEqual([LOCAL]);
  });

  it.each<[string, Json, Record<string, string>]>([["their own row", BOB, {}], ["a row without an owner that the operator gave them", {}, { BPM_UNOWNED_OWNER: "bob" }]])
  ("team mode: a person reads %s", async (_what, whose, env) => {
    owner = whose;
    const s = await start({ BPM_PERSON: "bob", ...env });
    expect((await s.call("sessions_search", search)).json.hits.map((h: Json) => h.source).sort()).toEqual(["jsonl", "summary", "transcript"]);
    expect((await s.call("sessions_list", list)).text).toContain(SESSION);
    expect((await s.call("sessions_read", { session_id: SESSION, source: "transcript" })).text).toContain("page seven");
  });

  it("control: one person's server reads them as before", async () => {
    const s = await start({});
    expect((await s.call("sessions_search", search)).json.hits.map((h: Json) => h.source).sort()).toEqual(["jsonl", "summary", "transcript"]);
    expect((await s.call("sessions_list", list)).text).toContain(SESSION);
    expect((await s.call("sessions_read", { session_id: SESSION, source: "transcript" })).text).toContain("page seven");
  });
});

// A person writes a guess into their own session. If the text of a memory they cannot see were replaced in it,
// the answer would say whether the guess is right, letter by letter.
describe("the texts of retired memories in a person's own sessions", () => {
  const mine = { owner: "bob", owner_assurance: "self-declared" }, alices = { owner: "alice", owner_assurance: "verified" };
  const answers = async (env: Record<string, string>, memory: Json | null, where: "Qdrant" | "Postgres"): Promise<string[]> => {
    owner = env.BPM_PERSON ? mine : {};
    const s = await start(env);
    if (memory) for (const content of [FILE_TEXT, TEXT]) {
      const payload = { content, type: "fact", project: PROJECT, status: "retired", ...memory };
      if (where === "Qdrant") put(store, "claude_memories", uuid(content === TEXT ? 1 : 2), payload);
      else retiredRows.push({ content, stored: content, payload });
    }
    const out = [await s.call("sessions_search", search), await s.call("sessions_read", { session_id: LOCAL }), await s.call("sessions_read", { session_id: SESSION, source: "transcript" })].map((a) => a.text.replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, "(date)"));
    await s.close(); server = undefined;
    store.empty(); retiredRows = [];
    return out;
  };
  const BOB = { BPM_PERSON: "bob" };

  describe.each(["Qdrant", "Postgres"] as const)("retired in %s", (where) => {
    it.each<[string, Json, Record<string, string>]>([
      ["a teammate's private one", { ...alices, visibility: "private" }, BOB],
      ["one that nobody owns", {}, BOB],
      ["one without an owner that belongs to somebody else", {}, { ...BOB, BPM_UNOWNED_OWNER: "alice" }],
      ["their own, stored with their own key", { owner: "bob", owner_assurance: "verified", visibility: "private" }, BOB],
    ])("%s, which they cannot see, changes no answer", async (_what, memory, env) => {
      expect(await answers(env, memory, where)).toEqual(await answers(env, null, where));
    });

    it.each<[string, Json, Record<string, string>]>([
      ["their own", { ...mine, visibility: "private" }, BOB], ["a teammate's shared one", { ...alices, visibility: "project" }, BOB],
      ["one without an owner that the operator gave them", {}, { ...BOB, BPM_UNOWNED_OWNER: "bob" }], ["any, in one-person use", {}, {}],
    ])("%s is still replaced", async (_what, memory, env) => {
      for (const text of await answers(env, memory, where)) {
        expect(text).toContain("[RETIRED MEMORY]");
        expect(text).not.toMatch(/page seven|of this machine/);
      }
    });
  });
});
