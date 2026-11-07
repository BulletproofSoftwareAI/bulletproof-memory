/**
 * REQ-P2-001 / req-s15-002 — the transition trigger, edge by edge.
 *
 * Every row this file creates is tagged `s15-machine-`, swept in beforeAll and
 * deleted in afterAll. The DB-writing phases require STAGE15_ALLOW_APPLY=1
 * (INC-P2-1); without it they skip loudly and write nothing.
 * The trigger is the ONLY database-level guarantee of the §3.2 machine: the 3a
 * CHECK validates the domain and nothing more, so these assertions are what
 * stand between the schema and an illegal transition.
 *
 * Architecture §3.2 / §3.5 / §13. CISO: P9-C1, P9-C2, P9-C3, P9-C17.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { Pool } from "pg";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { pgEnv, exportPgEnvToProcess, tcpProbe } from "../stage-13/_helpers.js";

exportPgEnvToProcess();
const env = pgEnv();
const pool = new Pool({
  user: env.user, database: env.database, password: env.password,
  host: env.host, port: env.port, application_name: "stage-15-tests",
});

const TAG = "s15-machine-";
const FUTURE = new Date(Date.now() + 14 * 864e5).toISOString();
const ARCHIVE_REF = "2027-08-13/x.json.age";

// Every phase below INSERTs into memory.session_transcripts of the database it
// is pointed at, so an ungated `npx vitest run` would seed rows into a real
// table. It takes the same env opt-in as req-s15-003 (STAGE15_ALLOW_APPLY).
//
// The rows are not merely litter: a `captured` row with content is an
// EXTRACTION-FEED CANDIDATE, so a leaked seed is a row whose text a scheduled
// job can post to a third-party API.
const APPLY_ALLOWED = process.env.STAGE15_ALLOW_APPLY === "1";

/** The probe result. `reachable` is the WRITE gate and is false unless both hold. */
let dbUp = false;
let reachable = false;
/** Non-null when the suite cannot honestly run; the text names the precondition. */
let skipReason: string | null = null;

/** The §3.2 edge list, stated once here and cross-checked against db.py below. */
const EXPECTED_EDGES: ReadonlyArray<readonly [string, string]> = [
  ["captured", "extracted"],
  ["extracted", "verified"],
  ["captured", "archived"],   // shipped D24 evidence-gated path
  ["verified", "archived"],   // SCR-gated steady state
  ["archived", "purged"],
  ["extracted", "captured"],  // audited reopen (D12)
  ["verified", "captured"],   // audited reopen (D12)
];

beforeAll(async () => {
  dbUp = await tcpProbe(env.host, env.port, 3000);

  // The sweep runs on REACHABILITY, not on the apply gate, and deliberately so:
  // it deletes rows whose session_id carries this file's own `s15-machine-`
  // tag and nothing else, and its whole purpose is to clear seeds a KILLED run
  // left behind — a run that, by definition, never reached its afterAll. Gating
  // it behind STAGE15_ALLOW_APPLY would mean the leak persists until somebody
  // deliberately re-runs the apply suite, which is the one thing that is not
  // going to happen promptly.
  if (dbUp) {
    const stale = await pool.query(
      `DELETE FROM memory.session_transcripts WHERE session_id LIKE $1`, [TAG + "%"]);
    if (stale.rowCount) {
      console.error(
        `\n!! stage-15: swept ${stale.rowCount} stale '${TAG}%' seed row(s) left by ` +
        `a killed run. A 'captured' seed with content is an extraction-feed ` +
        `candidate, i.e. third-party-API egress.\n`);
    }
  }

  reachable = dbUp && APPLY_ALLOWED;
  if (dbUp && !APPLY_ALLOWED) {
    skipReason =
      "STAGE15_ALLOW_APPLY is not set — this suite SEEDS ROWS into live " +
      "memory.session_transcripts. Run deliberately: STAGE15_ALLOW_APPLY=1 npm run test:stage-15";
    console.error(
      "\n" + "!".repeat(72) +
      "\n!! STAGE-15 STATE-MACHINE TESTS SKIPPED: STAGE15_ALLOW_APPLY is not set." +
      "\n!! This suite SEEDS ROWS into live memory.session_transcripts. Run it" +
      "\n!! deliberately:" +
      "\n!!   STAGE15_ALLOW_APPLY=1 npm run test:stage-15" +
      "\n" + "!".repeat(72) + "\n");
    return;
  }
  if (!dbUp) {
    skipReason =
      `service unreachable: Postgres ${env.host}:${env.port} — NOTHING WAS VERIFIED. ` +
      "Run `source scripts/lifecycle-env.sh` and retry.";
    console.error(
      "\n" + "!".repeat(72) +
      "\n!! STAGE-15 TESTS SKIPPED: Postgres unreachable at " + env.host + ":" + env.port +
      "\n!! NOTHING WAS VERIFIED. Run `source scripts/lifecycle-env.sh` and retry." +
      "\n" + "!".repeat(72) + "\n");
  }
});

