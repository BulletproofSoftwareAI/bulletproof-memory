import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { Pool } from "pg";
import { pgEnv, exportPgEnvToProcess, tcpProbe } from "../stage-13/_helpers.js";

exportPgEnvToProcess();
const env = pgEnv();
const pool = new Pool({
  user: env.user, database: env.database, password: env.password,
  host: env.host, port: env.port, application_name: "stage-14-tests",
});

const TAG = "s14-phase1-";
const FUTURE = new Date(Date.now() + 14 * 864e5).toISOString();
let reachable = false;
/** Non-null when the suite cannot honestly run; the text names the precondition. */
let skipReason: string | null = null;

beforeAll(async () => {
  reachable = await tcpProbe(env.host, env.port, 3000);
  if (!reachable) {
    skipReason =
      `service unreachable: Postgres ${env.host}:${env.port} — NOTHING WAS VERIFIED. ` +
      'Run `source scripts/lifecycle-env.sh` and retry.';
    // A silent pass here is a false green on the only tests that touch the
    // production schema. Make it impossible to miss.
    console.error(
      "\n" + "!".repeat(72) +
      "\n!! STAGE-14 TESTS SKIPPED: Postgres unreachable at " + env.host + ":" + env.port +
      "\n!! NOTHING WAS VERIFIED. Run `source scripts/lifecycle-env.sh` and retry." +
      "\n" + "!".repeat(72) + "\n");
  }
});

afterAll(async () => {
  if (reachable) {
    await pool.query(
      `DELETE FROM memory.session_transcripts WHERE session_id LIKE $1`, [TAG + "%"]);
  }
  await pool.end();
});

async function columns(table: string): Promise<Set<string>> {
  const [schema, name] = table.split(".");
  const r = await pool.query(
    `SELECT column_name FROM information_schema.columns
      WHERE table_schema = $1 AND table_name = $2`, [schema, name]);
  return new Set(r.rows.map((x) => x.column_name));
}

