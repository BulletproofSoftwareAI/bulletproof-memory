// db/init/008_memory_lifecycle.sql and 009_telemetry_schema.sql (migration stages 14 to 20)
// through bulletproof-memory-init, against a live PostgreSQL with pgvector. Runs only when
// BPM_INIT_IT_PG_HOST is set, like store-init.integration.test.ts (CI's postgres-schema job);
// it uses its own role and databases, so the two files can run side by side.
//
//   fresh     a fresh install: the source's 30 session_transcripts columns, session_concepts,
//             the state guard and its trigger, the constraints, the telemetry schema; a
//             second apply changes no schema and no row; --check exits 0.
//   partial   NEGATIVE CONTROL: only 000-007 applied, so the column set is the 16 base
//             columns and --check exits 1 naming what is missing. A guard refuses a NULL
//             session_id (SQLSTATE BP141) and changes nothing; once resolved, the upgrade
//             runs the stages' first-apply backfills.
//   existing  the stage runners themselves (scripts/migrations/stage-14 to stage-20) applied
//             by hand first, rows in every lifecycle state, then the initialiser: exit 0, no
//             row changed, and the only schema changes are the stage-17 rider's constraint and the
//             two empty owner columns of session_concepts with their index (db/init/011).

import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { Client, Pool } from "pg";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initPostgres, readSchemaFiles, runCli } from "../../../src/store-init.js";
import { migrateLifecycleColumns } from "../../../scripts/migrations/stage-14/migrate-lifecycle-columns.js";
import { dropEpisodesFullTranscript } from "../../../scripts/migrations/stage-14/drop-episodes-full-transcript.js";
import { migrateSessionConcepts } from "../../../scripts/migrations/stage-15/migrate-session-concepts.js";
import { migrateLifecycleState } from "../../../scripts/migrations/stage-15/migrate-lifecycle-state.js";
import { migrateAttemptCeilings } from "../../../scripts/migrations/stage-16/migrate-attempt-ceilings.js";
import { migrateRowlessVerify } from "../../../scripts/migrations/stage-17/migrate-rowless-verify.js";
import { migratePromotionIntegrity } from "../../../scripts/migrations/stage-18/migrate-promotion-integrity.js";
import { migrateScrIdGuard } from "../../../scripts/migrations/stage-18/migrate-scr-id-guard.js";
import { migrateRemediationRounds } from "../../../scripts/migrations/stage-19/migrate-remediation-rounds.js";
import { migrateTelemetrySchema } from "../../../scripts/migrations/stage-20/migrate-telemetry-schema.js";

const E = process.env;
const enabled = !!E.BPM_INIT_IT_PG_HOST;
const host = E.BPM_INIT_IT_PG_HOST ?? "";
const port = Number(E.BPM_INIT_IT_PG_PORT ?? "5432");
const ROLE = "bpm_init_lc";
const FRESH = "bpm_init_lc_fresh";
const PARTIAL = "bpm_init_lc_partial";
const EXISTING = "bpm_init_lc_existing";
const pass = randomBytes(18).toString("hex");
const lines: string[] = [];
const io = { out: (s: string) => lines.push(s), err: (s: string) => lines.push(s) };

