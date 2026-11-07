#!/usr/bin/env node
/**
 * Stage-16 / adversarial finding P2 runner. Follows the stage-15 shape exactly:
 * one shared makePool(), sequential awaits, pool.end() in a finally, and a
 * `--dry-run` flag whose every step is read-only (dry-run == commit parity,
 * asserted by tests/memory-migration/stage-16/req-s16-001.dry-run-parity.test.ts).
 *
 * !! UNAPPLIED AS SHIPPED — see migrate-attempt-ceilings.ts. Schema mutation
 * !! is an operator step, after review, and comes before the
 * !! extraction job is ever scheduled.
 */
import { makePool } from "../stage-8/lib/pg.js";
import { migrateAttemptCeilings } from "./migrate-attempt-ceilings.js";

async function main(): Promise<void> {
  const dryRun = process.argv.includes("--dry-run");
  const pool = makePool();
  try {
    await migrateAttemptCeilings(pool, dryRun);
    console.log(dryRun ? "[stage-16] dry run complete" : "[stage-16] migration complete");
  } finally {
    await pool.end();
  }
}
main().catch((e) => { console.error(e); process.exit(1); });