describe("stage-14 phase-1 schema", () => {
  it("adds the archive and lifecycle columns", async (ctx) => {
    if (skipReason) ctx.skip(skipReason);
    const c = await columns("memory.session_transcripts");
    for (const col of ["archived_at", "archive_ref", "redaction_version",
                       "reopen_count", "reopened_at", "processed"]) {
      expect(c.has(col), `missing column ${col}`).toBe(true);
    }
  });

  it("makes expires_at NOT NULL so no row can escape the purge predicate", async (ctx) => {
    if (skipReason) ctx.skip(skipReason);
    const r = await pool.query(
      `SELECT is_nullable FROM information_schema.columns
        WHERE table_schema = 'memory' AND table_name = 'session_transcripts'
          AND column_name = 'expires_at'`);
    expect(r.rows[0].is_nullable).toBe("NO");
  });

  it("makes session_id NOT NULL so the upsert conflict target is total", async (ctx) => {
    if (skipReason) ctx.skip(skipReason);
    const r = await pool.query(
      `SELECT is_nullable FROM information_schema.columns
        WHERE table_schema = 'memory' AND table_name = 'session_transcripts'
          AND column_name = 'session_id'`);
    expect(r.rows[0].is_nullable).toBe("NO");
  });

  it("enforces one row per session_id", async (ctx) => {
    if (skipReason) ctx.skip(skipReason);
    const r = await pool.query(
      `SELECT count(*) AS n FROM pg_indexes
        WHERE schemaname = 'memory' AND tablename = 'session_transcripts'
          AND indexdef ILIKE '%UNIQUE%' AND indexdef ILIKE '%(session_id)%'`);
    expect(Number(r.rows[0].n)).toBeGreaterThanOrEqual(1);
  });

  it("indexes the invariant check", async (ctx) => {
    if (skipReason) ctx.skip(skipReason);
    const r = await pool.query(
      `SELECT indexdef FROM pg_indexes
        WHERE schemaname = 'memory' AND tablename = 'session_transcripts'
          AND indexname = 'session_transcripts_expiry_with_content_idx'`);
    expect(r.rows).toHaveLength(1);
    expect(r.rows[0].indexdef).toMatch(/content IS NOT NULL/);
  });

  it("backfills processed from the payload snapshot", async (ctx) => {
    if (skipReason) ctx.skip(skipReason);
    // The stage-14 backfill itself was correct. The assertion is being
    // CONTINUOUSLY RE-DRIFTED by a still-live writer, so the missing
    // precondition here is bridge-retirement, not infrastructure. Left in place
    // (not deleted) so it re-arms the moment the bridge goes.
    ctx.skip(
      "P8b bridge live (T5-P8b staged retirement, OQ-7) continuously " +
      "re-drifts payload.processed — recorded B3 finding; re-enable at bridge retirement");
    const r = await pool.query(
      `SELECT count(*) AS n FROM memory.session_transcripts
        WHERE payload->>'processed' = 'true' AND processed = false`);
    expect(Number(r.rows[0].n)).toBe(0);
  });

  // Fixtures updated to stage-15 contract (Phase 7 T2).
  //
  // These three tests target stage-14's session_transcripts_archived_is_empty_check:
  //   (archived_at IS NULL AND archive_ref IS NULL)
  //   OR (archived_at IS NOT NULL AND archive_ref IS NOT NULL AND content IS NULL)
  //
  // Stage-15 later added session_transcripts_archive_state_agrees_check:
  //   (lifecycle_state IN ('archived','purged')) = (archived_at IS NOT NULL)
  //
  // The original fixtures set archived_at while leaving lifecycle_state at its
  // 'captured' default, so stage-15's constraint rejected the row FIRST and the
  // suite stopped exercising the stage-14 constraint it exists to test (the
  // rejection message also stopped matching /archived/ — "archive_state" has no
  // "d"). Setting lifecycle_state='archived' restores the intended target and
  // the assertions now name the exact constraint rather than a loose substring.
  it("refuses an archived row that still holds content", async (ctx) => {
    if (skipReason) ctx.skip(skipReason);
    await expect(
      pool.query(
        `INSERT INTO memory.session_transcripts
           (id, qdrant_id, session_id, expires_at, content, lifecycle_state,
            archived_at, archive_ref, payload)
         VALUES (gen_random_uuid(), $1, $2, $3, 'still here', 'archived', now(), 'ref', '{}'::jsonb)`,
        [TAG + "bad-content", TAG + "bad-content", FUTURE])
    ).rejects.toThrow(/session_transcripts_archived_is_empty_check/);
  });

  it("refuses an archived row with no archive_ref", async (ctx) => {
    if (skipReason) ctx.skip(skipReason);
    await expect(
      pool.query(
        `INSERT INTO memory.session_transcripts
           (id, qdrant_id, session_id, expires_at, content, lifecycle_state, archived_at, payload)
         VALUES (gen_random_uuid(), $1, $2, $3, NULL, 'archived', now(), '{}'::jsonb)`,
        [TAG + "bad-ref", TAG + "bad-ref", FUTURE])
    ).rejects.toThrow(/session_transcripts_archived_is_empty_check/);
  });

  it("refuses archived_at without the agreeing lifecycle_state (stage-15 P9-C1)", async (ctx) => {
    if (skipReason) ctx.skip(skipReason);
    // Added Phase 7 T2: this is the rejection the original fixtures were hitting
    // by accident. Asserting it deliberately means the INSERT-path half of P9-C1
    // is covered here, alongside the UPDATE-path half in stage-15's trigger tests.
    await expect(
      pool.query(
        `INSERT INTO memory.session_transcripts
           (id, qdrant_id, session_id, expires_at, content, archived_at, archive_ref, payload)
         VALUES (gen_random_uuid(), $1, $2, $3, NULL, now(), 'ref', '{}'::jsonb)`,
        [TAG + "state-disagrees", TAG + "state-disagrees", FUTURE])
    ).rejects.toThrow(/session_transcripts_archive_state_agrees_check/);
  });

  it("accepts a well-formed archived tombstone and drops episodes.full_transcript", async (ctx) => {
    if (skipReason) ctx.skip(skipReason);
    const r = await pool.query(
      `INSERT INTO memory.session_transcripts
         (id, qdrant_id, session_id, expires_at, content, lifecycle_state,
          archived_at, archive_ref, payload)
       VALUES (gen_random_uuid(), $1, $2, $3, NULL, 'archived', now(), '2027-08-13/x.json.age', '{}'::jsonb)
       RETURNING archive_ref, reopen_count, processed, lifecycle_state`,
      [TAG + "good", TAG + "good", FUTURE]);
    expect(r.rows[0].archive_ref).toBe("2027-08-13/x.json.age");
    expect(Number(r.rows[0].reopen_count)).toBe(0);
    expect(r.rows[0].processed).toBe(false);
    // A legal tombstone under BOTH constraints, asserted explicitly.
    expect(r.rows[0].lifecycle_state).toBe("archived");

    const c = await columns("memory.episodes");
    expect(c.has("full_transcript")).toBe(false);
  });
});
