// Who owns the rows of memory.episodes and memory.session_transcripts that the server writes, and
// what a signed-in person reads of their own past sessions over POST /person/read.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DASHBOARD, personBridge } from "./helpers/person-bridge.js";
import { PROJECT, put, uuid } from "./helpers/two-people.js";

type Json = Record<string, any>;
const PG = { CLAUDE_MEMORY_PG_USER: "u", CLAUDE_MEMORY_PG_DB: "d", CLAUDE_MEMORY_PG_PASSWORD: "p", CLAUDE_MEMORY_PG_HOST: "127.0.0.1", CLAUDE_MEMORY_PG_PORT: "1" };
const AT = "2026-11-20T10:00:00.000Z";
const b = personBridge({
  alice: { grants: DASHBOARD, person: "alice", sign_in: true },
  bob: { grants: DASHBOARD, person: "bob", sign_in: true },
  bot: { grants: ["*"] },
});

/** Start a server and catch what it writes into Postgres: the payload of each INSERT, by table. */
async function start(team: boolean, env: Record<string, string> = {}): Promise<Array<{ table: string; payload: Json }>> {
  const { STAGE_13_DUAL_WRITE = "true", ...settings } = env;
  vi.stubEnv("STAGE_13_DUAL_WRITE", STAGE_13_DUAL_WRITE); // read at every write, so it stays set
  await b.start(team, { ...PG, ...settings });
  const written: Array<{ table: string; payload: Json }> = [];
  const query = async (sql: string, params: unknown[] = []) => {
    const table = /INSERT INTO memory\.(\w+)/.exec(sql)?.[1];
    if (table) written.push({ table, payload: JSON.parse(String(params.at(-2))) });
    return { rows: [], rowCount: 0 };
  };
  const mirror = await import("../src/postgres-mirror.js");
  mirror.setPoolForTests({ connect: async () => ({ query, release: () => {} }) } as never);
  return written;
}
afterEach(async () => {
  (await import("../src/postgres-mirror.js")).setPoolForTests(null);
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("the episode row in Postgres", () => {
  const start_ = { operation: "start", task: "a task", project: PROJECT };

  it("belongs to the person who started it", async () => {
    const written = await start(false, { BPM_PERSON: "bob" });
    expect((await b.server.call("episode", start_)).json.success).toBe(true);
    expect(written).toHaveLength(1);
    expect(written[0]).toMatchObject({ table: "episodes", payload: { task: "a task", owner: "bob", owner_assurance: "self-declared" } });
  });

  it("keeps the owner of the stored episode when it is written again", async () => {
    const written = await start(false, { BPM_PERSON: "bob" });
    const id = (await b.server.call("episode", start_)).json.episode_id;
    expect((await b.server.call("episode", { operation: "update", episode_id: id, learnings: ["one"] })).json?.success).toBe(true);
    expect((await b.server.call("episode", { operation: "complete", episode_id: id, outcome: "completed" })).json?.success).toBe(true);
    expect(written.map((w) => w.payload.owner)).toEqual(["bob", "bob", "bob"]);
  });

  it("control: one person's row is as before", async () => {
    const written = await start(false);
    await b.server.call("episode", start_);
    expect(written).toHaveLength(1);
    expect(written[0].payload).not.toHaveProperty("owner");
  });
});

describe("the mirror functions", () => {
  beforeEach(() => { vi.spyOn(process.stderr, "write").mockReturnValue(true); });
  const said = (): string => vi.mocked(process.stderr.write).mock.calls.map((c) => String(c[0])).join("");
  const as = async (person: string | null, fn: () => Promise<void>): Promise<void> => {
    const { withViewerSource } = await import("../src/visibility.js");
    await withViewerSource(() => ({ team: true, projects: ["*"], person: person === null ? null : { id: person, assurance: "verified" as const } }), fn);
  };

  it("a copy of a teammate's episode stays theirs, and of one without an owner stays without", async () => {
    const written = await start(false, { BPM_PERSON: "bob" });
    const { mirrorEpisode } = await import("../src/postgres-mirror.js");
    await as("bob", () => mirrorEpisode("1", { task: "t" }, { owner: "alice", owner_assurance: "verified" }));
    await as("bob", () => mirrorEpisode("2", { task: "t" }, { task: "t" }));
    expect(written[0].payload).toEqual({ task: "t", owner: "alice", owner_assurance: "verified" });
    expect(written[1].payload).toEqual({ task: "t" });
    expect(said()).toMatch(/memory\.episodes was written without an owner/);
  });

  it("a transcript belongs to the caller; without a person the row has no owner and the log says so", async () => {
    const written = await start(false, { BPM_PERSON: "bob" });
    const { mirrorSessionTranscript } = await import("../src/postgres-mirror.js");
    await as("bob", () => mirrorSessionTranscript("1", { session_id: "S", created_at: AT }));
    expect(written[0]).toMatchObject({ table: "session_transcripts", payload: { owner: "bob", owner_assurance: "verified" } });
    expect(said()).not.toContain("without an owner");
    await as(null, () => mirrorSessionTranscript("2", { session_id: "S", created_at: AT }));
    expect(written[1].payload).not.toHaveProperty("owner");
    expect(said()).toMatch(/memory\.session_transcripts was written without an owner/);
  });

  it("writes and says nothing when the mirror is off", async () => {
    const written = await start(false, { BPM_PERSON: "bob", STAGE_13_DUAL_WRITE: "false" });
    const { mirrorEpisode } = await import("../src/postgres-mirror.js");
    await as(null, () => mirrorEpisode("1", { task: "t" }));
    expect(written).toEqual([]);
    expect(said()).not.toContain("without an owner");
  });
});

describe("POST /person/read, past sessions", () => {
  const row = (id: string, owner: string | null): Json => ({
    session_id: id, project: "/work", created_at: AT, started_at: AT, score: 1, turns: 1, owner, owner_assurance: owner && "verified",
    scr: { decided: `zebra ${id}` }, content: `[USER]\nzebra ${id}`,
  });
  /** A Postgres that ignores the owner clause: the server has to look at the rows itself. */
  const pool = async (fail = false): Promise<void> => {
    const query = async (sql: string, params: unknown[] = []) => {
      if (sql.includes("information_schema")) return { rows: [{ column_name: "content" }] };
      if (!/^\s*SELECT .*session_/s.test(sql)) return { rows: [] };
      if (fail) throw Object.assign(new Error("connect ECONNREFUSED 10.0.0.9"), { code: "ECONNREFUSED" });
      return { rows: [row("S-alice", "alice"), row("S-bob", "bob"), row("S-none", null)].filter((r) => !/session_id = \$1/.test(sql) || r.session_id === params[0]) };
    };
    (await import("../src/postgres-cold.js")).setPoolForTests({ connect: async () => ({ query, release: () => {} }), query, on: () => {} } as never);
  };
  const read = (as: string, body: Json) => b.ask(as, "/person/read", body);

  it("lists, searches and reads the person's own", async () => {
    await start(true); await pool();
    expect((await read("alice", { read: "sessions" })).json.sessions.map((s: Json) => s.session_id)).toEqual(["S-alice"]);
    expect(new Set((await read("alice", { read: "sessions", query: "zebra" })).json.hits.map((h: Json) => h.session_id))).toEqual(new Set(["S-alice"]));
    const one = await read("alice", { read: "session", id: "S-alice" });
    expect(one.json).toMatchObject({ found: true, source: "transcript" });
    expect(one.text).toContain("zebra");
  });

  it("answers somebody else's session, and one without an owner, like one that does not exist", async () => {
    await start(true); await pool();
    const absent = await read("alice", { read: "session", id: "S-gone" });
    for (const id of ["S-bob", "S-none"]) {
      const a = await read("alice", { read: "session", id });
      expect([a.status, a.text]).toEqual([absent.status, absent.text]);
    }
  });

  it("shows a row without an owner to the person the operator named", async () => {
    await start(true, { BPM_UNOWNED_OWNER: "bob" }); await pool();
    expect((await read("bob", { read: "sessions" })).json.sessions.map((s: Json) => s.session_id).sort()).toEqual(["S-bob", "S-none"]);
    expect((await read("alice", { read: "sessions" })).text).not.toContain("S-none");
  });

  // Bob writes a guess into his own session. Would the text of Alice's retired memory be replaced there, he could tell it is right.
  it("a retired memory changes the sessions of those who may see it, and nobody else's", async () => {
    const answers = async (as: string, visibility: string | null): Promise<string> => {
      await start(true); await pool();
      b.store.empty();
      for (const [n, id] of ["S-alice", "S-bob"].entries()) if (visibility) put(b.store, "claude_memories", uuid(n + 1), {
        content: `zebra ${id}`, type: "fact", project: PROJECT, status: "retired", owner: "alice", owner_assurance: "verified", visibility });
      const all = [await read(as, { read: "sessions" }), await read(as, { read: "sessions", query: "zebra" }), await read(as, { read: "session", id: `S-${as}` })];
      await b.server.close();
      return all.map((x) => `${x.status} ${x.text}`).join("\n").replace(/"(generated_at|as_of|checked_at)":"[^"]*"/g, "");
    };
    expect(await answers("bob", "private")).toBe(await answers("bob", null));
    for (const text of [await answers("alice", "private"), await answers("bob", "project")]) expect(text).toContain("[RETIRED MEMORY]");
  });

  it("never reads the session files on the server's disk", async () => {
    await start(true); await pool();
    const a = await read("alice", { read: "sessions" });
    expect(a.json.sources.jsonl).toMatchObject({ status: "unavailable" });
    expect(a.text).not.toContain(process.env.HOME!);
  });

  it("refuses a key without a person, the operator, and fields it does not know", async () => {
    await start(true); await pool();
    for (const as of ["operator", "bot"]) expect((await read(as, { read: "sessions" })).status).toBe(403);
    expect((await read("alice", { read: "sessions", owner: "bob" })).status).toBe(400);
  });

  it("says that Postgres did not answer, without its address", async () => {
    await start(true); await pool(true);
    const a = await read("alice", { read: "sessions" });
    expect(a.json.sources.transcript.status).toBe("unavailable");
    expect(a.text).not.toContain("10.0.0.9");
  });
});
