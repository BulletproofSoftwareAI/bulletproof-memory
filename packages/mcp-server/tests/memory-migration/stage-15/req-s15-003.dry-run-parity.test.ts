/**
 * REQ-P2-001 / req-s15-003 — dry-run == commit parity, then idempotency.
 *
 * The stage-14 parity pattern: snapshot every schema fact this migration could
 * touch, prove `--dry-run` changed NONE of them, then apply for real and prove
 * the declared target landed and that a SECOND apply is a no-op.
 *
 * !! THIS FILE APPLIES THE MIGRATION TO THE DATABASE IT IS POINTED AT (the third
 * !! phase runs `run-all.ts` in commit mode). It is deliberately NOT run by the
 * !! builder: schema mutation is an operator step, after review. Run it with
 * !! `npm run test:stage-15` at that point.
 *
 * Architecture §3.1 / §13.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { Pool } from "pg";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { pgEnv, exportPgEnvToProcess, tcpProbe } from "../stage-13/_helpers.js";

const run = promisify(execFile);

exportPgEnvToProcess();
const env = pgEnv();
const pool = new Pool({
  user: env.user, database: env.database, password: env.password,
  host: env.host, port: env.port, application_name: "stage-15-tests",
});

const REPO = process.cwd();
const RUNNER = "scripts/migrations/stage-15/run-all.ts";
const TABLES = ["session_transcripts", "session_concepts"];
let reachable = false;
/** Non-null when the suite cannot honestly run; the text names the precondition. */
let skipReason: string | null = null;

// This file's arrange step APPLIES the migration to the database it is pointed
// at. A header comment is not a gate: commit-mode apply requires an explicit env
// opt-in, so an `npm test`/`vitest run` sweep never mutates the schema.
const APPLY_ALLOWED = process.env.STAGE15_ALLOW_APPLY === "1";

beforeAll(async () => {
  reachable = await tcpProbe(env.host, env.port, 3000);
  if (reachable && !APPLY_ALLOWED) {
    reachable = false;
    skipReason =
      "STAGE15_ALLOW_APPLY is not set — this suite APPLIES the migration in commit mode. " +
      "Run deliberately: STAGE15_ALLOW_APPLY=1 npm run test:stage-15";
    console.error(
      "\n" + "!".repeat(72) +
      "\n!! STAGE-15 PARITY/APPLY TESTS SKIPPED: STAGE15_ALLOW_APPLY is not set." +
      "\n!! This suite applies the migration in commit mode. Run it deliberately:" +
      "\n!!   STAGE15_ALLOW_APPLY=1 npm run test:stage-15" +
      "\n" + "!".repeat(72) + "\n");
    return;
  }
  if (!reachable) {
    skipReason ??=
      `service unreachable: Postgres ${env.host}:${env.port} — NOTHING WAS VERIFIED. ` +
      "Run `source scripts/lifecycle-env.sh` and retry.";
    console.error(
      "\n" + "!".repeat(72) +
      "\n!! STAGE-15 TESTS SKIPPED: Postgres unreachable at " + env.host + ":" + env.port +
      "\n!! NOTHING WAS VERIFIED. Run `source scripts/lifecycle-env.sh` and retry." +
      "\n" + "!".repeat(72) + "\n");
  }
});

afterAll(async () => { await pool.end(); });

/**
 * Every schema fact stage-15 declares, ordered deterministically so the result
 * is comparable as one string. Anything the migration could add — a column, an
 * index, a constraint, a trigger — appears here or the parity claim is hollow.
 */
async function snapshot(): Promise<string> {
  const cols = await pool.query(
    `SELECT table_name, column_name, data_type, is_nullable, column_default,
            is_generated, generation_expression
       FROM information_schema.columns
      WHERE table_schema = 'memory' AND table_name = ANY($1)
      ORDER BY table_name, column_name`, [TABLES]);
  const idx = await pool.query(
    `SELECT tablename, indexname, indexdef FROM pg_indexes
      WHERE schemaname = 'memory' AND tablename = ANY($1)
      ORDER BY tablename, indexname`, [TABLES]);
  const cons = await pool.query(
    `SELECT c.relname AS table_name, con.conname, pg_get_constraintdef(con.oid) AS def
       FROM pg_constraint con
       JOIN pg_class c ON c.oid = con.conrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'memory' AND c.relname = ANY($1)
      ORDER BY c.relname, con.conname`, [TABLES]);
  const trg = await pool.query(
    `SELECT c.relname AS table_name, t.tgname, t.tgtype,
            pg_get_triggerdef(t.oid) AS def
       FROM pg_trigger t
       JOIN pg_class c ON c.oid = t.tgrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'memory' AND c.relname = ANY($1) AND NOT t.tgisinternal
      ORDER BY c.relname, t.tgname`, [TABLES]);
  return JSON.stringify(
    { columns: cols.rows, indexes: idx.rows, constraints: cons.rows, triggers: trg.rows },
    null, 1);
}

