/**
 * Stage-19 / REQ-S19-002 — the counter behaves like a counter, and the ceiling
 * cannot be escaped.
 *
 * REQ-S19-001 proves the catalog says the right words. This file proves the
 * database ENFORCES them, which is not the same claim: a CHECK added `NOT VALID`
 * has an identical `pg_get_constraintdef` and rejects nothing on existing rows,
 * and a column whose default is a string `'0'` reads plausibly in
 * `information_schema` and still breaks `remediation_rounds < 3`.
 *
 * WHY THE NEGATIVE CASE MATTERS AT ALL. The counter is a CEILING, so the way it
 * fails open is downward: one `remediation_rounds = -5` buys a row eight more
 * rounds of verbatim-transcript egress to the extractor. That is the entire
 * reason the CHECK exists — the shipped writer only ever adds 1 or sets 0, so
 * the constraint is aimed at a FUTURE writer, and a test is how a constraint
 * aimed at the future gets checked in the present.
 *
 * !! THIS FILE WRITES ROWS TO THE LIVE memory.session_transcripts. Gated on
 * !! STAGE19_ALLOW_APPLY=1. Every row is tagged `s19-t1-`, swept in beforeAll
 * !! AND deleted in afterAll, keyed on reachability rather than on the write
 * !! gate. It never reads, updates or deletes a row it did not create: the
 * !! DELETEs are `session_id LIKE 's19-t1-%'`.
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

const TAG = "s19-t1-";
let reachable = false;
let probed = false;

const APPLY_ALLOWED = process.env.STAGE19_ALLOW_APPLY === "1";

async function sweep(): Promise<void> {
  if (!probed) return;
  await pool.query("DELETE FROM memory.session_transcripts WHERE session_id LIKE $1",
                   [TAG + "%"]);
}

/**
 * One synthetic `captured` row.
 *
 * WHY `captured` AND NOT `extracted`, WHICH IS THE FEED'S ACTUAL STATE.
 * `session_transcripts_scr_id_coherence_check` requires `scr_id IS NOT NULL` for
 * `extracted` and `verified`, so an `extracted` fixture would have to insert a
 * `memory.session_concepts` row as well and sweep two tables. That buys nothing
 * here: `remediation_rounds` is ORTHOGONAL to `lifecycle_state` — no constraint,
 * trigger edge or default couples them — so every claim below holds identically
 * on a `captured` row, and the state-guard case (path (0)'s early RETURN NEW) is
 * if anything a stronger test on `captured`, because that is the live capture
 * hot path. The one test that genuinely needs the `extracted` shape is the feed
 * predicate, and it asserts against the REAL 409-row table rather than a
 * fixture.
 *
 * Keeping the fixture to one table also keeps the sweep to one DELETE, which is
 * the whole reason it can be stated as "this suite never touches a row it did
 * not create".
 */
async function insertRow(suffix: string): Promise<string> {
  const sid = TAG + suffix;
  await pool.query(
    `INSERT INTO memory.session_transcripts
       (id, qdrant_id, session_id, project, content, message_count,
        user_message_count, has_corrections, has_decisions, extraction_tier,
        recorded_at, expires_at, redaction_version, processed, payload,
        lifecycle_state, scr_id, reopen_count)
     VALUES (gen_random_uuid(), $1, $1, '/tmp/s19', 'synthetic verbatim text', 4, 2,
             false, false, 'thorough', now() - interval '30 days',
             now() + interval '30 days', '1.2.0', false, '{}'::jsonb,
             'captured', NULL, 0)`,
    [sid]);
  return sid;
}

async function roundsOf(sid: string): Promise<number> {
  const r = await pool.query(
    "SELECT remediation_rounds FROM memory.session_transcripts WHERE session_id = $1", [sid]);
  return Number(r.rows[0].remediation_rounds);
}

beforeAll(async () => {
  probed = await tcpProbe(env.host, env.port, 3000);
  reachable = probed;
  if (reachable && !APPLY_ALLOWED) {
    reachable = false;
    console.error(
      "\n" + "!".repeat(72) +
      "\n!! STAGE-19 COUNTER TESTS SKIPPED: STAGE19_ALLOW_APPLY is not set." +
      "\n!! This suite WRITES ROWS to the live memory.session_transcripts and" +
      "\n!! applies the migration. NOTHING WAS VERIFIED — including whether the" +
      "\n!! ceiling can be escaped by a negative counter. Run:" +
      "\n!!   STAGE19_ALLOW_APPLY=1 npm run test:stage-19" +
      "\n" + "!".repeat(72) + "\n");
  } else if (!reachable) {
    console.error(
      "\n" + "!".repeat(72) +
      "\n!! STAGE-19 TESTS SKIPPED: Postgres unreachable at " + env.host + ":" + env.port +
      "\n!! NOTHING WAS VERIFIED. Run `source scripts/lifecycle-env.sh` and retry." +
      "\n" + "!".repeat(72) + "\n");
  }
  await sweep();
  if (reachable) {
    await run("npx", ["tsx", "scripts/migrations/stage-19/run-all.ts"], {
      cwd: process.cwd(), env: process.env, maxBuffer: 8 * 1024 * 1024,
    });
  }
});

