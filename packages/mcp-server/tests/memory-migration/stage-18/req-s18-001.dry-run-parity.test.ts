/**
 * Stage-18 / REQ-S18-001 — dry-run == commit parity, then idempotency.
 *
 * The stage-15/16/17 parity pattern: snapshot every schema fact this migration
 * could touch, prove `--dry-run` changed NONE of them, then apply for real and
 * prove the declared target landed and that a SECOND apply is a no-op.
 *
 * !! THIS FILE APPLIES THE MIGRATION TO THE DATABASE IT IS POINTED AT. That is
 * !! gated on an explicit env opt-in and NOT on this comment: without the gate,
 * !! a bare `npx vitest run` sweep would apply the migration. Comments are not
 * !! gates.
 * !!
 * !!   STAGE18_ALLOW_APPLY=1 npm run test:stage-18
 * !!
 * !! ORDER MATTERS AND IS NOT NEGOTIABLE. The commit-mode tests here CANNOT
 * !! pass until scripts/migrations/stage-18/rollback/state-guard-stage15.sql has
 * !! been captured and committed, because the drift gate FAILS CLOSED without
 * !! it. The capture comes before this suite in the supervised sequence: if you
 * !! are seeing "the pre-apply dump is missing", you are running this out of
 * !! order, not looking at a bug.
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
  host: env.host, port: env.port, application_name: "stage-18-tests",
});

const REPO = process.cwd();
const RUNNER = "scripts/migrations/stage-18/run-all.ts";
let reachable = false;

const APPLY_ALLOWED = process.env.STAGE18_ALLOW_APPLY === "1";

beforeAll(async () => {
  reachable = await tcpProbe(env.host, env.port, 3000);
  if (reachable && !APPLY_ALLOWED) {
    reachable = false;
    console.error(
      "\n" + "!".repeat(72) +
      "\n!! STAGE-18 PARITY/APPLY TESTS SKIPPED: STAGE18_ALLOW_APPLY is not set." +
      "\n!! This suite applies the migration in commit mode, to the LIVE database." +
      "\n!! NOTHING WAS VERIFIED. Run it deliberately, and only as step 7 of the" +
      "\n!! plan's supervised sequence:" +
      "\n!!   STAGE18_ALLOW_APPLY=1 npm run test:stage-18" +
      "\n" + "!".repeat(72) + "\n");
    return;
  }
  if (!reachable) {
    console.error(
      "\n" + "!".repeat(72) +
      "\n!! STAGE-18 TESTS SKIPPED: Postgres unreachable at " + env.host + ":" + env.port +
      "\n!! NOTHING WAS VERIFIED. Run `source scripts/lifecycle-env.sh` and retry." +
      "\n" + "!".repeat(72) + "\n");
  }
});

afterAll(async () => { await pool.end(); });

/**
 * Every schema fact stage-18 declares, plus the function body it retypes.
 * Anything the migration could change appears here or the parity claim is
 * hollow — and the function definition is in the snapshot precisely because
 * `CREATE OR REPLACE` can lose an edge without touching a single catalog row
 * that a columns/indexes/constraints diff would notice.
 */
async function snapshot(): Promise<string> {
  const cols = await pool.query(
    `SELECT column_name, data_type, is_nullable, column_default
       FROM information_schema.columns
      WHERE table_schema = 'memory' AND table_name = 'session_concepts'
      ORDER BY column_name`);
  const idx = await pool.query(
    `SELECT indexname, indexdef FROM pg_indexes
      WHERE schemaname = 'memory' AND tablename = 'session_concepts'
      ORDER BY indexname`);
  const cons = await pool.query(
    `SELECT con.conname, pg_get_constraintdef(con.oid) AS def
       FROM pg_constraint con
       JOIN pg_class c ON c.oid = con.conrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'memory' AND c.relname = 'session_concepts'
      ORDER BY con.conname`);
  const fn = await pool.query(
    `SELECT pg_get_functiondef(
              'memory.session_transcripts_state_guard()'::regprocedure) AS d`);
  return JSON.stringify(
    { columns: cols.rows, indexes: idx.rows, constraints: cons.rows, guard: fn.rows[0].d },
    null, 1);
}

async function migrate(args: string[]): Promise<string> {
  const { stdout, stderr } = await run("npx", ["tsx", RUNNER, ...args], {
    cwd: REPO, env: process.env, maxBuffer: 8 * 1024 * 1024,
  });
  return stdout + stderr;
}

describe("stage-18 dry-run parity and idempotency", () => {
  it("changes NOTHING in dry-run mode", { timeout: 120_000 }, async () => {
    if (!reachable) return;
    const before = await snapshot();
    const out = await migrate(["--dry-run"]);
    expect(out).toContain("[stage-18] dry run complete");
    expect(await snapshot()).toBe(before);
  });

  it("runs its guards in dry-run too", { timeout: 120_000 }, async () => {
    if (!reachable) return;
    // A dry run that skipped its pre-flight checks would prove nothing about
    // the commit run it exists to precede. Every guard must report.
    const out = await migrate(["--dry-run"]);
    expect(out).toMatch(/\[stage-18\] promoted records that are not approved: \d+/);
    expect(out).toMatch(/\[stage-18\] records today: \d+ current of \d+ total/);
    expect(out).toMatch(/promotable window under the new predicate: \d+/);
    expect(out).toMatch(/\[stage-18\] session_concepts_promotable_idx/);
    expect(out).toMatch(/\[stage-18\] stage-15 markers present in the live guard: \d+\/8/);
    expect(out).toMatch(/\[stage-18\] rows with a movable pointer/);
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
    expect(out).toContain("[stage-18] migration complete");

    const snap = await snapshot();
    for (const fact of [
      "session_concepts_promoted_is_approved_check",
      "session_concepts_promotable_idx",
      "archiving may not change scr_id",
      "purge may not change scr_id",
    ]) {
      expect(snap).toContain(fact);
    }
  });

  it("is idempotent: a second apply changes nothing", { timeout: 120_000 }, async () => {
    if (!reachable) return;
    const before = await snapshot();
    const out = await migrate([]);
    expect(out).toContain("[stage-18] migration complete");
    // The second run must SAY it found the work already done, so a repeat apply
    // is visibly a repeat rather than looking like a first.
    expect(out).toMatch(/promotable index already carries the approved term: true/);
    expect(out).toMatch(/promoted_is_approved CHECK already present: true/);
    expect(out).toMatch(/live guard already carries the scr_id RAISEs: true/);
    expect(await snapshot()).toBe(before);
  });
});
