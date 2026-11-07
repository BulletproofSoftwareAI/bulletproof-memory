/**
 * Stage-15 / REQ-P2-001 — the five-state lifecycle machine on
 * `memory.session_transcripts`.
 *
 *   (capture) -> captured -> extracted -> verified ----+
 *                   |            |  \__ reopen ________|__ (audited, D12)
 *                   |            X  (P9-C3: FORBIDDEN) |
 *                   +---------> archived <-------------+
 *                                  |
 *                                  v
 *                               purged        (age ciphertext destroyed; terminal)
 *
 * CISO conditions cited (P9 series):
 *   P9-C1  — `lifecycle_state` and `archived_at` are the SAME FACT, both
 *            directions. Enforced by CHECK (3b) AND by trigger path (0), which
 *            runs on every UPDATE, not only on state changes; `archived_at` may
 *            never be cleared.
 *   P9-C2  — `archived` != `purged`. `archived` = content destroyed from the live
 *            stores but RECOVERABLE from the age ciphertext at `archive_ref`;
 *            `purged` = the ciphertext is gone too. CHECK (3c) makes a purged row
 *            record when that happened.
 *   P9-C3  — `extracted -> archived` is forbidden. Once an SCR is being built the
 *            source may not be destroyed until it verifies. Trigger edge (2)
 *            admits only `captured` (the shipped D24 path) and `verified`.
 *   P9-C16 — BLOCKING before any `archive.sweep_expired()` run. The `purged`
 *            state and its edge exist here so `sweep_expired` can move a row in
 *            the same run that destroys its ciphertext. Phase 2 ships NO writer
 *            of `purged`; until that wiring lands `sweep_expired` must raise.
 *   P9-C17 — one writer for `reopen_count`. Trigger edge (4) requires the +1 on a
 *            reopen, but note the limit: it only fires when `lifecycle_state`
 *            CHANGES, so it cannot catch a double-bump on an unchanged-state
 *            UPDATE. Stripping the bump from `capture_store.UPSERT_SQL` is B6's
 *            job (§5.4) and remains necessary.
 *
 * Architecture: docs/architecture/2026-08-14-phase2-scr-pipeline-architecture.md §3.2/§3.3/§3.5
 *
 * !! BLAST RADIUS (§3.6) — this trigger lands on the LIVE capture path. Two
 * !! existing writers are affected the moment it is applied:
 * !!   * `capture_store.upsert_transcript` — INSERT does not fire a BEFORE UPDATE
 * !!     trigger; its UPDATE branch leaves the state unchanged and takes the early
 * !!     RETURN NEW. Unaffected until B6 tightens its guard.
 * !!   * `archive.archive_row` — sets `archived_at` WITHOUT setting
 * !!     `lifecycle_state`, so trigger path (0) RAISES. §5.5 (B6) must add
 * !!     `lifecycle_state='archived'` to its SET list. Between this migration and
 * !!     that change, archiving is BLOCKED (fails loudly, destroys nothing).
 * !! `db.mark_processed`/`unmark_processed` and the n8n P8b bridge UPDATEs touch
 * !! neither column and take the early return: unaffected.
 */
import type { Pool } from "pg";

