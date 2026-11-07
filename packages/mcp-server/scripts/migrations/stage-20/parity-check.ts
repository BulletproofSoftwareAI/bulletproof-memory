#!/usr/bin/env node
/**
 * Stage-20 parity check. READ-ONLY: it issues no DDL, no INSERT, no UPDATE and
 * no DELETE. The stage-19 shape: a result table, exit 0 iff every check
 * passes, exit 1 on a failed check, exit 2 on a connection error.
 *
 * Check 1 compares SOURCE against SOURCE and needs no database: the enum tuples
 * and identifier patterns in scripts/lifecycle/telemetry_extract.py (the values
 * the ingester pre-validates against, CISO C-ST-09) must equal the CHECK lists
 * and patterns in the migration's SQL, and the four `*_file_key_check` bodies
 * must be textually identical. It still reports when Postgres is unreachable.
 *
 * EVERY DATABASE CHECK READS THE CATALOG, NOT THE MIGRATION SOURCE. The point
 * is that `pg_attribute`, `pg_constraint`, `information_schema` are the only
 * witnesses that can contradict the migration; re-grepping `SQL` would prove
 * only that the file says what the file says. The expression-shape half of the
 * view rule cannot be read from the catalog and is proved offline by
 * tests/memory-migration/stage-20/req-s20-001.schema.test.ts.
 *
 * Nothing printed here can carry transcript text: the catalog holds names and
 * definitions, and the only row data read are counts.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Pool } from "pg";
import { makePool } from "../stage-8/lib/pg.js";
import { pgConn } from "../stage-8/lib/env.js";
import { SCHEMA, SQL, TABLES, VIEWS } from "./migrate-telemetry-schema.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, "..", "..", "..");
const EXTRACT_PY = join(REPO, "scripts", "lifecycle", "telemetry_extract.py");

interface Check {
  name: string;
  pass: boolean;
  detail: string;
}

const results: Check[] = [];
const info: string[] = [];
function record(name: string, pass: boolean, detail: string): void {
  results.push({ name, pass, detail });
}

/** Enum tuple -> the (constraint, column) CHECK IN lists it must equal. */
const ENUM_SITES: ReadonlyArray<readonly [string, ReadonlyArray<readonly [string, string]>]> = [
  ["ERROR_CLASSES", [["tool_calls_error_class_check", "error_class"]]],
  ["DENIAL_KINDS", [["tool_calls_denial_kind_check", "denial_kind"],
                    ["hook_events_denial_kind_check", "denial_kind"]]],
  ["HOOK_EVENTS", [["hook_events_hook_event_check", "hook_event"]]],
  ["HOOK_ATTACHMENT_TYPES", [["hook_events_attachment_type_check", "attachment_type"]]],
  ["STOP_REASONS", [["turns_stop_reason_check", "stop_reason"]]],
  ["SIGNALS", [["hook_events_signal_check", "signal"]]],
  ["TRANSCRIPT_KINDS", [["ingest_files_transcript_kind_check", "transcript_kind"]]],
];

/** Pattern constant -> the (constraint, column) CHECK patterns it must equal. */
const PATTERN_SITES: ReadonlyArray<readonly [string, ReadonlyArray<readonly [string, string]>]> = [
  ["FILE_KEY_RE", [["ingest_files_file_key_check", "file_key"],
                   ["turns_file_key_check", "file_key"],
                   ["tool_calls_file_key_check", "file_key"],
                   ["hook_events_file_key_check", "file_key"]]],
  ["SLUG_RE", [["ingest_files_project_slug_check", "project_slug"],
               ["sessions_project_slug_check", "project_slug"]]],
  ["ID_RE", [["turns_message_id_check", "message_id"],
             ["tool_calls_tool_use_id_check", "tool_use_id"],
             ["tool_calls_message_id_check", "message_id"],
             ["hook_events_tool_use_id_check", "tool_use_id"]]],
  ["TOOL_NAME_RE", [["tool_calls_tool_name_check", "tool_name"],
                    ["hook_events_tool_name_check", "tool_name"]]],
  ["MODEL_RE", [["turns_model_check", "model"]]],
  ["CLI_VERSION_RE", [["sessions_cli_version_check", "cli_version"]]],
];

