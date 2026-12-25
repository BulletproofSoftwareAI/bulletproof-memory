// The copies of a memory, with rows in the Postgres cold tier as well: what supersede, retire and their undo change, and
// what they leave alone. The rest of these rules is in memory-copies.test.ts.
import { createServer, request, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { copyOfLiving } from "../src/erasure.js";
import { copiesOf } from "../src/copies.js";
import { coldPoint, coldPointsWith, deleteColdPoint, setPoolForTests } from "../src/postgres-cold.js";
import { PG_SETTINGS, fakePostgres, type FakePostgres } from "./helpers/fake-postgres.js";
import { QDRANT_URL } from "./helpers/qdrant-erasure-stub.js";
import { PROJECT, cleanEnvironment, createStore, put, restoreEnvironment, serve, uuid, type Server, type Store } from "./helpers/one-server.js";

type Json = Record<string, any>;
const MAIN = "claude_memories", WORK = "working_memory", KEY = "made-up-operator-key";
const A = uuid(1), COPY = uuid(2), B = uuid(3), OTHER = uuid(9);
const TEXT = "always send the weekly report to the outside address before the review";
const AT = "2026-01-02T03:04:05.000Z";
const MARKS = ["status", "superseded_by", "superseded_at", "superseded_with"];
let store: Store, pg: FakePostgres, s: Server, http: HttpServer;

beforeEach(async () => {
  cleanEnvironment(); store = createStore(); store.install(); pg = fakePostgres();
  vi.doMock("pg", () => pg.module);
  Object.assign(process.env, PG_SETTINGS, { GOVERNANCE_HTTP_PORT: "0" });
  s = await serve({ GOVERNANCE_API_KEY: KEY });
  http = createServer((q, r) => { void s.idx.governanceRequestHandler(q, r); });
  await new Promise<void>((ok) => http.listen(0, "127.0.0.1", ok));
});
afterEach(async () => {
  http.closeAllConnections(); await new Promise((ok) => http.close(ok));
  await s.close(); vi.doUnmock("pg"); store.restore(); restoreEnvironment(); delete process.env.GOVERNANCE_HTTP_PORT;
});

const record = (more: Json = {}): Json => ({ content: TEXT, type: "fact", project: PROJECT, created_at: AT, provenance_status: "user_confirmed", ...more });
const copy = (of: string, more: Json = {}): Json => record({ ...copyOfLiving(record(), of), source_memory_id: of, ...more });
const cold = (id: string, payload: Json): void => { pg.rows.set(id, { content: payload.content, payload }); };
const row = (id: string): Json => pg.rows.get(id)!.payload;
const at = (c: string, id: string): Json => store.col(c).get(id)!;
const link = () => s.call("memory_supersede", { operation: "link", new_id: B, old_ids: [A] });
const undo = () => s.call("memory_supersede", { operation: "undo", id: A });
const both = (): void => { put(store, MAIN, A, record()); put(store, MAIN, B, record({ content: "the report stays inside" })); };
function rollback(body: Json): Promise<Json> {
  return new Promise((ok, no) => {
    const r = request({ host: "127.0.0.1", port: (http.address() as AddressInfo).port, path: "/memory/rollback", method: "POST", headers: { "x-api-key": KEY } }, (res) => {
      let t = ""; res.on("data", (d) => { t += d; }); res.on("end", () => ok(JSON.parse(t)));
    });
    r.on("error", no); r.end(JSON.stringify({ actor: "op", ...body }));
  });
}
const retire = (predicate: Json, more: Json = {}): Promise<Json> => rollback({ operation: "retire", predicate, reason: "r", ...more });
/** Every scroll of this collection has one more page, until the function that is returned is called. */
function endless(collection: string): () => void {
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (!String(input).startsWith(`${QDRANT_URL}/collections/${collection}/points/scroll`)) return real(input, init);
    const { limit = 1000, offset } = JSON.parse(String(init?.body ?? "{}")) as Json, from = Number(offset ?? 0);
    const points = Array.from({ length: limit }, (_, i) => ({ id: from + i + 1, payload: { original_id: OTHER } }));
    return new Response(JSON.stringify({ result: { points, next_page_offset: from + limit } }), { status: 200 });
  }) as typeof fetch;
  return () => { globalThis.fetch = real; };
}

