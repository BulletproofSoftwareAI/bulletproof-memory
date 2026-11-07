/**
 * Stage-17 rider — the strengthened provenance CHECK, asserted on the SQL text.
 *
 * Review finding #5. The shipped constraint,
 * `verified_at IS NULL OR verification IS NOT NULL`, does not enforce the
 * intent recorded beside it: in jsonb, 'null', '{}', '[]' and every scalar are
 * SQL-non-null and so satisfy it. Verified against a database: all five shapes ACCEPTED by the old predicate, all five REJECTED
 * by the new one, `{"assessor":"critic.assess"}` accepted by both.
 *
 * NO DATABASE. Unlike req-s17-001, this file opens no connection, applies
 * nothing, and is safe under a bare `npx vitest run` sweep. It exists so the
 * three conjuncts that close those shapes cannot be quietly dropped back out of
 * the migration: the semantic proof needs live Postgres, but the REGRESSION
 * only needs the predicate to still say what it said. The behavioural proof
 * belongs to the supervised apply, which the conductor schedules.
 */
import { describe, it, expect } from "vitest";
import {
  SQL,
  ROLLBACK_SQL,
  PREDICATE,
  CONSTRAINT_NAME,
} from "../../../scripts/migrations/stage-17/migrate-verification-not-empty.js";
import { SQL as ORIGINAL_SQL } from "../../../scripts/migrations/stage-17/migrate-rowless-verify.js";

describe("REQ-S17-002 — the provenance constraint enforces its stated intent", () => {
  it("closes SQL NULL, JSON null / non-objects, and the empty object", () => {
    // One conjunct per shape the weak predicate let through. Named individually
    // so a partial weakening fails loudly rather than passing on a substring.
    expect(PREDICATE).toContain("verification IS NOT NULL");
    expect(PREDICATE).toContain("jsonb_typeof(verification) = 'object'");
    expect(PREDICATE).toContain("verification <> '{}'::jsonb");
  });

  it("still exempts unverified rows, which is what makes it additive", () => {
    // Every row with verified_at IS NULL must remain valid under both
    // revisions; without this the rider would be a backfill in disguise.
    expect(PREDICATE).toContain("verified_at IS NULL");
  });

  it("drops before adding, under the constraint's real name", () => {
    expect(CONSTRAINT_NAME).toBe("session_concepts_verified_has_provenance_check");
    const drop = SQL.indexOf(`DROP CONSTRAINT IF EXISTS ${CONSTRAINT_NAME}`);
    const add = SQL.indexOf(`ADD CONSTRAINT ${CONSTRAINT_NAME}`);
    expect(drop).toBeGreaterThanOrEqual(0);
    expect(add).toBeGreaterThan(drop);
    expect(SQL).toContain(PREDICATE);
  });

  it("touches nothing but that one constraint", () => {
    // The blast radius claim in the file header, asserted rather than trusted.
    for (const forbidden of [
      "ADD COLUMN", "DROP COLUMN", "CREATE INDEX", "DROP INDEX",
      "UPDATE ", "DELETE ", "INSERT ", "CREATE TRIGGER", "TRUNCATE",
    ]) {
      expect(SQL).not.toContain(forbidden);
    }
  });

  it("carries a rollback that restores exactly the applied predicate", () => {
    expect(ROLLBACK_SQL).toContain(
      "CHECK (verified_at IS NULL OR verification IS NOT NULL)");
    expect(ROLLBACK_SQL).not.toContain("jsonb_typeof");
  });

  it("leaves the ALREADY-APPLIED migration's SQL untouched", () => {
    // Applied migrations are history. If this ever fails, someone rewrote
    // migrate-rowless-verify.ts instead of riding forward from it, and the repo
    // now describes a schema no one's statements produced.
    expect(ORIGINAL_SQL).toContain(
      "CHECK (verified_at IS NULL OR verification IS NOT NULL)");
    expect(ORIGINAL_SQL).not.toContain("jsonb_typeof");
  });
});
