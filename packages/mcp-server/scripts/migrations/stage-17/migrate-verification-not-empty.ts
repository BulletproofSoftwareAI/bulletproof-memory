#!/usr/bin/env node
/**
 * Stage-17 rider — strengthen `session_concepts_verified_has_provenance_check`
 * so it enforces the intent stage-17 states rather than a weaker predicate that
 * merely resembles it.
 *
 * WHY THIS IS A SEPARATE FILE. migrate-rowless-verify.ts HAS ALREADY BEEN
 * APPLIED to a database. Editing its SQL in place would make the repo
 * describe a schema state that was never produced by the statements anyone ran,
 * and would leave a machine that applied the original with no path to the
 * corrected constraint. Applied migrations are history; corrections go forward.
 * That file is therefore untouched except for a pointer comment.
 *
 * THE DEFECT (review finding #5). The shipped
 * constraint reads:
 *
 *     CHECK (verified_at IS NULL OR verification IS NOT NULL)
 *
 * and its stated intent — recorded in migrate-rowless-verify.ts and repeated in
 * scripts/lifecycle/db.py's set_scr_verification docstring — is "a verification
 * claim without its provenance is a claim with no evidence". `IS NOT NULL` does
 * not say that. In jsonb, all three of these SATISFY it:
 *
 *     'null'::jsonb    JSON null. SQL-non-null, semantically nothing.
 *     '{}'::jsonb      an empty object. Present, and evidences nothing.
 *     '[]'::jsonb      an empty array, likewise. (Also: any scalar, e.g. `0`.)
 *
 * So the constraint db.py names as "THE REAL GUARANTEE ... even if a future
 * caller passes an empty provenance" is exactly the case it does not catch. The
 * Python-side `if not verification: raise` does catch `{}` and `None` today,
 * but it is one caller; the constraint is supposed to be the half a second
 * writer cannot talk its way past, and it was not.
 *
 * THE STRENGTHENED PREDICATE. Three conjuncts, each closing one shape:
 *
 *     verification IS NOT NULL                  SQL NULL          (as before)
 *     jsonb_typeof(verification) = 'object'     JSON null, arrays, scalars
 *     verification <> '{}'::jsonb               the empty object
 *
 * `= 'object'` rather than merely `<> 'null'` because every provenance this
 * pipeline writes is a JSON object: db.py:1799 stamps `json.dumps(dict)`, and
 * a provenance that is a bare string or number is not provenance either. That
 * is a deliberate narrowing, and it is the reason G3 below refuses to apply
 * over any row it would newly invalidate instead of discovering them halfway
 * through an ALTER.
 *
 * BLAST RADIUS. One constraint dropped and recreated inside one transaction.
 * No column, index, trigger or row is touched. `verified_at IS NULL` rows —
 * every row that has never been verified — are unaffected in both revisions.
 * The rowless-verify feed's predicate and SCR_PURGE_PREDICATE are untouched.
 *
 * !! UNAPPLIED AS SHIPPED, AND NOT WIRED INTO ANY npm SCRIPT. The conductor
 * !! decides when this runs, under the same supervision stage-18's runner
 * !! documents: a held extraction lockf, a quiescence check against
 * !! pg_stat_activity, and a pre-apply dump. Nothing here schedules itself.
 * !!
 * !!   npx tsx scripts/migrations/stage-17/migrate-verification-not-empty.ts --dry-run
 * !!   npx tsx scripts/migrations/stage-17/migrate-verification-not-empty.ts
 * !!
 * !! ROLLBACK is the previous revision of the constraint, and is recorded in
 * !! ROLLBACK_SQL below rather than left for someone to reconstruct at 3am.
 */
import type { Pool } from "pg";
import { fileURLToPath } from "node:url";

export const CONSTRAINT_NAME = "session_concepts_verified_has_provenance_check";

/** The predicate, in one place, so the DDL and the self-check cannot drift. */
export const PREDICATE = `verified_at IS NULL
     OR (verification IS NOT NULL
         AND jsonb_typeof(verification) = 'object'
         AND verification <> '{}'::jsonb)`;

export const SQL = `
ALTER TABLE memory.session_concepts
  DROP CONSTRAINT IF EXISTS ${CONSTRAINT_NAME};
ALTER TABLE memory.session_concepts
  ADD CONSTRAINT ${CONSTRAINT_NAME}
  CHECK (${PREDICATE});
`;

/** Restores stage-17's original, weaker constraint. Recorded, not run. */
export const ROLLBACK_SQL = `
ALTER TABLE memory.session_concepts
  DROP CONSTRAINT IF EXISTS ${CONSTRAINT_NAME};
ALTER TABLE memory.session_concepts
  ADD CONSTRAINT ${CONSTRAINT_NAME}
  CHECK (verified_at IS NULL OR verification IS NOT NULL);
`;