async function migrate(args: string[]): Promise<string> {
  const { stdout, stderr } = await run("npx", ["tsx", RUNNER, ...args], {
    cwd: REPO, env: process.env, maxBuffer: 8 * 1024 * 1024,
  });
  return stdout + stderr;
}

describe("stage-15 dry-run parity and idempotency", () => {
  it("changes NOTHING in dry-run mode", { timeout: 120_000 }, async (ctx) => {
    if (skipReason) ctx.skip(skipReason);
    const before = await snapshot();
    const out = await migrate(["--dry-run"]);
    expect(out).toContain("[stage-15] dry run complete");
    // The guards must still have run and reported — a dry run that skips its
    // pre-flight checks proves nothing about the commit run that follows it.
    expect(out).toMatch(/\[stage-15\] backfill will map \d+ -> 'archived'/);
    const after = await snapshot();
    expect(after).toBe(before);
  });

  it("never prints a credential", { timeout: 120_000 }, async (ctx) => {
    if (skipReason) ctx.skip(skipReason);
    const out = await migrate(["--dry-run"]);
    expect(out).not.toContain(env.password);
    expect(out).not.toMatch(/postgres(ql)?:\/\//);
  });

  it("applies the declared target in commit mode", { timeout: 120_000 }, async (ctx) => {
    if (skipReason) ctx.skip(skipReason);
    const out = await migrate([]);
    expect(out).toContain("[stage-15] migration complete");
    expect(out).toMatch(/\[stage-15\] backfill updated \d+ row\(s\) to 'archived'/);

    const snap = await snapshot();
    for (const fact of [
      "lifecycle_state", "purged_at", "scr_id", "scr_tsv",
      "session_transcripts_lifecycle_state_check",
      "session_transcripts_archive_state_agrees_check",
      "session_transcripts_purged_has_timestamp_check",
      "session_transcripts_scr_id_coherence_check",
      "session_transcripts_state_guard_trg",
      "session_concepts_session_current_idx",
      "session_transcripts_extract_feed_idx",
    ]) {
      expect(snap, `target fact absent after commit: ${fact}`).toContain(fact);
    }

    // The mapping is total: every archived row moved, nothing else did.
    const r = await pool.query(
      `SELECT count(*) FILTER (WHERE archived_at IS NOT NULL
                                 AND lifecycle_state <> 'archived') AS a,
              count(*) FILTER (WHERE archived_at IS NULL
                                 AND lifecycle_state = 'archived')  AS b
         FROM memory.session_transcripts`);
    expect(Number(r.rows[0].a)).toBe(0);
    expect(Number(r.rows[0].b)).toBe(0);
  });

  it("is idempotent — a second apply is a no-op", { timeout: 120_000 }, async (ctx) => {
    if (skipReason) ctx.skip(skipReason);
    const before = await snapshot();
    const out = await migrate([]);
    expect(out).toContain("[stage-15] migration complete");
    // The backfill's `AND lifecycle_state = 'captured'` guard is what makes this
    // 0: it can only ever promote a row still at the column default.
    expect(out).toContain("[stage-15] backfill updated 0 row(s) to 'archived'");
    expect(await snapshot()).toBe(before);
  });

  it("re-runs cleanly in dry-run after the migration has landed", { timeout: 120_000 }, async (ctx) => {
    if (skipReason) ctx.skip(skipReason);
    const before = await snapshot();
    const out = await migrate(["--dry-run"]);
    expect(out).toContain("[stage-15] dry run complete");
    expect(out).toContain("memory.session_concepts already present with the expected columns");
    expect(await snapshot()).toBe(before);
  });
});
