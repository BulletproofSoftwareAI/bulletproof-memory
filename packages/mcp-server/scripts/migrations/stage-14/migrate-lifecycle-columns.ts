import type { Pool } from "pg";

export const SQL = `
ALTER TABLE memory.session_transcripts
  ADD COLUMN IF NOT EXISTS archived_at       TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS archive_ref       TEXT,
  ADD COLUMN IF NOT EXISTS redaction_version TEXT,
  ADD COLUMN IF NOT EXISTS reopen_count      INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS reopened_at       TIMESTAMPTZ,
  -- The purge gate reads this column. It did NOT exist before stage-14: the
  -- flag lived only in the Qdrant point payload (set by the unchanged n8n
  -- extractor) and in payload->>'processed', a frozen snapshot copied by the
  -- one-off stage-13 batch. transcript_lifecycle.py sync keeps it current.
  ADD COLUMN IF NOT EXISTS processed         BOOLEAN NOT NULL DEFAULT false;

-- Backfill from the snapshot so the 355 historic rows arrive already mined.
UPDATE memory.session_transcripts
   SET processed = true
 WHERE processed = false AND payload->>'processed' = 'true';

-- expires_at is the SINGLE definition of the retention window. A NULL there is
-- invisible to \`expires_at < now()\` in both the purge predicate and the
-- invariant check: retained verbatim forever, reported as healthy. Backfill
-- first, then forbid it. The COALESCE mirrors how capture derives the window.
UPDATE memory.session_transcripts
   SET expires_at = COALESCE(recorded_at, created_at, now()) + interval '14 days'
 WHERE expires_at IS NULL;
ALTER TABLE memory.session_transcripts ALTER COLUMN expires_at SET NOT NULL;

-- An archived row is empty and carries a reference; a row with a reference is
-- archived. Both directions, so no half-state is representable.
ALTER TABLE memory.session_transcripts
  DROP CONSTRAINT IF EXISTS session_transcripts_archived_is_empty_check;
ALTER TABLE memory.session_transcripts
  ADD CONSTRAINT session_transcripts_archived_is_empty_check
  CHECK ((archived_at IS NULL     AND archive_ref IS NULL)
      OR (archived_at IS NOT NULL AND archive_ref IS NOT NULL AND content IS NULL));

-- 355/355 session_ids are distinct today, but duplicates were representable:
-- only pkey and qdrant_id_key existed. The write-through upsert conflicts on
-- session_id, so this index is load-bearing rather than hygiene.
CREATE UNIQUE INDEX IF NOT EXISTS session_transcripts_session_id_key
  ON memory.session_transcripts (session_id);

-- The invariant query and the purge predicate both scan this shape.
CREATE INDEX IF NOT EXISTS session_transcripts_expiry_with_content_idx
  ON memory.session_transcripts (expires_at) WHERE content IS NOT NULL;
CREATE INDEX IF NOT EXISTS session_transcripts_purge_idx
  ON memory.session_transcripts (processed, expires_at) WHERE content IS NOT NULL;
`;

export async function migrateLifecycleColumns(pool: Pool, dryRun: boolean): Promise<void> {
  // A unique index tolerates multiple NULLs, so a NULL session_id would never
  // conflict and every capture would insert a duplicate row. Measured 0 today.
  const nulls = await pool.query(
    `SELECT count(*) AS n FROM memory.session_transcripts WHERE session_id IS NULL`);
  const n = Number(nulls.rows[0].n);
  if (n > 0) {
    throw new Error(
      `stage-14: ${n} row(s) have a NULL session_id; resolve them before migrating ` +
      `(the upsert conflict target and the archive key are both session_id)`);
  }

  if (dryRun) {
    console.log("[stage-14][dry-run] lifecycle columns:\n" + SQL);
    console.log("[stage-14][dry-run] would then ALTER session_id SET NOT NULL (0 NULL rows)");
    return;
  }
  await pool.query(SQL);
  await pool.query(
    `ALTER TABLE memory.session_transcripts ALTER COLUMN session_id SET NOT NULL`);
  console.log("[stage-14] archive columns, processed, constraints and indexes applied");
}
