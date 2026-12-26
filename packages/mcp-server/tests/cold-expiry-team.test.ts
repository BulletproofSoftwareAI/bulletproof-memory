// The delete of an expired row in Postgres: only a row that the caller sees, and never a pinned or retired one.
import { afterEach, beforeEach, expect, it } from "vitest";
import { deleteColdRow, setPoolForTests } from "../src/postgres-cold.js";
import { withViewerSource } from "../src/visibility.js";
import { fakePostgres, type FakePostgres } from "./helpers/fake-postgres.js";

type Json = Record<string, any>;
const ID = "00000000-0000-4000-8000-000000000001", PAST = "2025-02-01T00:00:00.000Z";
const of = (owner: string, visibility: string): Json => ({ owner, owner_assurance: "verified", visibility });
let pg: FakePostgres;
beforeEach(() => { pg = fakePostgres(); setPoolForTests(new pg.module.Pool()); });
afterEach(() => setPoolForTests(null as never));
const expire = (payload: Json, team = true): Promise<boolean> => {
  pg.rows.set(ID, { content: "a text", payload: { project: "alpha", expires_at: PAST, ...payload } });
  const go = () => deleteColdRow(ID);
  return team ? withViewerSource(() => ({ team: true, person: { id: "ann", assurance: "verified" }, projects: ["*"] }), go) : go();
};

it.each<[string, Json, boolean]>([
  ["her own", of("ann", "private"), true], ["one shared by a teammate", of("ben", "project"), true], ["a private one of a teammate", of("ben", "private"), false], ["one of nobody", {}, false],
  ["her own, retired", { ...of("ann", "private"), status: "retired", retired_by_rollback: "rb-1" }, false], ["a shared one, retired", { ...of("ben", "project"), status: "superseded", retired_by_rollback: "rb-1" }, false],
  ["her own, with the status only", { ...of("ann", "private"), status: "retired" }, false], ["her own, pinned", { ...of("ann", "private"), pinned: true }, false],
  ["her own, not expired", { ...of("ann", "private"), expires_at: "2999-01-01T00:00:00.000Z" }, false],
])("team mode: %s", async (_name, payload, goes) => {
  expect(await expire(payload)).toBe(goes);
  expect(pg.rows.has(ID)).toBe(!goes);
});

it("one person: every expired row but a retired one", async () => {
  expect(await expire({}, false)).toBe(true);
  expect(await expire({ retired_by_rollback: "rb-1" }, false)).toBe(false);
});
