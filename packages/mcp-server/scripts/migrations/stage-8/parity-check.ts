#!/usr/bin/env node
// Stage #8 parity check. Compares Qdrant point counts vs Postgres row counts
// for the 12 operational collections; samples 10 recent qdrant_ids and asserts
// they exist in Postgres. Exit 0 iff all 12 within ±2 tolerance AND all
// sampled points present.

import { makePool } from "./lib/pg.js";
import { qdrantCount, qdrantScroll } from "./lib/qdrant.js";

const TOLERANCE = 2;
const SAMPLE_SIZE = 10;
const SAMPLE_SCAN_BUDGET = 200; // pull this many recent points to find SAMPLE_SIZE valid ids

const COLLECTIONS = [
  "audit_log",
  "forensic_events",
  "guardian_audit_log",
  "benchmark_runs",
  "benchmarks",
  "consolidation_cycles",
  "agent_identity_sessions",
  "delegation_tokens",
  "nhi_lifecycle",
  "nhi_transitions",
  "compliance_dashboard",
  "compliance_trends",
] as const;

interface CollectionResult {
  collection: string;
  table: string;
  q_count: number;
  p_count: number;
  delta: number;
  within_tolerance: boolean;
  postgres_has_qdrant_rows: boolean; // CISO A-S8-G: catch wrong-table failure
  sampled: number;
  missing: string[];
  error: string | null;
}

async function checkOne(
  pool: import("pg").Pool,
  collection: string
): Promise<CollectionResult> {
  const table = `operational.${collection}`;
  const result: CollectionResult = {
    collection,
    table,
    q_count: 0,
    p_count: 0,
    delta: 0,
    within_tolerance: false,
    postgres_has_qdrant_rows: false,
    sampled: 0,
    missing: [],
    error: null,
  };

  try {
    result.q_count = await qdrantCount(collection);

    const countRes = await pool.query(
      "SELECT COUNT(*)::int AS c FROM " + table
    );
    result.p_count = (countRes.rows[0] as { c: number }).c;
    result.delta = Math.abs(result.q_count - result.p_count);
    result.within_tolerance = result.delta <= TOLERANCE;
    // CISO A-S8-G safety: if Qdrant has data but Postgres has none, that is a hard failure
    // regardless of tolerance (because 2-row q + 0-row p still satisfies |2-0| <= 2 vacuously).
    result.postgres_has_qdrant_rows = result.q_count === 0 || result.p_count > 0;

    // Sample 10 recent Qdrant ids and verify they exist in Postgres.
    // Use scroll without a sort key (Qdrant doesn't expose sort_by on scroll by default);
    // pull SAMPLE_SCAN_BUDGET points and take the first SAMPLE_SIZE ids as the sample set.
    if (result.q_count > 0) {
      const { points } = await qdrantScroll(collection, SAMPLE_SCAN_BUDGET, null);
      const sample = points.slice(0, SAMPLE_SIZE);
      result.sampled = sample.length;
      for (const p of sample) {
        const qid = String(p.id);
        const r = await pool.query(
          "SELECT 1 FROM " + table + " WHERE qdrant_id = $1 LIMIT 1",
          [qid]
        );
        if (r.rowCount === 0) result.missing.push(qid);
      }
    }
  } catch (e) {
    result.error = (e as Error).message;
  }
  return result;
}

async function main(): Promise<void> {
  const pool = makePool();
  const results: CollectionResult[] = [];
  try {
    for (const c of COLLECTIONS) {
      results.push(await checkOne(pool, c));
    }
  } finally {
    await pool.end();
  }

  const allWithinTolerance = results.every((r) => r.within_tolerance);
  const allSamplePresent = results.every((r) => r.missing.length === 0);
  const allHavePgRows = results.every((r) => r.postgres_has_qdrant_rows);
  const noErrors = results.every((r) => r.error === null);
  const overall = allWithinTolerance && allSamplePresent && allHavePgRows && noErrors;

  const summary = {
    overall,
    tolerance: TOLERANCE,
    sample_size: SAMPLE_SIZE,
    checked_at: new Date().toISOString(),
    all_within_tolerance: allWithinTolerance,
    all_sample_present: allSamplePresent,
    all_have_pg_rows_when_qdrant_has_rows: allHavePgRows,
    no_errors: noErrors,
    results,
  };
  process.stderr.write(JSON.stringify(summary, null, 2) + "\n");
  process.exit(overall ? 0 : 1);
}

main().catch((err) => {
  process.stderr.write(`[parity-check][fatal] ${(err as Error).message}\n`);
  process.exit(2);
});
