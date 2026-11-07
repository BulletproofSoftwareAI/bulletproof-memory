/**
 * Stage-20 / REQ-S20-002: dry-run parity, apply, catalog parity, the live
 * 144-combination error_class truth table (spec §3.7 live half), and a second
 * apply that changes nothing (RQ-3 = A, the stage-19 shape).
 *
 * !! THIS FILE APPLIES THE MIGRATION IN COMMIT MODE to whatever database
 * !! the repo-root .env names. Per the INC-P2-1
 * !! mandate that is gated on an explicit env opt-in and NOT on this comment:
 * !!
 * !!   STAGE20_ALLOW_APPLY=1 npm run test:stage-20
 * !!
 * !! It is the OPERATOR's step, after the supervised apply (spec §3.19 step 2).
 * !! The effective target host:port is printed before anything runs.
 *
 * It writes no rows: the truth table is evaluated over a VALUES list, every
 * value `$N`-bound, never through a table.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { Pool } from "pg";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { pgEnv, exportPgEnvToProcess, tcpProbe } from "../stage-13/_helpers.js";
import { SQL, SCHEMA, TABLES, VIEWS } from "../../../scripts/migrations/stage-20/migrate-telemetry-schema.js";
import {
  parseSchema, viewFindings, errorClassCase, ecCombinations, ecReference,
} from "./_sql-model.js";

const run = promisify(execFile);

exportPgEnvToProcess();
const env = pgEnv();
const pool = new Pool({
  user: env.user, database: env.database, password: env.password,
  host: env.host, port: env.port, application_name: "stage-20-tests",
});

const REPO = process.cwd();
const RUNNER = "scripts/migrations/stage-20/run-all.ts";
const PARITY = "scripts/migrations/stage-20/parity-check.ts";
const APPLY_ALLOWED = process.env.STAGE20_ALLOW_APPLY === "1";
let reachable = false;

beforeAll(async () => {
  reachable = await tcpProbe(env.host, env.port, 3000);
  if (reachable && !APPLY_ALLOWED) {
    reachable = false;
    console.error(
      "\n" + "!".repeat(72) +
      "\n!! STAGE-20 PARITY/APPLY TESTS SKIPPED: STAGE20_ALLOW_APPLY is not set." +
      "\n!! This suite applies the migration in commit mode, to the database in" +
      "\n!! the repo-root .env. NOTHING WAS VERIFIED. Run it deliberately:" +
      "\n!!   STAGE20_ALLOW_APPLY=1 npm run test:stage-20" +
      "\n" + "!".repeat(72) + "\n");
    return;
  }
  if (!reachable) {
    console.error(
      "\n" + "!".repeat(72) +
      "\n!! STAGE-20 TESTS SKIPPED: Postgres unreachable at " + env.host + ":" + env.port +
      "\n!! NOTHING WAS VERIFIED." +
      "\n" + "!".repeat(72) + "\n");
    return;
  }
  console.error(`\n[stage-20 tests] target ${env.host}:${env.port}\n`);
});

afterAll(async () => { await pool.end(); });

/**
 * Every schema fact stage-20 could touch: relations, columns (with generation),
 * constraints, indexes, view definitions, the schema comment, and row counts
 * (a schema-only snapshot would certify a run that silently wrote rows).
 */
async function snapshot(): Promise<string> {
  const rels = await pool.query(
    `SELECT c.relname, c.relkind::text AS relkind
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1 ORDER BY 1`, [SCHEMA]);
  const cols = await pool.query(
    `SELECT table_name, column_name, ordinal_position, data_type, is_nullable,
            column_default, is_generated, generation_expression
       FROM information_schema.columns WHERE table_schema = $1
      ORDER BY table_name, ordinal_position`, [SCHEMA]);
  const cons = await pool.query(
    `SELECT con.conname, con.contype::text AS contype, pg_get_constraintdef(con.oid) AS def
       FROM pg_constraint con JOIN pg_namespace n ON n.oid = con.connamespace
      WHERE n.nspname = $1 ORDER BY 1`, [SCHEMA]);
  const idx = await pool.query(
    `SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = $1 ORDER BY 1`, [SCHEMA]);
  const views = await pool.query(
    `SELECT c.relname, pg_get_viewdef(c.oid, true) AS def
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1 AND c.relkind = 'v' ORDER BY 1`, [SCHEMA]);
  const comment = await pool.query(
    `SELECT obj_description(to_regnamespace($1)::oid, 'pg_namespace') AS c`, [SCHEMA]);
  const counts: Record<string, string> = {};
  const present = new Set((rels.rows as { relname: string; relkind: string }[])
    .filter((r) => r.relkind === "r").map((r) => r.relname));
  for (const t of TABLES) {
    if (!present.has(t)) continue;
    const q = await pool.query(
      `SELECT format('SELECT count(*)::bigint AS n FROM %I.%I', $1::text, $2::text) AS q`, [SCHEMA, t]);
    counts[t] = String((await pool.query(String(q.rows[0].q))).rows[0].n);
  }
  return JSON.stringify({
    relations: rels.rows, columns: cols.rows, constraints: cons.rows, indexes: idx.rows,
    views: views.rows, comment: comment.rows[0].c, counts,
  }, null, 1);
}

async function tsx(script: string, args: string[]): Promise<{ out: string; code: number }> {
  try {
    const { stdout, stderr } = await run("npx", ["tsx", script, ...args], {
      cwd: REPO, env: process.env, maxBuffer: 8 * 1024 * 1024,
    });
    return { out: stdout + stderr, code: 0 };
  } catch (e) {
    const err = e as { stdout?: string; stderr?: string; code?: number };
    return { out: (err.stdout ?? "") + (err.stderr ?? ""), code: typeof err.code === "number" ? err.code : 1 };
  }
}

