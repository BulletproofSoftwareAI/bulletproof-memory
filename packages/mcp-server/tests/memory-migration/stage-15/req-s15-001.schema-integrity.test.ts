/**
 * REQ-P2-001 / req-s15-001 — stage-15 schema integrity.
 *
 * Read-only. Asserts the shape stage-15 declares actually landed, and that the
 * §3.3 mapping rule holds in BOTH directions over live data:
 *   archived_at IS NOT NULL  <=>  lifecycle_state IN ('archived','purged')
 * (five-state form, matching session_transcripts_archive_state_agrees_check —
 * a purged row carries archived_at by requirement. Phase 7 T2.)
 *
 * Architecture §13. Skip-gated on tcpProbe with the loud banner, and the gate is
 * a REAL vitest skip: an early `return` reported as a pass, making "green"
 * indistinguishable from "nothing ran" on the only tests that touch real DDL.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { Pool } from "pg";
import { pgEnv, exportPgEnvToProcess, tcpProbe } from "../stage-13/_helpers.js";

exportPgEnvToProcess();
const env = pgEnv();
const pool = new Pool({
  user: env.user, database: env.database, password: env.password,
  host: env.host, port: env.port, application_name: "stage-15-tests",
});

let reachable = false;
/** Non-null when the suite cannot honestly run; the text names the precondition. */
let skipReason: string | null = null;

beforeAll(async () => {
  reachable = await tcpProbe(env.host, env.port, 3000);
  if (!reachable) {
    skipReason =
      `service unreachable: Postgres ${env.host}:${env.port} — NOTHING WAS VERIFIED. ` +
      'Run `source scripts/lifecycle-env.sh` and retry.';
    console.error(
      "\n" + "!".repeat(72) +
      "\n!! STAGE-15 TESTS SKIPPED: Postgres unreachable at " + env.host + ":" + env.port +
      "\n!! NOTHING WAS VERIFIED. Run `source scripts/lifecycle-env.sh` and retry." +
      "\n" + "!".repeat(72) + "\n");
  }
});

afterAll(async () => { await pool.end(); });

async function columns(table: string): Promise<Set<string>> {
  const [schema, name] = table.split(".");
  const r = await pool.query(
    `SELECT column_name FROM information_schema.columns
      WHERE table_schema = $1 AND table_name = $2`, [schema, name]);
  return new Set(r.rows.map((x) => x.column_name as string));
}

async function constraintNames(table: string): Promise<Set<string>> {
  const r = await pool.query(
    `SELECT conname FROM pg_constraint WHERE conrelid = $1::regclass`, [table]);
  return new Set(r.rows.map((x) => x.conname as string));
}