/** memory.session_transcripts after stages 14-19: db/init/002's 16, then 14 (6), 15 (3), 16 (4), 19 (1). */
const BASE_COLUMNS = [
  "id", "qdrant_id", "session_id", "project", "content", "content_tsv", "message_count",
  "user_message_count", "has_corrections", "has_decisions", "extraction_tier", "recorded_at",
  "expires_at", "payload", "migrated_at", "created_at",
];
const TRANSCRIPT_COLUMNS = [
  ...BASE_COLUMNS,
  "archived_at", "archive_ref", "redaction_version", "reopen_count", "reopened_at", "processed",
  "lifecycle_state", "purged_at", "scr_id",
  "extract_attempts", "verify_attempts", "parked_at", "park_reason",
  "remediation_rounds",
];
const CONCEPT_COLUMNS = [
  "id", "session_id", "project", "scr", "scr_version", "extractor", "review_state", "review_notes",
  "reviewed_at", "qdrant_id", "promoted_at", "valid_from", "valid_until", "created_at", "scr_tsv",
  "verified_at", "verification",
  "owner", "owner_assurance", // db/init/011
];
/** What db/init/011 adds to an install that ran the stages by hand; nothing else may appear. */
const OWNER_ADDITIONS = [
  "memory | session_concepts | owner | text | YES | ",
  "memory | session_concepts | owner_assurance | text | YES | ",
  "memory | session_concepts_owner_idx | CREATE INDEX session_concepts_owner_idx ON memory.session_concepts USING btree (owner, created_at DESC)",
];
const TRANSCRIPT_CHECKS = [
  "session_transcripts_archive_state_agrees_check",
  "session_transcripts_archived_is_empty_check",
  "session_transcripts_attempts_nonneg_check",
  "session_transcripts_lifecycle_state_check",
  "session_transcripts_park_reason_check",
  "session_transcripts_purged_has_timestamp_check",
  "session_transcripts_remediation_rounds_check",
  "session_transcripts_scr_id_coherence_check",
];
const CONCEPT_CHECKS = [
  "session_concepts_promoted_is_approved_check",
  "session_concepts_review_state_check",
  "session_concepts_verified_has_provenance_check",
];
const TELEMETRY_TABLES = ["hook_events", "ingest_files", "sessions", "tool_calls", "turns"];
const TELEMETRY_VIEWS = ["hook_weekly", "ingest_freshness", "path_guessing_weekly", "session_weekly", "tool_call_retries", "tool_weekly"];

async function superuser(database = "postgres"): Promise<Client> {
  const c = new Client({ host, port, user: E.BPM_INIT_IT_PG_SUPERUSER, password: E.BPM_INIT_IT_PG_SUPERPASS, database });
  await c.connect();
  return c;
}
async function asRole(database: string): Promise<Client> {
  const c = new Client({ host, port, user: ROLE, password: pass, database });
  await c.connect();
  return c;
}
async function names(c: Client, sql: string, params: unknown[] = []): Promise<string[]> {
  return (await c.query(sql, params)).rows.map((r) => r.n as string);
}
const columnsOf = (c: Client, table: string) =>
  names(c, "SELECT column_name AS n FROM information_schema.columns WHERE table_schema = 'memory' AND table_name = $1 ORDER BY ordinal_position", [table]);
const checksOf = (c: Client, table: string) =>
  names(c, "SELECT conname AS n FROM pg_constraint WHERE conrelid = to_regclass($1) AND contype = 'c' ORDER BY 1", [table]);

/** Every schema fact a re-apply could change, OIDs left out, as sorted text lines. */
async function schemaSnapshot(c: Client): Promise<string[]> {
  const q = async (sql: string) => (await c.query(sql)).rows.map((r) => Object.values(r).join(" | "));
  const parts: string[][] = [];
  for (const sql of [
    `SELECT table_schema, table_name, column_name, data_type, is_nullable, coalesce(column_default, '')
         FROM information_schema.columns WHERE table_schema IN ('memory', 'telemetry')`,
    `SELECT conrelid::regclass::text, conname, pg_get_constraintdef(oid), convalidated::text
         FROM pg_constraint WHERE connamespace IN ('memory'::regnamespace, 'telemetry'::regnamespace)`,
    `SELECT schemaname, indexname, indexdef FROM pg_indexes WHERE schemaname IN ('memory', 'telemetry')`,
    `SELECT tgname, pg_get_triggerdef(oid), tgenabled::text FROM pg_trigger
         WHERE NOT tgisinternal AND tgrelid IN (SELECT oid FROM pg_class WHERE relnamespace IN ('memory'::regnamespace, 'telemetry'::regnamespace))`,
    `SELECT p.oid::regprocedure::text, pg_get_functiondef(p.oid) FROM pg_proc p WHERE p.pronamespace = 'memory'::regnamespace`,
    `SELECT schemaname, viewname, definition FROM pg_views WHERE schemaname = 'telemetry'`,
  ]) parts.push(await q(sql));
  return parts.flat().sort();
}

/** Every row of the tables the lifecycle files touch, as one hash per table. An owner column without a value
 *  counts as absent (db/init/011 adds two empty ones); one that somebody filled in changes the hash. */
