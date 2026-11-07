#!/usr/bin/env node
/**
 * Stage-19 parity check. READ-ONLY: it issues no DDL, no UPDATE, no INSERT and
 * no DELETE. Follows scripts/migrations/stage-18/parity-check.ts — a result
 * table, exit 0 iff every check passes, exit 1 on mismatch, exit 2 on a
 * connection error.
 *
 * EVERY DATABASE CHECK READS THE CATALOG, NOT THE MIGRATION SOURCE. That is the
 * whole point of a parity check and it is worth being explicit about, because
 * this stage's SQL is short enough to be tempting to re-assert: importing `SQL`
 * from migrate-remediation-rounds.ts and grepping it would prove only that the
 * file says what the file says. `information_schema.columns` and `pg_constraint`
 * are the only witnesses that can contradict the migration, so they are the only
 * ones consulted.
 *
 * Check 1 needs no database at all — it compares SOURCE against SOURCE — so it
 * still reports when Postgres is unreachable, and the exit code says so.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { makePool } from "../stage-8/lib/pg.js";
import { COLUMN, CONSTRAINT } from "./migrate-remediation-rounds.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, "..", "..", "..");
const DB_PY = join(REPO, "scripts", "lifecycle", "db.py");

interface Check {
  name: string;
  pass: boolean;
  detail: string;
}

const results: Check[] = [];
function record(name: string, pass: boolean, detail: string): void {
  results.push({ name, pass, detail });
}

/**
 * The five places db.py touches the column. If the app layer stops naming it,
 * the column becomes dead weight that this parity check would otherwise go on
 * cheerfully certifying forever.
 */
