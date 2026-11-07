/**
 * Stage-18 / REQ-S18-003 — every stage-15 edge survives the CREATE OR REPLACE.
 *
 * THIS IS THE SUITE THE WHOLE G-33 CHANGE HANGS ON. A plpgsql function can only
 * change by re-declaring its ENTIRE body, so the way stage-18 goes wrong is not
 * by failing to add the two new RAISEs — it is by silently LOSING one of the
 * seven behaviours stage-15 put there. The drift gate (exact SHA-256 against the
 * committed pre-apply dump) is the structural half of that defence; this file is
 * the behavioural half, and neither is redundant: the gate can only see the body
 * it is REPLACING, not the one it wrote.
 *
 * The single most important case is `the unchanged-state write-through still
 * raises nothing` (C-S18-5). That early return has NO RAISE text in it, so no
 * marker list could ever cover it — and it is the live SessionEnd capture path.
 * Losing it would break every transcript write-through with an "illegal
 * transition" error.
 *
 * !! THIS FILE WRITES ROWS TO THE LIVE memory.session_transcripts and applies
 * !! the migration. Gated on STAGE18_ALLOW_APPLY=1. Every row is tagged
 * !! `s18-g33-`, swept in beforeAll AND deleted in afterAll, keyed on
 * !! reachability rather than on the write gate.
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

const TAG = "s18-g33-";
const ARCHIVE_REF = "2027-01-01/x.json.age";
let reachable = false;
let probed = false;

const APPLY_ALLOWED = process.env.STAGE18_ALLOW_APPLY === "1";

async function sweep(): Promise<void> {
  if (!probed) return;
  await pool.query("DELETE FROM memory.session_transcripts WHERE session_id LIKE $1",
                   [TAG + "%"]);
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
      "\n!! STAGE-18 STATE-GUARD TESTS SKIPPED: STAGE18_ALLOW_APPLY is not set." +
      "\n!! This suite WRITES ROWS to the live memory.session_transcripts and" +
      "\n!! applies the migration. NOTHING WAS VERIFIED about the state guard —" +
      "\n!! including whether the CREATE OR REPLACE lost a stage-15 edge. Run:" +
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
 * INSERT a row directly at a state. The trigger is BEFORE UPDATE only, so
 * seeding is not itself a transition — only the CHECK constraints apply, which
 * is what lets each test isolate exactly one edge.
 */
async function seed(name: string, state: string,
                    opts: { scrId?: string | null; reopenCount?: number } = {}): Promise<string> {
  const sid = TAG + name;
  const archived = state === "archived" || state === "purged";
  await pool.query(
    `INSERT INTO memory.session_transcripts
       (id, qdrant_id, session_id, project, content, message_count,
        user_message_count, has_corrections, has_decisions, extraction_tier,
        recorded_at, expires_at, redaction_version, processed, payload,
        lifecycle_state, scr_id, archived_at, archive_ref, purged_at, reopen_count)
     VALUES (gen_random_uuid(), $1, $1, '/tmp/s18', $2, 4, 2, false, false,
             'thorough', now() - interval '30 days', now() - interval '16 days',
             '1.2.0', false, '{}'::jsonb, $3, $4::uuid, $5, $6, $7, $8)`,
    [sid, archived ? null : "synthetic verbatim text", state,
     opts.scrId ?? null,
     archived ? new Date().toISOString() : null,
     archived ? ARCHIVE_REF : null,
     state === "purged" ? new Date().toISOString() : null,
     opts.reopenCount ?? 0]);
  return sid;
}

async function seedScr(sid: string): Promise<string> {
  const r = await pool.query(
    `INSERT INTO memory.session_concepts
       (id, session_id, project, scr, scr_version)
     VALUES (gen_random_uuid(), $1, '/tmp/s18',
             '{"scr_version": "1.1.0"}'::jsonb, '1.1.0')
     RETURNING id::text AS id`, [sid]);
  return r.rows[0].id as string;
}

async function stateOf(sid: string): Promise<{ lifecycle_state: string; scr_id: string | null }> {
  const r = await pool.query(
    `SELECT lifecycle_state, scr_id::text AS scr_id
       FROM memory.session_transcripts WHERE session_id = $1`, [sid]);
  return r.rows[0];
}

