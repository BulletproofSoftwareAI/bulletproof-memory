#!/usr/bin/env node
/**
 * Composes db/init/008_memory_lifecycle.sql and db/init/009_telemetry_schema.sql from
 * the migration stages 14 to 20, so bulletproof-memory-init (src/store-init.ts),
 * db/apply-schema.sh and docker-entrypoint-initdb.d give a fresh install the schema
 * those stages produce, and an existing install that ran some or all of them by hand
 * the same schema with no data changed.
 *
 *   npx tsx scripts/migrations/lifecycle-init/compose.ts           exit 1 if a file drifted
 *   npx tsx scripts/migrations/lifecycle-init/compose.ts --write   rewrite both files
 *
 * SINGLE SOURCE. Every schema statement in the two files is a stage module's exported
 * SQL constant, verbatim; tests/lifecycle-init-files.test.ts fails if a file differs
 * from what this composer returns. The composer adds only:
 *
 *   * the stages' data-protecting guards, which the stage runners run in TypeScript
 *     before their SQL, as DO blocks that RAISE a SQLSTATE in class BP (store-init
 *     prints only the SQLSTATE, never the server's message; docs/ADMINISTRATOR.md
 *     lists the codes);
 *   * stage-14's `session_id SET NOT NULL`, which its runner issues after the SQL
 *     constant (checked present in the module's source below);
 *   * a gate on stage-14's one-off `processed` backfill: it runs only on the apply
 *     that adds the column. Re-run later it would re-mark rows the lifecycle job has
 *     since unmarked, and `processed` is the column the purge gate reads;
 *   * stage-18's state guard in place of stage-15's (stage-18 says it supersedes it),
 *     so no apply ever re-installs the weaker body, not even for one statement.
 *
 * DELIBERATELY LEFT OUT, and why:
 *   * stage-14 drop-episodes-full-transcript. Dropping a column of an existing install
 *     from an initialiser is data loss; the server neither reads nor writes
 *     memory.episodes.full_transcript (src/postgres-mirror.ts omits it), so leaving
 *     it in place costs nothing.
 *   * operator ritual around the SQL: dry-run printing, population reports, the
 *     stage-18 SHA-256 drift gate against its rollback dump (db/init owns the state
 *     guard's definition from here on, as it owns every function it declares),
 *     `SET LOCAL lock_timeout` (meaningless under psql autocommit, where these files
 *     also run), and pre-checks whose statement fails on its own with the same
 *     effect (stage-15's jsonb_to_tsvector volatility probe, stage-20's server
 *     version probe, the "table exists" checks the file order already guarantees).
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { SQL as S14_COLUMNS } from "../stage-14/migrate-lifecycle-columns.js";
import { SQL as S15_CONCEPTS, REQUIRED_COLUMNS as S15_CONCEPT_COLUMNS } from "../stage-15/migrate-session-concepts.js";
import { SQL as S15_STATE } from "../stage-15/migrate-lifecycle-state.js";
import { SQL as S16_ATTEMPTS } from "../stage-16/migrate-attempt-ceilings.js";
import { SQL as S17_VERIFY } from "../stage-17/migrate-rowless-verify.js";
import { SQL as S17_RIDER, PREDICATE as S17_RIDER_PREDICATE } from "../stage-17/migrate-verification-not-empty.js";
import { SQL as S18_PROMOTION } from "../stage-18/migrate-promotion-integrity.js";
import { STATE_GUARD_SQL as S18_STATE_GUARD } from "../stage-18/migrate-scr-id-guard.js";
import { SQL as S19_ROUNDS, COLUMN as S19_COLUMN } from "../stage-19/migrate-remediation-rounds.js";
import {
  SQL as S20_TELEMETRY, SCHEMA as S20_SCHEMA, TABLES as S20_TABLES, VIEWS as S20_VIEWS,
  TABLE_SHAPES as S20_SHAPES, CATALOG_TYPE as S20_CATALOG_TYPE,
} from "../stage-20/migrate-telemetry-schema.js";

const HERE = dirname(fileURLToPath(import.meta.url));
export const INIT_DIR = join(HERE, "..", "..", "..", "db", "init");
export const LIFECYCLE_FILE = "008_memory_lifecycle.sql";
export const TELEMETRY_FILE = "009_telemetry_schema.sql";

/** stage-14's runner issues this after its SQL constant (migrateLifecycleColumns). */
export const S14_SESSION_ID_NOT_NULL =
  "ALTER TABLE memory.session_transcripts ALTER COLUMN session_id SET NOT NULL";