afterAll(async () => {
  // Keyed on dbUp, not on the write gate: a run that seeded nothing still pays
  // one cheap tag-scoped DELETE, and a run that seeded must always clean up.
  if (dbUp) {
    await pool.query(
      `DELETE FROM memory.session_transcripts WHERE session_id LIKE $1`, [TAG + "%"]);
  }
  await pool.end();
});

interface Seed {
  state: string;
  scrId?: string | null;
  archived?: boolean;
  purged?: boolean;
  content?: string | null;
  reopenCount?: number;
}

/**
 * INSERT directly at a state. The trigger is BEFORE UPDATE only, so seeding is
 * not itself a transition — only the CHECK constraints apply here, which is
 * exactly what lets each test isolate one edge.
 */
async function seed(name: string, o: Seed): Promise<string> {
  const sid = TAG + name;
  const archived = o.archived === true || o.purged === true;
  const content = o.content !== undefined ? o.content : (archived ? null : "verbatim text");
  await pool.query(
    `INSERT INTO memory.session_transcripts
       (id, qdrant_id, session_id, expires_at, content, payload,
        lifecycle_state, scr_id, archived_at, archive_ref, purged_at, reopen_count)
     VALUES (gen_random_uuid(), $1, $1, $2, $3, '{}'::jsonb,
             $4, $5, $6, $7, $8, $9)`,
    [sid, FUTURE, content, o.state, o.scrId ?? null,
     archived ? new Date().toISOString() : null,
     archived ? ARCHIVE_REF : null,
     o.purged === true ? new Date().toISOString() : null,
     o.reopenCount ?? 0]);
  return sid;
}

async function stateOf(sid: string): Promise<string> {
  const r = await pool.query(
    `SELECT lifecycle_state FROM memory.session_transcripts WHERE session_id = $1`, [sid]);
  return r.rows[0].lifecycle_state as string;
}

const SCR_A = "11111111-1111-4111-8111-111111111111";
const SCR_B = "22222222-2222-4222-8222-222222222222";

