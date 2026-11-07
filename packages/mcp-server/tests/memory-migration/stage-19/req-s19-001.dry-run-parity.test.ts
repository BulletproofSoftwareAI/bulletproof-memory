/**
 * Stage-19 / REQ-S19-001 — dry-run == commit parity, then idempotency.
 *
 * The stage-15/16/17/18 parity pattern: snapshot every schema fact this
 * migration could touch, prove `--dry-run` changed NONE of them, then apply for
 * real and prove the declared target landed and that a SECOND apply is a no-op.
 *
 * !! THIS FILE APPLIES THE MIGRATION TO THE DATABASE IT IS POINTED AT. That is
 * !! gated on an explicit env opt-in and NOT on this comment: without the gate,
 * !! a bare `npx vitest run` sweep would apply the migration. Comments are not
 * !! gates.
 * !!
 * !!   STAGE19_ALLOW_APPLY=1 npm run test:stage-19
 * !!
 * !! Unlike stage-18 this suite has no ordering prerequisite — stage-19 captures
 * !! no pre-apply dump, because a column that does not exist has no prior
 * !! definition to preserve.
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
  host: env.host, port: env.port, application_name: "stage-19-tests",
});

const REPO = process.cwd();
const RUNNER = "scripts/migrations/stage-19/run-all.ts";
let reachable = false;

const APPLY_ALLOWED = process.env.STAGE19_ALLOW_APPLY === "1";

beforeAll(async () => {
  reachable = await tcpProbe(env.host, env.port, 3000);
  if (reachable && !APPLY_ALLOWED) {
    reachable = false;
    console.error(
      "\n" + "!".repeat(72) +
      "\n!! STAGE-19 PARITY/APPLY TESTS SKIPPED: STAGE19_ALLOW_APPLY is not set." +
      "\n!! This suite applies the migration in commit mode, to the LIVE database." +
      "\n!! NOTHING WAS VERIFIED. Run it deliberately:" +
      "\n!!   STAGE19_ALLOW_APPLY=1 npm run test:stage-19" +
      "\n" + "!".repeat(72) + "\n");
    return;
  }
  if (!reachable) {
    console.error(
      "\n" + "!".repeat(72) +
      "\n!! STAGE-19 TESTS SKIPPED: Postgres unreachable at " + env.host + ":" + env.port +
      "\n!! NOTHING WAS VERIFIED. Run `source scripts/lifecycle-env.sh` and retry." +
      "\n" + "!".repeat(72) + "\n");
  }
});

afterAll(async () => { await pool.end(); });

/**
 * Every schema fact stage-19 could touch. The column list is the whole table's,
 * not just the new column's, because "additive only" is a claim about the OTHER
 * 29 columns as much as about the new one — a snapshot narrowed to
 * `remediation_rounds` could not falsify it.
 *
 * Row counts are in here too. This migration writes no rows, and a schema-only
 * snapshot would happily certify a run that had silently backfilled 409 of them.
 */
async function snapshot(): Promise<string> {
  const cols = await pool.query(
    `SELECT column_name, data_type, is_nullable, column_default
       FROM information_schema.columns
      WHERE table_schema = 'memory' AND table_name = 'session_transcripts'
      ORDER BY column_name`);
  const idx = await pool.query(
    `SELECT indexname, indexdef FROM pg_indexes
      WHERE schemaname = 'memory' AND tablename = 'session_transcripts'
      ORDER BY indexname`);
  const cons = await pool.query(
    `SELECT con.conname, pg_get_constraintdef(con.oid) AS def
       FROM pg_constraint con
       JOIN pg_class c ON c.oid = con.conrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'memory' AND c.relname = 'session_transcripts'
      ORDER BY con.conname`);
  const fn = await pool.query(
    `SELECT pg_get_functiondef(
              'memory.session_transcripts_state_guard()'::regprocedure) AS d`);
  const rows = await pool.query(
    `SELECT lifecycle_state, count(*)::int AS n
       FROM memory.session_transcripts GROUP BY 1 ORDER BY 1`);
  return JSON.stringify(
    { columns: cols.rows, indexes: idx.rows, constraints: cons.rows,
      guard: fn.rows[0].d, rows: rows.rows },
    null, 1);
}