describe("stage-18 state guard: no stage-15 edge lost in the retype", () => {
  it("captured -> extracted still transitions", { timeout: 60_000 }, async () => {
    if (!reachable) return;
    const sid = await seed("fwd-extracted", "captured");
    const scr = await seedScr(sid);
    await pool.query(
      `UPDATE memory.session_transcripts
          SET lifecycle_state = 'extracted', scr_id = $2::uuid
        WHERE session_id = $1`, [sid, scr]);
    expect((await stateOf(sid)).lifecycle_state).toBe("extracted");
  });

  it("extracted -> verified still transitions", { timeout: 60_000 }, async () => {
    if (!reachable) return;
    const sid = await seed("fwd-verified", "captured");
    const scr = await seedScr(sid);
    await pool.query(
      `UPDATE memory.session_transcripts SET lifecycle_state = 'extracted',
              scr_id = $2::uuid WHERE session_id = $1`, [sid, scr]);
    await pool.query(
      `UPDATE memory.session_transcripts SET lifecycle_state = 'verified'
        WHERE session_id = $1`, [sid]);
    expect((await stateOf(sid)).lifecycle_state).toBe("verified");
  });

  it("captured -> archived still transitions (the shipped D24 leg)",
     { timeout: 60_000 }, async () => {
    if (!reachable) return;
    const sid = await seed("arch-from-captured", "captured");
    await pool.query(
      `UPDATE memory.session_transcripts
          SET lifecycle_state = 'archived', archived_at = now(),
              archive_ref = $2, content = NULL
        WHERE session_id = $1`, [sid, ARCHIVE_REF]);
    const after = await stateOf(sid);
    expect(after.lifecycle_state).toBe("archived");
    // scr_id NULL on BOTH sides, so the new RAISE cannot fire on this leg.
    expect(after.scr_id).toBeNull();
  });

  it("verified -> archived still transitions", { timeout: 60_000 }, async () => {
    if (!reachable) return;
    const sid = await seed("arch-from-verified", "verified",
                           { scrId: await seedScr(TAG + "arch-from-verified") });
    await pool.query(
      `UPDATE memory.session_transcripts
          SET lifecycle_state = 'archived', archived_at = now(),
              archive_ref = $2, content = NULL
        WHERE session_id = $1`, [sid, ARCHIVE_REF]);
    expect((await stateOf(sid)).lifecycle_state).toBe("archived");
  });

  it("archived -> purged still transitions", { timeout: 60_000 }, async () => {
    if (!reachable) return;
    const sid = await seed("purge", "archived");
    await pool.query(
      `UPDATE memory.session_transcripts
          SET lifecycle_state = 'purged', purged_at = now()
        WHERE session_id = $1`, [sid]);
    expect((await stateOf(sid)).lifecycle_state).toBe("purged");
  });

  it("both audited reopen edges still transition", { timeout: 60_000 }, async () => {
    if (!reachable) return;
    for (const from of ["extracted", "verified"]) {
      const name = `reopen-${from}`;
      const scr = await seedScr(TAG + name);
      const sid = await seed(name, from, { scrId: scr });
      await pool.query(
        `UPDATE memory.session_transcripts
            SET lifecycle_state = 'captured', reopen_count = reopen_count + 1,
                reopened_at = now(), scr_id = NULL
          WHERE session_id = $1`, [sid]);
      const after = await stateOf(sid);
      expect(after.lifecycle_state).toBe("captured");
      expect(after.scr_id).toBeNull();
    }
  });

  it("still refuses extracted -> archived (P9-C3)", { timeout: 60_000 }, async () => {
    if (!reachable) return;
    const scr = await seedScr(TAG + "refuse-extracted-archived");
    const sid = await seed("refuse-extracted-archived", "extracted", { scrId: scr });
    await expect(pool.query(
      `UPDATE memory.session_transcripts
          SET lifecycle_state = 'archived', archived_at = now(),
              archive_ref = $2, content = NULL
        WHERE session_id = $1`, [sid, ARCHIVE_REF]))
      .rejects.toThrow(/illegal lifecycle_state transition/);
  });

  it("still refuses captured -> verified", { timeout: 60_000 }, async () => {
    if (!reachable) return;
    const sid = await seed("refuse-captured-verified", "captured");
    await expect(pool.query(
      `UPDATE memory.session_transcripts SET lifecycle_state = 'verified'
        WHERE session_id = $1`, [sid]))
      .rejects.toThrow(/illegal lifecycle_state transition/);
  });

  it("still refuses an unaudited reopen", { timeout: 60_000 }, async () => {
    if (!reachable) return;
    const scr = await seedScr(TAG + "refuse-reopen");
    const sid = await seed("refuse-reopen", "verified", { scrId: scr });
    await expect(pool.query(
      `UPDATE memory.session_transcripts
          SET lifecycle_state = 'captured', scr_id = NULL
        WHERE session_id = $1`, [sid]))
      .rejects.toThrow(/must increment reopen_count/);
  });

  it("still refuses clearing archived_at", { timeout: 60_000 }, async () => {
    if (!reachable) return;
    const sid = await seed("refuse-unarchive", "archived");
    await expect(pool.query(
      `UPDATE memory.session_transcripts SET archived_at = NULL
        WHERE session_id = $1`, [sid]))
      .rejects.toThrow(/archived_at may never be cleared/);
  });

  it("refuses setting archived_at without moving the state (C-S18-5)",
     { timeout: 60_000 }, async () => {
    if (!reachable) return;
    // P9-C1 path (0). It runs on EVERY update, not only on state changes, which
    // is exactly the kind of behaviour a retype can drop without any edge test
    // noticing.
    const sid = await seed("refuse-half-archive", "captured");
    await expect(pool.query(
      `UPDATE memory.session_transcripts SET archived_at = now()
        WHERE session_id = $1`, [sid]))
      .rejects.toThrow(/archiving a row must also set lifecycle_state/);
  });

  it("the unchanged-state write-through still raises nothing (C-S18-5)",
     { timeout: 60_000 }, async () => {
    if (!reachable) return;
    // THE LIVE CAPTURE HOT PATH, and the one branch no marker list can cover
    // because it contains no RAISE text at all. Both real shapes are exercised:
    // db.mark_processed's `processed`-only UPDATE and the n8n P8b bridge's
    // `expires_at`-only UPDATE. If the early return were lost, every SessionEnd
    // write-through would start failing with "illegal transition".
    const sid = await seed("write-through", "captured");

    await pool.query(
      "UPDATE memory.session_transcripts SET processed = true WHERE session_id = $1",
      [sid]);
    await pool.query(
      `UPDATE memory.session_transcripts SET expires_at = now() + interval '14 days'
        WHERE session_id = $1`, [sid]);
    await pool.query(
      `UPDATE memory.session_transcripts SET content = 'refreshed text',
              message_count = 9 WHERE session_id = $1`, [sid]);

    expect((await stateOf(sid)).lifecycle_state).toBe("captured");
  });

  it("refuses an archive that changes scr_id (G-33 edge 2)",
     { timeout: 60_000 }, async () => {
    if (!reachable) return;
    const scr = await seedScr(TAG + "g33-archive");
    const sid = await seed("g33-archive", "verified", { scrId: scr });
    await expect(pool.query(
      `UPDATE memory.session_transcripts
          SET lifecycle_state = 'archived', archived_at = now(),
              archive_ref = $2, content = NULL, scr_id = NULL
        WHERE session_id = $1`, [sid, ARCHIVE_REF]))
      .rejects.toThrow(/archiving may not change scr_id/);

    const after = await stateOf(sid);
    expect(after.lifecycle_state).toBe("verified");
    expect(after.scr_id).toBe(scr);
  });

  it("refuses a purge that changes scr_id (G-33 edge 3)",
     { timeout: 60_000 }, async () => {
    if (!reachable) return;
    const scr = await seedScr(TAG + "g33-purge");
    const sid = await seed("g33-purge", "archived", { scrId: scr });
    await expect(pool.query(
      `UPDATE memory.session_transcripts
          SET lifecycle_state = 'purged', purged_at = now(), scr_id = NULL
        WHERE session_id = $1`, [sid]))
      .rejects.toThrow(/purge may not change scr_id/);

    const after = await stateOf(sid);
    expect(after.lifecycle_state).toBe("archived");
    expect(after.scr_id).toBe(scr);
  });
});