async function rowHashes(c: Client): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const row = `(to_jsonb(x) - ARRAY(SELECT k FROM unnest(ARRAY['owner', 'owner_assurance']) k WHERE to_jsonb(x) ->> k IS NULL))::text`;
  for (const t of ["memory.session_transcripts", "memory.session_concepts", "memory.episodes", "telemetry.ingest_files", "telemetry.sessions"]) {
    const r = await c.query(`SELECT count(*)::int AS n, md5(coalesce(string_agg(${row}, E'\\n' ORDER BY ${row}), '')) AS h FROM ${t} x`);
    out[t] = `${r.rows[0].n}:${r.rows[0].h}`;
  }
  return out;
}

/** A transcript row as capture writes it; expires_at NULL only before stage-14 forbids it. */
const insertTranscript = (c: Client, sessionId: string | null, payload: object, expiresAt: string | null = "2026-01-15T00:00:00Z") =>
  c.query(
    `INSERT INTO memory.session_transcripts (id, qdrant_id, session_id, project, content, recorded_at, expires_at, payload)
     VALUES ($1, $2, $3, 'p', 'verbatim text', '2026-01-01T00:00:00Z', $4, $5)`,
    [randomUUID(), randomUUID(), sessionId, expiresAt, JSON.stringify(payload)],
  );

