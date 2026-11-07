import type { Pool } from "pg";

export async function dropEpisodesFullTranscript(pool: Pool, dryRun: boolean): Promise<void> {
  const exists = await pool.query(
    `SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'memory' AND table_name = 'episodes'
        AND column_name = 'full_transcript'`);
  if (exists.rowCount === 0) {
    console.log("[stage-14] episodes.full_transcript already absent");
    return;
  }
  // Refuse to drop a column that unexpectedly holds data. The spec measured 6
  // rows, all NULL; anything else means something started filling it and the
  // drop would destroy verbatim text with no archive.
  const r = await pool.query(
    `SELECT count(*) AS n FROM memory.episodes WHERE full_transcript IS NOT NULL`);
  const n = Number(r.rows[0].n);
  if (n > 0) {
    throw new Error(`stage-14: refusing to drop episodes.full_transcript — ${n} non-null rows`);
  }
  if (dryRun) {
    console.log("[stage-14][dry-run] would drop episodes.full_transcript (0 non-null rows)");
    return;
  }
  await pool.query(`ALTER TABLE memory.episodes DROP COLUMN full_transcript`);
  console.log("[stage-14] episodes.full_transcript dropped");
}