const DB_PY_SITES = [
  { label: "remediate_feed_predicate ceiling term", re: /remediation_rounds\s*<\s*\{/ },
  { label: "feed ORDER BY", re: /ORDER BY remediation_rounds ASC/ },
  { label: "bump (charge a round)", re: /SET remediation_rounds = remediation_rounds \+ 1/ },
  { label: "content-changed reset (CASE)", re: /remediation_rounds = CASE WHEN content IS DISTINCT FROM/ },
  { label: "capped counter", re: /AS remediate_capped/ },
];

/**
 * Check 1 — SOURCE AGREEMENT, no database.
 *
 * The column exists to serve db.py and nothing else. Stage-18's check 5 makes
 * the same move for the same reason: a schema fact and the code that depends on
 * it can drift apart with no error and no wrong answer — just a counter nobody
 * increments, or a query that lost its ceiling term. Neither shows up in a
 * catalog diff.
 */
function checkSourceAgreement(): void {
  const name = `1. db.py still uses ${COLUMN}`;
  let py: string;
  try {
    py = readFileSync(DB_PY, "utf8");
  } catch (e) {
    record(name, false, `could not read ${DB_PY}: ${(e as Error).message}`);
    return;
  }
  const missing = DB_PY_SITES.filter((s) => !s.re.test(py)).map((s) => s.label);
  record(name, missing.length === 0,
         missing.length === 0
           ? `all ${DB_PY_SITES.length} call sites present: ` +
             DB_PY_SITES.map((s) => s.label).join(", ")
           : `db.py is MISSING: ${missing.join(" | ")}`);
}

async function checkDatabase(pool: import("pg").Pool): Promise<void> {
  // 2/3/4. The column's declared shape, read from information_schema. Split into
  //        three named checks rather than one because they fail for different
  //        reasons and want different repairs: absent means the migration never
  //        ran, nullable means someone hand-made the column (and a NULL ceiling
  //        term is fail-OPEN — see the migration's G2), and a missing default
  //        means new captures would violate NOT NULL on insert.
  const col = await pool.query(
    `SELECT data_type, is_nullable, column_default
       FROM information_schema.columns
      WHERE table_schema = 'memory' AND table_name = 'session_transcripts'
        AND column_name = $1`,
    [COLUMN]);

  if (col.rowCount !== 1) {
    record(`2. ${COLUMN} exists and is integer`, false, "column absent");
    record(`3. ${COLUMN} is NOT NULL`, false, "column absent");
    record(`4. ${COLUMN} defaults to 0`, false, "column absent");
  } else {
    const row = col.rows[0] as {
      data_type: string; is_nullable: string; column_default: string | null;
    };
    record(`2. ${COLUMN} exists and is integer`, row.data_type === "integer",
           `data_type=${row.data_type}`);
    record(`3. ${COLUMN} is NOT NULL`, row.is_nullable === "NO",
           `is_nullable=${row.is_nullable}`);
    const def = String(row.column_default ?? "");
    record(`4. ${COLUMN} defaults to 0`, /\b0\b/.test(def),
           `column_default=${row.column_default ?? "NULL"}`);
  }

  // 5. The CHECK, read from pg_constraint and inspected for what it SAYS, not
  //    merely that it is there. A constraint of the right name carrying the
  //    wrong predicate is the failure this check exists for; "rowCount === 1"
  //    alone would certify it.
  const cons = await pool.query(
    `SELECT pg_get_constraintdef(con.oid) AS def
       FROM pg_constraint con
       JOIN pg_class c ON c.oid = con.conrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'memory' AND c.relname = 'session_transcripts'
        AND con.conname = $1 AND con.contype = 'c'`,
    [CONSTRAINT]);
  if (cons.rowCount !== 1) {
    record(`5. ${CONSTRAINT}`, false, "constraint absent");
  } else {
    const def = String(cons.rows[0].def).replace(/\s+/g, " ");
    const ok = new RegExp(`${COLUMN}\\s*>=\\s*0`).test(def);
    record(`5. ${CONSTRAINT}`, ok, def);
  }

  // 6. THE NO-BACKFILL CLAIM. The migration asserts it wrote no rows and that
  //    every row therefore starts at 0. This is the only check here with a SHELF
  //    LIFE, and pretending otherwise would be dishonest: the first
  //    `remediate --commit` charges a round and this reading legitimately stops
  //    being 0.
  //
  //    READ A FAILURE HERE CORRECTLY. Non-zero rows mean one of two things, and
  //    they are not close: either the remediation loop has RUN (the loop
  //    working, not a regression — check 7 is the durable invariant in that
  //    world), or something backfilled the column, which this migration
  //    deliberately does not do and which would cap rows on evidence nobody has.
  //    The distinguishing question is whether `remediate` has ever been run in
  //    commit mode. Immediately after apply — the moment this check is FOR — the
  //    answer must be 0.
  const rows = await pool.query(
    `SELECT count(*)::int AS total,
            count(*) FILTER (WHERE ${COLUMN} <> 0)::int AS nonzero,
            count(*) FILTER (WHERE ${COLUMN} < 0)::int AS negative,
            COALESCE(max(${COLUMN}), 0)::int AS max_rounds
       FROM memory.session_transcripts`);
  const r = rows.rows[0] as {
    total: number; nonzero: number; negative: number; max_rounds: number;
  };
  record("6. no row was backfilled (every row reads 0)", r.nonzero === 0,
         r.nonzero === 0
           ? `all ${r.total} row(s) read 0 — the migration wrote no rows`
           : `${r.nonzero} of ${r.total} row(s) are non-zero (max ${r.max_rounds}). ` +
             `If \`remediate\` has been run in commit mode this is the LOOP WORKING and ` +
             `check 7 is the invariant that still matters; if it has not, something ` +
             `backfilled the column and the ceiling is now capping rows on invented evidence.`);

  // 7. The DURABLE invariant, and the one that outlives check 6. A negative
  //    counter is a ceiling that has been escaped: `remediation_rounds = -5`
  //    buys eight more rounds of transcript egress. The CHECK in check 5 is what
  //    makes this unreachable; this reads the rows anyway, because a constraint
  //    added NOT VALID, or dropped by a break-glass and never re-added, is
  //    exactly the state where the constraint's presence stops being evidence
  //    about the data.
  record("7. no counter is negative", r.negative === 0,
         `rows with ${COLUMN} < 0: ${r.negative} (max observed: ${r.max_rounds})`);
}

async function main(): Promise<void> {
  checkSourceAgreement();

  let connectionFailed: string | null = null;
  const pool = makePool();
  try {
    await checkDatabase(pool);
  } catch (e) {
    connectionFailed = (e as Error).message;
  } finally {
    await pool.end().catch(() => undefined);
  }

  console.log("\nstage-19 parity check");
  console.log("=".repeat(72));
  for (const r of results) {
    console.log(`${r.pass ? "PASS" : "FAIL"}  ${r.name}`);
    console.log(`      ${r.detail}`);
  }
  console.log("=".repeat(72));

  if (connectionFailed !== null) {
    console.error(`\nCONNECTION ERROR: ${connectionFailed}`);
    console.error("The database checks did NOT run. Nothing about the applied state was " +
                  "verified. Run `source scripts/lifecycle-env.sh` and retry.");
    process.exit(2);
  }

  const failed = results.filter((r) => !r.pass);
  if (failed.length > 0) {
    console.error(`\n${failed.length} check(s) FAILED: ${failed.map((r) => r.name).join(", ")}`);
    process.exit(1);
  }
  console.log(`\nAll ${results.length} checks passed.`);
}

main().catch((e) => { console.error(e); process.exit(2); });
