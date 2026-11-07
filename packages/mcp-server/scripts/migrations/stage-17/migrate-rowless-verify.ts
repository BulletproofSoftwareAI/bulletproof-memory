/**
 * Stage-17 / REQ-P2-011 — the rowless verification stamp on
 * `memory.session_concepts` (option A2).
 *
 * WHAT THIS RECORDS, AND WHAT IT DELIBERATELY DOES NOT. `verified_at` means
 * "critic.assess ran against this record's source and it passed". It grants
 * PROMOTABILITY and nothing else: it authorises no deletion, no state change
 * and no retention decision. `SCR_PURGE_PREDICATE` is untouched and cannot
 * select an archived row — its first conjunct is `st.lifecycle_state =
 * 'verified'`, a ROW-side term, and no scr-side column can widen it.
 *
 * WHY COLUMNS AND NOT A BLOCK INSIDE `scr`. P9-C5 already establishes the
 * principle for exactly this shape: provenance is injected server-side and a
 * model-supplied provenance block is OVERWRITTEN, never merged. `scr` is
 * model-authored, so a system verification fact living inside it would be a
 * system assertion stored in an attacker-reachable container — and `scr_tsv`
 * would index it into full-text search alongside the record's own content.
 * Columns keep the system's claims outside the model's document.
 *
 * WHY THE ROW SIDE IS UNTOUCHED (OQ-3). Mining or verifying an archived row
 * does not change it: `lifecycle_state` stays `archived`, `scr_id` stays NULL
 * for the D24 cohort, and `session_concepts.session_id` carries the linkage.
 * There is NO migration against `memory.session_transcripts` here, no new edge
 * in the state machine and no trigger change, so `scr_state_incoherent` gains
 * no fifth case — which was OQ-3's whole stated reason for recommending "no".
 *
 * BLAST RADIUS. Additive only. Two nullable columns, one CHECK that is
 * vacuously true for every existing row, and one partial index. NO BACKFILL,
 * and here that is not a judgement call: `memory.session_concepts` holds zero
 * rows at the time of writing, so there is no history to grade and nothing to
 * invent. Every record ever inserted afterwards is stamped by the path that
 * verifies it.
 *
 * !! UNAPPLIED AS SHIPPED. scripts/lifecycle/db.py references these columns, so
 * !! `verify`, `verify-archived` and `promote` raise UndefinedColumn until this
 * !! runs. That is deliberate and it is the same choice stage-16 made: a
 * !! predicate that silently dropped its verification term when the column was
 * !! missing would be fail-OPEN on the gate that stops unverified records
 * !! reaching claude_memories. Nothing is scheduled and the extraction plist
 * !! ships unloaded, so a loud raise costs nothing and a silent degradation
 * !! would cost everything.
 *
 * SUPERSEDED CONSTRAINT — see migrate-verification-not-empty.ts (review
 * finding #5). The CHECK in step 2 below is weaker than the
 * intent stated beside it: `verification IS NOT NULL` is satisfied by
 * 'null'::jsonb, by '{}'::jsonb and by any scalar, so it does not in fact
 * require that provenance be present. THE SQL BELOW IS DELIBERATELY UNCHANGED
 * — this migration has already been applied, and rewriting an applied
 * migration makes the repo describe a schema no one's statements produced. The
 * correction is a forward rider in this same directory, unwired and unrun; the
 * conductor decides when it is applied.
 */
import type { Pool } from "pg";

export const SQL = `
-- 1. The stamp and its provenance.
ALTER TABLE memory.session_concepts
  ADD COLUMN IF NOT EXISTS verified_at  TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS verification JSONB;

-- 2. A verification claim without its provenance is a claim with no evidence.
--    The Python writer refuses an empty provenance too; this is the half that
--    a future second writer cannot talk its way past.
ALTER TABLE memory.session_concepts
  DROP CONSTRAINT IF EXISTS session_concepts_verified_has_provenance_check;
ALTER TABLE memory.session_concepts
  ADD CONSTRAINT session_concepts_verified_has_provenance_check
  CHECK (verified_at IS NULL OR verification IS NOT NULL);

-- 3. The rowless verify feed scans exactly this shape (unverified, current),
--    oldest first by created_at. Both terms are immutable, so unlike stage-16's
--    attempt index the whole predicate can be partial.
CREATE INDEX IF NOT EXISTS session_concepts_unverified_idx
  ON memory.session_concepts (created_at)
  WHERE valid_until IS NULL AND verified_at IS NULL;
`;

export async function migrateRowlessVerify(pool: Pool, dryRun: boolean): Promise<void> {
  // G1: the table must exist. Fatal in BOTH modes, as stage-16's G1 is:
  //     nothing here creates it, so a dry run against a database without it is
  //     describing a table that will never appear.
  const t = await pool.query(`SELECT to_regclass('memory.session_concepts') AS t`);
  if (t.rows[0].t === null) {
    throw new Error("stage-17: memory.session_concepts is absent (stage-13/14 first)");
  }

  // G2: report, do not assert, the population this will govern. The number
  //     moves with every extraction, so an assertion on it would fail a correct
  //     run. It is recorded so the operator can compare the verified counts
  //     afterwards against what was there before.
  const counts = await pool.query(
    `SELECT count(*) FILTER (WHERE valid_until IS NULL) AS current,
            count(*) AS total FROM memory.session_concepts`);
  console.log(`[stage-17] records today: ${counts.rows[0].current} current ` +
              `(total ${counts.rows[0].total}); every one starts unverified, ` +
              `and there is deliberately no backfill`);

  // G3: idempotency signal. Every statement is IF NOT EXISTS / DROP-then-ADD,
  //     so a re-run is a no-op; report which columns are already present so a
  //     second apply is visibly a second apply rather than looking like a first.
  const present = await pool.query(
    `SELECT column_name FROM information_schema.columns
      WHERE table_schema = 'memory' AND table_name = 'session_concepts'
        AND column_name = ANY($1) ORDER BY column_name`,
    [["verified_at", "verification"]]);
  const already = present.rows.map((r: { column_name: string }) => r.column_name);
  console.log(`[stage-17] columns already present: ${already.length ? already.join(", ") : "none"}`);

  if (dryRun) { console.log("[stage-17][dry-run] rowless verify stamp:\n" + SQL); return; }

  await pool.query(SQL);
  console.log("[stage-17] verified_at, verification, CHECK and index applied");
}