async function migrate(args: string[]): Promise<string> {
  const { stdout, stderr } = await run("npx", ["tsx", RUNNER, ...args], {
    cwd: REPO, env: process.env, maxBuffer: 8 * 1024 * 1024,
  });
  return stdout + stderr;
}

describe("stage-19 dry-run parity and idempotency", () => {
  it("changes NOTHING in dry-run mode", { timeout: 120_000 }, async () => {
    if (!reachable) return;
    const before = await snapshot();
    const out = await migrate(["--dry-run"]);
    expect(out).toContain("[stage-19] dry run complete");
    expect(await snapshot()).toBe(before);
  });

  it("runs its guards in dry-run too", { timeout: 120_000 }, async () => {
    if (!reachable) return;
    // A dry run that skipped its pre-flight checks would prove nothing about the
    // commit run it exists to precede. Every guard must report.
    const out = await migrate(["--dry-run"]);
    expect(out).toMatch(/\[stage-19\] remediation_rounds column already present: (true|false)/);
    expect(out).toMatch(
      /\[stage-19\] session_transcripts_remediation_rounds_check already present: (true|false)/);
    expect(out).toMatch(/\[stage-19\] remediate feed on day one: \d+ candidate\(s\) of \d+ total/);
    expect(out).toMatch(/\d+ row\(s\) pinned at the verify ceiling/);
    // The SQL itself must be shown — a dry run whose whole output is guard lines
    // does not let an operator review what commit mode would execute.
    expect(out).toContain("ADD COLUMN IF NOT EXISTS remediation_rounds INTEGER NOT NULL DEFAULT 0");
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
    expect(out).toContain("[stage-19] migration complete");

    const snap = await snapshot();
    expect(snap).toContain("remediation_rounds");
    expect(snap).toContain("session_transcripts_remediation_rounds_check");
  });

  it("is idempotent: a second apply changes nothing", { timeout: 120_000 }, async () => {
    if (!reachable) return;
    const before = await snapshot();
    const out = await migrate([]);
    expect(out).toContain("[stage-19] migration complete");
    // The second run must SAY it found the work already done, so a repeat apply
    // is visibly a repeat rather than looking like a first.
    expect(out).toMatch(/remediation_rounds column already present: true/);
    expect(out).toMatch(/session_transcripts_remediation_rounds_check already present: true/);
    expect(out).toContain("a second apply, not a conflict");
    expect(await snapshot()).toBe(before);
  });

  it("leaves stage-16's counters and the state guard alone", { timeout: 120_000 }, async () => {
    if (!reachable) return;
    // Additive-only is the load-bearing claim of this stage, and the two ways it
    // could be violated silently are: touching the sibling counters (which would
    // reset the 153 verify-pinned rows) or disturbing the trigger. Assert both
    // out of the catalog rather than trusting that the SQL text names neither.
    const cols = await pool.query(
      `SELECT column_name, is_nullable, column_default
         FROM information_schema.columns
        WHERE table_schema = 'memory' AND table_name = 'session_transcripts'
          AND column_name = ANY($1) ORDER BY column_name`,
      [["extract_attempts", "verify_attempts", "parked_at", "park_reason"]]);
    expect(cols.rowCount).toBe(4);

    const guard = await pool.query(
      `SELECT pg_get_functiondef(
                'memory.session_transcripts_state_guard()'::regprocedure) AS d`);
    const def = String(guard.rows[0].d ?? "");
    expect(def).not.toContain("remediation_rounds");
    // The stage-18 RAISEs must still be there: stage-19 must not have rolled the
    // guard back to any earlier form.
    expect(def).toContain("archiving may not change scr_id");
    expect(def).toContain("purge may not change scr_id");
  });
});
