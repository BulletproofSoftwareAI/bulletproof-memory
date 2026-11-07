/**
 * Stage-15 / REQ-P2-001 — `memory.session_concepts`.
 *
 * The durable home of Session Concept Records (SCRs). After a transcript's
 * verbatim content is destroyed (D24 archive, then C17-gated purge) the SCR is
 * the ONLY surviving handle on what that session knew, which is why `scr_tsv`
 * is a stored generated column rather than an index-time expression: full-text
 * recall must keep working with the source gone.
 *
 * CISO conditions cited (P9 series):
 *   P9-C9  — `review_state` is the input to default-deny promotion. Nothing may
 *            reach `claude_memories` except `review_state='approved'`, so the
 *            column is NOT NULL with a domain CHECK and a conservative default
 *            of 'auto' (which does NOT authorise promotion).
 *   P9-C10 — `session_concepts` must be inside the replica sync script's SKIP_COLLECTIONS
 *            *before* the Qdrant collection exists. This migration creates only
 *            the POSTGRES table; it creates no Qdrant collection, so it cannot
 *            violate that ordering. The collection is B8's, gated on B0.
 *
 * Architecture: docs/architecture/2026-08-14-phase2-scr-pipeline-architecture.md §3.4
 *
 * Deliberately NO foreign key from `session_transcripts.scr_id` to this table
 * (§3.4): `ON DELETE SET NULL` would silently sever a tombstone's only pointer
 * to the surviving knowledge, and `ON DELETE RESTRICT` would make a review-queue
 * cleanup fail in a way nothing reports. House style is to COUNT rather than
 * constrain — `db.invariant_violations()` gains `scr_id_dangling` (§5.3, B6).
 */
import type { Pool } from "pg";

/** Columns the rest of Phase 2 names by hand; the guard below refuses a table missing any. */
export const REQUIRED_COLUMNS = [
  "id", "session_id", "project", "scr", "scr_version", "extractor",
  "review_state", "review_notes", "reviewed_at", "qdrant_id", "promoted_at",
  "valid_from", "valid_until", "created_at", "scr_tsv",
] as const;

export const SQL = `
CREATE TABLE IF NOT EXISTS memory.session_concepts (
  id            UUID PRIMARY KEY,
  session_id    TEXT NOT NULL,
  project       TEXT,
  scr           JSONB NOT NULL,
  scr_version   TEXT NOT NULL,
  extractor     TEXT,
  -- P9-C9: the default-deny gate reads this. 'auto' is NOT an authorisation.
  review_state  TEXT NOT NULL DEFAULT 'auto'
                CHECK (review_state IN ('auto','pending_review','approved','rejected')),
  review_notes  TEXT,
  reviewed_at   TIMESTAMPTZ,
  qdrant_id     UUID,
  promoted_at   TIMESTAMPTZ,
  valid_from    TIMESTAMPTZ NOT NULL DEFAULT now(),
  valid_until   TIMESTAMPTZ,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- After the source is destroyed this is the ONLY full-text handle on surviving
  -- knowledge. The 3-argument jsonb_to_tsvector with an explicit regconfig is
  -- IMMUTABLE, which a generated column requires. (The 2-argument form is only
  -- STABLE — it reads default_text_search_config — and would be rejected here.)
  scr_tsv       tsvector GENERATED ALWAYS AS
                  (jsonb_to_tsvector('english'::regconfig, scr, '["string"]'::jsonb)) STORED
);

-- R1 bi-temporal validity: exactly one OPEN record per session. Superseding CLOSES
-- the previous record (valid_until = now()); it never deletes it.
CREATE UNIQUE INDEX IF NOT EXISTS session_concepts_session_current_idx
  ON memory.session_concepts (session_id) WHERE valid_until IS NULL;
CREATE INDEX IF NOT EXISTS session_concepts_scr_gin
  ON memory.session_concepts USING gin (scr);
CREATE INDEX IF NOT EXISTS session_concepts_tsv_gin
  ON memory.session_concepts USING gin (scr_tsv);
CREATE INDEX IF NOT EXISTS session_concepts_review_idx
  ON memory.session_concepts (review_state);
-- Phase-2 addition: cmd_promote's candidate feed scans exactly this shape.
CREATE INDEX IF NOT EXISTS session_concepts_promotable_idx
  ON memory.session_concepts (created_at) WHERE valid_until IS NULL AND promoted_at IS NULL;
`;

export async function migrateSessionConcepts(pool: Pool, dryRun: boolean): Promise<void> {
  // G0: the generated column requires an IMMUTABLE generation expression. Assert
  // the 3-argument jsonb_to_tsvector really is immutable on THIS server rather
  // than letting CREATE TABLE fail with a generic "generation expression is not
  // immutable" that reads like a typo. provolatile: i=immutable, s=stable.
  const vol = await pool.query(
    `SELECT p.provolatile FROM pg_proc p
      WHERE p.proname = 'jsonb_to_tsvector' AND p.pronargs = 3`);
  if (vol.rowCount === 0) {
    throw new Error(
      "stage-15: 3-argument jsonb_to_tsvector(regconfig, jsonb, jsonb) not found; " +
      "session_concepts.scr_tsv cannot be generated");
  }
  if (vol.rows[0].provolatile !== "i") {
    throw new Error(
      `stage-15: jsonb_to_tsvector/3 is provolatile='${vol.rows[0].provolatile}', not 'i'; ` +
      "a STORED generated column requires an IMMUTABLE expression");
  }

  // G0b: `CREATE TABLE IF NOT EXISTS` is a silent no-op against a table that
  // already exists in a DIFFERENT shape. That would leave every later phase
  // reading columns that are not there, with the migration reporting success.
  const existing = await pool.query(
    `SELECT column_name FROM information_schema.columns
      WHERE table_schema = 'memory' AND table_name = 'session_concepts'`);
  if (existing.rowCount !== null && existing.rowCount > 0) {
    const have = new Set(existing.rows.map((r) => r.column_name as string));
    const missing = REQUIRED_COLUMNS.filter((c) => !have.has(c));
    if (missing.length > 0) {
      throw new Error(
        `stage-15: memory.session_concepts exists but is missing column(s): ` +
        `${missing.join(", ")} — resolve by hand; CREATE TABLE IF NOT EXISTS will not fix it`);
    }
    console.log("[stage-15] memory.session_concepts already present with the expected columns");
  }

  if (dryRun) {
    console.log("[stage-15][dry-run] session_concepts:\n" + SQL);
    return;
  }
  await pool.query(SQL);
  console.log("[stage-15] memory.session_concepts, generated tsvector and indexes applied");
}