/** stage-14's one-off backfill of `processed`, exactly as its SQL constant has it. */
export const S14_PROCESSED_BACKFILL = `UPDATE memory.session_transcripts
   SET processed = true
 WHERE processed = false AND payload->>'processed' = 'true';`;

const S15_GUARD_START = "CREATE OR REPLACE FUNCTION memory.session_transcripts_state_guard()";
const S15_GUARD_END = "$guard$ LANGUAGE plpgsql;";

/** The custom SQLSTATEs the guards raise (class BP: no PostgreSQL class uses it). */
export const GUARD_CODES = {
  nullSessionId: "BP141",
  halfArchived: "BP151",
  conceptsShape: "BP152",
  weakProvenance: "BP171",
  promotedNotApproved: "BP181",
  remediationShape: "BP191",
  telemetryShape: "BP201",
} as const;

const GUC = "bpm_init.s14_processed_backfill";

function once(haystack: string, needle: string, what: string): number {
  const i = haystack.indexOf(needle);
  if (i < 0 || haystack.indexOf(needle, i + 1) >= 0) {
    throw new Error(`compose: ${what} must occur exactly once in its stage SQL`);
  }
  return i;
}

const lit = (s: string) => `'${s.replace(/'/g, "''")}'`;

function stage14(): string {
  // The statement the runner adds must still be in the module, or this file is
  // describing a stage-14 nobody runs.
  const src = readFileSync(join(HERE, "..", "stage-14", "migrate-lifecycle-columns.ts"), "utf8");
  once(src, S14_SESSION_ID_NOT_NULL, "stage-14's session_id SET NOT NULL");
  const at = once(S14_COLUMNS, S14_PROCESSED_BACKFILL, "stage-14's processed backfill");
  const gated = `DO $bpm_s14_backfill$
BEGIN
  IF current_setting('${GUC}', true) = 'on' THEN
    ${S14_PROCESSED_BACKFILL.replace(/\n/g, "\n    ")}
  END IF;
  PERFORM set_config('${GUC}', 'off', false);
END
$bpm_s14_backfill$;`;
  const body = S14_COLUMNS.slice(0, at) + gated + S14_COLUMNS.slice(at + S14_PROCESSED_BACKFILL.length);
  return `-- ---------------------------------------------------------------------------
-- stage-14: scripts/migrations/stage-14/migrate-lifecycle-columns.ts
-- ---------------------------------------------------------------------------
-- Guards (stage-14, and stage-15 G1 which must run before stage-14 re-adds its
-- archive CHECK), then a note of whether stage-14 already ran here: its backfill of
-- the new processed column is a one-off.
DO $bpm_s14_guard$
DECLARE n bigint;
BEGIN
  SELECT count(*) INTO n FROM memory.session_transcripts WHERE session_id IS NULL;
  IF n > 0 THEN
    RAISE EXCEPTION USING ERRCODE = '${GUARD_CODES.nullSessionId}', MESSAGE = format(
      'stage-14: %s row(s) of memory.session_transcripts have a NULL session_id; resolve them '
      'before applying (the capture upsert and the archive key are both session_id)', n);
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'memory'
              AND table_name = 'session_transcripts' AND column_name = 'archive_ref') THEN
    EXECUTE 'SELECT count(*) FROM memory.session_transcripts '
            'WHERE (archived_at IS NOT NULL) <> (archive_ref IS NOT NULL)' INTO n;
    IF n > 0 THEN
      RAISE EXCEPTION USING ERRCODE = '${GUARD_CODES.halfArchived}', MESSAGE = format(
        'stage-15: %s half-archived row(s) in memory.session_transcripts '
        '(archived_at and archive_ref disagree); resolve them before applying', n);
    END IF;
  END IF;
  PERFORM set_config('${GUC}',
    CASE WHEN EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'memory'
                       AND table_name = 'session_transcripts' AND column_name = 'processed')
         THEN 'off' ELSE 'on' END, false);
END
$bpm_s14_guard$;
${body.trim()}

${S14_SESSION_ID_NOT_NULL};
`;
}