afterAll(async () => {
  await sweep();
  await pool.end();
});

describe("stage-19 remediation_rounds behaviour", () => {
  it("a new row starts at 0 rounds without naming the column", { timeout: 60_000 }, async () => {
    if (!reachable) return;
    // The INSERT above lists 18 columns and `remediation_rounds` is not among
    // them. This is the capture path's shape, and the DEFAULT is what makes T1
    // eligible on day one with no backfill.
    const sid = await insertRow("default");
    expect(await roundsOf(sid)).toBe(0);
  });

  it("rejects NULL — a NULL ceiling term is fail-OPEN", { timeout: 60_000 }, async () => {
    if (!reachable) return;
    // `remediation_rounds < 3` against NULL evaluates to NULL, which drops the
    // row from the feed silently rather than erroring. NOT NULL is what stops
    // that being reachable.
    const sid = await insertRow("null");
    await expect(pool.query(
      "UPDATE memory.session_transcripts SET remediation_rounds = NULL WHERE session_id = $1",
      [sid])).rejects.toThrow(/null value|not-null/i);
    expect(await roundsOf(sid)).toBe(0);
  });

  it("rejects a negative counter — the ceiling cannot be escaped", { timeout: 60_000 },
     async () => {
    if (!reachable) return;
    const sid = await insertRow("negative");
    await expect(pool.query(
      "UPDATE memory.session_transcripts SET remediation_rounds = -5 WHERE session_id = $1",
      [sid])).rejects.toThrow(/session_transcripts_remediation_rounds_check/);
    expect(await roundsOf(sid)).toBe(0);
  });

  it("accepts 0 and counts upward", { timeout: 60_000 }, async () => {
    if (!reachable) return;
    // 0 must be ACCEPTED, not merely not-negative: `>= 0` and `> 0` differ by
    // exactly the value every row starts at, and a `> 0` constraint would make
    // the whole table unwritable.
    const sid = await insertRow("bump");
    for (const expected of [1, 2, 3]) {
      await pool.query(
        `UPDATE memory.session_transcripts
            SET remediation_rounds = remediation_rounds + 1
          WHERE session_id = $1`, [sid]);
      expect(await roundsOf(sid)).toBe(expected);
    }
    // And past the ceiling: the CHECK bounds the counter from BELOW only. The
    // ceiling itself is a run-time value (LIFECYCLE_REMEDIATION_ROUND_CEILING)
    // enforced by the feed predicate, which is why it cannot appear here.
    await pool.query(
      `UPDATE memory.session_transcripts SET remediation_rounds = 99 WHERE session_id = $1`,
      [sid]);
    expect(await roundsOf(sid)).toBe(99);
  });

  it("writing the counter does not trip the state guard", { timeout: 60_000 }, async () => {
    if (!reachable) return;
    // The additive-only claim in the migration header rests on this: no
    // statement that writes `remediation_rounds` touches `lifecycle_state` or
    // `archived_at`, so each takes the guard's path (0) early RETURN NEW. If
    // that were wrong, every bump would raise "illegal lifecycle_state
    // transition" and T1 would be inert for a second reason.
    const sid = await insertRow("guard");
    await pool.query(
      `UPDATE memory.session_transcripts
          SET remediation_rounds = remediation_rounds + 1
        WHERE session_id = $1`, [sid]);
    const r = await pool.query(
      "SELECT lifecycle_state, remediation_rounds FROM memory.session_transcripts " +
      "WHERE session_id = $1", [sid]);
    // The state is UNCHANGED, which is the actual assertion: the guard's early
    // return fires precisely because this UPDATE left lifecycle_state alone.
    expect(r.rows[0].lifecycle_state).toBe("captured");
    expect(Number(r.rows[0].remediation_rounds)).toBe(1);
  });

  it("the feed predicate db.py builds actually runs", { timeout: 60_000 }, async () => {
    if (!reachable) return;
    // The end-to-end point of the migration: the exact predicate shape
    // `remediate_feed_predicate()` produces must execute rather than raise
    // UndefinedColumn. This is the assertion that T1 is no longer inert.
    const r = await pool.query(
      `SELECT count(*)::int AS n FROM memory.session_transcripts
        WHERE lifecycle_state = 'extracted' AND parked_at IS NULL
          AND content IS NOT NULL AND scr_id IS NOT NULL
          AND remediation_rounds < 3`);
    expect(Number.isInteger(r.rows[0].n)).toBe(true);
  });
});
