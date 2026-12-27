// What a person changes in the cold tier of somebody else, and what the one list of retired texts of a server does in the
// sessions of two people with a key each, also while a store does not answer.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAIN, owned, personBridge } from "./helpers/person-bridge.js";
import { PG_SETTINGS, fakePostgres, type FakePostgres } from "./helpers/fake-postgres.js";
import { PROJECT, put, uuid } from "./helpers/two-people.js";

type Json = Record<string, any>;
const b = personBridge({
  alice: { grants: ["*"], person: "alice", sign_in: true, projects: [PROJECT] },
  bob: { grants: ["*"], person: "bob", sign_in: true, projects: [PROJECT] },
});
const A = uuid(1), B = uuid(2);
let pg: FakePostgres;
beforeEach(() => {
  pg = fakePostgres();
  vi.doMock("pg", () => pg.module);
  Object.assign(process.env, PG_SETTINGS);
});
afterEach(() => { vi.doUnmock("pg"); });
const cold = (id: string, payload: Json): void => { pg.rows.set(id, { content: payload.content, payload }); };

describe("the undo of a supersession and a row in the cold tier with the same id", () => {
  beforeEach(() => b.start(false, { BPM_PERSON: "bob" }));
  const declared = { owner_assurance: "self-declared" };
  const marks = { status: "superseded", superseded_by: B, superseded_at: "2026-02-02T00:00:00.000Z" };
  const undo = async (row: Json): Promise<Json> => {
    put(b.store, MAIN, A, owned("bob", "private", { ...marks, ...declared }));
    put(b.store, MAIN, B, owned("bob", "private", { supersedes: [A], content: "the new one", ...declared }));
    cold(A, row);
    const answer = await b.server.call("memory_supersede", { operation: "undo", id: A });
    expect(answer.isError, answer.text).toBe(false);
    expect(b.store.col(MAIN).get(A), answer.text).not.toHaveProperty("status");
    return pg.rows.get(A)!.payload;
  };

  it.each<[string, Json]>([
    ["a teammate's private row", owned("alice", "private", marks)], ["a row that nobody owns", { content: "old", project: PROJECT, ...marks }],
    ["the row of a person of the same name who signed in", owned("bob", "private", marks)],
  ])("%s stays as it is", async (_what, row) => {
    expect(await undo(structuredClone(row))).toEqual(row);
  });

  it.each<[string, Json]>([["their own row", owned("bob", "private", { ...marks, ...declared })], ["a teammate's shared row", owned("alice", "project", marks)]])("control: %s is restored", async (_what, row) => {
    const now = await undo(structuredClone(row));
    for (const k of Object.keys(marks)) expect(now, k).not.toHaveProperty(k);
    expect(now).toHaveProperty("restored_at");
  });
});

describe("a delete by the id a memory had before it was moved to the cold tier", () => {
  const TEXT = "the zebra keys are under the third flower pot";
  const NAMES: Array<[string, Json]> = [["original_id", { original_id: A }], ["original_ids", { original_ids: [A] }], ["source_lineage", { source_lineage: [{ id: uuid(3), original_ids: [A] }] }]];
  const declared = { owner_assurance: "self-declared" };
  const forget = (): Promise<{ isError: boolean; text: string; json: any }> => b.server.call("memory_forget", { mode: "delete", confirm: true, memory_ids: [A] });

  describe("in a team", () => {
    beforeEach(() => b.start(false, { BPM_PERSON: "alice" }));
    it.each(NAMES.slice(0, 2))("finds the person's own row by its %s", async (_field, names) => {
      cold(B, owned("alice", "private", { content: TEXT, ...names, ...declared }));
      const { text, json } = await forget();
      expect(pg.rows.has(B), text).toBe(false);
      expect(json.success, text).toBe(true);
    });
    it.each(NAMES)("does not say that a teammate has a private row that names it in %s", async (_field, names) => {
      const before = await forget();
      expect(before.json.failed ?? before.text, before.text).toEqual([A]);
      cold(B, owned("bob", "private", { content: TEXT, ...names }));
      expect((await forget()).text).toBe(before.text);
      expect(pg.rows.get(B)!.content).toBe(TEXT);
    });
    it("a row that names another memory is not one of it", async () => {
      cold(B, owned("alice", "private", { content: TEXT, original_id: uuid(4), ...declared }));
      expect((await forget()).json.failed).toEqual([A]);
      expect(pg.rows.has(B)).toBe(true);
    });
  });

  it("one person: finds the row as before", async () => {
    await b.start(false);
    cold(B, { content: TEXT, project: PROJECT, original_id: A });
    const answer = await forget();
    expect(pg.rows.has(B), answer.text).toBe(false);
  });
});