describe("stage-15 transition trigger — permitted edges", () => {
  it("permits captured -> extracted", async (ctx) => {
    if (skipReason) ctx.skip(skipReason);
    const sid = await seed("fwd-extract", { state: "captured" });
    await pool.query(
      `UPDATE memory.session_transcripts SET lifecycle_state = 'extracted', scr_id = $2
        WHERE session_id = $1`, [sid, SCR_A]);
    expect(await stateOf(sid)).toBe("extracted");
  });

  it("permits extracted -> verified", async (ctx) => {
    if (skipReason) ctx.skip(skipReason);
    const sid = await seed("fwd-verify", { state: "extracted", scrId: SCR_A });
    await pool.query(
      `UPDATE memory.session_transcripts SET lifecycle_state = 'verified'
        WHERE session_id = $1`, [sid]);
    expect(await stateOf(sid)).toBe("verified");
  });

  it("permits verified -> archived when the archive fields are set", async (ctx) => {
    if (skipReason) ctx.skip(skipReason);
    const sid = await seed("scr-archive", { state: "verified", scrId: SCR_A });
    await pool.query(
      `UPDATE memory.session_transcripts
          SET lifecycle_state = 'archived', archived_at = now(),
              archive_ref = $2, content = NULL
        WHERE session_id = $1`, [sid, ARCHIVE_REF]);
    expect(await stateOf(sid)).toBe("archived");
  });

  it("permits captured -> archived (the shipped D24 path)", async (ctx) => {
    if (skipReason) ctx.skip(skipReason);
    const sid = await seed("d24-archive", { state: "captured" });
    await pool.query(
      `UPDATE memory.session_transcripts
          SET lifecycle_state = 'archived', archived_at = now(),
              archive_ref = $2, content = NULL
        WHERE session_id = $1`, [sid, ARCHIVE_REF]);
    expect(await stateOf(sid)).toBe("archived");
  });

  it("refuses an archive transition that leaves content behind", async (ctx) => {
    if (skipReason) ctx.skip(skipReason);
    const sid = await seed("archive-with-content", { state: "captured" });
    await expect(
      pool.query(
        `UPDATE memory.session_transcripts
            SET lifecycle_state = 'archived', archived_at = now(), archive_ref = $2
          WHERE session_id = $1`, [sid, ARCHIVE_REF])
    ).rejects.toThrow(/archive_ref set, archived_at set and content NULL/);
    expect(await stateOf(sid)).toBe("captured");
  });

  it("permits archived -> purged with purged_at (P9-C2)", async (ctx) => {
    if (skipReason) ctx.skip(skipReason);
    const sid = await seed("purge", { state: "archived", archived: true });
    await pool.query(
      `UPDATE memory.session_transcripts
          SET lifecycle_state = 'purged', purged_at = now()
        WHERE session_id = $1`, [sid]);
    expect(await stateOf(sid)).toBe("purged");
  });

  it("refuses a purge that does not record when the ciphertext went", async (ctx) => {
    if (skipReason) ctx.skip(skipReason);
    const sid = await seed("purge-no-ts", { state: "archived", archived: true });
    await expect(
      pool.query(
        `UPDATE memory.session_transcripts SET lifecycle_state = 'purged'
          WHERE session_id = $1`, [sid])
    ).rejects.toThrow(/purge must set purged_at/);
  });

  it("permits the audited reopen extracted -> captured", async (ctx) => {
    if (skipReason) ctx.skip(skipReason);
    const sid = await seed("reopen-extracted", { state: "extracted", scrId: SCR_A });
    await pool.query(
      `UPDATE memory.session_transcripts
          SET lifecycle_state = 'captured', scr_id = NULL,
              reopen_count = reopen_count + 1, reopened_at = now()
        WHERE session_id = $1`, [sid]);
    const r = await pool.query(
      `SELECT lifecycle_state, scr_id, reopen_count FROM memory.session_transcripts
        WHERE session_id = $1`, [sid]);
    expect(r.rows[0].lifecycle_state).toBe("captured");
    expect(r.rows[0].scr_id).toBeNull();
    expect(Number(r.rows[0].reopen_count)).toBe(1);
  });

  it("permits the audited reopen verified -> captured", async (ctx) => {
    if (skipReason) ctx.skip(skipReason);
    const sid = await seed("reopen-verified", { state: "verified", scrId: SCR_B, reopenCount: 3 });
    await pool.query(
      `UPDATE memory.session_transcripts
          SET lifecycle_state = 'captured', scr_id = NULL,
              reopen_count = reopen_count + 1, reopened_at = now()
        WHERE session_id = $1`, [sid]);
    const r = await pool.query(
      `SELECT lifecycle_state, reopen_count FROM memory.session_transcripts
        WHERE session_id = $1`, [sid]);
    expect(r.rows[0].lifecycle_state).toBe("captured");
    expect(Number(r.rows[0].reopen_count)).toBe(4);
  });

  it("leaves the capture write-through alone when the state does not change", async (ctx) => {
    if (skipReason) ctx.skip(skipReason);
    // The fail-open hot path: capture_store's UPDATE branch must not be broken
    // by this trigger. Same state in and out => early RETURN NEW.
    const sid = await seed("write-through", { state: "captured" });
    await pool.query(
      `UPDATE memory.session_transcripts SET content = $2, message_count = 7
        WHERE session_id = $1`, [sid, "refreshed verbatim text"]);
    const r = await pool.query(
      `SELECT lifecycle_state, content FROM memory.session_transcripts
        WHERE session_id = $1`, [sid]);
    expect(r.rows[0].lifecycle_state).toBe("captured");
    expect(r.rows[0].content).toBe("refreshed verbatim text");
  });
});

