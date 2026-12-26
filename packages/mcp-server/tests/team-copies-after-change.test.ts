// A memory may have copies in other tiers and in Postgres. After an edit nobody reads the earlier text from one of
// them, or the answer names it.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { PG_SETTINGS, fakePostgres, type FakePostgres } from "./helpers/fake-postgres.js";
import { DASHBOARD, MAIN, owned, personBridge, type Reply } from "./helpers/person-bridge.js";
import { put, uuid } from "./helpers/two-people.js";

type Json = Record<string, any>;
const HOT = "memories_hot", WARM = "memories_warm", COLD = "postgres_cold";
const OLD = "text of alice, project", NEW = "the wording from today";
const b = personBridge({
  "alice-dashboard": { grants: DASHBOARD, person: "alice", sign_in: true },
  "bob-dashboard": { grants: DASHBOARD, person: "bob", sign_in: true },
});
let pg: FakePostgres;
const sha = (text: string): string => createHash("sha256").update(text).digest("hex");
const change = (as: string, body: Json): Promise<Reply> => b.ask(as, "/memory/change", body);
const edit = (as: string): Promise<Reply> => change(as, { action: "edit", id: uuid(1), content_sha256: sha(OLD), fields: { content: NEW } });
const at = (collection: string, n: number): Json => b.store.col(collection).get(uuid(n)) as Json;
const row = (n: number, content: string | null, payload: Json): void => { pg.rows.set(uuid(n), { content, payload }); };

beforeEach(async () => {
  pg = fakePostgres();
  vi.doMock("pg", () => pg.module);
  Object.assign(process.env, PG_SETTINGS);
  await b.start(true);
});
afterEach(() => {
  vi.doUnmock("pg");
  for (const k of Object.keys(PG_SETTINGS)) delete process.env[k];
});