describe.skipIf(!enabled)("db/init lifecycle stages 14-20 through bulletproof-memory-init, live Postgres", () => {
  let dir = "";
  const envFor = (database: string): Record<string, string> => ({
    CLAUDE_MEMORY_PG_HOST: host,
    CLAUDE_MEMORY_PG_PORT: String(port),
    CLAUDE_MEMORY_PG_USER: ROLE,
    CLAUDE_MEMORY_PG_DB: database,
    CLAUDE_MEMORY_PG_PASSWORD_FILE: join(dir, "pg-password"),
    BPM_REQUIRED_VARS: "CLAUDE_MEMORY_PG_PASSWORD",
  });

  beforeAll(async () => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "bpm-init-lc-")));
    writeFileSync(join(dir, "pg-password"), `${pass}\n`, { mode: 0o600 });
    const su = await superuser();
    for (const d of [FRESH, PARTIAL, EXISTING]) await su.query(`DROP DATABASE IF EXISTS ${d}`);
    await su.query(`DROP ROLE IF EXISTS ${ROLE}`);
    await su.query(`CREATE ROLE ${ROLE} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD '${pass}'`);
    for (const d of [FRESH, PARTIAL, EXISTING]) await su.query(`CREATE DATABASE ${d} OWNER ${ROLE}`);
    await su.end();
    for (const d of [FRESH, PARTIAL, EXISTING]) {
      const s = await superuser(d);
      for (const ext of ["pg_trgm", "vector", "pgcrypto", "btree_gin"]) await s.query(`CREATE EXTENSION IF NOT EXISTS ${ext}`);
      await s.end();
    }
  });

  afterAll(async () => {
    rmSync(dir, { recursive: true, force: true });
    const su = await superuser();
    for (const d of [FRESH, PARTIAL, EXISTING]) await su.query(`DROP DATABASE IF EXISTS ${d}`);
    await su.query(`DROP ROLE IF EXISTS ${ROLE}`);
    await su.end();
  });

  it("fresh install: the stages' schema, exactly", async () => {
    lines.length = 0;
    expect(await runCli(["postgres"], envFor(FRESH), io)).toBe(0);
    expect(lines).toContain("postgres: created column memory.session_transcripts.remediation_rounds");
    expect(lines.some((l) => /created trigger session_transcripts_state_guard_trg on memory\.session_transcripts/.test(l))).toBe(true);
    const c = await asRole(FRESH);
    try {
      const cols = await columnsOf(c, "session_transcripts");
      expect(TRANSCRIPT_COLUMNS).toHaveLength(30);
      expect([...cols].sort()).toEqual([...TRANSCRIPT_COLUMNS].sort());
      expect(cols).toEqual(TRANSCRIPT_COLUMNS); // and in the stages' order
      expect(await columnsOf(c, "session_concepts")).toEqual(CONCEPT_COLUMNS);
      expect(await checksOf(c, "memory.session_transcripts")).toEqual(TRANSCRIPT_CHECKS);
      expect(await checksOf(c, "memory.session_concepts")).toEqual(CONCEPT_CHECKS);
      const nn = await names(c, `SELECT column_name AS n FROM information_schema.columns WHERE table_schema = 'memory'
        AND table_name = 'session_transcripts' AND column_name IN ('session_id', 'expires_at') AND is_nullable = 'NO' ORDER BY 1`);
      expect(nn).toEqual(["expires_at", "session_id"]);
      const prov = await c.query("SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conname = 'session_concepts_verified_has_provenance_check'");
      expect(prov.rows[0].d).toMatch(/jsonb_typeof\(verification\) = 'object'/);
      const idx = await c.query("SELECT indexdef FROM pg_indexes WHERE indexname = 'session_concepts_promotable_idx'");
      expect(idx.rows[0].indexdef).toMatch(/review_state = 'approved'/);
      const fn = await c.query("SELECT pg_get_functiondef('memory.session_transcripts_state_guard()'::regprocedure) AS d");
      expect(fn.rows[0].d).toContain("archiving may not change scr_id");
      expect(fn.rows[0].d).toContain("purge may not change scr_id");
      const tg = await c.query(`SELECT tgenabled::text AS e, pg_get_triggerdef(oid) AS d FROM pg_trigger
        WHERE tgrelid = 'memory.session_transcripts'::regclass AND tgname = 'session_transcripts_state_guard_trg'`);
      expect(tg.rows).toHaveLength(1);
      expect(tg.rows[0].e).toBe("O");
      expect(tg.rows[0].d).toMatch(/BEFORE UPDATE ON memory\.session_transcripts FOR EACH ROW EXECUTE FUNCTION memory\.session_transcripts_state_guard\(\)/);
      expect(await names(c, "SELECT tablename AS n FROM pg_tables WHERE schemaname = 'telemetry' ORDER BY 1")).toEqual(TELEMETRY_TABLES);
      expect(await names(c, "SELECT viewname AS n FROM pg_views WHERE schemaname = 'telemetry' ORDER BY 1")).toEqual(TELEMETRY_VIEWS);
      const owners = await names(c, `SELECT DISTINCT tableowner AS n FROM pg_tables WHERE schemaname IN ('memory', 'telemetry')`);
      expect(owners).toEqual([ROLE]);
      // Left in place on purpose (stage-14's drop is not applied by an initialiser).
      expect(await columnsOf(c, "episodes")).toContain("full_transcript");

      // The trigger is bound and is the stage-18 machine: an illegal edge raises.
      const sid = `lc-${randomUUID()}`;
      await insertTranscript(c, sid, { processed: false });
      await expect(c.query("UPDATE memory.session_transcripts SET lifecycle_state = 'verified' WHERE session_id = $1", [sid]))
        .rejects.toThrow(/illegal lifecycle_state transition captured -> verified/);
    } finally {
      await c.end();
    }
  });

  it("fresh install, second apply: no schema change, no row change, nothing reported created; --check exits 0", async () => {
    const c = await asRole(FRESH);
    try {
      // A row the lifecycle job has un-marked while its payload snapshot still says processed:
      // a second run of stage-14's one-off backfill would flip it back (the purge gate reads it).
      const sid = `lc-hazard-${randomUUID()}`;
      await insertTranscript(c, sid, { processed: true });
      expect((await c.query("SELECT processed FROM memory.session_transcripts WHERE session_id = $1", [sid])).rows[0].processed).toBe(false);
      const schema = await schemaSnapshot(c);
      const rows = await rowHashes(c);
      lines.length = 0;
      expect(await runCli(["postgres"], envFor(FRESH), io)).toBe(0);
      expect(lines.filter((l) => / created /.test(l))).toEqual([]);
      expect(await schemaSnapshot(c)).toEqual(schema);
      expect(await rowHashes(c)).toEqual(rows);
      expect((await c.query("SELECT processed FROM memory.session_transcripts WHERE session_id = $1", [sid])).rows[0].processed).toBe(false);
      lines.length = 0;
      expect(await runCli(["postgres", "--check"], envFor(FRESH), io)).toBe(0);
      expect(lines.filter((l) => / missing /.test(l))).toEqual([]);
    } finally {
      await c.end();
    }
  });

  it("NEGATIVE CONTROL: only 000-007 applied, the column set is not the stages' and --check exits 1", async () => {
    const c = await asRole(PARTIAL);
    try {
      const upTo007 = readSchemaFiles().filter((f) => f.name < "008");
      expect(upTo007.map((f) => f.name).at(-1)).toBe("007_memory_beliefs.sql");
      expect((await initPostgres(c, upTo007, "apply")).ok).toBe(true);
      const cols = await columnsOf(c, "session_transcripts");
      expect(cols).toEqual(BASE_COLUMNS);
      expect([...cols].sort()).not.toEqual([...TRANSCRIPT_COLUMNS].sort());
      lines.length = 0;
      expect(await runCli(["postgres", "--check"], envFor(PARTIAL), io)).toBe(1);
      for (const want of [
        "postgres: missing column memory.session_transcripts.archived_at",
        "postgres: missing column memory.session_transcripts.remediation_rounds",
        "postgres: missing table memory.session_concepts",
        "postgres: missing function memory.session_transcripts_state_guard()",
        "postgres: missing trigger session_transcripts_state_guard_trg on memory.session_transcripts executing memory.session_transcripts_state_guard()",
        "postgres: missing view telemetry.tool_weekly",
        "postgres: missing schema telemetry",
      ]) expect(lines).toContain(want);
    } finally {
      await c.end();
    }
  });

  it("upgrading that install: a NULL session_id stops the apply (SQLSTATE BP141) and changes nothing; resolved, the stages' first-apply backfills run", async () => {
    const c = await asRole(PARTIAL);
    try {
      await insertTranscript(c, null, {}, null);
      lines.length = 0;
      expect(await runCli(["postgres"], envFor(PARTIAL), io)).toBe(3);
      expect(lines.join("\n")).toMatch(/008_memory_lifecycle\.sql failed \(SQLSTATE BP141\)/);
      expect(lines.join("\n")).not.toContain(pass);
      expect(await columnsOf(c, "session_transcripts")).toEqual(BASE_COLUMNS); // rolled back
      await c.query("DELETE FROM memory.session_transcripts WHERE session_id IS NULL");

      const mined = `lc-mined-${randomUUID()}`;
      const fresh = `lc-new-${randomUUID()}`;
      await insertTranscript(c, mined, { processed: true }, null);
      await insertTranscript(c, fresh, { processed: false }, null);
      expect(await runCli(["postgres"], envFor(PARTIAL), io)).toBe(0);
      expect(await columnsOf(c, "session_transcripts")).toEqual(TRANSCRIPT_COLUMNS);
      const r = await c.query(
        "SELECT session_id, processed, expires_at, lifecycle_state FROM memory.session_transcripts WHERE session_id = ANY($1) ORDER BY session_id",
        [[mined, fresh]],
      );
      const by = new Map(r.rows.map((x) => [x.session_id, x]));
      expect(by.get(mined).processed).toBe(true); // stage-14's backfill from the payload snapshot
      expect(by.get(fresh).processed).toBe(false);
      expect(new Date(by.get(mined).expires_at).toISOString()).toBe("2026-01-15T00:00:00.000Z"); // recorded_at + 14 days
      expect(by.get(mined).lifecycle_state).toBe("captured");
      expect(await runCli(["postgres", "--check"], envFor(PARTIAL), io)).toBe(0);
    } finally {
      await c.end();
    }
  });

  it("existing install that ran stages 14-20 by hand: the initialiser succeeds and changes no row", async () => {
    const c = await asRole(EXISTING);
    const pool = new Pool({ host, port, user: ROLE, password: pass, database: EXISTING, max: 2 });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      expect((await initPostgres(c, readSchemaFiles().filter((f) => f.name < "008"), "apply")).ok).toBe(true);
      const sids = Array.from({ length: 6 }, (_, i) => `lc-existing-${i}-${randomUUID()}`);
      for (const s of sids) await insertTranscript(c, s, { processed: s === sids[5] }, null);

      // The operator's by-hand run: every wired stage runner, in order, as the memory role.
      // (The stage-17 rider is not wired to any npm script; this install never ran it.)
      await migrateLifecycleColumns(pool, false);
      await dropEpisodesFullTranscript(pool, false);
      await migrateSessionConcepts(pool, false);
      await migrateLifecycleState(pool, false);
      await migrateAttemptCeilings(pool, false);
      await migrateRowlessVerify(pool, false);
      await migratePromotionIntegrity(pool, false);
      await migrateScrIdGuard(pool, false);
      await migrateRemediationRounds(pool, false);
      await migrateTelemetrySchema(pool, false);

      // Live data in every lifecycle state.
      const scr = [randomUUID(), randomUUID()];
      await c.query(`INSERT INTO memory.session_concepts (id, session_id, scr, scr_version, review_state, promoted_at, verified_at, verification)
        VALUES ($1, $3, '{"concepts": ["a"]}', 'v1', 'approved', now(), now(), '{"assessor": "critic.assess"}'),
               ($2, $4, '{"concepts": ["b"]}', 'v1', 'auto', NULL, NULL, NULL)`, [scr[0], scr[1], sids[1], sids[2]]);
      await c.query("UPDATE memory.session_transcripts SET lifecycle_state = 'extracted', scr_id = $2 WHERE session_id = $1", [sids[1], scr[0]]);
      await c.query("UPDATE memory.session_transcripts SET lifecycle_state = 'extracted', scr_id = $2 WHERE session_id = $1", [sids[2], scr[1]]);
      await c.query("UPDATE memory.session_transcripts SET lifecycle_state = 'verified' WHERE session_id = $1", [sids[2]]);
      await c.query(`UPDATE memory.session_transcripts SET lifecycle_state = 'archived', archived_at = now(), archive_ref = 'age:ref',
        content = NULL WHERE session_id = $1`, [sids[3]]);
      await c.query("UPDATE memory.session_transcripts SET extract_attempts = 2, parked_at = now(), park_reason = 'op hold', remediation_rounds = 1 WHERE session_id = $1", [sids[4]]);
      // stage-14 backfilled this one from its payload snapshot; the lifecycle job has since un-marked it.
      await c.query("UPDATE memory.session_transcripts SET processed = false WHERE session_id = $1", [sids[5]]);
      await c.query(`INSERT INTO telemetry.ingest_files (file_key, project_slug, transcript_kind, device_id, inode)
        VALUES ('proj/abc.jsonl', 'proj', 'main', 1, 2)`);
      await c.query(`INSERT INTO telemetry.sessions (session_id, project_slug) VALUES ($1, 'proj')`, [randomUUID()]);

      const schema = await schemaSnapshot(c);
      const rows = await rowHashes(c);
      lines.length = 0;
      expect(await runCli(["postgres"], envFor(EXISTING), io)).toBe(0);
      expect(await rowHashes(c)).toEqual(rows);
      expect((await c.query("SELECT processed FROM memory.session_transcripts WHERE session_id = $1", [sids[5]])).rows[0].processed).toBe(false);
      // Two schema differences: the stage-17 rider's strengthened provenance CHECK, and the owner of a summary.
      const after = await schemaSnapshot(c);
      const gone = schema.filter((l) => !after.includes(l));
      const added = after.filter((l) => !schema.includes(l));
      expect(gone).toHaveLength(1);
      expect(added.filter((l) => OWNER_ADDITIONS.includes(l))).toEqual(OWNER_ADDITIONS);
      const checks = added.filter((l) => !OWNER_ADDITIONS.includes(l));
      expect(checks).toHaveLength(1);
      expect(gone[0]).toMatch(/^memory\.session_concepts \| session_concepts_verified_has_provenance_check \| CHECK \(\(\(verified_at IS NULL\) OR \(verification IS NOT NULL\)\)\)/);
      expect(checks[0]).toMatch(/^memory\.session_concepts \| session_concepts_verified_has_provenance_check \| .*jsonb_typeof\(verification\) = 'object'/);
      // full_transcript was dropped by hand; the initialiser does not bring it back.
      expect(await columnsOf(c, "episodes")).not.toContain("full_transcript");
      expect(await runCli(["postgres", "--check"], envFor(EXISTING), io)).toBe(0);
      // And again: a no-op now.
      const settled = await schemaSnapshot(c);
      expect(await runCli(["postgres"], envFor(EXISTING), io)).toBe(0);
      expect(await schemaSnapshot(c)).toEqual(settled);
      expect(await rowHashes(c)).toEqual(rows);
    } finally {
      log.mockRestore();
      await pool.end();
      await c.end();
    }
  }, 60_000);
});