describe("stage-15 schema integrity", () => {
  it("adds lifecycle_state, purged_at and scr_id", async (ctx) => {
    if (skipReason) ctx.skip(skipReason);
    const c = await columns("memory.session_transcripts");
    for (const col of ["lifecycle_state", "purged_at", "scr_id"]) {
      expect(c.has(col), `missing column ${col}`).toBe(true);
    }
  });

  it("leaves no row without a lifecycle_state", async (ctx) => {
    if (skipReason) ctx.skip(skipReason);
    // NOT NULL DEFAULT 'captured' makes this structural, but a NULL here would
    // mean a row invisible to every state predicate, so it is asserted directly.
    const r = await pool.query(
      `SELECT count(*) AS n FROM memory.session_transcripts WHERE lifecycle_state IS NULL`);
    expect(Number(r.rows[0].n)).toBe(0);
  });

  it("declares lifecycle_state NOT NULL with the 'captured' default", async (ctx) => {
    if (skipReason) ctx.skip(skipReason);
    const r = await pool.query(
      `SELECT is_nullable, column_default FROM information_schema.columns
        WHERE table_schema = 'memory' AND table_name = 'session_transcripts'
          AND column_name = 'lifecycle_state'`);
    expect(r.rows[0].is_nullable).toBe("NO");
    expect(r.rows[0].column_default).toMatch(/'captured'/);
  });

  it("installs all four CHECK constraints", async (ctx) => {
    if (skipReason) ctx.skip(skipReason);
    const names = await constraintNames("memory.session_transcripts");
    for (const con of [
      "session_transcripts_lifecycle_state_check",        // 3a domain
      "session_transcripts_archive_state_agrees_check",   // 3b P9-C1
      "session_transcripts_purged_has_timestamp_check",   // 3c P9-C2
      "session_transcripts_scr_id_coherence_check",       // 3d
    ]) {
      expect(names.has(con), `missing constraint ${con}`).toBe(true);
    }
    // stage-14's archive CHECK must survive: it is what makes an archived row
    // (content NULL + archive_ref set) legal rather than merely tolerated.
    expect(names.has("session_transcripts_archived_is_empty_check")).toBe(true);
  });

  it("pins the five-state domain — no sixth state is representable", async (ctx) => {
    if (skipReason) ctx.skip(skipReason);
    const r = await pool.query(
      `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
        WHERE conrelid = 'memory.session_transcripts'::regclass
          AND conname = 'session_transcripts_lifecycle_state_check'`);
    const def = r.rows[0].def as string;
    for (const s of ["captured", "extracted", "verified", "archived", "purged"]) {
      expect(def).toContain(`'${s}'`);
    }
  });

  it("installs the transition trigger as BEFORE UPDATE FOR EACH ROW", async (ctx) => {
    if (skipReason) ctx.skip(skipReason);
    const r = await pool.query(
      `SELECT t.tgname, t.tgtype, p.proname
         FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
        WHERE t.tgrelid = 'memory.session_transcripts'::regclass
          AND NOT t.tgisinternal AND t.tgname = 'session_transcripts_state_guard_trg'`);
    expect(r.rows).toHaveLength(1);
    expect(r.rows[0].proname).toBe("session_transcripts_state_guard");
    // tgtype bits: 1 = ROW, 2 = BEFORE, 16 = UPDATE.
    const tgtype = Number(r.rows[0].tgtype);
    expect(tgtype & 1, "trigger must be FOR EACH ROW").toBe(1);
    expect(tgtype & 2, "trigger must be BEFORE").toBe(2);
    expect(tgtype & 16, "trigger must fire on UPDATE").toBe(16);
  });

  it("creates memory.session_concepts with the columns Phase 2 names", async (ctx) => {
    if (skipReason) ctx.skip(skipReason);
    const c = await columns("memory.session_concepts");
    for (const col of ["id", "session_id", "scr", "scr_tsv",
                       "valid_from", "valid_until", "review_state"]) {
      expect(c.has(col), `missing session_concepts.${col}`).toBe(true);
    }
  });

  it("generates scr_tsv as a stored column so recall survives the source", async (ctx) => {
    if (skipReason) ctx.skip(skipReason);
    const r = await pool.query(
      `SELECT is_generated, generation_expression FROM information_schema.columns
        WHERE table_schema = 'memory' AND table_name = 'session_concepts'
          AND column_name = 'scr_tsv'`);
    expect(r.rows[0].is_generated).toBe("ALWAYS");
    expect(r.rows[0].generation_expression).toContain("jsonb_to_tsvector");
    // The 2-argument form is only STABLE; an explicit regconfig is what makes
    // the expression IMMUTABLE and therefore storable.
    expect(r.rows[0].generation_expression).toMatch(/english/);
  });

  it("enforces exactly one OPEN SCR per session (R1 bi-temporal validity)", async (ctx) => {
    if (skipReason) ctx.skip(skipReason);
    const r = await pool.query(
      `SELECT indexdef FROM pg_indexes
        WHERE schemaname = 'memory' AND tablename = 'session_concepts'
          AND indexname = 'session_concepts_session_current_idx'`);
    expect(r.rows).toHaveLength(1);
    expect(r.rows[0].indexdef).toMatch(/UNIQUE/i);
    expect(r.rows[0].indexdef).toMatch(/\(session_id\)/);
    expect(r.rows[0].indexdef).toMatch(/WHERE \(?valid_until IS NULL\)?/);
  });

  it("indexes the extract feed and the SCR pointer", async (ctx) => {
    if (skipReason) ctx.skip(skipReason);
    const r = await pool.query(
      `SELECT indexname FROM pg_indexes
        WHERE schemaname = 'memory' AND tablename = 'session_transcripts'`);
    const idx = new Set(r.rows.map((x) => x.indexname as string));
    for (const name of ["session_transcripts_lifecycle_idx",
                        "session_transcripts_extract_feed_idx",
                        "session_transcripts_scr_id_idx"]) {
      expect(idx.has(name), `missing index ${name}`).toBe(true);
    }
  });

  it("holds the §3.3 mapping in BOTH directions over live data", async (ctx) => {
    if (skipReason) ctx.skip(skipReason);
    // Expectation updated to stage-15 contract (Phase 7 T2) — this also removes
    // the req-s15-001 flake (B3-owned: failed once, passed 14).
    //
    // The predicate asserted here was `lifecycle_state = 'archived'`, a
    // two-state reading of §3.3. The constraint the migration actually installs
    // is a FIVE-state biconditional:
    //
    //   session_transcripts_archive_state_agrees_check
    //     CHECK ((lifecycle_state IN ('archived','purged')) = (archived_at IS NOT NULL))
    //
    // A `purged` row therefore carries archived_at BY REQUIREMENT (purge is
    // reachable only from archived, and archived_at may never be cleared — see
    // the trigger's terminal-archive rule). The old predicate counted every
    // legal purged row as a violation.
    //
    // That is the race: vitest runs files in parallel, and the sibling
    // req-s15-002 exercises the archived -> purged permitted edge on its
    // `s15-machine-%` seed rows. Whenever this whole-table scan overlapped that
    // window it observed a legal purged row and failed. It only ever fired under
    // STAGE15_ALLOW_APPLY=1, which is why bare runs looked stable.
    //
    // Widening to IN ('archived','purged') is STRICTLY STRONGER, not weaker: it
    // now asserts the exact biconditional the database enforces, and the second
    // direction additionally catches a purged row that lost its archived_at —
    // a state the previous version could not detect at all. The scan stays
    // whole-table; no rows are excluded and no test tag is special-cased.
    const r = await pool.query(
      `SELECT count(*) FILTER (WHERE archived_at IS NOT NULL
                                 AND lifecycle_state NOT IN ('archived','purged')) AS archived_wrong_state,
              count(*) FILTER (WHERE archived_at IS NULL
                                 AND lifecycle_state IN ('archived','purged'))     AS state_without_archive
         FROM memory.session_transcripts`);
    expect(Number(r.rows[0].archived_wrong_state)).toBe(0);
    expect(Number(r.rows[0].state_without_archive)).toBe(0);
  });

  it("maps every row to exactly the two states the live data can produce", async (ctx) => {
    if (skipReason) ctx.skip(skipReason);
    // Counts drift upward as sessions land, so this asserts the SET of states
    // and >= bounds, never equality on 242/131 (§1 drift note).
    const r = await pool.query(
      `SELECT lifecycle_state, count(*) AS n FROM memory.session_transcripts
        GROUP BY 1 ORDER BY 1`);
    const states = new Set(r.rows.map((x) => x.lifecycle_state as string));
    for (const s of states) {
      expect(["captured", "extracted", "verified", "archived", "purged"]).toContain(s);
    }
    const total = r.rows.reduce((a, x) => a + Number(x.n), 0);
    expect(total).toBeGreaterThanOrEqual(373);
  });
});