export async function migrateVerificationNotEmpty(pool: Pool, dryRun: boolean): Promise<void> {
  // G1: the table must exist. Fatal in BOTH modes, as stage-16's and stage-17's
  //     G1 are: nothing here creates it, so a dry run against a database
  //     without it is describing a table that will never appear.
  const t = await pool.query(`SELECT to_regclass('memory.session_concepts') AS t`);
  if (t.rows[0].t === null) {
    throw new Error("stage-17-rider: memory.session_concepts is absent (stage-13/14 first)");
  }

  // G2: the columns must exist, i.e. migrate-rowless-verify.ts must have been
  //     applied. This rider only re-states a constraint over columns it does
  //     not create; against a database that never ran stage-17 it would invent
  //     a constraint on nothing.
  const cols = await pool.query(
    `SELECT column_name FROM information_schema.columns
      WHERE table_schema = 'memory' AND table_name = 'session_concepts'
        AND column_name = ANY($1) ORDER BY column_name`,
    [["verification", "verified_at"]]);
  const have = cols.rows.map((r: { column_name: string }) => r.column_name);
  if (have.length !== 2) {
    throw new Error(
      `stage-17-rider: expected verified_at and verification on ` +
      `memory.session_concepts, found [${have.join(", ") || "none"}]. ` +
      `Run migrate-rowless-verify.ts first.`);
  }

  // G3: PREFLIGHT — refuse rather than fail halfway through the ALTER.
  //     ADD CONSTRAINT validates every existing row. A row stamped verified_at
  //     with 'null'/'{}'/'[]'/a scalar satisfies the OLD constraint and
  //     violates the new one, so it would abort the ALTER with a message naming
  //     one row. Count them here, by shape, and stop with a number the operator
  //     can act on. Counts only: no provenance CONTENT is read or printed.
  const bad = await pool.query(
    `SELECT
       count(*) FILTER (WHERE verification IS NULL)                    AS sql_null,
       count(*) FILTER (WHERE jsonb_typeof(verification) = 'null')     AS json_null,
       count(*) FILTER (WHERE verification = '{}'::jsonb)              AS empty_object,
       count(*) FILTER (WHERE verification IS NOT NULL
                          AND jsonb_typeof(verification) <> 'object')  AS not_an_object,
       count(*)                                                        AS verified_rows
       FROM memory.session_concepts
      WHERE verified_at IS NOT NULL`);
  const b = bad.rows[0];
  const offenders = Number(b.sql_null) + Number(b.json_null) +
                    Number(b.empty_object) + Number(b.not_an_object);
  console.log(
    `[stage-17-rider] verified rows: ${b.verified_rows}; would newly violate: ${offenders} ` +
    `(sql-null ${b.sql_null}, json-null ${b.json_null}, empty-object ${b.empty_object}, ` +
    `non-object ${b.not_an_object})`);
  if (offenders > 0) {
    throw new Error(
      `stage-17-rider: ${offenders} row(s) carry verified_at with provenance the ` +
      `strengthened constraint rejects. They were admitted by the weak constraint ` +
      `this rider replaces, so they are real data and a decision, not an obstacle: ` +
      `re-verify them or clear verified_at before applying. Refusing to ALTER.`);
  }

  // G4: idempotency signal — say whether the shipped predicate is still the
  //     weak one, so a second apply is visibly a second apply.
  const cur = await pool.query(
    `SELECT pg_get_constraintdef(c.oid) AS def
       FROM pg_constraint c
       JOIN pg_class t ON t.oid = c.conrelid
       JOIN pg_namespace n ON n.oid = t.relnamespace
      WHERE n.nspname = 'memory' AND t.relname = 'session_concepts'
        AND c.conname = $1`, [CONSTRAINT_NAME]);
  const existing: string | null = cur.rows[0]?.def ?? null;
  const alreadyStrong = existing !== null && existing.includes("jsonb_typeof");
  console.log(`[stage-17-rider] current constraint: ${existing ?? "ABSENT"}`);
  console.log(`[stage-17-rider] already strengthened: ${alreadyStrong ? "yes" : "no"}`);

  // The predicate's SEMANTICS, checked directly against the four shapes rather
  // than asserted in a comment. Read-only, so it runs in dry-run too: a dry run
  // that cannot show what the new rule decides is not a rehearsal.
  const probe = await pool.query(
    `SELECT v::text AS shape,
            (CASE WHEN v IS NOT NULL
                   AND jsonb_typeof(v) = 'object'
                   AND v <> '{}'::jsonb THEN true ELSE false END) AS accepted
       FROM (VALUES ('null'::jsonb), ('{}'::jsonb), ('[]'::jsonb),
                    ('{"assessor":"critic.assess"}'::jsonb)) AS s(v)`);
  for (const r of probe.rows as Array<{ shape: string; accepted: boolean }>) {
    console.log(`[stage-17-rider] provenance ${r.shape} -> ${r.accepted ? "ACCEPTED" : "REJECTED"}`);
  }

  if (dryRun) {
    console.log("[stage-17-rider][dry-run] strengthened provenance constraint:\n" + SQL);
    return;
  }

  // Both statements in ONE transaction: a window in which the table has NO
  // provenance constraint is a window in which a concurrent writer can insert
  // the row this rider exists to forbid.
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(SQL);
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client.release();
  }

  // Read the constraint back from the catalog. "The ALTER did not throw" is not
  // the same claim as "the constraint the catalog now holds is the one intended".
  const after = await pool.query(
    `SELECT pg_get_constraintdef(c.oid) AS def
       FROM pg_constraint c
       JOIN pg_class t ON t.oid = c.conrelid
       JOIN pg_namespace n ON n.oid = t.relnamespace
      WHERE n.nspname = 'memory' AND t.relname = 'session_concepts'
        AND c.conname = $1`, [CONSTRAINT_NAME]);
  const def: string | null = after.rows[0]?.def ?? null;
  if (def === null || !def.includes("jsonb_typeof")) {
    throw new Error(`stage-17-rider: constraint did not take effect; catalog reads: ${def ?? "ABSENT"}`);
  }
  console.log(`[stage-17-rider] applied: ${def}`);
}

async function main(): Promise<void> {
  const { makePool } = await import("../stage-8/lib/pg.js");
  const dryRun = process.argv.includes("--dry-run");
  const pool = makePool();
  try {
    await migrateVerificationNotEmpty(pool, dryRun);
    console.log(dryRun ? "[stage-17-rider] dry run complete" : "[stage-17-rider] migration complete");
  } finally {
    await pool.end();
  }
}

// Run only when invoked directly, so importing this module (from a runner, or
// from a test) never touches the database as a side effect.
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
