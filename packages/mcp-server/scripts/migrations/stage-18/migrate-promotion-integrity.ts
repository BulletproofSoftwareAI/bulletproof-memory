/**
 * Stage-18 / G-34 (ruling A) + the G-20 index rider — promotion integrity on
 * `memory.session_concepts`.
 *
 * WHAT G-34 RULING A SAYS, IN ONE SENTENCE: a promoted record was approved,
 * forever. Its concept is already in `claude_memories` and is injected into
 * every future session by memory_recall, so a `review_state` that later said
 * `rejected` would be a LABEL rather than a retraction — the label and the
 * outcome would simply disagree, with nothing in the system able to tell which
 * one an operator should believe.
 *
 * TWO HALVES, DELIBERATELY. The app-layer half is `db.set_review_state`'s
 * `promoted_at IS NULL` scope, which gives the refusal a name a human can read
 * (`db.PromotedRecordImmutable`). THIS is the half a future writer cannot talk
 * its way past — a raw `UPDATE` from psql hits it just as hard as the CLI does.
 * Either half alone is a real control; together they are the one rule stated
 * twice, which is the pattern stage-15's CHECK 3b and trigger path (0) already
 * set for `archived_at`.
 *
 * !! BREAK-GLASS (C-S18-7), documented HERE so nobody reaches for it thinking
 * !! it is retraction. To re-grade ONE promoted record without reverting
 * !! anything, a DB owner must:
 * !!     ALTER TABLE memory.session_concepts
 * !!       DROP CONSTRAINT session_concepts_promoted_is_approved_check;
 * !!     UPDATE ... ;
 * !!     ALTER TABLE memory.session_concepts
 * !!       ADD CONSTRAINT session_concepts_promoted_is_approved_check
 * !!       CHECK (promoted_at IS NULL OR review_state = 'approved');
 * !! BUT NOTE: `ADD CONSTRAINT ... CHECK` RE-VALIDATES EVERY ROW, so the
 * !! re-ADD FAILS while a re-graded promoted row exists (promoted_at set,
 * !! review_state <> 'approved' — exactly what the emergency UPDATE created).
 * !! The responder must either ALSO clear the latch in the emergency UPDATE:
 * !!     UPDATE memory.session_concepts
 * !!        SET review_state = '<new state>', promoted_at = NULL
 * !!      WHERE id = '<scr_id>'::uuid;
 * !! (accepting that the row no longer records it was ever promoted), or
 * !! accept that the constraint STAYS DROPPED until the row is corrected.
 * !! That is deliberately a TWO-PRIVILEGE, AUDIT-VISIBLE act (the re-ADD
 * !! re-validates every row), and it is NOT a substitute for the `demote` verb:
 * !! it does not retract the Qdrant point, so afterwards the record's label and
 * !! its outcome disagree in the other direction. `demote` is deferred until
 * !! after the C17/OQ-2 deletion freeze lifts.
 *
 * BLAST RADIUS. No row is rewritten. The CHECK is vacuously true for every
 * record whose `promoted_at` is NULL, and G2 STOPs the migration rather than
 * "fixing" data if any promoted record is not approved. The index rider drops
 * and re-creates a partial index on a table the CISO census sized at 18 rows.
 *
 * Lock discipline: see run-all.ts's `applyDDL` — explicit client, BEGIN,
 * `SET LOCAL lock_timeout`/`statement_timeout`, COMMIT (C-S18-3).
 */
import type { Pool } from "pg";

export const SQL = `
-- 1. G-34 (ruling A). A promoted record was approved,
--    forever. The app-layer half is db.set_review_state's \`promoted_at IS NULL\`
--    scope; this is the half a future writer cannot talk its way past.
ALTER TABLE memory.session_concepts
  DROP CONSTRAINT IF EXISTS session_concepts_promoted_is_approved_check;
ALTER TABLE memory.session_concepts
  ADD CONSTRAINT session_concepts_promoted_is_approved_check
  CHECK (promoted_at IS NULL OR review_state = 'approved');

-- 2. G-20 rider. _promotable's window is now "current, approved, not promoted";
--    the stage-15 index was partial on the first two terms only. Every term is
--    IMMUTABLE, so the whole predicate can live in the index.
DROP INDEX IF EXISTS memory.session_concepts_promotable_idx;
CREATE INDEX IF NOT EXISTS session_concepts_promotable_idx
  ON memory.session_concepts (created_at)
  WHERE valid_until IS NULL AND promoted_at IS NULL AND review_state = 'approved';
`;