describe("an edit", () => {
  it("reaches the copies with the same text, in every tier and in Postgres", async () => {
    put(b.store, MAIN, uuid(1), owned("alice", "project"));
    put(b.store, HOT, uuid(1), owned("alice", "project", { provenance_status: "user_confirmed", can_use_as_instruction: true }));
    put(b.store, WARM, uuid(2), owned("alice", "project", { original_id: uuid(1) }));
    row(1, OLD, owned("alice", "project"));
    row(3, null, owned("alice", "private", { original_id: uuid(1), content: OLD }));
    const a = await edit("alice-dashboard");
    expect(a.status, a.text).toBe(200);
    expect(at(HOT, 1)).toMatchObject({ content: NEW, content_sha256: sha(NEW), visibility: "project", owner: "alice", provenance_status: "observed", can_use_as_instruction: false, requested_provenance_status: "user_confirmed" });
    expect(at(WARM, 2)).toMatchObject({ content: NEW, original_id: uuid(1) });
    expect(pg.rows.get(uuid(1))).toMatchObject({ content: NEW, payload: { content: NEW, visibility: "project", owner: "alice", updated_by: "alice" } });
    expect(pg.rows.get(uuid(3))).toMatchObject({ content: NEW, payload: { content: NEW, visibility: "private" } });
    expect(a.json.copies_changed).toHaveLength(4);
    expect(a.json.copies_unchanged).toBeUndefined();
  });

  it("by a teammate reaches the shared copies", async () => {
    put(b.store, MAIN, uuid(1), owned("alice", "project"));
    put(b.store, HOT, uuid(1), owned("alice", "project"));
    row(1, OLD, owned("alice", "project"));
    const a = await edit("bob-dashboard");
    expect(a.status, a.text).toBe(200);
    expect(at(HOT, 1)).toMatchObject({ content: NEW, owner: "alice", updated_by: "bob" });
    expect(pg.rows.get(uuid(1))).toMatchObject({ content: NEW, payload: { owner: "alice", visibility: "project", updated_by: "bob" } });
  });

  it("names the copies it leaves: another text, or another person's", async () => {
    put(b.store, MAIN, uuid(1), owned("alice", "project"));
    put(b.store, HOT, uuid(1), owned("alice", "project", { content: "a still earlier text" }));
    put(b.store, WARM, uuid(2), owned("bob", "project", { original_id: uuid(1), content: OLD }));
    row(1, "a row with another text", owned("alice", "project"));
    const a = await edit("alice-dashboard");
    expect(a.status, a.text).toBe(200);
    expect(at(HOT, 1).content).toBe("a still earlier text");
    expect(at(WARM, 2).content).toBe(OLD);
    expect(pg.rows.get(uuid(1))!.content).toBe("a row with another text");
    expect(new Set(a.json.copies_unchanged.map((c: Json) => `${c.collection}/${c.id}`))).toEqual(new Set([`${HOT}/${uuid(1)}`, `${WARM}/${uuid(2)}`, `${COLD}/${uuid(1)}`]));
    expect(a.json.note).toMatch(/Not changed, with another text than the new one: 3 copies/);
  });

  it("by a teammate says nothing about a copy that is hidden from them, and leaves it", async () => {
    put(b.store, MAIN, uuid(1), owned("alice", "project"));
    put(b.store, HOT, uuid(1), owned("alice", "private", { content: OLD }));
    row(1, OLD, owned("alice", "private"));
    const a = await edit("bob-dashboard");
    expect(a.status, a.text).toBe(200);
    expect(at(HOT, 1).content).toBe(OLD);
    expect(pg.rows.get(uuid(1))!.content).toBe(OLD);
    expect(a.text).not.toMatch(/copies|memories_hot|postgres/);
  });

  it("is saved while Postgres does not answer, and says that a row there may have the earlier text", async () => {
    put(b.store, MAIN, uuid(1), owned("alice", "project"));
    put(b.store, HOT, uuid(1), owned("alice", "project"));
    row(1, OLD, owned("alice", "project"));
    pg.before = (sql) => { if (/memories_cold/.test(sql)) throw new Error("connection refused"); };
    const a = await edit("alice-dashboard");
    expect(a.status, a.text).toBe(200);
    expect(at(MAIN, 1).content).toBe(NEW);
    expect(at(HOT, 1).content).toBe(NEW);
    expect(a.json.note).toMatch(/Postgres could not be read: a copy there may still have the earlier text/);
  });

  it("does not undo a take-back of the row that ran meanwhile", async () => {
    put(b.store, MAIN, uuid(1), owned("alice", "project"));
    row(1, OLD, owned("alice", "project"));
    pg.before = (sql) => { if (/^\s*UPDATE/.test(sql)) pg.rows.get(uuid(1))!.payload.visibility = "private"; };
    await edit("alice-dashboard");
    expect(pg.rows.get(uuid(1))).toMatchObject({ content: NEW, payload: { visibility: "private" } });
  });

  it("without new text leaves the copies alone", async () => {
    put(b.store, MAIN, uuid(1), owned("alice", "project"));
    put(b.store, HOT, uuid(1), owned("alice", "project"));
    const before = structuredClone(at(HOT, 1));
    const a = await change("alice-dashboard", { action: "edit", id: uuid(1), content_sha256: sha(OLD), fields: { tags: ["one"] } });
    expect(a.status, a.text).toBe(200);
    expect(at(HOT, 1)).toEqual(before);
  });
});