describe("promoting a copy of a teammate's private memory", () => {
  const SECRET = "the zebra keys are under the third flower pot";
  beforeEach(() => b.start(false, { BPM_PERSON: "bob" }));

  it.each<[string, Json]>([["retired", { status: "retired", retired_by_rollback: "x" }], ["superseded", { status: "superseded", superseded_by: uuid(3) }]])("says that it is %s, and neither its text nor its ids", async (word, marks) => {
    put(b.store, MAIN, A, owned("alice", "private", { content: SECRET, ...marks }));
    put(b.store, "working_memory", B, owned("bob", "private", { content: "bob's own words", source_memory_id: A, owner_assurance: "self-declared" }));
    const answer = await b.server.call("memory_promote", { memory_id: B, from_tier: "working", to_tier: "long_term", type: "fact" });
    expect(answer.isError, answer.text).toBe(true);
    expect(answer.text).toContain(`is ${word}`);
    for (const hidden of [SECRET, A, uuid(3), "alice"]) expect(answer.text).not.toContain(hidden);
  });
});

// The server keeps one list of retired texts for everybody and uses the last one it read when a store does not answer.
describe("the list of retired texts, for two people", () => {
  beforeEach(() => b.start(true));
  const SESSION = "11111111-1111-4111-8111-111111111111", AT = "2026-02-02T00:00:00.000Z";
  const ALICES = "the zebra rota is on page seven of the green binder in the hallway", BOBS = "the zebra keys are under the third flower pot next to the garden door";
  const SHARED = "the zebra budget for next year is twelve thousand and must be approved", NOBODYS = "the zebra feeding plan was moved to the second drawer of the old desk";
  const ALL = [ALICES, BOBS, SHARED, NOBODYS], HIDDEN = "[RETIRED MEMORY]";
  const retired = { status: "retired", retired_by_rollback: "x" };
  const texts: Array<[string, Json]> = [
    [uuid(11), owned("alice", "private", { ...retired, content: ALICES })], [uuid(12), owned("bob", "private", { ...retired, content: BOBS })],
    [uuid(13), owned("alice", "project", { ...retired, content: SHARED })], [uuid(14), { content: NOBODYS, project: PROJECT, ...retired }],
  ];
  /** What each person's own session, which has all the texts, shows of them. The stored rows are the person's own. */
  const shown = async (as: string): Promise<{ text: string; texts: string[] }> => {
    pg.other = (sql) => (sql.includes("information_schema.columns") ? ["session_id", "project", "content", "content_tsv", "lifecycle_state", "recorded_at", "created_at"].map((column_name) => ({ column_name }))
      : sql.includes("FROM memory.session_transcripts") ? [{ session_id: SESSION, project: PROJECT, started_at: AT, created_at: AT, score: 1, owner: as, owner_assurance: "verified", content: ALL.map((t) => `[USER]\n${t}\n`).join("\n") }] : []);
    const answer = await b.ask(as, "/person/read", { read: "session", id: SESSION });
    expect(answer.status, answer.text).toBe(200);
    expect(answer.json.found, answer.text).toBe(true);
    return { text: answer.text, texts: ALL.filter((t) => answer.text.includes(t)) };
  };
  const rowsHang = (sql: string): boolean => sql.includes("memory.memories_cold");

  describe.each<[string, () => void, () => void, (id: string, p: Json) => void]>([
    ["Postgres", () => { pg.hang = rowsHang; }, () => { pg.hang = null; }, cold],
    ["Qdrant", () => { b.store.failScroll = (c) => c === MAIN; }, () => { b.store.failScroll = null; }, (id, p) => put(b.store, MAIN, id, p)],
  ])("retired in %s", (_where, stop, go, keep) => {
    afterEach(() => { go(); });

    it.each(["alice", "bob"])("each person's session is without the texts they see, and keeps the others, whoever asks first: %s", async (first) => {
      for (const [id, p] of texts) keep(id, p);
      const people = first === "alice" ? ["alice", "bob"] : ["bob", "alice"], left: Json = { alice: [BOBS, NOBODYS], bob: [ALICES, NOBODYS] };
      for (const as of people) expect((await shown(as)).texts, `${as}, all stores answer`).toEqual(left[as]);
      stop();
      for (const as of people) {
        const now = await shown(as);
        expect(now.text, as).toContain("last list");
        expect(now.text, as).toContain(HIDDEN);
        expect(now.texts, `${as}, from the last list`).toEqual(left[as]);
      }
    });

    it("a teammate's private text changes nothing in the answer from the last list", async () => {
      const answers: string[] = [];
      for (const id of [uuid(21), uuid(11)]) {
        keep(id, owned("alice", "private", { ...retired, content: id === uuid(11) ? ALICES : "a text that is in no session of anybody at all, whoever may ask" }));
        await shown("bob"); stop();
        answers.push((await shown("bob")).text); go();
      }
      expect(answers[1]).toBe(answers[0]);
    });
  });
});