describe("stage-15 transition trigger — refused edges", () => {
  it("refuses captured -> verified (no skipping extraction)", async (ctx) => {
    if (skipReason) ctx.skip(skipReason);
    const sid = await seed("skip-extract", { state: "captured" });
    await expect(
      pool.query(
        `UPDATE memory.session_transcripts SET lifecycle_state = 'verified', scr_id = $2
          WHERE session_id = $1`, [sid, SCR_A])
    ).rejects.toThrow(/illegal lifecycle_state transition captured -> verified/);
    expect(await stateOf(sid)).toBe("captured");
  });

  it("refuses captured -> purged", async (ctx) => {
    if (skipReason) ctx.skip(skipReason);
    const sid = await seed("skip-purge", { state: "captured" });
    await expect(
      pool.query(
        `UPDATE memory.session_transcripts
            SET lifecycle_state = 'purged', purged_at = now()
          WHERE session_id = $1`, [sid])
    ).rejects.toThrow(/illegal lifecycle_state transition captured -> purged/);
  });

  it("refuses extracted -> archived (P9-C3)", async (ctx) => {
    if (skipReason) ctx.skip(skipReason);
    // Once an SCR is being built the source may not be destroyed until it
    // verifies. Holding costs retention time, not data.
    const sid = await seed("p9c3", { state: "extracted", scrId: SCR_A });
    await expect(
      pool.query(
        `UPDATE memory.session_transcripts
            SET lifecycle_state = 'archived', archived_at = now(),
                archive_ref = $2, content = NULL
          WHERE session_id = $1`, [sid, ARCHIVE_REF])
    ).rejects.toThrow(/illegal lifecycle_state transition extracted -> archived/);
    expect(await stateOf(sid)).toBe("extracted");
  });

  it("refuses purged -> captured (purged is terminal)", async (ctx) => {
    if (skipReason) ctx.skip(skipReason);
    const sid = await seed("resurrect", { state: "purged", purged: true });
    await expect(
      pool.query(
        `UPDATE memory.session_transcripts SET lifecycle_state = 'captured'
          WHERE session_id = $1`, [sid])
    ).rejects.toThrow(/illegal lifecycle_state transition purged -> captured/);
    expect(await stateOf(sid)).toBe("purged");
  });

  it("refuses an unaudited reopen (no reopen_count bump)", async (ctx) => {
    if (skipReason) ctx.skip(skipReason);
    const sid = await seed("unaudited-reopen", { state: "verified", scrId: SCR_A });
    await expect(
      pool.query(
        `UPDATE memory.session_transcripts SET lifecycle_state = 'captured', scr_id = NULL
          WHERE session_id = $1`, [sid])
    ).rejects.toThrow(/must increment reopen_count/);
    expect(await stateOf(sid)).toBe("verified");
  });

  it("refuses a reopen that leaves scr_id dangling", async (ctx) => {
    if (skipReason) ctx.skip(skipReason);
    // A pointer to an SCR built from superseded text is exactly what reopen exists
    // to break.
    const sid = await seed("dangling-reopen", { state: "verified", scrId: SCR_A });
    await expect(
      pool.query(
        `UPDATE memory.session_transcripts
            SET lifecycle_state = 'captured', reopen_count = reopen_count + 1
          WHERE session_id = $1`, [sid])
    ).rejects.toThrow(/must null scr_id/);
  });

  it("refuses a double bump on a reopen (exactly +1, P9-C17)", async (ctx) => {
    if (skipReason) ctx.skip(skipReason);
    const sid = await seed("double-bump", { state: "verified", scrId: SCR_A });
    await expect(
      pool.query(
        `UPDATE memory.session_transcripts
            SET lifecycle_state = 'captured', scr_id = NULL,
                reopen_count = reopen_count + 2
          WHERE session_id = $1`, [sid])
    ).rejects.toThrow(/must increment reopen_count/);
  });

  it("refuses setting archived_at without moving the state (P9-C1)", async (ctx) => {
    if (skipReason) ctx.skip(skipReason);
    const sid = await seed("half-archive", { state: "captured" });
    await expect(
      pool.query(
        `UPDATE memory.session_transcripts
            SET archived_at = now(), archive_ref = $2, content = NULL
          WHERE session_id = $1`, [sid, ARCHIVE_REF])
    ).rejects.toThrow(/must also set lifecycle_state = 'archived'/);
    expect(await stateOf(sid)).toBe("captured");
  });

  it("refuses clearing archived_at (P9-C1, an archived row is terminal)", async (ctx) => {
    if (skipReason) ctx.skip(skipReason);
    const sid = await seed("unarchive", { state: "archived", archived: true });
    await expect(
      pool.query(
        `UPDATE memory.session_transcripts SET archived_at = NULL, archive_ref = NULL
          WHERE session_id = $1`, [sid])
    ).rejects.toThrow(/archived_at may never be cleared/);
  });

  it("refuses a state outside the five-state domain, on both write paths", async (ctx) => {
    if (skipReason) ctx.skip(skipReason);
    // Division of labour, verified rather than assumed: on UPDATE the BEFORE
    // trigger fires first and rejects the unknown state as an illegal EDGE, so
    // the 3a CHECK is never reached. On INSERT there is no trigger (it is BEFORE
    // UPDATE only) and the 3a CHECK is the sole line of defence. Both must hold —
    // asserting only one would leave a real hole looking covered.
    const sid = await seed("bogus", { state: "captured" });
    await expect(
      pool.query(
        `UPDATE memory.session_transcripts SET lifecycle_state = 'consolidated'
          WHERE session_id = $1`, [sid])
    ).rejects.toThrow(/illegal lifecycle_state transition captured -> consolidated/);
    expect(await stateOf(sid)).toBe("captured");

    await expect(
      pool.query(
        `INSERT INTO memory.session_transcripts
           (id, qdrant_id, session_id, expires_at, content, payload, lifecycle_state)
         VALUES (gen_random_uuid(), $1, $1, $2, 'x', '{}'::jsonb, 'consolidated')`,
        [TAG + "bogus-insert", FUTURE])
    ).rejects.toThrow(/session_transcripts_lifecycle_state_check/);
  });

  it("refuses an extracted row with no scr_id (3d coherence)", async (ctx) => {
    if (skipReason) ctx.skip(skipReason);
    const sid = await seed("no-scr", { state: "captured" });
    await expect(
      pool.query(
        `UPDATE memory.session_transcripts SET lifecycle_state = 'extracted'
          WHERE session_id = $1`, [sid])
    ).rejects.toThrow(/scr_id_coherence/);
  });
});

