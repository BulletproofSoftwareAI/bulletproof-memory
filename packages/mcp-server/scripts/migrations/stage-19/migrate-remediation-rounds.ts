/**
 * Stage-19 / T1 — the remediation round counter on
 * `memory.session_transcripts`.
 *
 * WHY THIS EXISTS. The T1 remediation loop is CODE-COMPLETE AND INERT.
 * `scripts/lifecycle/db.py` already reads and writes `remediation_rounds` in
 * five places — `remediate_feed_predicate()`, the `remediate` feed's ORDER BY,
 * `bump_remediation_round()`, the content-changed CASE in the re-extraction
 * write-back, and `remediation_capped_counts()` — against a column that does
 * not exist. Every one of them raises UndefinedColumn today. This migration is
 * the whole distance between that code and a working loop; it adds nothing else
 * and it changes nothing else.
 *
 * WHY THE ABSENCE FAILS CLOSED RATHER THAN DEGRADING. This is stage-16's
 * precedent applied to a third axis, and the reasoning is identical: the column
 * is a CEILING TERM. A predicate that silently dropped its ceiling when the
 * column was missing would be fail-OPEN ON EGRESS — an unbounded re-extraction
 * loop that ships third-party transcript text to the extractor once per run,
 * forever. Raising UndefinedColumn is the correct direction for that error, and
 * the 153 stalled transcripts staying stalled is the CHEAP half of that trade.
 * Nothing here relaxes the direction; it removes the reason for it.
 *
 * WHY A COLUMN AND NOT `payload`. `capture_store.UPSERT_SQL` ends
 * `payload = EXCLUDED.payload`, so every SessionEnd write REPLACES the whole
 * payload object. A round counter kept there would not go stale — it would be
 * ERASED the next time that session resumed, which restores exactly the
 * unbounded loop the ceiling exists to stop. Same argument stage-16 made for
 * `extract_attempts`/`verify_attempts`, and it has not weakened.
 *
 * WHY NOT REUSE `verify_attempts`. 153 rows sit pinned at `verify_attempts = 3`,
 * and that pin is load-bearing. Zeroing it to free them would re-admit all 153
 * to the UNCHANGED gate that already rejects them and reproduce the stall in
 * three runs at a cost of 153 wasted egresses per run. The existing escape —
 * `hold --action unhold` — is worse still: it calls reopen, which moves the row
 * `extracted -> captured`, which `session_transcripts_scr_id_coherence_check`
 * then forces to NULL `scr_id`. It throws a SOUND EXTRACTION away to escape a
 * gate bug. A separate counter is what lets `verify_attempts` keep its honest
 * meaning ("the critic was consulted about this row N times") while the
 * remediation feed gets a bound of its own.
 *
 * WHY THERE IS NO BACKFILL, AND WHY THAT IS THE POINT. `DEFAULT 0` is not a
 * convenience here, it is the entire mechanism: it makes all 153 stalled rows
 * eligible on day one with ZERO counter resets, ZERO state transitions and ZERO
 * rows written. An attempt that happened before there was a counter cannot be
 * charged to it, and inventing a number would cap rows nobody has evidence
 * about.
 *
 * WHY THE `NOT NULL DEFAULT` DOES NOT REWRITE THE TABLE. PostgreSQL 11+ stores
 * a non-volatile added default as catalog metadata (`attmissingval`) instead of
 * rewriting every row; the live server is 16.15. So this is an
 * ACCESS EXCLUSIVE lock held for a catalog update, not for 409 rows — which is
 * why the `lock_timeout` below is 3s and not a maintenance window.
 *
 * WHY THE CHECK IS NOT REDUNDANT. `INTEGER NOT NULL DEFAULT 0` bounds the
 * column from above at nothing and from below at nothing. A counter that can go
 * negative is a ceiling that can be ESCAPED: one `remediation_rounds = -5` and
 * the row is eligible for eight more rounds of egress. The shipped writer only
 * ever adds 1 or sets 0, so this constrains a FUTURE one — the same reason
 * stage-16 carries `session_transcripts_attempts_nonneg_check`. It is vacuously
 * true for every existing row, because every existing row is about to be 0.
 *
 * SCOPE — WHAT THIS DOES NOT TOUCH. Additive only. It does not drop, rename,
 * backfill or alter any existing column; does not touch `verify_attempts`,
 * `extract_attempts`, `parked_at` or `park_reason`; writes no row; adds no
 * index; and does not go near `session_transcripts_state_guard()`. The new
 * column is INVISIBLE TO THAT TRIGGER by construction: no statement that writes
 * `remediation_rounds` touches `lifecycle_state` or `archived_at`, so every one
 * of them takes the guard's path (0) early `RETURN NEW` and the shipped state
 * machine is untouched. Stage-16 made the same argument for its four columns
 * and stage-18 did not disturb it.
 *
 * !! ROLLBACK IS SAFE ONLY WHILE EVERY COUNTER IS STILL 0. Once a remediation
 * !! round has been charged, `DROP COLUMN` destroys the only record of which
 * !! rows were re-extracted and how many times — and that record is precisely
 * !! what bounds the egress. See rollback/README.md before running it.
 */