function stage15(): string {
  const from = once(S15_STATE, S15_GUARD_START, "stage-15's state guard");
  const to = once(S15_STATE, S15_GUARD_END, "the end of stage-15's state guard") + S15_GUARD_END.length;
  const state = S15_STATE.slice(0, from) + S18_STATE_GUARD.trim() + S15_STATE.slice(to);
  const cols = S15_CONCEPT_COLUMNS.map(lit).join(", ");
  return `-- ---------------------------------------------------------------------------
-- stage-15: scripts/migrations/stage-15/migrate-session-concepts.ts
-- ---------------------------------------------------------------------------
-- Guard (G0b): IF NOT EXISTS is a silent no-op over a same-named table of another shape.
DO $bpm_s15_concepts_guard$
DECLARE missing text;
BEGIN
  IF to_regclass('memory.session_concepts') IS NOT NULL THEN
    SELECT string_agg(r.c, ', ' ORDER BY r.ord) INTO missing
      FROM unnest(ARRAY[${cols}]::text[]) WITH ORDINALITY AS r(c, ord)
     WHERE NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'memory'
                        AND table_name = 'session_concepts' AND column_name = r.c);
    IF missing IS NOT NULL THEN
      RAISE EXCEPTION USING ERRCODE = '${GUARD_CODES.conceptsShape}', MESSAGE =
        'stage-15: memory.session_concepts exists but is missing column(s): ' || missing
        || '; resolve by hand, IF NOT EXISTS will not fix it';
    END IF;
  END IF;
END
$bpm_s15_concepts_guard$;
${S15_CONCEPTS.trim()}

-- ---------------------------------------------------------------------------
-- stage-15: scripts/migrations/stage-15/migrate-lifecycle-state.ts, with the state
-- guard function as stage-18 (scripts/migrations/stage-18/migrate-scr-id-guard.ts)
-- re-declares it: stage-15's body plus the two scr_id RAISEs.
-- ---------------------------------------------------------------------------
${state.trim()}
`;
}

