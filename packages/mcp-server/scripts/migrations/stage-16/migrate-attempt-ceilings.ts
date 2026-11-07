/**
 * Stage-16 / adversarial finding P2 — per-row attempt counters and the operator
 * hold on `memory.session_transcripts`.
 *
 * WHY COLUMNS AND NOT `payload`. `capture_store.UPSERT_SQL` ends
 * `payload = EXCLUDED.payload`, so every SessionEnd write REPLACES the whole
 * payload object. A counter kept there would not merely go stale
 * (F-STALE-PAYLOAD) — it would be ERASED the next time that session resumed,
 * which restores exactly the unbounded re-egress loop the ceiling exists to
 * stop. `EXTRACT_CANDIDATE_PREDICATE` already selects on live columns for the
 * same reason, and these terms join it there.
 *
 * WHY NOT A SIXTH LIFECYCLE STATE. A park is not a lifecycle fact: it decides
 * which rows are FED, not what has happened to the transcript. A `parked` state
 * would have to be added to LIFECYCLE_STATES, to
 * session_transcripts_lifecycle_state_check, to every edge in
 * session_transcripts_state_guard() and to P9-C1's archived_at coupling — five
 * places to get the machine wrong for a fact the machine does not model. These
 * columns are invisible to the trigger: no statement that writes them touches
 * `lifecycle_state` or `archived_at`, so each takes trigger path (0)'s early
 * RETURN NEW and the shipped machine is untouched.
 *
 * BLAST RADIUS. Additive only. Four nullable-or-defaulted columns, two CHECKs
 * that are vacuously true for every existing row (no row can be parked before
 * this migration creates the column, and both counters default to 0), and one
 * index. No backfill: 0 is the correct starting count for every row — an
 * attempt that happened before there was a counter cannot be charged to it, and
 * inventing a number would cap rows nobody has evidence about.
 *
 * !! UNAPPLIED AS SHIPPED. scripts/lifecycle/db.py references these columns, so
 * !! `extract`, `verify` and the capped counters raise UndefinedColumn until
 * !! this runs. That is deliberate (a predicate that silently dropped its
 * !! ceiling term would be fail-OPEN on egress) and it is safe: the extraction
 * !! plist ships unloaded and nothing is scheduled. RUNBOOK ORDERING: apply
 * !! stage-16 BEFORE the extraction plist is ever loaded.
 */
import type { Pool } from "pg";

export const SQL = `
-- 1. Columns. Both counters start at 0 for every row; see the header for why
--    there is deliberately no backfill.
ALTER TABLE memory.session_transcripts
  ADD COLUMN IF NOT EXISTS extract_attempts INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS verify_attempts  INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS parked_at        TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS park_reason      TEXT;

-- 2a. A counter that can go negative is a ceiling that can be escaped. The
--     shipped writer only ever adds 1 or sets 0, so this constrains a future
--     one.
ALTER TABLE memory.session_transcripts
  DROP CONSTRAINT IF EXISTS session_transcripts_attempts_nonneg_check;
ALTER TABLE memory.session_transcripts
  ADD CONSTRAINT session_transcripts_attempts_nonneg_check
  CHECK (extract_attempts >= 0 AND verify_attempts >= 0);

-- 2b. A park is an operator act and must carry its reason. An unexplained hold
--     on a row that still holds a verbatim transcript is indistinguishable from
--     a bug, and the row it holds cannot be triaged by whoever finds it next.
ALTER TABLE memory.session_transcripts
  DROP CONSTRAINT IF EXISTS session_transcripts_park_reason_check;
ALTER TABLE memory.session_transcripts
  ADD CONSTRAINT session_transcripts_park_reason_check
  CHECK (parked_at IS NULL OR park_reason IS NOT NULL);

-- 3. One index covering both feeds' new terms. The ceiling itself is a run-time
--    value (LIFECYCLE_*_ATTEMPT_CEILING) and therefore cannot appear in a
--    partial index predicate — an index predicate must be immutable — so the
--    counters are index KEYS and only the two immutable terms are partial.
CREATE INDEX IF NOT EXISTS session_transcripts_feed_attempts_idx
  ON memory.session_transcripts
     (lifecycle_state, extract_attempts, verify_attempts, expires_at)
  WHERE parked_at IS NULL AND archived_at IS NULL;
`;

export async function migrateAttemptCeilings(pool: Pool, dryRun: boolean): Promise<void> {
  // G1: the table must exist. Absence is fatal in BOTH modes here — unlike
  //     stage-15's G3, nothing in this migration creates it, so a dry run
  //     against a database without it is describing a table that will never
  //     appear rather than one the next step makes.
  const t = await pool.query(`SELECT to_regclass('memory.session_transcripts') AS t`);
  if (t.rows[0].t === null) {
    throw new Error("stage-16: memory.session_transcripts is absent (stage-14/15 first)");
  }

  // G2: report, do not assert, the population these ceilings will govern. The
  //     numbers move with every capture, so an assertion on any of them would
  //     fail a correct run; they are recorded so the operator can compare the
  //     capped counts cmd_status prints afterwards against what was there
  //     before.
  const counts = await pool.query(
    `SELECT count(*) FILTER (WHERE lifecycle_state = 'captured') AS captured,
            count(*) FILTER (WHERE lifecycle_state = 'extracted') AS extracted,
            count(*) AS total FROM memory.session_transcripts`);
  console.log(`[stage-16] feeds today: ${counts.rows[0].captured} captured, ` +
              `${counts.rows[0].extracted} extracted (total ${counts.rows[0].total}); ` +
              `every row starts at 0 attempts and unparked`);

  // G3: idempotency signal. Every statement is IF NOT EXISTS / DROP-then-ADD, so
  //     a re-run is a no-op; report which columns are already present so a
  //     second apply is visibly a second apply rather than looking like a first.
  const present = await pool.query(
    `SELECT column_name FROM information_schema.columns
      WHERE table_schema = 'memory' AND table_name = 'session_transcripts'
        AND column_name = ANY($1) ORDER BY column_name`,
    [["extract_attempts", "verify_attempts", "parked_at", "park_reason"]]);
  const already = present.rows.map((r: { column_name: string }) => r.column_name);
  console.log(`[stage-16] columns already present: ${already.length ? already.join(", ") : "none"}`);

  if (dryRun) { console.log("[stage-16][dry-run] attempt ceilings:\n" + SQL); return; }

  await pool.query(SQL);
  console.log("[stage-16] attempt counters, park columns, CHECKs and index applied");
}