describe("an edit gives its text only to copies that nobody else sees", () => {
  const named = (a: Reply): Set<string> => new Set((a.json.copies_unchanged ?? []).map((c: Json) => `${c.collection}/${c.id}`));
  const readBy = async (as: string, collection: string, n: number): Promise<string> => (await b.ask(as, "/person/read", { collection, read: "points", ids: [uuid(n)], with_payload: true })).text;
  /** Runs `then` right before the first conditional write to a point of this collection. */
  const beforeWriteTo = (collection: string, then: () => void): void => {
    const inner = globalThis.fetch;
    let done = false;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!done && init?.method !== "GET" && new RegExp(`/collections/${collection}/points(/payload|/batch)?(\\?|$)`).test(String(input)) && String(init?.body).includes(NEW)) { done = true; then(); }
      return inner(input, init);
    }) as typeof fetch;
  };

  it("after a take-back that did not finish: teammates read nothing new, and the answer says what to do", async () => {
    put(b.store, MAIN, uuid(1), owned("alice", "project"));
    row(1, OLD, owned("alice", "project"));
    pg.before = (sql) => { if (/^\s*UPDATE/.test(sql)) throw new Error("connection refused"); };
    expect((await change("alice-dashboard", { action: "take_back", id: uuid(1) })).status).toBe(502);
    pg.before = null;
    const a = await edit("alice-dashboard");
    expect(a.status, a.text).toBe(200);
    expect(at(MAIN, 1)).toMatchObject({ content: NEW, visibility: "private" });
    expect(pg.rows.get(uuid(1))).toMatchObject({ content: OLD, payload: { visibility: "project" } });
    expect(named(a)).toEqual(new Set([`${COLD}/${uuid(1)}`]));
    expect(a.json.copies_changed).toBeUndefined();
    expect(a.json.note).toMatch(/more can see.*1 copy.*postgres_cold.*memory_share.*private/);
    expect(a.json.note).not.toMatch(/share it again/); // it is private already
    // What the note says to do.
    expect((await change("alice-dashboard", { action: "take_back", id: uuid(1) })).status).toBe(200);
    expect(pg.rows.get(uuid(1))!.payload.visibility).toBe("private");
  });

  it("a private memory: its shared copies in Qdrant and Postgres keep their text", async () => {
    put(b.store, MAIN, uuid(1), owned("alice", "private", { content: OLD }));
    put(b.store, HOT, uuid(1), owned("alice", "project"));
    put(b.store, WARM, uuid(2), owned("alice", "private", { content: OLD, original_id: uuid(1) }));
    row(1, OLD, owned("alice", "project"));
    const a = await edit("alice-dashboard");
    expect(a.status, a.text).toBe(200);
    expect(at(HOT, 1).content).toBe(OLD);
    expect(pg.rows.get(uuid(1))!.content).toBe(OLD);
    expect(at(WARM, 2).content).toBe(NEW);
    expect(named(a)).toEqual(new Set([`${HOT}/${uuid(1)}`, `${COLD}/${uuid(1)}`]));
    expect(await readBy("bob-dashboard", HOT, 1)).not.toContain(NEW);
  });

  it("a shared memory: a copy shared with another project keeps its text", async () => {
    put(b.store, MAIN, uuid(1), owned("alice", "project"));
    put(b.store, HOT, uuid(1), owned("alice", "project", { project: "beta" }));
    row(1, OLD, owned("alice", "project", { project: "beta" }));
    const a = await edit("alice-dashboard");
    expect(a.status, a.text).toBe(200);
    expect(at(HOT, 1).content).toBe(OLD);
    expect(pg.rows.get(uuid(1))!.content).toBe(OLD);
    expect(named(a)).toEqual(new Set([`${HOT}/${uuid(1)}`, `${COLD}/${uuid(1)}`]));
    // The note's advice makes the memory private too, and says so; shared again, the memory leaves those copies private.
    expect(a.json.note).toMatch(/memory_share.*this memory private too.*share it again/);
    expect((await change("alice-dashboard", { action: "take_back", id: uuid(1) })).status).toBe(200);
    expect([at(MAIN, 1).visibility, at(HOT, 1).visibility, pg.rows.get(uuid(1))!.payload.visibility]).toEqual(["private", "private", "private"]);
    expect((await change("alice-dashboard", { action: "share", id: uuid(1), content_sha256: sha(NEW) })).status).toBe(200);
    expect([at(MAIN, 1).visibility, at(HOT, 1).visibility, pg.rows.get(uuid(1))!.payload.visibility]).toEqual(["project", "private", "private"]);
  });

  it("a copy stored without the person's key is seen by more sessions, and keeps its text", async () => {
    put(b.store, MAIN, uuid(1), owned("alice", "private", { content: OLD }));
    put(b.store, HOT, uuid(1), owned("alice", "private", { content: OLD, owner_assurance: "self-declared" }));
    row(1, OLD, owned("alice", "private", { owner_assurance: "self-declared" }));
    const a = await edit("alice-dashboard");
    expect(at(HOT, 1).content).toBe(OLD);
    expect(pg.rows.get(uuid(1))!.content).toBe(OLD);
    expect(named(a).size).toBe(2);
    expect(a.json.note).toMatch(/without the owner's key: 2 copies/);
    expect(a.json.note).not.toMatch(/more can see|visibility private/); // that would not help
    expect((await change("alice-dashboard", { action: "take_back", id: uuid(1) })).status).toBe(200);
    expect([at(HOT, 1).owner_assurance, pg.rows.get(uuid(1))!.payload.owner_assurance]).toEqual(["self-declared", "self-declared"]);
    const gone = await change("alice-dashboard", { action: "forget", id: uuid(1) });
    expect(gone.status, gone.text).toBe(200);
    expect([at(MAIN, 1), at(HOT, 1), pg.rows.get(uuid(1))]).toEqual([undefined, undefined, undefined]);
  });

  it.each([["is shared", { visibility: "project" }], ["gets another owner", { owner: "bob" }], ["loses the mark of the key", { owner_assurance: "self-declared" }], ["is retired", { status: "retired" }], ["is retired by a rollback", { retired_by_rollback: "rb1" }]])(
    "looks as it writes: a copy that %s in between keeps its text", async (_what, fields) => {
      put(b.store, MAIN, uuid(1), owned("alice", "private", { content: OLD }));
      put(b.store, HOT, uuid(1), owned("alice", "private", { content: OLD }));
      row(1, OLD, owned("alice", "private"));
      let row_ = 0, point = 0;
      pg.before = (sql) => { if (/^\s*UPDATE/.test(sql)) { row_++; Object.assign(pg.rows.get(uuid(1))!.payload, fields); } };
      beforeWriteTo(HOT, () => { point++; Object.assign(at(HOT, 1), fields); });
      const a = await edit("alice-dashboard");
      expect(a.status, a.text).toBe(200);
      expect([row_, point]).toEqual([1, 1]);
      expect(at(HOT, 1).content).toBe(OLD);
      expect(pg.rows.get(uuid(1))!.content).toBe(OLD);
      expect(named(a)).toEqual(new Set([`${HOT}/${uuid(1)}`, `${COLD}/${uuid(1)}`]));
    });

  it("a shared copy that moves to another project in between keeps its text", async () => {
    put(b.store, MAIN, uuid(1), owned("alice", "project"));
    put(b.store, HOT, uuid(1), owned("alice", "project"));
    row(1, OLD, owned("alice", "project"));
    pg.before = (sql) => { if (/^\s*UPDATE/.test(sql)) pg.rows.get(uuid(1))!.payload.project = "beta"; };
    beforeWriteTo(HOT, () => { at(HOT, 1).project = "beta"; });
    await edit("alice-dashboard");
    expect(at(HOT, 1).content).toBe(OLD);
    expect(pg.rows.get(uuid(1))!.content).toBe(OLD);
  });

  it("the memory itself is taken back while its copies wait: the shared copies keep their text", async () => {
    put(b.store, MAIN, uuid(1), owned("alice", "project"));
    put(b.store, HOT, uuid(1), owned("alice", "project"));
    beforeWriteTo(MAIN, () => { at(MAIN, 1).visibility = "private"; });
    await edit("alice-dashboard");
    expect(at(HOT, 1).content).toBe(OLD);
  });
});