function stage16to19(): string {
  return `-- ---------------------------------------------------------------------------
-- stage-16: scripts/migrations/stage-16/migrate-attempt-ceilings.ts
-- ---------------------------------------------------------------------------
${S16_ATTEMPTS.trim()}

-- ---------------------------------------------------------------------------
-- stage-17: scripts/migrations/stage-17/migrate-rowless-verify.ts
-- ---------------------------------------------------------------------------
${S17_VERIFY.trim()}

-- ---------------------------------------------------------------------------
-- stage-17 rider: scripts/migrations/stage-17/migrate-verification-not-empty.ts
-- ---------------------------------------------------------------------------
-- Guard (G3): refuse rather than fail halfway through the ALTER. Rows the strengthened
-- CHECK rejects were admitted by the weak one: re-verify them or clear verified_at.
DO $bpm_s17_rider_guard$
DECLARE n bigint;
BEGIN
  SELECT count(*) INTO n FROM memory.session_concepts
   WHERE (${S17_RIDER_PREDICATE}) IS FALSE;
  IF n > 0 THEN
    RAISE EXCEPTION USING ERRCODE = '${GUARD_CODES.weakProvenance}', MESSAGE = format(
      'stage-17: %s row(s) of memory.session_concepts carry verified_at with provenance the '
      'strengthened CHECK rejects; re-verify them or clear verified_at before applying', n);
  END IF;
END
$bpm_s17_rider_guard$;
${S17_RIDER.trim()}

-- ---------------------------------------------------------------------------
-- stage-18: scripts/migrations/stage-18/migrate-promotion-integrity.ts
-- (its migrate-scr-id-guard.ts state guard is declared in the stage-15 section)
-- ---------------------------------------------------------------------------
-- Guard (G2): a promoted record that is not approved is a decision, not a backfill.
DO $bpm_s18_guard$
DECLARE n bigint;
BEGIN
  SELECT count(*) INTO n FROM memory.session_concepts
   WHERE promoted_at IS NOT NULL AND review_state <> 'approved';
  IF n > 0 THEN
    RAISE EXCEPTION USING ERRCODE = '${GUARD_CODES.promotedNotApproved}', MESSAGE = format(
      'stage-18: %s promoted record(s) of memory.session_concepts are not approved; '
      'resolve them by hand before applying', n);
  END IF;
END
$bpm_s18_guard$;
${S18_PROMOTION.trim()}

-- ---------------------------------------------------------------------------
-- stage-19: scripts/migrations/stage-19/migrate-remediation-rounds.ts
-- ---------------------------------------------------------------------------
-- Guard (G2): ADD COLUMN IF NOT EXISTS is a silent no-op over a column of another
-- shape, and a NULLable ceiling term is fail-open.
DO $bpm_s19_guard$
DECLARE c record;
BEGIN
  SELECT data_type, is_nullable, column_default INTO c FROM information_schema.columns
   WHERE table_schema = 'memory' AND table_name = 'session_transcripts' AND column_name = '${S19_COLUMN}';
  IF FOUND AND (c.data_type <> 'integer' OR c.is_nullable <> 'NO'
                OR coalesce(c.column_default, '') !~ '\\m0\\M') THEN
    RAISE EXCEPTION USING ERRCODE = '${GUARD_CODES.remediationShape}', MESSAGE = format(
      'stage-19: memory.session_transcripts.${S19_COLUMN} exists as %s, nullable %s, default %s '
      '(want integer NOT NULL DEFAULT 0); reconcile it by hand before applying',
      c.data_type, c.is_nullable, coalesce(c.column_default, 'none'));
  END IF;
END
$bpm_s19_guard$;
${S19_ROUNDS.trim()}
`;
}

export function composeLifecycleSql(): string {
  return `-- Session-transcript lifecycle: migration stages 14 to 19 (memory.session_transcripts
-- columns, CHECKs, indexes and state-guard trigger; memory.session_concepts).
-- GENERATED by scripts/migrations/lifecycle-init/compose.ts from the stage modules' exported
-- SQL, which it copies verbatim; tests/lifecycle-init-files.test.ts fails if this file drifts.
-- Do not edit by hand: change the stage module and run \`npm run db:compose-init\`.
-- Idempotent, and safe on an install that ran some or all of these stages by hand. What it
-- adds to the stage SQL (guards raising SQLSTATE BP1xx, a one-off backfill gate) and what
-- it leaves out (dropping memory.episodes.full_transcript) are listed in the composer and
-- in docs/ADMINISTRATOR.md. Needs the role that owns memory.session_transcripts.

${stage14()}
${stage15()}
${stage16to19()}`;
}