export const SQL = `
-- 1. Columns. reopen_count / reopened_at / redaction_version already exist (stage-14).
ALTER TABLE memory.session_transcripts
  ADD COLUMN IF NOT EXISTS lifecycle_state TEXT NOT NULL DEFAULT 'captured',
  ADD COLUMN IF NOT EXISTS purged_at       TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS scr_id          UUID;

-- 2. Backfill (§3.3). The whole mapping rule is: archived_at IS NOT NULL ->
--    'archived', else 'captured' (handled by the column DEFAULT above). The
--    \`AND lifecycle_state = 'captured'\` clause is what makes this idempotent AND
--    safe to re-run after the pipeline has advanced rows: it can only promote a
--    row still sitting at the column default, never rewrite one that has moved.
--    Runs BEFORE the CHECKs (3b would fail against rows still at the default)
--    and BEFORE the trigger (which must not fire on the backfill).
UPDATE memory.session_transcripts
   SET lifecycle_state = 'archived'
 WHERE archived_at IS NOT NULL AND lifecycle_state = 'captured';

-- 3a. Domain. Validates the SET of legal values; it has never enforced an EDGE.
ALTER TABLE memory.session_transcripts
  DROP CONSTRAINT IF EXISTS session_transcripts_lifecycle_state_check;
ALTER TABLE memory.session_transcripts
  ADD CONSTRAINT session_transcripts_lifecycle_state_check
  CHECK (lifecycle_state IN ('captured','extracted','verified','archived','purged'));

-- 3b. P9-C1: lifecycle_state and archived_at are the SAME FACT, both directions.
--     stage-14's session_transcripts_archived_is_empty_check remains in force and
--     is what makes \`content IS NULL AND archive_ref IS NOT NULL\` a LEGAL row.
ALTER TABLE memory.session_transcripts
  DROP CONSTRAINT IF EXISTS session_transcripts_archive_state_agrees_check;
ALTER TABLE memory.session_transcripts
  ADD CONSTRAINT session_transcripts_archive_state_agrees_check
  CHECK ((lifecycle_state IN ('archived','purged')) = (archived_at IS NOT NULL));

-- 3c. P9-C2: a purged row records when the ciphertext went.
ALTER TABLE memory.session_transcripts
  DROP CONSTRAINT IF EXISTS session_transcripts_purged_has_timestamp_check;
ALTER TABLE memory.session_transcripts
  ADD CONSTRAINT session_transcripts_purged_has_timestamp_check
  CHECK (lifecycle_state <> 'purged' OR purged_at IS NOT NULL);

-- 3d. scr_id coherence. A \`captured\` row owns no OPEN SCR (reopen nulls it);
--     \`extracted\`/\`verified\` must point at one. \`archived\`/\`purged\` keep whatever
--     pointer they had — including NULL, which is what the D24 cohort has.
ALTER TABLE memory.session_transcripts
  DROP CONSTRAINT IF EXISTS session_transcripts_scr_id_coherence_check;
ALTER TABLE memory.session_transcripts
  ADD CONSTRAINT session_transcripts_scr_id_coherence_check
  CHECK ((lifecycle_state <> 'captured' OR scr_id IS NULL)
     AND (lifecycle_state NOT IN ('extracted','verified') OR scr_id IS NOT NULL));

-- 4. Indexes. The extract feed and the SCR purge predicate both scan this shape.
CREATE INDEX IF NOT EXISTS session_transcripts_lifecycle_idx
  ON memory.session_transcripts (lifecycle_state, expires_at);
CREATE INDEX IF NOT EXISTS session_transcripts_extract_feed_idx
  ON memory.session_transcripts (lifecycle_state, expires_at)
  WHERE content IS NOT NULL AND processed = false AND archived_at IS NULL;
CREATE INDEX IF NOT EXISTS session_transcripts_scr_id_idx
  ON memory.session_transcripts (scr_id);

-- 5. EDGE enforcement. The CHECK in 3a validates the DOMAIN and nothing else;
--    nothing in it stops \`UPDATE ... SET lifecycle_state='archived'\` on a
--    \`captured\` row that still holds content. This trigger is the only
--    database-level guarantee of the machine in §3.2.
CREATE OR REPLACE FUNCTION memory.session_transcripts_state_guard()
RETURNS trigger AS $guard$
BEGIN
  -- (0) P9-C1 archive coherence, checked on EVERY update, not only on state
  --     changes: without this a writer could set archived_at and leave the state
  --     behind, producing a half-state no predicate describes.
  IF NEW.archived_at IS NOT NULL AND OLD.archived_at IS NULL
     AND NEW.lifecycle_state <> 'archived' THEN
    RAISE EXCEPTION
      'archiving a row must also set lifecycle_state = ''archived'' (got %)',
      NEW.lifecycle_state;
  END IF;
  IF OLD.archived_at IS NOT NULL AND NEW.archived_at IS NULL THEN
    RAISE EXCEPTION 'archived_at may never be cleared: an archived row is terminal';
  END IF;

  IF NEW.lifecycle_state IS NOT DISTINCT FROM OLD.lifecycle_state THEN
    RETURN NEW;                      -- the capture write-through takes this path
  END IF;

  -- (1) forward edges of the SCR pipeline
  IF (OLD.lifecycle_state, NEW.lifecycle_state) IN
       (('captured','extracted'), ('extracted','verified')) THEN
    RETURN NEW;
  END IF;

  -- (2) archive edges. P9-C2/P9-C3. Reachable from \`captured\` (the shipped D24
  --     evidence-gated path) and \`verified\` (SCR-gated). NEVER from \`extracted\`.
  IF NEW.lifecycle_state = 'archived'
     AND OLD.lifecycle_state IN ('captured','verified') THEN
    IF NEW.archive_ref IS NULL OR NEW.archived_at IS NULL
       OR NEW.content IS NOT NULL THEN
      RAISE EXCEPTION
        'transition to archived requires archive_ref set, archived_at set and content NULL';
    END IF;
    RETURN NEW;
  END IF;

  -- (3) terminal destruction of the ciphertext
  IF (OLD.lifecycle_state, NEW.lifecycle_state) = ('archived','purged') THEN
    IF NEW.purged_at IS NULL THEN
      RAISE EXCEPTION 'purge must set purged_at';
    END IF;
    RETURN NEW;
  END IF;

  -- (4) the ONE audited backwards edge (D12). A resumed session reuses its
  --     sessionId, so re-capture of a consolidated row is routine, not exotic.
  --     It must be explicit and must leave no pointer to an SCR built from
  --     superseded text.
  IF NEW.lifecycle_state = 'captured'
     AND OLD.lifecycle_state IN ('extracted','verified') THEN
    IF NEW.reopen_count IS DISTINCT FROM OLD.reopen_count + 1 THEN
      RAISE EXCEPTION
        'reopen % -> captured must increment reopen_count (old=%, new=%)',
        OLD.lifecycle_state, OLD.reopen_count, NEW.reopen_count;
    END IF;
    IF NEW.scr_id IS NOT NULL THEN
      RAISE EXCEPTION 'reopen % -> captured must null scr_id', OLD.lifecycle_state;
    END IF;
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'illegal lifecycle_state transition % -> %',
    OLD.lifecycle_state, NEW.lifecycle_state;
END;
$guard$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS session_transcripts_state_guard_trg ON memory.session_transcripts;
CREATE TRIGGER session_transcripts_state_guard_trg
  BEFORE UPDATE ON memory.session_transcripts
  FOR EACH ROW EXECUTE FUNCTION memory.session_transcripts_state_guard();
`;

