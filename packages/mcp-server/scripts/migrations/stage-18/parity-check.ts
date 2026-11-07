#!/usr/bin/env node
/**
 * Stage-18 parity check. READ-ONLY: it issues no DDL, no UPDATE, no INSERT and
 * no DELETE. Follows scripts/migrations/stage-13/parity-check.ts — a result
 * table, exit 0 iff every check passes, exit 1 on mismatch, exit 2 on a
 * connection error.
 *
 * It is BOTH the post-apply confirmation and the first thing to run after a
 * PARTIAL apply (C-S18-6), which is why every check is independent and named:
 * the answer an operator needs after a failed run is "which pieces landed",
 * and a check that aborted the whole report on the first miss could not give it.
 *
 * Check 5 needs no database at all — it compares two pieces of SOURCE — so it
 * still reports when Postgres is unreachable, and the exit code says so.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { makePool } from "../stage-8/lib/pg.js";
import { STAGE15_MARKERS } from "./migrate-scr-id-guard.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, "..", "..", "..");
const TL_PY = join(REPO, "scripts", "lifecycle", "transcript_lifecycle.py");

interface Check {
  name: string;
  pass: boolean;
  detail: string;
}

const results: Check[] = [];
function record(name: string, pass: boolean, detail: string): void {
  results.push({ name, pass, detail });
}

/** The three conjuncts _promotable's window and the index predicate share. */
const CONJUNCTS = [
  { label: "valid_until IS NULL", sql: /valid_until\s+IS\s+NULL/ },
  { label: "promoted_at IS NULL", sql: /promoted_at\s+IS\s+NULL/ },
  { label: "review_state = 'approved'", sql: /review_state\s*=\s*'approved'/ },
];

/**
 * Check 5 — SOURCE DRIFT, no database.
 *
 * The index exists to serve exactly one query. If _promotable's WHERE and the
 * index predicate ever stop naming the same terms, the index silently stops
 * covering the feed — no error, no wrong answer, just a scan nobody notices
 * until the table is big enough to hurt. Comparing the two texts is the only
 * cheap way to catch that, and it is why this check does not need a connection.
 */
function checkSourceAgreement(): void {
  let py: string;
  try {
    py = readFileSync(TL_PY, "utf8");
  } catch (e) {
    record("5. _promotable and the index predicate agree", false,
           `could not read ${TL_PY}: ${(e as Error).message}`);
    return;
  }
  const start = py.indexOf("def _promotable");
  const end = py.indexOf("def _confirm_promotion");
  if (start < 0 || end < 0 || end <= start) {
    record("5. _promotable and the index predicate agree", false,
           "could not locate _promotable in transcript_lifecycle.py");
    return;
  }
  const body = py.slice(start, end);
  const missing = CONJUNCTS.filter((c) => !c.sql.test(body)).map((c) => c.label);
  record("5. _promotable and the index predicate agree", missing.length === 0,
         missing.length === 0
           ? `_promotable names all three conjuncts: ${CONJUNCTS.map((c) => c.label).join(", ")}`
           : `_promotable is MISSING: ${missing.join(", ")}`);
}

async function checkDatabase(pool: import("pg").Pool): Promise<void> {
  // 1. The G-34 CHECK exists and says what it is supposed to say.
  const cons = await pool.query(
    `SELECT pg_get_constraintdef(con.oid) AS def
       FROM pg_constraint con
       JOIN pg_class c ON c.oid = con.conrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'memory' AND c.relname = 'session_concepts'
        AND con.conname = 'session_concepts_promoted_is_approved_check'`);
  if (cons.rowCount !== 1) {
    record("1. session_concepts_promoted_is_approved_check", false, "constraint absent");
  } else {
    const def = String(cons.rows[0].def).replace(/\s+/g, " ");
    const ok = /promoted_at\s+IS\s+NULL/.test(def) && /review_state\s*=\s*'approved'/.test(def);
    record("1. session_concepts_promoted_is_approved_check", ok, def);
  }

  // 2. The promotable index carries all three conjuncts, and is no longer the
  //    two-term stage-15 form. Both halves matter: "contains the new term" alone
  //    would pass on an index that had also kept a stale extra one.
  const idx = await pool.query(
    `SELECT indexdef FROM pg_indexes
      WHERE schemaname = 'memory' AND indexname = 'session_concepts_promotable_idx'`);
  if (idx.rowCount !== 1) {
    record("2. session_concepts_promotable_idx", false, "index absent");
  } else {
    const def = String(idx.rows[0].indexdef).replace(/\s+/g, " ");
    const missing = CONJUNCTS.filter((c) => !c.sql.test(def)).map((c) => c.label);
    // The stage-15 form ends its predicate at promoted_at with nothing after it.
    const stillStage15 = !/review_state/.test(def);
    record("2. session_concepts_promotable_idx", missing.length === 0 && !stillStage15,
           missing.length === 0
             ? def
             : `MISSING ${missing.join(", ")} — ${def}`);
  }

  // 3. The live guard carries BOTH new RAISEs and every stage-15 marker. The
  //    second half is what makes this a parity check rather than a feature
  //    check: CREATE OR REPLACE retypes the whole body, so the way this goes
  //    wrong is by LOSING an edge, not by failing to add one.
  const fn = await pool.query(
    `SELECT to_regprocedure('memory.session_transcripts_state_guard()') AS f`);
  if (fn.rows[0].f === null) {
    record("3. state guard definition", false, "function absent");
  } else {
    const live = await pool.query(
      `SELECT pg_get_functiondef(
                'memory.session_transcripts_state_guard()'::regprocedure) AS d`);
    const def = String(live.rows[0].d ?? "");
    const newRaises = [
      "archiving may not change scr_id",
      "purge may not change scr_id",
    ].filter((r) => !def.includes(r));
    const lostMarkers = STAGE15_MARKERS.filter((m) => !def.includes(m));
    const ok = newRaises.length === 0 && lostMarkers.length === 0;
    record("3. state guard definition", ok,
           ok
             ? `both scr_id RAISEs present; all ${STAGE15_MARKERS.length} stage-15 markers intact`
             : `missing RAISEs: [${newRaises.join(", ")}] ; LOST stage-15 markers: ` +
               `[${lostMarkers.join(" | ")}]`);
  }

  // 4. Data facts. This migration writes NO rows, so the second number is not
  //    allowed to have moved — it is reported rather than compared against a
  //    literal because the correct value is "whatever it was", and only a
  //    before/after pair can say that. The first must be 0 or the CHECK could
  //    not have been added at all.
  const counts = await pool.query(
    `SELECT (SELECT count(*)::int FROM memory.session_concepts
              WHERE promoted_at IS NOT NULL AND review_state <> 'approved') AS violating,
            (SELECT count(*)::int FROM memory.session_transcripts
              WHERE lifecycle_state IN ('archived','purged') AND scr_id IS NULL) AS d24_null`);
  const violating = counts.rows[0].violating as number;
  const d24 = counts.rows[0].d24_null as number;
  record("4. no promoted record is unapproved", violating === 0,
         `promoted && not approved: ${violating}; terminal rows with NULL scr_id ` +
         `(the D24 cohort — this migration writes no rows, so compare this to the ` +
         `pre-apply reading): ${d24}`);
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

  console.log("\nstage-18 parity check");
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
