#!/usr/bin/env node
/**
 * Stage-15 / REQ-P2-001 runner. Follows the stage-14 shape exactly: one shared
 * makePool(), sequential awaits, pool.end() in a finally, `--dry-run` flag whose
 * every step is read-only (dry-run == commit parity, asserted by
 * tests/memory-migration/stage-15/req-s15-003.dry-run-parity.test.ts).
 *
 * Architecture: docs/architecture/2026-08-14-phase2-scr-pipeline-architecture.md §3.1
 */
import { makePool } from "../stage-8/lib/pg.js";
import { migrateSessionConcepts } from "./migrate-session-concepts.js";
import { migrateLifecycleState } from "./migrate-lifecycle-state.js";

async function main(): Promise<void> {
  const dryRun = process.argv.includes("--dry-run");
  const pool = makePool();
  try {
    // session_concepts FIRST: migrate-lifecycle-state's scr_id coherence CHECK
    // and its dangling-scr invariant both reference the table by name.
    await migrateSessionConcepts(pool, dryRun);
    await migrateLifecycleState(pool, dryRun);
    console.log(dryRun ? "[stage-15] dry run complete" : "[stage-15] migration complete");
  } finally {
    await pool.end();
  }
}
main().catch((e) => { console.error(e); process.exit(1); });
