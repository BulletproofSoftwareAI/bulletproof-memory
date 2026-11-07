/**
 * Stage-17 / REQ-P2-011 — dry-run == commit parity, then idempotency.
 *
 * The stage-15/16 parity pattern: snapshot every schema fact this migration
 * could touch, prove `--dry-run` changed NONE of them, then apply for real and
 * prove the declared target landed and that a SECOND apply is a no-op.
 *
 * !! THIS FILE APPLIES THE MIGRATION TO THE DATABASE IT IS POINTED AT. That is
 * !! gated on an explicit env opt-in and NOT on this comment: without the gate,
 * !! a bare `npx vitest run` sweep would apply the migration. Comments are not
 * !! gates.
 * !!
 * !!   STAGE17_ALLOW_APPLY=1 npm run test:stage-17
 * !!
 * !! THE SUPERVISED APPLY DOES NOT GO THROUGH THIS FILE. The proof runs through
 * !! the direct-import container harness, as stage-16 does. The stage-13 loader
 * !! (tests/memory-migration/stage-13/_helpers.ts exportPgEnvToProcess()) keeps
 * !! a CLAUDE_MEMORY_PG_* value that is already set, so an opt-in run applies to
 * !! the database it was given.
 * !!
 * !! Nothing here writes a ROW. The only mutations are the schema statements in
 * !! scripts/migrations/stage-17, and every behavioural claim below is read out
 * !! of the catalog rather than proved by inserting data.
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
  host: env.host, port: env.port, application_name: "stage-17-tests",
});

const REPO = process.cwd();
const RUNNER = "scripts/migrations/stage-17/run-all.ts";
const TABLE = "session_concepts";
let reachable = false;

const APPLY_ALLOWED = process.env.STAGE17_ALLOW_APPLY === "1";

beforeAll(async () => {
  reachable = await tcpProbe(env.host, env.port, 3000);
  if (reachable && !APPLY_ALLOWED) {
    reachable = false;
    console.error(
      "\n" + "!".repeat(72) +
      "\n!! STAGE-17 PARITY/APPLY TESTS SKIPPED: STAGE17_ALLOW_APPLY is not set." +
      "\n!! This suite applies the migration in commit mode. Run it deliberately:" +
      "\n!!   STAGE17_ALLOW_APPLY=1 npm run test:stage-17" +
      "\n" + "!".repeat(72) + "\n");
    return;
  }
  if (!reachable) {
    console.error(
      "\n" + "!".repeat(72) +
      "\n!! STAGE-17 TESTS SKIPPED: Postgres unreachable at " + env.host + ":" + env.port +
      "\n!! NOTHING WAS VERIFIED. Run `source scripts/lifecycle-env.sh` and retry." +
      "\n" + "!".repeat(72) + "\n");
  }
});

afterAll(async () => { await pool.end(); });

/**
 * Every schema fact stage-17 declares. Anything the migration could add — a
 * column, an index, a constraint — appears here or the parity claim is hollow.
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
  return JSON.stringify({ columns: cols.rows, indexes: idx.rows, constraints: cons.rows },
                        null, 1);
}

/** The transcript table must be untouched by all of this (OQ-3). */
async function transcriptSnapshot(): Promise<string> {
  const cols = await pool.query(
    `SELECT column_name, data_type FROM information_schema.columns
      WHERE table_schema = 'memory' AND table_name = 'session_transcripts'
      ORDER BY column_name`);
  return JSON.stringify(cols.rows, null, 1);
}

async function migrate(args: string[]): Promise<string> {
  const { stdout, stderr } = await run("npx", ["tsx", RUNNER, ...args], {
    cwd: REPO, env: process.env, maxBuffer: 8 * 1024 * 1024,
  });
  return stdout + stderr;
}

describe("stage-17 dry-run parity and idempotency", () => {
  it("changes NOTHING in dry-run mode", { timeout: 120_000 }, async () => {
    if (!reachable) return;
    const before = await snapshot();
    const out = await migrate(["--dry-run"]);
    expect(out).toContain("[stage-17] dry run complete");
    // The guards must still have run and reported: a dry run that skips its
    // pre-flight checks proves nothing about the commit run that follows it.
    expect(out).toMatch(/\[stage-17\] records today: \d+ current/);
    expect(out).toMatch(/\[stage-17\] columns already present:/);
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
    expect(out).toContain("[stage-17] migration complete");

    const snap = await snapshot();
    for (const fact of [
      "verified_at", "verification",
      "session_concepts_verified_has_provenance_check",
      "session_concepts_unverified_idx",
    ]) {
      expect(snap).toContain(fact);
    }
  });

  it("refuses a verification claim with no provenance", { timeout: 120_000 }, async () => {
    if (!reachable) return;
    // Read out of the catalog, not proved by inserting a row: session_concepts
    // holds model-authored records derived from transcripts, and this suite
    // does not write data into it.
    const cons = await pool.query(
      `SELECT pg_get_constraintdef(con.oid) AS def
         FROM pg_constraint con
         JOIN pg_class c ON c.oid = con.conrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'memory' AND c.relname = $1
          AND con.conname = 'session_concepts_verified_has_provenance_check'`, [TABLE]);
    expect(cons.rowCount).toBe(1);
    const def = cons.rows[0].def.replace(/\s+/g, " ");
    expect(def).toContain("verified_at IS NULL");
    expect(def).toContain("verification IS NOT NULL");
  });

  it("starts every record unverified — there is deliberately no backfill",
     { timeout: 120_000 }, async () => {
    if (!reachable) return;
    const defs = await pool.query(
      `SELECT column_name, is_nullable, column_default
         FROM information_schema.columns
        WHERE table_schema = 'memory' AND table_name = $1
          AND column_name = ANY($2) ORDER BY column_name`,
      [TABLE, ["verified_at", "verification"]]);
    for (const r of defs.rows) {
      expect(r.is_nullable).toBe("YES");
      expect(r.column_default).toBeNull();
    }
    const rows = await pool.query(
      `SELECT count(*) FILTER (WHERE verified_at IS NOT NULL) AS stamped
         FROM memory.session_concepts`);
    expect(Number(rows.rows[0].stamped)).toBe(0);
  });

  it("leaves memory.session_transcripts completely untouched (OQ-3)",
     { timeout: 120_000 }, async () => {
    if (!reachable) return;
    // The row does not move, and it does not GROW either. This migration is the
    // structural half of that promise; the zero-writes test on the Python side
    // is the behavioural half.
    const before = await transcriptSnapshot();
    await migrate([]);
    expect(await transcriptSnapshot()).toBe(before);
  });

  it("is idempotent: a second apply changes nothing", { timeout: 120_000 }, async () => {
    if (!reachable) return;
    const before = await snapshot();
    const out = await migrate([]);
    expect(out).toContain("[stage-17] migration complete");
    // The second run must SAY it found the columns already there, so a repeat
    // apply is visibly a repeat rather than looking like a first.
    expect(out).toMatch(/columns already present: verification, verified_at/);
    expect(await snapshot()).toBe(before);
  });
});