describe("an edit and copies that are out of use or pinned", () => {
  it.each([["the status", { status: "retired" }], ["the id of a rollback", { retired_by_rollback: "rb1" }]])("leaves a retired copy (%s) alone and names it: an undo brings back what was there", async (_what, marks) => {
    put(b.store, MAIN, uuid(1), owned("alice", "project"));
    put(b.store, HOT, uuid(1), owned("alice", "project", marks));
    row(1, OLD, owned("alice", "project", marks));
    const point = structuredClone(at(HOT, 1)), before = structuredClone(pg.rows.get(uuid(1)));
    const a = await edit("alice-dashboard");
    expect(a.status, a.text).toBe(200);
    expect(at(HOT, 1)).toEqual(point);
    expect(pg.rows.get(uuid(1))).toEqual(before);
    expect(new Set(a.json.copies_unchanged.map((c: Json) => c.collection))).toEqual(new Set([HOT, COLD]));
    expect(a.json.note).toMatch(/retired.*2 copies/);
    expect(a.json.note).not.toMatch(/more can see/);
  });

  it("changes a pinned copy, which stays pinned: a pin keeps a memory from expiring, not from its owner's edit", async () => {
    put(b.store, MAIN, uuid(1), owned("alice", "project"));
    put(b.store, HOT, uuid(1), owned("alice", "project", { pinned: true }));
    row(1, OLD, owned("alice", "project", { pinned: true }));
    const a = await edit("alice-dashboard");
    expect(at(HOT, 1)).toMatchObject({ content: NEW, pinned: true });
    expect(pg.rows.get(uuid(1))).toMatchObject({ content: NEW, payload: { pinned: true } });
    expect(a.json.copies_unchanged).toBeUndefined();
  });
});
