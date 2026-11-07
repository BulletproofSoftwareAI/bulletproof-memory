#!/usr/bin/env node
import { makePool } from "../stage-8/lib/pg.js";
import { runCollection } from "./lib/run-collection.js";
import { STAGE_11_COLLECTIONS } from "./lib/extract.js";

const dryRun = process.argv.includes("--dry-run");

(async () => {
  const pool = makePool();
  try {
    for (const c of STAGE_11_COLLECTIONS) {
      const report = await runCollection(c, { dryRun, pool });
      process.stderr.write(JSON.stringify(report) + "\n");
    }
  } finally {
    await pool.end();
  }
})().catch((err) => {
  process.stderr.write(`[migrate-stage11][run-all][fatal] ${(err as Error).message}\n`);
  process.exit(2);
});
