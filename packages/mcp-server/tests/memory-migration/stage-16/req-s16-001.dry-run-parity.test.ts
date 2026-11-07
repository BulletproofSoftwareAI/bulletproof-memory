/**
 * Stage-16 / adversarial finding P2 — dry-run == commit parity, then idempotency.
 *
 * The stage-15 parity pattern: snapshot every schema fact this migration could
 * touch, prove `--dry-run` changed NONE of them, then apply for real and prove
 * the declared target landed and that a SECOND apply is a no-op.
 *
 * !! THIS FILE APPLIES THE MIGRATION TO THE DATABASE IT IS POINTED AT. That is
 * !! gated on an explicit env opt-in and NOT on this comment: without the gate,
 * !! a bare `npx vitest run` sweep would apply the migration. Comments are not
 * !! gates.
 * !!
 * !!   STAGE16_ALLOW_APPLY=1 npm run test:stage-16
 * !!
 * !! Nothing here writes a ROW. The only mutations are the schema statements in
 * !! scripts/migrations/stage-16, and every behavioural claim below is read out
 * !! of the catalog rather than proved by inserting data into a table that
 * !! holds verbatim transcripts.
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
  host: env.host, port: env.port, application_name: "stage-16-tests",
});

const REPO = process.cwd();
const RUNNER = "scripts/migrations/stage-16/run-all.ts";
const TABLE = "session_transcripts";
let reachable = false;

const APPLY_ALLOWED = process.env.STAGE16_ALLOW_APPLY === "1";

beforeAll(async () => {
  reachable = await tcpProbe(env.host, env.port, 3000);
  if (reachable && !APPLY_ALLOWED) {
    reachable = false;
    console.error(
      "\n" + "!".repeat(72) +
      "\n!! STAGE-16 PARITY/APPLY TESTS SKIPPED: STAGE16_ALLOW_APPLY is not set." +
      "\n!! This suite applies the migration in commit mode. Run it deliberately:" +
      "\n!!   STAGE16_ALLOW_APPLY=1 npm run test:stage-16" +
      "\n" + "!".repeat(72) + "\n");
    return;
  }
  if (!reachable) {
    console.error(
      "\n" + "!".repeat(72) +
      "\n!! STAGE-16 TESTS SKIPPED: Postgres unreachable at " + env.host + ":" + env.port +
      "\n!! NOTHING WAS VERIFIED. Run `source scripts/lifecycle-env.sh` and retry." +
      "\n" + "!".repeat(72) + "\n");
  }
});

afterAll(async () => { await pool.end(); });

/**
 * Every schema fact stage-16 declares. Anything the migration could add — a
 * column, an index, a constraint — appears here or the parity claim is hollow.
 * Triggers are included even though this migration adds none: proving the
 * SHIPPED state guard is untouched is half of why these columns were chosen
 * over a sixth lifecycle state.
 */
