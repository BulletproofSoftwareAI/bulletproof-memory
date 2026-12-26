// A share can be cut short, so that a part of the memory stays private, and a teammate can then delete what they see.
// A repeated share does not bring back what was deleted; for a memory made after the delete it works as before.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { noteEntry, noteId } from "../src/deletion-note.js";
import { PG_SETTINGS, fakePostgres, type FakePostgres } from "./helpers/fake-postgres.js";
import { PROJECT, cleanEnvironment, createStore, put, restoreEnvironment, serve, uuid, type Answer, type Server, type Store } from "./helpers/two-people.js";

type Json = Record<string, any>;
const MAIN = "claude_memories", HOT = "memories_hot", AUDIT = "audit_log", COLD = "postgres_cold";
const ID = uuid(1), COPY = uuid(2), TEXT = "the pager code is zebrafish-nine";
let store: Store, pg: FakePostgres, alice: Server, bob: Server;
beforeEach(async () => {
  cleanEnvironment();
  pg = fakePostgres();
  vi.doMock("pg", () => pg.module);
  Object.assign(process.env, PG_SETTINGS);
  store = createStore();
  store.install();
  alice = await serve({ BPM_PERSON: "alice" });
  bob = await serve({ BPM_PERSON: "bob" });
});
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const s of [alice, bob]) await s.close();
  store.restore();
  vi.doUnmock("pg");
  for (const k of Object.keys(PG_SETTINGS)) delete process.env[k];
  restoreEnvironment();
});
const mem = (visibility: string, more: Json = {}): Json =>
  ({ content: TEXT, type: "context", project: PROJECT, created_at: "2026-01-02T03:04:05.000Z", owner: "alice", owner_assurance: "self-declared", visibility, ...more });
const share = (visibility = "project"): Promise<Answer> => alice.call("memory_share", { memory_id: ID, visibility });
const row = (id: string): Json => pg.rows.get(id)!.payload;
const deleted = (id: string, at: string): void => { store.col(AUDIT).set(noteId(id), noteEntry(id, [id], at, at)); };

describe("a repeated share", () => {
  it("does not bring back a memory that a teammate deleted after a share that was cut short", async () => {
    put(store, MAIN, ID, mem("private"));
    pg.rows.set(ID, { content: TEXT, payload: mem("private") });
    pg.before = (sql) => { if (/^\s*UPDATE/.test(sql)) throw new Error("connection refused"); };
    expect((await share()).json).toMatchObject({ success: false, changed: [{ collection: MAIN, id: ID }], incomplete: [{ collection: COLD, id: ID }] });
    pg.before = null;
    const gone = await bob.call("memory_forget", { mode: "delete", memory_ids: [ID], confirm: true });
    expect(gone.json, gone.text).toMatchObject({ success: true });
    expect(store.col(MAIN).has(ID)).toBe(false);
    expect(row(ID).visibility).toBe("private");

    const again = await share();
    expect(again.isError, again.text).toBe(true);
    expect(again.json.error).toMatch(/deleted/);
    expect(row(ID).visibility).toBe("private");
    // For everybody else it is still an id that does not exist.
    const his = await bob.call("memory_share", { memory_id: ID, visibility: "project" });
    expect(his.json.error).toBe(`no memory with id ${ID}`);
  });

  it("leaves a deleted copy private and shares the rest", async () => {
    put(store, MAIN, ID, mem("private"));
    pg.rows.set(COPY, { content: TEXT, payload: mem("private", { original_id: ID }) });
    deleted(COPY, "2026-02-01T00:00:00.000Z");
    expect((await share()).json).toMatchObject({ success: true, changed: [{ collection: MAIN, id: ID }], stays_private: [{ collection: COLD, id: COPY }] });
    expect(row(COPY).visibility).toBe("private");
  });

  it("takes back what it shared when the delete began meanwhile", async () => {
    put(store, HOT, ID, mem("private"));
    pg.rows.set(ID, { content: TEXT, payload: mem("private") });
    pg.before = (sql) => { if (/^\s*UPDATE/.test(sql)) deleted(ID, "2026-02-01T00:00:00.000Z"); };
    const a = await share();
    expect(row(ID).visibility).toBe("private");
    expect((store.col(HOT).get(ID) as Json).visibility).toBe("private");
    expect(a.json, a.text).toMatchObject({ success: false });
  });

  it("without a key it says that a delete it cannot compare began meanwhile, not that this memory was deleted", async () => {
    vi.stubEnv("BPM_AUDIT_KEY", "");
    put(store, HOT, ID, mem("private"));
    pg.rows.set(ID, { content: TEXT, payload: mem("private") });
    const entry = { action: "forget", timestamp: "2026-02-01T00:00:00.000Z", details: { memory_id: ID, content_sha256: `hmac-sha256:${"0".repeat(64)}` } };
    pg.before = (sql) => { if (/^\s*UPDATE/.test(sql)) store.col(AUDIT).set(uuid(50), entry); };
    const a = await share();
    expect(row(ID).visibility).toBe("private");
    expect(a.json, a.text).toMatchObject({ success: false });
    expect(a.text).toMatch(/cannot be checked.*BPM_AUDIT_KEY.*store the text as a new memory/s);
    expect(a.text).not.toMatch(/it was deleted at the same time|This memory was deleted/);
  });

  it("control: a memory made after the delete of its id is shared", async () => {
    put(store, MAIN, ID, mem("private"));
    pg.rows.set(ID, { content: TEXT, payload: mem("private") });
    deleted(ID, "2026-01-01T00:00:00.000Z");
    expect((await share()).json).toMatchObject({ success: true });
    expect([row(ID).visibility, (store.col(MAIN).get(ID) as Json).visibility]).toEqual(["project", "project"]);
  });

  it("control: a teammate's delete of their own memory with the same id does not stop it", async () => {
    vi.stubEnv("BPM_AUDIT_KEY", "k".repeat(32)); // without it nobody can tell whose text the delete was about, and the memory stays private
    pg.rows.set(ID, { content: TEXT, payload: mem("private") });
    put(store, MAIN, ID, { ...mem("private"), owner: "bob", content: "words of bob" });
    const gone = await bob.call("memory_forget", { mode: "delete", memory_ids: [ID], confirm: true });
    expect(gone.json, gone.text).toMatchObject({ success: true });
    expect(store.col(MAIN).has(ID)).toBe(false);
    expect((await share()).json).toMatchObject({ success: true, changed: [{ collection: COLD, id: ID }] });
  });

  it("control: what is left of a deleted memory can be taken back", async () => {
    pg.rows.set(ID, { content: TEXT, payload: mem("project") });
    deleted(ID, "2026-02-01T00:00:00.000Z");
    expect((await share("private")).json).toMatchObject({ success: true });
    expect(row(ID).visibility).toBe("private");
  });
});