const FILE_KEY_CHECKS = [
  "ingest_files_file_key_check", "turns_file_key_check",
  "tool_calls_file_key_check", "hook_events_file_key_check",
] as const;

/**
 * The categoricals whose 'other' rate is printed (A-7). Identifiers come ONLY
 * from this constant list and are quoted server-side with format('%I').
 */
const CATEGORICALS: ReadonlyArray<readonly [table: string, column: string]> = [
  ["tool_calls", "tool_name"], ["tool_calls", "error_class"], ["tool_calls", "denial_kind"],
  ["turns", "model"], ["turns", "stop_reason"],
  ["hook_events", "hook_event"], ["hook_events", "attachment_type"], ["hook_events", "denial_kind"],
];

/** Column types that must not exist anywhere in the schema. ARRAY and
 *  USER-DEFINED are included because `text[]` or a domain over text would
 *  report a data_type other than `text` and so escape the CHECK rule. */
const FORBIDDEN_TYPES = [
  "json", "jsonb", "bytea", "character varying", "character", "ARRAY", "USER-DEFINED",
];

const GENERATED = [["tool_calls", "error_class"], ["tool_calls", "duration_ms"]] as const;

// ---------------------------------------------------------------- source parse

/** Strip `--` comments outside string literals, so a comment cannot fake a match. */
function stripSqlComments(sql: string): string {
  let out = "";
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    if (ch === "'") {
      const end = sql.indexOf("'", i + 1);
      let j = end;
      while (j !== -1 && sql[j + 1] === "'") j = sql.indexOf("'", j + 2);
      if (j === -1) throw new Error("unterminated string literal in SQL");
      out += sql.slice(i, j + 1);
      i = j + 1;
    } else if (ch === "-" && sql[i + 1] === "-") {
      const nl = sql.indexOf("\n", i);
      i = nl === -1 ? sql.length : nl;
    } else {
      out += ch;
      i += 1;
    }
  }
  return out;
}

/**
 * Every lookup below uses a FIXED pattern that captures the name, then compares
 * the capture with `===`. No caller-supplied string is ever compiled into a
 * RegExp, so no input can widen a pattern or make it backtrack.
 */
function firstNamed(src: string, re: RegExp, name: string): RegExpExecArray | null {
  for (const m of src.matchAll(re)) {
    if (m[1] === name) return m as RegExpExecArray;
  }
  return null;
}

/** The body inside `CONSTRAINT <name> CHECK ( ... )`, or null if absent. */
function constraintBody(sql: string, name: string): string | null {
  const m = firstNamed(sql, /CONSTRAINT\s+(\w+)\s+CHECK\s*\(/g, name);
  if (m === null) return null;
  let depth = 1;
  let i = m.index + m[0].length;
  const start = i;
  while (i < sql.length && depth > 0) {
    const ch = sql[i];
    if (ch === "'") {
      i = sql.indexOf("'", i + 1);
      while (i !== -1 && sql[i + 1] === "'") i = sql.indexOf("'", i + 2);
      if (i === -1) return null;
    } else if (ch === "(") {
      depth += 1;
    } else if (ch === ")") {
      depth -= 1;
      if (depth === 0) return sql.slice(start, i);
    }
    i += 1;
  }
  return null;
}

function quotedItems(list: string): string[] | null {
  const items = [...list.matchAll(/'([^']*)'/g)].map((m) => m[1]);
  const rest = list.replace(/'[^']*'/g, "");
  return /^[\s,]*$/.test(rest) ? items : null;
}

function sqlInList(body: string, column: string): string[] | null {
  const m = firstNamed(body, /\b(\w+)\s+IN\s*\(([^)]*)\)/g, column);
  return m === null ? null : quotedItems(m[2]);
}

function sqlPattern(body: string, column: string): string | null {
  const m = firstNamed(body, /\b(\w+)\s*~\s*'((?:[^']|'')*)'/g, column);
  return m === null ? null : m[2].replace(/''/g, "'");
}

function pyTuple(py: string, name: string): string[] | null {
  const m = firstNamed(py, /^(\w+)\s*=\s*\(([^)]*)\)/gm, name);
  return m === null ? null : quotedItems(m[2]);
}

function pyPattern(py: string, name: string): string | null {
  const m = firstNamed(py, /^(\w+)\s*=\s*re\.compile\(\s*r"([^"]*)"\s*\)/gm, name);
  return m === null ? null : m[2];
}