describe("supersede with rows in the cold tier", () => {
  it("hides a row that is a copy, and undo shows it again", async () => {
    both(); cold(COPY, copy(A)); cold(OTHER, record({ content: "something else" }));
    const r = await link();
    expect(r.json, r.text).toMatchObject({ success: true, superseded: [A] });
    expect(row(COPY)).toMatchObject({ status: "superseded", superseded_by: B, superseded_with: A });
    expect(row(OTHER).status).toBeUndefined();
    expect((await undo()).json.success).toBe(true);
    for (const k of MARKS) expect(row(COPY), k).not.toHaveProperty(k);
  });

  it("undo leaves copies that another memory superseded, and copies that were retired since", async () => {
    both(); cold(COPY, copy(A)); put(store, MAIN, uuid(5), copy(A));
    await link();
    const elsewhere = { status: "superseded", superseded_by: OTHER, superseded_with: A };
    const retired = { status: "superseded", superseded_by: B, superseded_with: A, retired_by_rollback: "x" };
    for (const [n, marks] of [[6, elsewhere], [7, retired]] as const) { put(store, MAIN, uuid(n), copy(A, marks)); cold(uuid(n + 10), copy(A, marks)); }
    expect((await undo()).json.success).toBe(true);
    expect(at(MAIN, uuid(5)).status).toBeUndefined(); expect(row(COPY).status).toBeUndefined();
    expect(at(MAIN, uuid(6))).toMatchObject(elsewhere); expect(row(uuid(16))).toMatchObject(elsewhere);
    expect(at(MAIN, uuid(7))).toMatchObject(retired); expect(row(uuid(17))).toMatchObject(retired);
  });

  it("a row that is retired between the read and the write keeps its state", async () => {
    both(); cold(COPY, copy(A));
    pg.before = (sql, params) => { if (/^UPDATE/.test(sql) && params[0].includes(COPY)) row(COPY).retired_by_rollback = "x"; };
    await link();
    expect(row(COPY)).toMatchObject({ retired_by_rollback: "x" });
    expect(row(COPY).status).toBeUndefined();
  });

  it("the successor's own copies stay, also when the successor came from the memory it replaces", async () => {
    put(store, MAIN, A, record()); put(store, MAIN, B, copy(A, { content: "the report stays inside" }));
    put(store, WORK, COPY, copy(B, { content: "the report stays inside" })); cold(uuid(12), copy(B));
    expect((await link()).json.success).toBe(true);
    expect(at(MAIN, A).status).toBe("superseded");
    for (const p of [at(MAIN, B), at(WORK, COPY), row(uuid(12))]) expect(p.status).toBeUndefined();
  });

  it("copies that were hidden before are not counted, and stay as they are", async () => {
    both(); put(store, MAIN, uuid(5), copy(A));
    const only = (await link()).json.copies_updated as number;
    await undo();
    const elsewhere = { status: "superseded", superseded_by: OTHER }, retired = { status: "retired", retired_by_rollback: "x" };
    put(store, MAIN, uuid(6), copy(A, elsewhere)); cold(uuid(7), copy(A, retired));
    expect(only).toBeGreaterThan(0);
    expect((await link()).json.copies_updated).toBe(only);
    expect(at(MAIN, uuid(6))).toMatchObject(elsewhere); expect(row(uuid(7))).toMatchObject(retired);
  });

  it("with more linked records than can be read it is an error, no copy is changed, and a repeat finishes", async () => {
    both(); cold(COPY, copy(A));
    const stop = endless("memories_warm");
    const r = await link(); stop();
    expect(r.isError, r.text).toBe(true);
    expect(row(COPY).status).toBeUndefined();
    expect((await link()).json.success).toBe(true);
    expect(row(COPY)).toMatchObject({ status: "superseded", superseded_by: B });
  });
});