async function snapshot(): Promise<string> {
  const cols = await pool.query(
    `SELECT column_name, data_type, is_nullable, column_default
       FROM information_schema.columns
      WHERE table_schema = 'memory' AND table_name = $1
      ORDER BY column_name`, [TABLE]);
  const idx = await pool.query(
    `SELECT indexname, indexdef FROM pg_indexes
      WHERE schemaname = 'memory' AND tablename = $1
      ORDER BY indexname`, [TABLE]);
  const cons = await pool.query(
    `SELECT con.conname, pg_get_constraintdef(con.oid) AS def
       FROM pg_constraint con
       JOIN pg_class c ON c.oid = con.conrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'memory' AND c.relname = $1
      ORDER BY con.conname`, [TABLE]);
  const trg = await pool.query(
    `SELECT t.tgname, pg_get_triggerdef(t.oid) AS def
       FROM pg_trigger t
       JOIN pg_class c ON c.oid = t.tgrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'memory' AND c.relname = $1 AND NOT t.tgisinternal
      ORDER BY t.tgname`, [TABLE]);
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

describe("stage-16 dry-run parity and idempotency", () => {
  it("changes NOTHING in dry-run mode", { timeout: 120_000 }, async () => {
    if (!reachable) return;
    const before = await snapshot();
    const out = await migrate(["--dry-run"]);
    expect(out).toContain("[stage-16] dry run complete");
    // The guards must still have run and reported: a dry run that skips its
    // pre-flight checks proves nothing about the commit run that follows it.
    expect(out).toMatch(/\[stage-16\] feeds today: \d+ captured, \d+ extracted/);
    expect(out).toMatch(/\[stage-16\] columns already present:/);
    const after = await snapshot();
    expect(after).toBe(before);
  });

  it("never prints a credential", { timeout: 120_000 }, async () => {
    if (!reachable) return;
    const out = await migrate(["--dry-run"]);
    expect(out).not.toContain(env.password);
    expect(out).not.toMatch(/postgres(ql)?:\/\//);
  });

  it("applies the declared target in commit mode", { timeout: 120_000 }, async () => {
    if (!reachable) return;
    const out = await migrate([]);
    expect(out).toContain("[stage-16] migration complete");

    const snap = await snapshot();
    for (const fact of [
      "extract_attempts", "verify_attempts", "parked_at", "park_reason",
      "session_transcripts_attempts_nonneg_check",
      "session_transcripts_park_reason_check",
      "session_transcripts_feed_attempts_idx",
    ]) {
      expect(snap).toContain(fact);
    }
  });

  it("starts every row at zero attempts, unparked", { timeout: 120_000 }, async () => {
    if (!reachable) return;
    // Read out of the catalog and the table, never written into either. The
    // absence of a backfill is the claim: an attempt that happened before there
    // was a counter cannot be charged to it.
    const defs = await pool.query(
      `SELECT column_name, column_default, is_nullable
         FROM information_schema.columns
        WHERE table_schema = 'memory' AND table_name = $1
          AND column_name = ANY($2) ORDER BY column_name`,
      [TABLE, ["extract_attempts", "verify_attempts", "parked_at", "park_reason"]]);
    const byName = Object.fromEntries(defs.rows.map(
      (r: { column_name: string; column_default: string | null; is_nullable: string }) =>
        [r.column_name, r]));
    expect(byName.extract_attempts.column_default).toContain("0");
    expect(byName.verify_attempts.column_default).toContain("0");
    expect(byName.extract_attempts.is_nullable).toBe("NO");
    expect(byName.verify_attempts.is_nullable).toBe("NO");
    expect(byName.parked_at.is_nullable).toBe("YES");

    const rows = await pool.query(
      `SELECT count(*) FILTER (WHERE extract_attempts <> 0 OR verify_attempts <> 0) AS charged,
              count(*) FILTER (WHERE parked_at IS NOT NULL) AS parked
         FROM memory.session_transcripts`);
    expect(Number(rows.rows[0].charged)).toBe(0);
    expect(Number(rows.rows[0].parked)).toBe(0);
  });

  it("leaves the shipped state guard exactly as it was", { timeout: 120_000 }, async () => {
    if (!reachable) return;
    // The reason these are columns and not a sixth lifecycle state: the trigger
    // that enforces the machine must not have to learn about a park.
    const trg = await pool.query(
      `SELECT pg_get_triggerdef(t.oid) AS def
         FROM pg_trigger t
         JOIN pg_class c ON c.oid = t.tgrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'memory' AND c.relname = $1
          AND t.tgname = 'session_transcripts_state_guard_trg'`, [TABLE]);
    expect(trg.rowCount).toBe(1);
    const src = await pool.query(
      `SELECT prosrc FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'memory' AND p.proname = 'session_transcripts_state_guard'`);
    expect(src.rows[0].prosrc).not.toContain("parked_at");
    expect(src.rows[0].prosrc).not.toContain("extract_attempts");
  });

  it("is idempotent: a second apply changes nothing", { timeout: 120_000 }, async () => {
    if (!reachable) return;
    const before = await snapshot();
    const out = await migrate([]);
    expect(out).toContain("[stage-16] migration complete");
    // The second run must SAY it found the columns already there, so a repeat
    // apply is visibly a repeat rather than looking like a first.
    expect(out).toMatch(/columns already present: extract_attempts, park_reason, parked_at, verify_attempts/);
    expect(await snapshot()).toBe(before);
  });
});
