#!/usr/bin/env node
// Stage #8 migration shim — delegation_tokens
// Idempotent (ON CONFLICT (qdrant_id) DO NOTHING). Re-runnable.

import { runCollection } from "./lib/run-collection.js";

const dryRun = process.argv.includes("--dry-run");

runCollection("delegation_tokens", { dryRun })
  .then((report) => {
    process.stderr.write(JSON.stringify(report) + "\n");
    process.exit(report.errored === 0 ? 0 : 1);
  })
  .catch((err) => {
    process.stderr.write(`[migrate][delegation_tokens][fatal] ${(err as Error).message}\n`);
    process.exit(2);
  });