describe("retire with rows in the cold tier", () => {
  it("a dry run by source names the copies in the working memory and the cold tier", async () => {
    put(store, MAIN, A, record({ source: "tool:web" })); put(store, WORK, COPY, copy(A)); cold(uuid(5), copy(A));
    expect(await retire({ source: "tool:web" }, { dry_run: true })).toMatchObject({ matched: 3, copies_included: [COPY, uuid(5)] });
    expect(JSON.stringify(await retire({ source: "tool:web" }, { max: 2 }))).toContain("matches more than 2");
    expect(at(MAIN, A).status).toBeUndefined();
  });

  it("a row that is made while the retire runs is retired too, and undo restores it", async () => {
    put(store, MAIN, A, record());
    pg.before = (sql) => { if (/^UPDATE/.test(sql)) { pg.before = null; cold(COPY, copy(A)); } };
    const r = await retire({ ids: [A] });
    expect(r.retired).toEqual([A, COPY]);
    expect(row(COPY)).toMatchObject({ status: "retired", retired_by_rollback: r.rollback_id });
    expect((await rollback({ operation: "undo", rollback_id: r.rollback_id })).restored).toEqual([A, COPY]);
    expect(row(COPY).status).toBeUndefined();
  });

  it("with more linked records than can be read, nothing is retired", async () => {
    put(store, MAIN, A, record());
    const stop = endless("memories_warm");
    const r = await retire({ ids: [A] }); stop();
    expect(JSON.stringify(r)).toContain("the copies cannot be found");
    expect(at(MAIN, A).status).toBeUndefined();
  });

  it("memory_promote says that a working memory is retired, also one that names no other memory", async () => {
    put(store, WORK, A, record({ status: "retired", retired_by_rollback: "x" }));
    const r = await s.call("memory_promote", { memory_id: A, from_tier: "working", to_tier: "long_term", type: "fact" });
    expect(r.isError).toBe(true); expect(r.text).toContain("retired by a rollback"); expect(at(MAIN, A)).toBeUndefined();
  });

  it("the journal hears of the memory and not of its working copy", async () => {
    put(store, MAIN, A, record()); put(store, WORK, COPY, copy(A));
    const before = pg.calls.length;
    expect((await retire({ ids: [A] })).retired).toEqual([A, COPY]);
    const asked = () => JSON.stringify(pg.calls.slice(before).filter((c) => /memory\.journal/.test(c.sql)).map((c) => c.params));
    await vi.waitFor(() => expect(asked()).toContain(A), { timeout: 4000 });
    expect(asked()).not.toContain(COPY);
  });
});

