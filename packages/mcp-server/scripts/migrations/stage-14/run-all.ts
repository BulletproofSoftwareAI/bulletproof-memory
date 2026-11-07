#!/usr/bin/env node
import { makePool } from "../stage-8/lib/pg.js";
import { migrateLifecycleColumns } from "./migrate-lifecycle-columns.js";
import { dropEpisodesFullTranscript } from "./drop-episodes-full-transcript.js";

async function main(): Promise<void> {
  const dryRun = process.argv.includes("--dry-run");
  const pool = makePool();
  try {
    await migrateLifecycleColumns(pool, dryRun);
    await dropEpisodesFullTranscript(pool, dryRun);
    console.log(dryRun ? "[stage-14] dry run complete" : "[stage-14] migration complete");
  } finally {
    await pool.end();
  }
}
main().catch((e) => { console.error(e); process.exit(1); });
