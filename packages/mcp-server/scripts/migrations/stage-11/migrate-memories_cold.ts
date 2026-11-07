#!/usr/bin/env node
// Stage #11 migration shim — memory.memories_cold

import { runCollection } from "./lib/run-collection.js";

const dryRun = process.argv.includes("--dry-run");

runCollection("memories_cold", { dryRun })
  .then((report) => {
    process.stderr.write(JSON.stringify(report) + "\n");
    process.exit(report.errored === 0 ? 0 : 1);
  })
  .catch((err) => {
    process.stderr.write(`[migrate-stage11][memories_cold][fatal] ${(err as Error).message}\n`);
    process.exit(2);
  });