import type { Pool } from "pg";

/** The column's declared shape, named once and checked against the catalog. */
export const COLUMN = "remediation_rounds";
export const CONSTRAINT = "session_transcripts_remediation_rounds_check";
const EXPECTED_TYPE = "integer";

export const SQL = `
-- 1. The counter. Every row starts at 0; see the header for why there is
--    deliberately no backfill, and why 0 is what un-stalls the 153.
ALTER TABLE memory.session_transcripts
  ADD COLUMN IF NOT EXISTS ${COLUMN} INTEGER NOT NULL DEFAULT 0;

-- 2. A counter that can go negative is a ceiling that can be escaped. Postgres
--    has no ADD CONSTRAINT IF NOT EXISTS, so this is DROP-then-ADD inside the
--    migration's transaction — the same shape stage-16 uses, and the reason the
--    re-ADD's full-table revalidation is acceptable is that it is 409 rows
--    behind an ACCESS EXCLUSIVE lock already taken by statement 1.
ALTER TABLE memory.session_transcripts
  DROP CONSTRAINT IF EXISTS ${CONSTRAINT};
ALTER TABLE memory.session_transcripts
  ADD CONSTRAINT ${CONSTRAINT}
  CHECK (${COLUMN} >= 0);
`;

export async function migrateRemediationRounds(pool: Pool, dryRun: boolean): Promise<void> {
  // G1 (fatal in BOTH modes): the table must exist. Nothing in this migration
  // creates it, so — exactly as stage-16's G1 reasons — a dry run against a
  // database without it would be describing a table that will never appear
  // rather than one the next step makes.
  const t = await pool.query(`SELECT to_regclass('memory.session_transcripts') AS t`);
  if (t.rows[0].t === null) {
    throw new Error("stage-19: memory.session_transcripts is absent (stage-14/15/16 first)");
  }

  // G2 — SHAPE GATE, and the reason it is not paranoia: `ADD COLUMN IF NOT
  // EXISTS` is a SILENT NO-OP when a column of that name already exists, of ANY
  // type and ANY nullability. If someone hand-added `remediation_rounds` as TEXT
  // or as a nullable INTEGER, this migration would print success, the CHECK
  // would go on a column the feed cannot compare numerically, and
  // `remediation_rounds < 3` would either error at query time or — worse, for a
  // NULLable column — evaluate to NULL and quietly drop the row from the feed.
  // A ceiling term that evaluates to NULL is fail-OPEN by another route. So an
  // existing column of the wrong shape is FATAL in commit mode rather than
  // absorbed.
  const existing = await pool.query(
    `SELECT data_type, is_nullable, column_default
       FROM information_schema.columns
      WHERE table_schema = 'memory' AND table_name = 'session_transcripts'
        AND column_name = $1`,
    [COLUMN]);

  const alreadyPresent = existing.rowCount === 1;
  console.log(`[stage-19] ${COLUMN} column already present: ${alreadyPresent}`);

  if (alreadyPresent) {
    const row = existing.rows[0] as {
      data_type: string; is_nullable: string; column_default: string | null;
    };
    const defaultsToZero = /\b0\b/.test(String(row.column_default ?? ""));
    const wrong: string[] = [];
    if (row.data_type !== EXPECTED_TYPE) wrong.push(`data_type=${row.data_type} (want ${EXPECTED_TYPE})`);
    if (row.is_nullable !== "NO") wrong.push(`is_nullable=${row.is_nullable} (want NO)`);
    if (!defaultsToZero) wrong.push(`column_default=${row.column_default ?? "NULL"} (want 0)`);

    if (wrong.length > 0) {
      const msg =
        `stage-19: ${COLUMN} already exists with the WRONG SHAPE — ${wrong.join("; ")}. ` +
        `ADD COLUMN IF NOT EXISTS would silently no-op and this run would report ` +
        `success over a column the remediation feed cannot use. Reconcile it by ` +
        `hand before applying.`;
      // FAIL CLOSED in commit mode, for the reason the header gives: the wrong
      // shape is not merely useless, a NULLable ceiling term is fail-OPEN.
      if (!dryRun) throw new Error(msg);
      console.log(`[stage-19][dry-run] WOULD FAIL: ${msg}`);
    } else {
      console.log(`[stage-19] shape gate: existing column is INTEGER NOT NULL DEFAULT 0 ` +
                  `— a second apply, not a conflict`);
    }
  }

  // G3 (idempotency signal): is the CHECK already there? Reported separately
  // from the column because the two can legitimately disagree — the column can
  // exist without the constraint if a previous run died between the statements
  // outside a transaction, and an operator who cannot see which half landed
  // cannot tell a second apply from a repair.
  const cons = await pool.query(
    `SELECT pg_get_constraintdef(con.oid) AS def
       FROM pg_constraint con
       JOIN pg_class c ON c.oid = con.conrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'memory' AND c.relname = 'session_transcripts'
        AND con.conname = $1`,
    [CONSTRAINT]);
  console.log(`[stage-19] ${CONSTRAINT} already present: ${cons.rowCount === 1}` +
              (cons.rowCount === 1 ? ` — ${String(cons.rows[0].def).replace(/\s+/g, " ")}` : ""));

  // G4: report, never assert, the population this ceiling will govern. The
  // numbers move with every capture and every extraction, so an assertion on any
  // of them would fail a CORRECT run. They are recorded so the operator can
  // compare the `remediate_capped` figure `status` prints AFTERWARDS against what
  // the feed looked like before the column existed — which is the only way to
  // tell "the loop drained" from "the loop never ran".
  const feed = await pool.query(
    `SELECT count(*) FILTER (WHERE lifecycle_state = 'extracted'
                             AND parked_at IS NULL
                             AND content IS NOT NULL
                             AND scr_id IS NOT NULL)::int AS remediate_candidates,
            count(*) FILTER (WHERE verify_attempts >= 3
                             AND archived_at IS NULL)::int AS verify_pinned,
            count(*)::int AS total
       FROM memory.session_transcripts`);
  const f = feed.rows[0] as {
    remediate_candidates: number; verify_pinned: number; total: number;
  };
  console.log(`[stage-19] remediate feed on day one: ${f.remediate_candidates} candidate(s) ` +
              `of ${f.total} total; ${f.verify_pinned} row(s) pinned at the verify ceiling ` +
              `(NOT reset by this migration — every candidate starts at 0 rounds instead)`);

  if (dryRun) {
    console.log("[stage-19][dry-run] remediation round counter:\n" + SQL);
    return;
  }

  // ONE TRANSACTION for both statements, and an EXPLICIT CLIENT for the reason
  // stage-18 gives: pool.query() may take a different pooled connection per call
  // and SET LOCAL dies with its transaction, so a bare SET LOCAL would have been
  // cosmetic. The transaction also closes the DROP-then-ADD window in statement
  // 2 — no concurrent writer can observe the table without its CHECK.
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL lock_timeout = '3s'");
    await client.query("SET LOCAL statement_timeout = '60s'");
    await client.query(SQL);
    await client.query("COMMIT");
  } catch (e) {
    // The rollback gets its own try/catch so a dead connection cannot mask the
    // ORIGINAL DDL error with its own failure.
    try {
      await client.query("ROLLBACK");
    } catch (rb) {
      console.log(`[stage-19] ROLLBACK itself failed (reporting the DDL error ` +
                  `instead): ${(rb as Error).message}`);
    }
    throw new Error(`stage-19 remediation-rounds DDL failed: ${(e as Error).message}`);
  } finally {
    client.release();
  }
  console.log(`[stage-19] ${COLUMN} column and ${CONSTRAINT} applied; ` +
              `T1's remediation loop is no longer inert`);
}
