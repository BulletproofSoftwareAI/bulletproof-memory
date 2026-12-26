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