export async function migrateLifecycleState(pool: Pool, dryRun: boolean): Promise<void> {
  // G1: every archived row must already satisfy the stage-14 archive CHECK, or
  //     constraint 3b will fail mid-migration after the backfill has committed.
  const bad = await pool.query(
    `SELECT count(*) AS n FROM memory.session_transcripts
      WHERE (archived_at IS NOT NULL) <> (archive_ref IS NOT NULL)`);
  if (Number(bad.rows[0].n) > 0) {
    throw new Error(`stage-15: ${bad.rows[0].n} half-archived row(s)`);
  }

  // G2: report, do not assert, the backfill size. An assertion on 242 would fail a
  //     correct run once more sessions archive; the number is recorded, not enforced.
  const counts = await pool.query(
    `SELECT count(*) FILTER (WHERE archived_at IS NOT NULL) AS to_archived,
            count(*) FILTER (WHERE archived_at IS NULL)     AS to_captured,
            count(*) AS total FROM memory.session_transcripts`);
  console.log(`[stage-15] backfill will map ${counts.rows[0].to_archived} -> 'archived', ` +
              `${counts.rows[0].to_captured} -> 'captured' (total ${counts.rows[0].total})`);

  // G3: memory.session_concepts must exist — constraint 3d and the dangling-scr
  //     invariant both name it. run-all.ts orders it first; verify anyway.
  //
  //     DEVIATION from architecture §3.5's literal snippet, and it is load-bearing:
  //     in dry-run the preceding step CREATES NOTHING, so on a database that has
  //     not been migrated yet this guard would abort every dry-run — the run that
  //     exists precisely to be executed before the commit run. Absence is fatal in
  //     commit mode (a real ordering bug) and expected in dry-run (step 1 will
  //     create it). Reported either way; never silently tolerated.
  const t = await pool.query(`SELECT to_regclass('memory.session_concepts') AS t`);
  if (t.rows[0].t === null) {
    if (!dryRun) throw new Error("stage-15: memory.session_concepts is absent");
    console.log("[stage-15][dry-run] memory.session_concepts absent — the preceding step " +
                "creates it in commit mode; constraint 3d depends on it");
  }

  if (dryRun) { console.log("[stage-15][dry-run] lifecycle state machine:\n" + SQL); return; }

  // A multi-statement simple query returns one Result per statement. The single
  // UPDATE is the backfill; report its rowcount (0 on a re-run — that is the
  // idempotency signal req-s15-003 reads).
  const res = await pool.query(SQL);
  const results = Array.isArray(res) ? res : [res];
  const update = results.find((r) => r.command === "UPDATE");
  console.log(`[stage-15] backfill updated ${update?.rowCount ?? 0} row(s) to 'archived'`);
  console.log("[stage-15] lifecycle_state, constraints, indexes and transition trigger applied");
}