export async function migratePromotionIntegrity(pool: Pool, dryRun: boolean): Promise<void> {
  // G1 (fatal both modes): stage-18 constrains a table it does not create.
  const t = await pool.query(`SELECT to_regclass('memory.session_concepts') AS t`);
  if (t.rows[0].t === null) {
    throw new Error("stage-18: memory.session_concepts is absent; stage-15 must run first");
  }

  // G2 (fatal in commit, reported in dry-run): the CHECK is validated against
  // every existing row on ADD, so a pre-existing violation fails the migration
  // mid-flight. Find it FIRST, and STOP — this plan does no backfill of any
  // kind, because "fixing" a promoted-but-not-approved record means choosing
  // between two stories about what a human decided.
  //
  // COUNT ONLY, NEVER IDS: the operator acts on the number, and this file has
  // no reason to hold record identifiers.
  const viol = await pool.query(
    `SELECT count(*)::int AS n FROM memory.session_concepts
      WHERE promoted_at IS NOT NULL AND review_state <> 'approved'`);
  const wouldViolate = viol.rows[0].n as number;
  console.log(`[stage-18] promoted records that are not approved: ${wouldViolate}`);
  if (wouldViolate > 0) {
    const msg =
      `stage-18: ${wouldViolate} promoted record(s) are not 'approved'. The CHECK ` +
      `validates on ADD, so this is a STOP, not something to backfill past — a ` +
      `promoted record that says 'rejected' is a decision two humans disagree about.`;
    if (!dryRun) throw new Error(msg);
    console.log(`[stage-18][dry-run] WOULD FAIL: ${msg}`);
  }

  // G3 (report, never assert): population facts. An assertion on today's census
  // would fail a correct run tomorrow; the numbers are recorded, not enforced.
  const counts = await pool.query(
    `SELECT count(*)::int AS total,
            count(*) FILTER (WHERE valid_until IS NULL)::int AS current,
            count(*) FILTER (WHERE valid_until IS NULL AND promoted_at IS NULL
                             AND review_state = 'approved')::int AS window_after
       FROM memory.session_concepts`);
  const c = counts.rows[0];
  console.log(`[stage-18] records today: ${c.current} current of ${c.total} total; ` +
              `promotable window under the new predicate: ${c.window_after}`);

  // G4 (idempotency signal AND a second copy of the rollback text): print the
  // index definition being replaced. A second apply is then visibly a second
  // apply, and the pre-change `indexdef` lands in the run log where §5's
  // rollback row can be read off it.
  const idx = await pool.query(
    `SELECT indexdef FROM pg_indexes
      WHERE schemaname = 'memory' AND indexname = 'session_concepts_promotable_idx'`);
  if (idx.rowCount === 0) {
    console.log("[stage-18] session_concepts_promotable_idx: absent (first apply)");
  } else {
    console.log(`[stage-18] session_concepts_promotable_idx (pre-change, = the rollback ` +
                `definition): ${idx.rows[0].indexdef}`);
    const already = String(idx.rows[0].indexdef).includes("review_state = 'approved'");
    console.log(`[stage-18] promotable index already carries the approved term: ${already}`);
  }

  const cons = await pool.query(
    `SELECT 1 FROM pg_constraint con
       JOIN pg_class c ON c.oid = con.conrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'memory' AND c.relname = 'session_concepts'
        AND con.conname = 'session_concepts_promoted_is_approved_check'`);
  console.log(`[stage-18] promoted_is_approved CHECK already present: ${cons.rowCount === 1}`);

  if (dryRun) {
    console.log("[stage-18][dry-run] promotion integrity:\n" + SQL);
    return;
  }

  // LOCKING, MEASURED NOT ASSUMED (C-S18-3). `ADD CONSTRAINT` takes a brief
  // ACCESS EXCLUSIVE lock and scans the table. memory.session_concepts
  // is a small table (tens of rows), so plain `ADD` is correct here. The rule for a future stage: plain `ADD` under ~10k rows,
  // `NOT VALID` + `VALIDATE CONSTRAINT` above it.
  //
  // EXPLICIT CLIENT, not pool.query(). `pool.query()` may take a different
  // pooled connection per call and `SET LOCAL` dies with its transaction, so a
  // bare `SET LOCAL` next to a bare DDL call would have been cosmetic. All of
  // it runs on one client inside one transaction. A lock_timeout expiry aborts
  // the transaction and reports which statement was waiting, which is the
  // desired outcome against a live capture path.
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
      console.log(`[stage-18] ROLLBACK itself failed (reporting the DDL error ` +
                  `instead): ${(rb as Error).message}`);
    }
    throw new Error(`stage-18 promotion-integrity DDL failed: ${(e as Error).message}`);
  } finally {
    client.release();
  }
  console.log("[stage-18] promoted_is_approved CHECK and the three-term promotable index applied");
}
