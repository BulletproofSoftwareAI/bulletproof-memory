#!/usr/bin/env node
/**
 * Stage-17 / REQ-P2-011 runner. Follows the stage-16 shape exactly: one shared
 * makePool(), sequential awaits, pool.end() in a finally, and a `--dry-run`
 * flag whose every step is read-only (dry-run == commit parity, asserted by
 * tests/memory-migration/stage-17/req-s17-001.dry-run-parity.test.ts).
 *
 * !! UNAPPLIED AS SHIPPED — see migrate-rowless-verify.ts. Schema mutation
 * !! is an operator step, after review, and comes before
 * !! `verify-archived` is ever run against anything.
 */
import { makePool } from "../stage-8/lib/pg.js";
import { migrateRowlessVerify } from "./migrate-rowless-verify.js";

async function main(): Promise<void> {
  const dryRun = process.argv.includes("--dry-run");
  const pool = makePool();
  try {
    await migrateRowlessVerify(pool, dryRun);
    console.log(dryRun ? "[stage-17] dry run complete" : "[stage-17] migration complete");
  } finally {
    await pool.end();
  }
}
main().catch((e) => { console.error(e); process.exit(1); });