/**
 * Cross-check the trigger's edge list against `db.VALID_TRANSITIONS`.
 *
 * OWNER: B6 / REQ-P2-003 (`scripts/lifecycle/db.py` §5.1). That constant does not
 * exist yet, so this block is skipped rather than stubbed — a fake constant here
 * would assert the test's own copy against itself and prove nothing. It
 * self-activates the moment B6 ships the real one; no manual re-add, no drift
 * window in which the two enforcement points can disagree unnoticed.
 */
const DB_PY = join(process.cwd(), "scripts", "lifecycle", "db.py");
const dbPySource = existsSync(DB_PY) ? readFileSync(DB_PY, "utf8") : "";
const hasValidTransitions = /VALID_TRANSITIONS\s*[:=]/.test(dbPySource);

describe.skipIf(!hasValidTransitions)("db.VALID_TRANSITIONS agrees with the trigger", () => {
  it("declares exactly the §3.2 edges", () => {
    const block = dbPySource.slice(dbPySource.search(/VALID_TRANSITIONS\s*[:=]/));
    const end = block.indexOf("\n}");
    const body = end === -1 ? block.slice(0, 2000) : block.slice(0, end);
    const found = new Set<string>();
    for (const m of body.matchAll(/\(\s*["'](\w+)["']\s*,\s*["'](\w+)["']\s*\)/g)) {
      found.add(`${m[1]}->${m[2]}`);
    }
    const expected = new Set(EXPECTED_EDGES.map(([a, b]) => `${a}->${b}`));
    expect(found, "db.py and the trigger must agree edge for edge").toEqual(expected);
  });
});
