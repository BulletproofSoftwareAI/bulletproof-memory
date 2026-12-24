// The rows of memory.session_transcripts and memory.session_concepts name no owner. In team mode
// nothing is read from them: with a stdio server per person on one Postgres they hold everybody's
// sessions. The session files on the server's own disk stay readable.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanEnvironment, createStore, restoreEnvironment, serve, type Server, type Store } from "./helpers/two-people.js";

type Json = Record<string, any>;
const TEXT = "the zebra rota is on page seven", FILE_TEXT = "the zebra note of this machine";
const SESSION = "11111111-1111-4111-8111-111111111111", LOCAL = "22222222-2222-4222-8222-222222222222";
const REASON = "not available in team mode: the stored sessions do not say whose they are";
const PG = { CLAUDE_MEMORY_PG_USER: "u", CLAUDE_MEMORY_PG_DB: "d", CLAUDE_MEMORY_PG_PASSWORD: "p", CLAUDE_MEMORY_PG_HOST: "127.0.0.1", CLAUDE_MEMORY_PG_PORT: "1" };
let store: Store, server: Server | undefined, statements: string[];
beforeEach(() => { cleanEnvironment(); store = createStore(); store.install(); statements = []; });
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
    if (!/session_(transcripts|concepts)/.test(sql)) return { rows: [], rowCount: 0 };
    statements.push(sql);
    return { rows: [{ session_id: SESSION, project: "/work", started_at: at, created_at: at, content: `[USER]\n${TEXT}`, scr: { decided: TEXT }, score: 1, turns: 1 }], rowCount: 1 };
  };
  const cold = await import("../src/postgres-cold.js");
  cold.setPoolForTests({ connect: async () => ({ query, release: () => {} }), query, on: () => {}, end: async () => {} } as never);
  return server;
}
const search = { query: "zebra", include_all_projects: true }, list = { include_all_projects: true };

describe("past sessions in Postgres", () => {
  it.each<[string, Record<string, string>]>([["a person", { BPM_PERSON: "bob" }], ["the person who owns the older records", { BPM_PERSON: "bob", BPM_UNOWNED_OWNER: "bob" }]])
  ("team mode, %s: refused with the reason, and never asked", async (_who, env) => {
    const s = await start(env);
    const found = await s.call("sessions_search", search), listed = await s.call("sessions_list", list);
    const read = await s.call("sessions_read", { session_id: SESSION }), readRow = await s.call("sessions_read", { session_id: SESSION, source: "transcript" });
    for (const a of [found, listed, read, readRow]) { expect(a.text).not.toContain("page seven"); expect(a.text).not.toContain(SESSION); }
    expect(statements).toEqual([]);
    for (const a of [found, listed]) for (const source of ["summary", "transcript"]) {
      expect(a.json.sources[source]).toEqual({ status: "unavailable", reason: REASON });
    }
    expect(readRow.json).toMatchObject({ found: false, reason: `transcript: ${REASON}` });
    // The files on this server's disk are the person's own.
    expect(found.json.hits.map((h: Json) => [h.source, h.session_id])).toEqual([["jsonl", LOCAL]]);
    expect(listed.json.sessions.map((x: Json) => x.session_id)).toEqual([LOCAL]);
  });

  it("control: one person's server reads them as before", async () => {
    const s = await start({});
    expect((await s.call("sessions_search", search)).json.hits.map((h: Json) => h.source).sort()).toEqual(["jsonl", "summary", "transcript"]);
    expect((await s.call("sessions_list", list)).text).toContain(SESSION);
    expect((await s.call("sessions_read", { session_id: SESSION, source: "transcript" })).text).toContain("page seven");
  });
});
