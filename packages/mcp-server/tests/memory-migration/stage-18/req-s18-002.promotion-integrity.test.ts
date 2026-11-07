/**
 * Stage-18 / REQ-S18-002 — the G-34 CHECK, proved BEHAVIOURALLY.
 *
 * Reading `pg_get_constraintdef` proves the text; it does not prove the server
 * enforces it on the shapes that matter. These tests hand the database the four
 * shapes the rule is about and check which ones it refuses.
 *
 * !! THIS FILE WRITES ROWS TO THE LIVE DATABASE (memory.session_concepts) and
 * !! applies the migration if it is not already applied. Gated on
 * !!   STAGE18_ALLOW_APPLY=1 npm run test:stage-18
 * !! Every row is tagged `s18-check-`, swept in beforeAll AND deleted in
 * !! afterAll. The sweep is keyed on REACHABILITY rather than on the write gate,
 * !! so a run that bailed out half way still cleans up on the next one.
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

const TAG = "s18-check-";
const CONSTRAINT = "session_concepts_promoted_is_approved_check";
let reachable = false;
let probed = false;

const APPLY_ALLOWED = process.env.STAGE18_ALLOW_APPLY === "1";

async function sweep(): Promise<void> {
  if (!probed) return;
  await pool.query("DELETE FROM memory.session_concepts WHERE session_id LIKE $1",
                   [TAG + "%"]);
}

beforeAll(async () => {
  probed = await tcpProbe(env.host, env.port, 3000);
  reachable = probed;
  if (reachable && !APPLY_ALLOWED) {
    reachable = false;
    console.error(
      "\n" + "!".repeat(72) +
      "\n!! STAGE-18 PROMOTION-INTEGRITY TESTS SKIPPED: STAGE18_ALLOW_APPLY is not set." +
      "\n!! This suite WRITES ROWS to the live memory.session_concepts and applies" +
      "\n!! the migration. NOTHING WAS VERIFIED about the G-34 CHECK. Run it as:" +
      "\n!!   STAGE18_ALLOW_APPLY=1 npm run test:stage-18" +
      "\n" + "!".repeat(72) + "\n");
  } else if (!reachable) {
    console.error(
      "\n" + "!".repeat(72) +
      "\n!! STAGE-18 TESTS SKIPPED: Postgres unreachable at " + env.host + ":" + env.port +
      "\n!! NOTHING WAS VERIFIED. Run `source scripts/lifecycle-env.sh` and retry." +
      "\n" + "!".repeat(72) + "\n");
  }
  await sweep();
  if (reachable) {
    await run("npx", ["tsx", "scripts/migrations/stage-18/run-all.ts"], {
      cwd: process.cwd(), env: process.env, maxBuffer: 8 * 1024 * 1024,
    });
  }
});

afterAll(async () => {
  await sweep();
  await pool.end();
});

/**
 * INSERT one record directly at a shape. `promoted_at` is set at INSERT rather
 * than reached by an UPDATE because the CHECK is a ROW constraint — it does not
 * care how the row got there, and asserting against the shortest path to the
 * shape keeps each test about one thing.
 */
async function insertRecord(name: string, reviewState: string,
                            promoted: boolean): Promise<void> {
  await pool.query(
    `INSERT INTO memory.session_concepts
       (id, session_id, project, scr, scr_version, review_state, promoted_at)
     VALUES (gen_random_uuid(), $1, '/tmp/s18',
             '{"scr_version": "1.1.0"}'::jsonb, '1.1.0', $2, $3)`,
    [TAG + name, reviewState, promoted ? new Date().toISOString() : null]);
}

describe("stage-18 promotion integrity (G-34 ruling A)", () => {
  it("refuses a promoted record that is not approved", { timeout: 60_000 }, async () => {
    if (!reachable) return;
    await expect(insertRecord("promoted-auto", "auto", true))
      .rejects.toThrow(new RegExp(CONSTRAINT));
  });

  it("refuses re-grading a promoted record", { timeout: 60_000 }, async () => {
    if (!reachable) return;
    // The path an operator would actually take: the record is legitimately
    // approved and promoted, and someone later changes their mind. The label
    // may not move, because the outcome cannot — the concept is already in
    // claude_memories and deleting it is C17/OQ-2-frozen.
    await insertRecord("regrade", "approved", true);
    await expect(pool.query(
      `UPDATE memory.session_concepts SET review_state = 'rejected'
        WHERE session_id = $1`, [TAG + "regrade"]))
      .rejects.toThrow(new RegExp(CONSTRAINT));

    const after = await pool.query(
      "SELECT review_state FROM memory.session_concepts WHERE session_id = $1",
      [TAG + "regrade"]);
    expect(after.rows[0].review_state).toBe("approved");
  });

  it("permits an approved promoted record", { timeout: 60_000 }, async () => {
    if (!reachable) return;
    // The legitimate shape still inserts. A constraint that also forbade the
    // correct row would be a bug that the two refusal tests above could not see.
    await insertRecord("promoted-approved", "approved", true);
    const r = await pool.query(
      "SELECT promoted_at, review_state FROM memory.session_concepts WHERE session_id = $1",
      [TAG + "promoted-approved"]);
    expect(r.rowCount).toBe(1);
    expect(r.rows[0].review_state).toBe("approved");
    expect(r.rows[0].promoted_at).not.toBeNull();
  });

  it("permits any review_state while promoted_at is NULL", { timeout: 60_000 }, async () => {
    if (!reachable) return;
    // The CHECK forecloses NOTHING upstream of promotion. `auto`, `pending_review`
    // and `rejected` are all ordinary states for an unpromoted record, and a
    // reviewer must remain free to move between them.
    for (const state of ["auto", "pending_review", "approved", "rejected"]) {
      await insertRecord(`unpromoted-${state}`, state, false);
    }
    await pool.query(
      `UPDATE memory.session_concepts SET review_state = 'rejected'
        WHERE session_id = $1`, [TAG + "unpromoted-approved"]);
    const r = await pool.query(
      "SELECT count(*)::int AS n FROM memory.session_concepts WHERE session_id LIKE $1",
      [TAG + "unpromoted-%"]);
    expect(r.rows[0].n).toBe(4);
  });

  it("the promotable index predicate matches _promotable", { timeout: 60_000 }, async () => {
    if (!reachable) return;
    const idx = await pool.query(
      `SELECT indexdef FROM pg_indexes
        WHERE schemaname = 'memory' AND indexname = 'session_concepts_promotable_idx'`);
    expect(idx.rowCount).toBe(1);
    const def = String(idx.rows[0].indexdef).replace(/\s+/g, " ");
    expect(def).toMatch(/valid_until IS NULL/);
    expect(def).toMatch(/promoted_at IS NULL/);
    expect(def).toMatch(/review_state = 'approved'/);
    // ... and it is no longer the stage-15 two-term form.
    expect(def).toContain("review_state");
  });
});
