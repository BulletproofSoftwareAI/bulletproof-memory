#!/usr/bin/env node
// Stage #8 migration shim — compliance_dashboard
// Idempotent (ON CONFLICT (qdrant_id) DO NOTHING). Re-runnable.

import { runCollection } from "./lib/run-collection.js";

const dryRun = process.argv.includes("--dry-run");

runCollection("compliance_dashboard", { dryRun })
  .then((report) => {
    process.stderr.write(JSON.stringify(report) + "\n");
    process.exit(report.errored === 0 ? 0 : 1);
  })
  .catch((err) => {
    process.stderr.write(`[migrate][compliance_dashboard][fatal] ${(err as Error).message}\n`);
    process.exit(2);
  });