function sameList(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

function checkSourceAgreement(): void {
  const name = "1. source agreement: telemetry_extract.py constants == SQL CHECKs";
  let py: string;
  try {
    py = readFileSync(EXTRACT_PY, "utf8");
  } catch (e) {
    record(name, false, `could not read scripts/lifecycle/telemetry_extract.py: ${(e as Error).message}`);
    return;
  }
  const sql = stripSqlComments(SQL);
  const bad: string[] = [];
  let compared = 0;

  for (const [constant, sites] of ENUM_SITES) {
    const want = pyTuple(py, constant);
    if (want === null) { bad.push(`${constant}: not found as a tuple of single-quoted literals`); continue; }
    for (const [con, col] of sites) {
      const body = constraintBody(sql, con);
      const got = body === null ? null : sqlInList(body, col);
      compared += 1;
      if (got === null) bad.push(`${con}: no IN list for ${col}`);
      else if (!sameList(want, got)) bad.push(`${constant} != ${con} (${got.join(",")})`);
    }
  }
  for (const [constant, sites] of PATTERN_SITES) {
    const want = pyPattern(py, constant);
    if (want === null) { bad.push(`${constant}: not found as re.compile(r"...")`); continue; }
    for (const [con, col] of sites) {
      const body = constraintBody(sql, con);
      const got = body === null ? null : sqlPattern(body, col);
      compared += 1;
      if (got === null) bad.push(`${con}: no ~ pattern for ${col}`);
      else if (got !== want) bad.push(`${constant} != ${con}`);
    }
  }
  const fk = FILE_KEY_CHECKS.map((c) => constraintBody(sql, c));
  const norm = fk.map((b) => (b === null ? null : b.replace(/\s+/g, " ").trim()));
  compared += 1;
  if (norm.some((b) => b === null) || new Set(norm).size !== 1) {
    bad.push("the four *_file_key_check bodies are not textually identical");
  }

  record(name, bad.length === 0,
         bad.length === 0
           ? `${compared} comparisons: ${ENUM_SITES.length} enum tuples, ${PATTERN_SITES.length} ` +
             `patterns, and the four *_file_key_check bodies identical`
           : `MISMATCH: ${bad.join(" | ")}`);
}

// -------------------------------------------------------------- catalog checks

const DB_CHECK_NAMES = [
  `2. ${TABLES.length} tables exist as base tables`,
  `3. ${VIEWS.length} views exist`,
  "4. no json/jsonb/bytea/varchar/char/array/domain column",
  "5. every base-table text column is covered by a CHECK",
  "6. every named CHECK in SQL exists in the catalog",
  "7. every view column resolves to telemetry base tables",
  "8. error_class and duration_ms are STORED generated columns",
];

async function checkDatabase(pool: Pool): Promise<void> {
  const ns = await pool.query(`SELECT to_regnamespace($1) IS NOT NULL AS present`, [SCHEMA]);
  if (ns.rows[0].present !== true) {
    for (const n of DB_CHECK_NAMES) record(n, false, `schema ${SCHEMA} absent`);
    return;
  }

  const rels = await pool.query(
    `SELECT c.relname, c.relkind::text AS relkind
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1`,
    [SCHEMA]);
  const kind = new Map<string, string>(
    (rels.rows as { relname: string; relkind: string }[]).map((r) => [r.relname, r.relkind]));

  const missingTables = TABLES.filter((t) => kind.get(t) !== "r");
  record(DB_CHECK_NAMES[0], missingTables.length === 0,
         missingTables.length === 0 ? TABLES.join(", ") : `absent or not a table: ${missingTables.join(", ")}`);

  const missingViews = VIEWS.filter((v) => kind.get(v) !== "v");
  record(DB_CHECK_NAMES[1], missingViews.length === 0,
         missingViews.length === 0 ? VIEWS.join(", ") : `absent or not a view: ${missingViews.join(", ")}`);

  const forbidden = await pool.query(
    `SELECT table_name, column_name, data_type
       FROM information_schema.columns
      WHERE table_schema = $1 AND data_type = ANY($2::text[])
      ORDER BY table_name, column_name`,
    [SCHEMA, FORBIDDEN_TYPES]);
  const ncols = await pool.query(
    `SELECT count(*)::int AS n FROM information_schema.columns WHERE table_schema = $1`, [SCHEMA]);
  record(DB_CHECK_NAMES[2], forbidden.rowCount === 0,
         forbidden.rowCount === 0
           ? `0 of ${ncols.rows[0].n} column(s) (tables and views) have a forbidden type`
           : (forbidden.rows as { table_name: string; column_name: string; data_type: string }[])
               .map((r) => `${r.table_name}.${r.column_name}=${r.data_type}`).join(", "));

  // A foreign key does NOT count: only contype 'c' constraints whose conkey
  // names the column's attnum.
  const uncovered = await pool.query(
    `SELECT c.relname, a.attname
       FROM pg_attribute a
       JOIN pg_class c ON c.oid = a.attrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1 AND c.relkind = 'r'
        AND a.attnum > 0 AND NOT a.attisdropped
        AND a.atttypid = 'text'::regtype
        AND NOT EXISTS (SELECT 1 FROM pg_constraint con
                         WHERE con.conrelid = c.oid AND con.contype = 'c'
                           AND a.attnum = ANY (con.conkey))
      ORDER BY c.relname, a.attname`,
    [SCHEMA]);
  const ntext = await pool.query(
    `SELECT count(*)::int AS n
       FROM pg_attribute a
       JOIN pg_class c ON c.oid = a.attrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1 AND c.relkind = 'r'
        AND a.attnum > 0 AND NOT a.attisdropped AND a.atttypid = 'text'::regtype`,
    [SCHEMA]);
  record(DB_CHECK_NAMES[3], uncovered.rowCount === 0,
         uncovered.rowCount === 0
           ? `all ${ntext.rows[0].n} base-table text column(s) are in the conkey of a CHECK`
           : "NOT covered: " + (uncovered.rows as { relname: string; attname: string }[])
               .map((r) => `${r.relname}.${r.attname}`).join(", "));

  // Named CHECKs: CREATE TABLE IF NOT EXISTS over a pre-existing table would
  // silently skip them, so their presence is read from the catalog.
  const declared = [...stripSqlComments(SQL).matchAll(/CONSTRAINT\s+([a-z_]+)\s+CHECK\b/g)].map((m) => m[1]);
  const present = await pool.query(
    `SELECT con.conname
       FROM pg_constraint con JOIN pg_namespace n ON n.oid = con.connamespace
      WHERE n.nspname = $1 AND con.contype = 'c' AND con.conname = ANY($2::text[])`,
    [SCHEMA, declared]);
  const presentNames = new Set((present.rows as { conname: string }[]).map((r) => r.conname));
  const missingChecks = declared.filter((d) => !presentNames.has(d));
  record(DB_CHECK_NAMES[4], missingChecks.length === 0 && declared.length > 0,
         missingChecks.length === 0
           ? `${declared.length} named CHECK constraint(s) present`
           : `absent: ${missingChecks.join(", ")}`);

  // View dependencies, followed recursively through views in VIEWS.
  const usage = await pool.query(
    `SELECT DISTINCT vcu.view_name, vcu.table_schema, vcu.table_name, c.relkind::text AS relkind
       FROM information_schema.view_column_usage vcu
       JOIN pg_namespace n ON n.nspname = vcu.table_schema
       JOIN pg_class c ON c.relnamespace = n.oid AND c.relname = vcu.table_name
      WHERE vcu.view_schema = $1
      ORDER BY 1, 2, 3`,
    [SCHEMA]);
  type Ref = { table_schema: string; table_name: string; relkind: string };
  const refs = new Map<string, Ref[]>();
  for (const r of usage.rows as (Ref & { view_name: string })[]) {
    const list = refs.get(r.view_name) ?? [];
    list.push(r);
    refs.set(r.view_name, list);
  }
  const viewSet = new Set<string>(VIEWS);
  const problems: string[] = [];
  const baseTables = new Set<string>();
  const viewEdges = new Set<string>();
  function resolve(view: string, depth: number, stack: string[]): void {
    if (depth > VIEWS.length) { problems.push(`${stack.join(" -> ")}: depth over ${VIEWS.length}`); return; }
    if (stack.includes(view)) { problems.push(`cycle: ${[...stack, view].join(" -> ")}`); return; }
    const list = refs.get(view) ?? [];
    if (list.length === 0) { problems.push(`${view}: no column dependencies recorded`); return; }
    for (const r of list) {
      if (r.table_schema !== SCHEMA) {
        problems.push(`${view} reads ${r.table_schema}.${r.table_name} (outside ${SCHEMA})`);
      } else if (r.relkind === "r") {
        baseTables.add(r.table_name);
      } else if (r.relkind === "v" && viewSet.has(r.table_name)) {
        viewEdges.add(`${view}->${r.table_name}`);
        resolve(r.table_name, depth + 1, [...stack, view]);
      } else {
        problems.push(`${view} reads ${r.table_name} (relkind ${r.relkind}, not a base table or member of VIEWS)`);
      }
    }
  }
  for (const v of VIEWS) resolve(v, 1, []);
  record(DB_CHECK_NAMES[5], problems.length === 0,
         problems.length === 0
           ? `${VIEWS.length} view(s) resolve to base tables: ${[...baseTables].sort().join(", ")}; ` +
             `view-to-view edges followed: ${viewEdges.size ? [...viewEdges].sort().join(", ") : "(none)"}`
           : problems.join(" | "));

  const gen = await pool.query(
    `SELECT c.relname, a.attname, a.attgenerated::text AS g
       FROM pg_attribute a
       JOIN pg_class c ON c.oid = a.attrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1 AND c.relname = $2 AND a.attname = ANY($3::text[])`,
    [SCHEMA, "tool_calls", GENERATED.map(([, col]) => col)]);
  const g = new Map((gen.rows as { attname: string; g: string }[]).map((r) => [r.attname, r.g]));
  const notGen = GENERATED.filter(([, col]) => g.get(col) !== "s");
  record(DB_CHECK_NAMES[6], notGen.length === 0,
         GENERATED.map(([t, col]) => `${t}.${col} attgenerated=${JSON.stringify(g.get(col) ?? "absent")}`)
           .join(", "));

  // 'other' rates. Informational: a high rate says an enum map is wrong, but it
  // is not a schema failure.
  if (missingTables.length === 0) {
    for (const [table, column] of CATEGORICALS) {
      const q = await pool.query(
        `SELECT format('SELECT count(*)::bigint AS total, ` +
        `count(*) FILTER (WHERE %I = $1)::bigint AS other FROM %I.%I', $1::text, $2::text, $3::text) AS q`,
        [column, SCHEMA, table]);
      const r = await pool.query(String(q.rows[0].q), ["other"]);
      const total = Number(r.rows[0].total);
      const other = Number(r.rows[0].other);
      const rate = total === 0 ? "n/a" : (other / total).toFixed(4);
      info.push(`'other' rate ${table}.${column}: ${other}/${total} (${rate})`);
    }
  }
  info.push("dup_skipped: not derivable from the catalog (duplicates are never stored); " +
            "see run_summary and `telemetry_ingest.py report --status`");
}

async function main(): Promise<void> {
  checkSourceAgreement();

  let connectionFailed: string | null = null;
  let target = "(unresolved)";
  try {
    const c = pgConn();
    target = `${c.host}:${c.port}`;
  } catch (e) {
    connectionFailed = (e as Error).message;
  }
  if (connectionFailed === null) {
    const pool = makePool();
    try {
      await checkDatabase(pool);
    } catch (e) {
      connectionFailed = (e as Error).message;
    } finally {
      await pool.end().catch(() => undefined);
    }
  }

  console.log(`\nstage-20 parity check (target ${target})`);
  console.log("=".repeat(72));
  for (const r of results) {
    console.log(`${r.pass ? "PASS" : "FAIL"}  ${r.name}`);
    console.log(`      ${r.detail}`);
  }
  console.log("=".repeat(72));
  for (const line of info) console.log(`INFO  ${line}`);

  if (connectionFailed !== null) {
    console.error(`\nCONNECTION ERROR: ${connectionFailed}`);
    console.error("The database checks did NOT run. Nothing about the applied state was verified.");
    process.exit(2);
  }

  const failed = results.filter((r) => !r.pass);
  if (failed.length > 0) {
    console.error(`\n${failed.length} check(s) FAILED: ${failed.map((r) => r.name).join(", ")}`);
    process.exit(1);
  }
  console.log(`\nAll ${results.length} checks passed.`);
}

main().catch((e) => { console.error((e as Error).message); process.exit(2); });
