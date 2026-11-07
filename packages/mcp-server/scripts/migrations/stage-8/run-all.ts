#!/usr/bin/env node
// Stage #8 dispatch — runs all 12 collection migrations sequentially.
// Supports --dry-run (BEGIN/ROLLBACK wrap per batch).

import { runCollection, type MigrationReport } from "./lib/run-collection.js";
import { makePool } from "./lib/pg.js";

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

async function main(): Promise<void> {
  const dryRun = process.argv.includes("--dry-run");
  const reports: MigrationReport[] = [];
  // Shared pool across collections.
  const pool = makePool();
  try {
    for (const c of COLLECTIONS) {
      try {
        const report = await runCollection(c, { dryRun, pool });
        reports.push(report);
        process.stderr.write(
          `[run-all][${c}] scrolled=${report.scrolled} inserted=${report.inserted} skipped=${report.skipped} errored=${report.errored}\n`
        );
      } catch (e) {
        process.stderr.write(
          `[run-all][${c}][fatal] ${(e as Error).message}\n`
        );
        reports.push({
          collection: c,
          table: `operational.${c}`,
          scrolled: 0,
          inserted: 0,
          skipped: 0,
          errored: 1,
          dryRun,
          startedAt: new Date().toISOString(),
          completedAt: new Date().toISOString(),
        });
      }
    }
  } finally {
    await pool.end();
  }

  const summary = {
    dryRun,
    total_collections: COLLECTIONS.length,
    total_scrolled: reports.reduce((s, r) => s + r.scrolled, 0),
    total_inserted: reports.reduce((s, r) => s + r.inserted, 0),
    total_skipped: reports.reduce((s, r) => s + r.skipped, 0),
    total_errored: reports.reduce((s, r) => s + r.errored, 0),
    reports,
  };
  process.stderr.write(JSON.stringify(summary, null, 2) + "\n");
  process.exit(summary.total_errored === 0 ? 0 : 1);
}

main().catch((err) => {
  process.stderr.write(`[run-all][fatal] ${(err as Error).message}\n`);
  process.exit(2);
});
