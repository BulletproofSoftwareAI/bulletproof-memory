-- stage-19 rollback — DROP the remediation round counter.
--
-- !! READ rollback/README.md BEFORE RUNNING THIS. It is safe ONLY while every
-- !! counter is still 0. Once a remediation round has been charged, this file
-- !! DESTROYS the only record of which transcripts were re-extracted and how
-- !! many times — and that record is the thing that bounds re-egress of
-- !! third-party transcript text. There is no backup of it anywhere else: the
-- !! counter lives in this column and nowhere in `payload`, by design.
--
-- Check first (read-only). This must return 0, or you are about to lose data:
--
--   SELECT count(*) FROM memory.session_transcripts WHERE remediation_rounds <> 0;
--
-- Order matters: the constraint depends on the column, so the constraint goes
-- first. `DROP COLUMN` would cascade it away anyway, but doing it explicitly
-- means a half-run rollback leaves a state the parity check can describe.
--
-- Both statements are IF EXISTS so a partial previous run is re-runnable.

BEGIN;

SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '60s';

ALTER TABLE memory.session_transcripts
  DROP CONSTRAINT IF EXISTS session_transcripts_remediation_rounds_check;

ALTER TABLE memory.session_transcripts
  DROP COLUMN IF EXISTS remediation_rounds;

COMMIT;

-- AFTERWARDS, T1 IS INERT AGAIN, AND THAT IS THE INTENDED RESULT — not a side
-- effect to be worked around. `scripts/lifecycle/db.py` raises UndefinedColumn
-- from `remediate_feed_predicate()`, `bump_remediation_round()` and
-- `remediation_capped_counts()`; `transcript_lifecycle.py status` reports the
-- -1 degraded sentinel for `remediate_capped`. Do NOT "fix" that by editing
-- db.py to tolerate the missing column: a predicate that drops its ceiling term
-- when the column is absent is fail-OPEN on egress, which is the exact failure
-- the fail-closed direction exists to prevent.