export function composeTelemetrySql(): string {
  const want = S20_TABLES.flatMap((t) =>
    S20_SHAPES[t].map(([c, ddl, nullable]) =>
      `(${lit(t)}, ${lit(c)}, ${lit(S20_CATALOG_TYPE[ddl])}, ${lit(nullable ? "YES" : "NO")})`));
  const list = (xs: readonly string[]) => xs.map(lit).join(", ");
  return `-- Session telemetry: migration stage 20 (the ${S20_SCHEMA} schema, its tables, indexes and views).
-- GENERATED by scripts/migrations/lifecycle-init/compose.ts from the stage module's exported
-- SQL, which it copies verbatim; tests/lifecycle-init-files.test.ts fails if this file drifts.
-- Do not edit by hand: change the stage module and run \`npm run db:compose-init\`.
-- Idempotent, and safe on an install that ran stage 20 by hand.

-- Guard (G2): IF NOT EXISTS is a silent no-op over a same-named table of another shape,
-- and this schema's invariant is that no column can hold free text. Any relation the stage
-- does not declare, or a declared table whose columns differ, stops the apply.
DO $bpm_s20_guard$
DECLARE mismatches text;
BEGIN
  IF to_regnamespace(${lit(S20_SCHEMA)}) IS NULL THEN
    RETURN;
  END IF;
  WITH want(table_name, column_name, data_type, is_nullable) AS (VALUES
    ${want.join(",\n    ")}),
  rels AS (
    SELECT c.relname::text AS relname, c.relkind::text AS relkind
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = ${lit(S20_SCHEMA)} AND c.relkind IN ('r', 'v', 'm', 'p', 'f')),
  present AS (
    SELECT relname FROM rels WHERE relkind = 'r' AND relname = ANY (ARRAY[${list(S20_TABLES)}])),
  have AS (
    SELECT table_name::text, column_name::text, data_type::text, is_nullable::text
      FROM information_schema.columns
     WHERE table_schema = ${lit(S20_SCHEMA)} AND table_name IN (SELECT relname FROM present)),
  m(x) AS (
    SELECT relname || ': relkind=' || relkind || ' (want r)' FROM rels
     WHERE relname = ANY (ARRAY[${list(S20_TABLES)}]) AND relkind <> 'r'
    UNION ALL
    SELECT relname || ': relkind=' || relkind || ' (want v)' FROM rels
     WHERE relname = ANY (ARRAY[${list(S20_VIEWS)}]) AND relkind <> 'v'
    UNION ALL
    SELECT relname || ': unexpected relation (relkind=' || relkind || ')' FROM rels
     WHERE NOT relname = ANY (ARRAY[${list([...S20_TABLES, ...S20_VIEWS])}])
    UNION ALL
    SELECT w.table_name || '.' || w.column_name || ': column absent' FROM want w
      JOIN present p ON p.relname = w.table_name
      LEFT JOIN have h USING (table_name, column_name) WHERE h.column_name IS NULL
    UNION ALL
    SELECT w.table_name || '.' || w.column_name || ': data_type=' || h.data_type || ' (want ' || w.data_type || ')'
      FROM want w JOIN have h USING (table_name, column_name) WHERE h.data_type <> w.data_type
    UNION ALL
    SELECT w.table_name || '.' || w.column_name || ': is_nullable=' || h.is_nullable || ' (want ' || w.is_nullable || ')'
      FROM want w JOIN have h USING (table_name, column_name) WHERE h.is_nullable <> w.is_nullable
    UNION ALL
    SELECT h.table_name || '.' || h.column_name || ': unexpected column' FROM have h
      LEFT JOIN want w USING (table_name, column_name) WHERE w.column_name IS NULL)
  SELECT string_agg(x, '; ' ORDER BY x) INTO mismatches FROM m;
  IF mismatches IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = '${GUARD_CODES.telemetryShape}', MESSAGE =
      'stage-20: schema ${S20_SCHEMA} exists with the wrong shape: ' || mismatches
      || '; reconcile it by hand before applying';
  END IF;
END
$bpm_s20_guard$;
${S20_TELEMETRY.trim()}
`;
}

export function composedFiles(): Array<{ name: string; sql: string }> {
  return [
    { name: LIFECYCLE_FILE, sql: composeLifecycleSql() },
    { name: TELEMETRY_FILE, sql: composeTelemetrySql() },
  ];
}

function main(): void {
  const write = process.argv.includes("--write");
  let drift = 0;
  for (const f of composedFiles()) {
    const path = join(INIT_DIR, f.name);
    let current: string | null = null;
    try { current = readFileSync(path, "utf8"); } catch { current = null; }
    if (current === f.sql) { console.log(`unchanged ${f.name}`); continue; }
    if (write) { writeFileSync(path, f.sql); console.log(`wrote ${f.name}`); continue; }
    console.log(`DRIFT ${f.name}: run with --write`);
    drift++;
  }
  if (drift > 0) process.exitCode = 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
