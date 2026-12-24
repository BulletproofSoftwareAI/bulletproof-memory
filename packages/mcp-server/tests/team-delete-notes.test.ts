// A delete says first which id it deletes, and every move and the upkeep go by that note. In team
// mode a caller leaves one only on what is theirs to delete: never on a memory that is hidden from
// them, whichever tool or link it is named through.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PROJECT, cleanEnvironment, createStore, put, restoreEnvironment, serve, uuid, type Answer, type Server, type Store } from "./helpers/two-people.js";
import { noteId } from "../src/deletion-note.js";

type Json = Record<string, any>;
const MAIN = "claude_memories", SHORT = "short_term_memory", HELD = "memory_quarantine", LINKS = "memory_links";
const HERS = uuid(1), HIS = uuid(2), NONE = uuid(9);
let store: Store, alice: Server, bob: Server;
beforeEach(async () => {
  cleanEnvironment();
  store = createStore();
  store.install();
  alice = await serve({ BPM_PERSON: "alice" });
  bob = await serve({ BPM_PERSON: "bob" });
});
afterEach(async () => { await alice.close(); await bob.close(); store.restore(); restoreEnvironment(); });

const mem = (owner: string, visibility: string, more: Json = {}): Json =>
  ({ content: `text of ${owner}, ${visibility}`, type: "context", project: PROJECT, created_at: "2026-01-02T03:04:05.000Z", owner, owner_assurance: "self-declared", visibility, ...more });
const noted = (id: string): boolean => store.col("audit_log").has(noteId(id));
const cascade = (s: Server, id: string): Promise<Answer> => s.call("data_sovereignty", { operation: "cascading_delete", memory_id: id, jurisdiction: "eu" });
const forget = (s: Server, id: string): Promise<Answer> => s.call("memory_forget", { mode: "delete", confirm: true, memory_ids: [id] });
const promote = (s: Server): Promise<Answer> => s.call("memory_promote", { memory_id: HERS, from_tier: "short_term", to_tier: "long_term", type: "context" });

describe("a delete of a memory that is hidden from the caller", () => {
  it("cascading_delete answers as for no memory, and leaves no note", async () => {
    put(store, MAIN, HERS, mem("alice", "private"));
    const hidden = await cascade(bob, HERS), absent = await cascade(bob, NONE);
    expect(hidden.text.replaceAll(HERS, "<id>")).toBe(absent.text.replaceAll(NONE, "<id>"));
    expect([hidden.isError, noted(HERS), noted(NONE)]).toEqual([true, false, false]);
  });

  it("nor when it is reached as derived from the caller's own memory", async () => {
    put(store, MAIN, HERS, mem("alice", "private"));
    put(store, MAIN, HIS, mem("bob", "private"));
    put(store, LINKS, uuid(3), { source_id: HERS, target_id: HIS, edge_type: "derived_from", origin: "explicit", owner: "bob", owner_assurance: "self-declared", visibility: "private" });
    const answer = await cascade(bob, HIS);
    expect(answer.json?.flagged_descendants ?? answer.text).toEqual([HERS]); // the link was followed
    expect([noted(HIS), noted(HERS)]).toEqual([true, false]);
    expect(store.col(MAIN).has(HERS)).toBe(true);
  });

  it("its owner can still promote it", async () => {
    put(store, SHORT, HERS, mem("alice", "private"));
    await cascade(bob, HERS);
    const answer = await promote(alice);
    expect(answer.isError, answer.text).toBe(false);
  });

  it("the upkeep keeps it while it is held for review", async () => {
    put(store, HELD, HERS, mem("alice", "private", { quarantine_status: "quarantined", original_collection: MAIN }));
    await cascade(bob, HERS); await cascade(bob, HERS);
    await alice.idx._tidyHeldForTests();
    expect(store.col(HELD).has(HERS)).toBe(true);
  });

  // He has a record that names it: made while it was shared with him.
  it.each<[string, Json]>([["copy", { source_memory_id: HERS, original_id: HERS }], ["summary", { summarized_from: [HERS], is_summary: true }]])
  ("the caller's own %s of it goes, without a note on it", async (_what, link) => {
    for (const del of [forget, cascade]) {
      store.empty();
      put(store, SHORT, HERS, mem("alice", "private"));
      put(store, MAIN, HIS, mem("bob", "private", link));
      const answer = await del(bob, HERS);
      expect(noted(HERS), answer.text).toBe(false);
      expect(JSON.stringify([...store.col("audit_log").values()].filter((p) => p.action === "delete_started"))).not.toContain(HERS);
      expect(answer.text).not.toContain("alice");
      expect(store.col(SHORT).has(HERS)).toBe(true);
      expect((await promote(alice)).isError).toBe(false);
    }
  });
});

describe("a memory that is only a row in Postgres", () => {
  const row = async (s: Server, payload: Json): Promise<void> => {
    await s.close();
    const again = await serve({ BPM_PERSON: "bob" });
    bob = again;
    const query = async (sql: string): Promise<Json> => (/^\s*SELECT.*FROM memory\.memories_cold/s.test(sql) ? { rows: [{ id: HERS, qdrant_id: HERS, content: payload.content, payload }], rowCount: 1 } : { rows: [], rowCount: 0 });
    (await import("../src/postgres-cold.js")).setPoolForTests({ connect: async () => ({ query, release: () => {} }), query, on: () => {}, end: async () => {} } as never);
  };
  it("a teammate's: no note, also when the caller has a text that names it", async () => {
    await row(bob, mem("alice", "private"));
    for (const more of [{}, { summarized_from: [HERS], is_summary: true }]) {
      put(store, MAIN, HIS, mem("bob", "private", more));
      for (const del of [forget, cascade]) { await del(bob, HERS); expect(noted(HERS)).toBe(false); }
    }
  });
  it("the caller's own: a note, so that it does not come back into a warmer tier", async () => {
    await row(bob, mem("bob", "private"));
    for (const del of [forget, cascade]) { store.empty(); await del(bob, HERS); expect(noted(HERS)).toBe(true); }
  });
});

describe("control: a delete of what the caller sees leaves its note", () => {
  it.each<[string, Json]>([["own", mem("bob", "private")], ["shared", mem("alice", "project")]])("%s memory", async (_what, payload) => {
    for (const del of [forget, cascade]) {
      store.empty();
      put(store, MAIN, HIS, payload);
      put(store, SHORT, uuid(4), mem("carol", "private", { source_memory_id: HIS })); // a copy of a third person changes nothing
      expect((await del(bob, HIS)).isError).toBe(false);
      expect([store.col(MAIN).has(HIS), noted(HIS)]).toEqual([false, true]);
    }
  });
});