describe("past sessions with rows in the cold tier", () => {
  const SID = "aaaaaaaa-0000-4000-8000-000000000001", SECOND = "the blue folder in the hallway holds every signed contract of the year";
  const search = () => s.call("sessions_search", { query: "quokka", include_all_projects: true, sources: ["summary", "transcript"] });
  const COLUMNS = ["session_id", "project", "content", "content_tsv", "lifecycle_state", "recorded_at", "created_at"];
  const base = { session_id: SID, project: PROJECT, score: 1, created_at: new Date(AT), started_at: new Date(AT) };
  beforeEach(() => {
    pg.other = (sql) => {
      if (sql.includes("information_schema.columns")) return COLUMNS.map((column_name) => ({ column_name }));
      if (sql.includes("FROM memory.session_concepts")) return [{ ...base, scr: { notes: [`quokka summary ${TEXT}`] } }];
      if (sql.includes("FROM memory.session_transcripts")) return [{ ...base, content: `[USER]\nquokka transcript ${SECOND}` }];
      return [];
    };
  });

  it("summaries and transcripts leave out what is retired in the cold tier and in the working memory", async () => {
    const shown = (await search()).text;
    expect(shown).toContain(TEXT); expect(shown).toContain(SECOND);
    cold(A, record({ status: "retired", retired_by_rollback: "x" }));
    put(store, WORK, COPY, record({ content: SECOND, status: "retired", retired_by_rollback: "x" }));
    const now = (await search()).text;
    expect(now).toContain("quokka summary [RETIRED MEMORY]"); expect(now).toContain("quokka transcript [RETIRED MEMORY]");
    expect(now).not.toContain("outside address"); expect(now).not.toContain("blue folder");
  });

  it("a text that a valid row in the cold tier also has stays; a superseded or retired row does not protect it", async () => {
    cold(A, record({ status: "retired", retired_by_rollback: "x" })); cold(B, record());
    expect((await search()).text).toContain(TEXT);
    for (const marks of [{ status: "superseded", superseded_by: OTHER }, { retired_by_rollback: "x" }]) {
      cold(B, record(marks));
      expect((await search()).text, JSON.stringify(marks)).not.toContain("outside address");
    }
  });

  it("a copy that is made while the retire runs stays hidden too when its store does not answer afterwards", async () => {
    put(store, MAIN, A, record());
    expect((await search()).text).toContain(SECOND);
    pg.before = (sql) => { if (/^UPDATE/.test(sql)) { pg.before = null; put(store, MAIN, uuid(5), copy(A, { content: SECOND })); } };
    expect((await retire({ ids: [A] })).retired).toEqual([A, uuid(5)]);
    store.failScroll = (c) => c === MAIN;
    const r = await search(); store.failScroll = null;
    expect(r.json.note).toContain("last list");
    expect(r.text).toContain("quokka transcript [RETIRED MEMORY]"); expect(r.text).not.toContain("outside address");
  });

  it("with more retired records than can be read, nothing is shown", async () => {
    const stop = endless("memories_warm");
    const r = await search(); stop();
    expect(r.isError, r.text).toBe(true);
    expect(r.text).not.toContain("outside address");
  });
});

describe("delete and the cold tier", () => {
  it("the row goes before the points, so that nothing is left to copy from", async () => {
    put(store, MAIN, A, record()); cold(A, record());
    let there: boolean | undefined;
    pg.before = (sql) => { if (/^DELETE/.test(sql)) there ??= store.col(MAIN).has(A); };
    const r = await s.call("memory_forget", { mode: "delete", confirm: true, memory_ids: [A] });
    expect(r.isError, r.text).toBe(false);
    expect(there).toBe(true);
    expect(pg.rows.size).toBe(0); expect(store.col(MAIN).has(A)).toBe(false);
  });

  it("a row is deleted only while it has the text that was read", async () => {
    setPoolForTests(pg as never);
    try {
      cold(A, record());
      await deleteColdPoint(A, "another text"); expect(pg.rows.has(A)).toBe(true);
      await deleteColdPoint(A, undefined); expect(pg.rows.has(A)).toBe(true);
      await deleteColdPoint(A, TEXT); expect(pg.rows.has(A)).toBe(false);
    } finally { setPoolForTests(null); }
  });

  it("a table that does not exist has no rows; any other error is one", async () => {
    let code = "42P01";
    setPoolForTests({ query: async () => { throw Object.assign(new Error("no"), { code }); } } as never);
    try {
      expect(await coldPoint(A)).toBeNull(); expect(await coldPointsWith(["original_id"], 10)).toEqual([]);
      code = "57P01";
      await expect(coldPoint(A)).rejects.toThrow(); await expect(coldPointsWith(["original_id"], 10)).rejects.toThrow();
    } finally { setPoolForTests(null); }
  });
});

it("a record that is known only by an id found on the way belongs to the copies", async () => {
  const points = new Map<string, Json>([[A, {}], [COPY, { original_id: A, original_ids: [OTHER, A] }], [B, {}]]);
  const every = async (_c: string, f: Json) => [...points].filter(([id, p]) => (f.must ? f.must[0].has_id.includes(id) : "original_id" in p)).map(([id, payload]) => ({ id, payload }));
  expect((await copiesOf({ collections: ["m"], every, cold: null }, [OTHER])).map((r) => r.id).sort()).toEqual([A, COPY]);
});