describe("stage-20 dry-run parity, apply, truth table and idempotency", () => {
  it("changes NOTHING in dry-run mode", { timeout: 120_000 }, async () => {
    if (!reachable) return;
    const before = await snapshot();
    const r = await tsx(RUNNER, ["--dry-run"]);
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain("[stage-20] dry run complete");
    expect(await snapshot()).toBe(before);
  });

  it("runs every guard in dry-run and shows the SQL", { timeout: 120_000 }, async () => {
    if (!reachable) return;
    const { out } = await tsx(RUNNER, ["--dry-run"]);
    expect(out).toMatch(/\[stage-20\] target \S+:\d+ \(dry run, read-only\)/);
    expect(out).toMatch(/\[stage-20\] server_version_num \d+ \(>= 120000\)/);
    expect(out).toMatch(/\[stage-20\] schema telemetry present: (true|false)/);
    expect(out).toMatch(/\[stage-20\] shape gate: (schema absent, first apply|.*a second apply, not a conflict)/);
    expect(out).toMatch(/\[stage-20\] existing constraints: \d+, views: \d+/);
    expect(out).toMatch(/\[stage-20\] existing row counts: /);
    expect(out).toContain("CREATE TABLE IF NOT EXISTS telemetry.tool_calls (");
    expect(out).toContain("CREATE OR REPLACE VIEW telemetry.ingest_freshness AS");
  });

  it("never prints a credential", { timeout: 120_000 }, async () => {
    if (!reachable) return;
    const dry = await tsx(RUNNER, ["--dry-run"]);
    const parity = await tsx(PARITY, []);
    for (const out of [dry.out, parity.out]) {
      expect(out).not.toContain(`password`);
      if (env.password.length >= 8) expect(out).not.toContain(env.password);
      expect(out).not.toMatch(/postgres(ql)?:\/\//);
    }
  });

  it("applies the declared schema in commit mode", { timeout: 120_000 }, async () => {
    if (!reachable) return;
    const r = await tsx(RUNNER, []);
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain("[stage-20] migration complete");
    const rels = await pool.query(
      `SELECT c.relname, c.relkind::text AS relkind
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = $1 AND c.relkind IN ('r', 'v') ORDER BY 1`, [SCHEMA]);
    const got = (rels.rows as { relname: string; relkind: string }[]).map((x) => `${x.relname}:${x.relkind}`);
    expect(got).toEqual([...TABLES.map((t) => `${t}:r`), ...VIEWS.map((v) => `${v}:v`)].sort());
  });

  it("parity:stage-20 exits 0 with every check passing", { timeout: 120_000 }, async () => {
    if (!reachable) return;
    const r = await tsx(PARITY, []);
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain("All 8 checks passed.");
    expect(r.out).not.toMatch(/^FAIL/m);
    expect(r.out).toContain("view-to-view edges followed: tool_weekly->tool_call_retries");
  });

  it("evaluates all 144 error_class combinations through Postgres to the reference table", { timeout: 60_000 }, async () => {
    if (!reachable) return;
    const caseText = errorClassCase(parseSchema(SQL));
    const rows = ecCombinations();
    const params: (number | boolean | string | null)[] = [];
    const tuples = rows.map((r, i) => {
      params.push(i, r.hook_blocked, r.has_result, r.denial_kind, r.is_error, r.interrupted);
      const b = i * 6;
      return `($${b + 1}::int, $${b + 2}::boolean, $${b + 3}::boolean, $${b + 4}::text, ` +
             `$${b + 5}::boolean, $${b + 6}::boolean)`;
    });
    // The CASE text is taken from the exported SQL (a constant); every value is bound.
    const q = await pool.query(
      `SELECT v.i, ${caseText} AS error_class
         FROM (VALUES ${tuples.join(", ")})
              AS v(i, hook_blocked, has_result, denial_kind, is_error, interrupted)
        ORDER BY v.i`, params);
    expect(q.rowCount).toBe(144);
    const mismatches = (q.rows as { i: number; error_class: string }[])
      .filter((r) => r.error_class !== ecReference(rows[r.i]))
      .map((r) => ({ ...rows[r.i], got: r.error_class, want: ecReference(rows[r.i]) }));
    expect(mismatches).toEqual([]);
    console.error(`[stage-20 tests] 144/144 error_class tuples match`);
  });

  it("the catalog's view text columns equal the offline shape classification (A-5)", { timeout: 60_000 }, async () => {
    if (!reachable) return;
    const cat = await pool.query(
      `SELECT table_name || '.' || column_name AS c
         FROM information_schema.columns
        WHERE table_schema = $1 AND table_name = ANY($2::text[]) AND data_type = 'text'
        ORDER BY 1`, [SCHEMA, [...VIEWS]]);
    const offline = viewFindings(parseSchema(SQL));
    expect(offline.findings).toEqual([]);
    expect((cat.rows as { c: string }[]).map((r) => r.c).sort()).toEqual(offline.textColumns);
  });

  it("is idempotent: a second apply changes nothing and says so", { timeout: 120_000 }, async () => {
    if (!reachable) return;
    const before = await snapshot();
    const r = await tsx(RUNNER, []);
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain("[stage-20] migration complete");
    expect(r.out).toContain("[stage-20] schema telemetry present: true");
    expect(r.out).toContain("a second apply, not a conflict");
    expect(await snapshot()).toBe(before);
  });
});
