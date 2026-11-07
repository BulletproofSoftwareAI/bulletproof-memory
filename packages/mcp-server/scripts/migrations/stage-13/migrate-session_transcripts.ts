#!/usr/bin/env node
// Stage #13 migration shim — memory.session_transcripts
// Idempotent (ON CONFLICT (qdrant_id) DO NOTHING). Re-runnable.

import { runCollection } from "./lib/run-collection.js";

const dryRun = process.argv.includes("--dry-run");

runCollection("session_transcripts", { dryRun })
  .then((report) => {
    process.stderr.write(JSON.stringify(report) + "\n");
    process.exit(report.errored === 0 ? 0 : 1);
  })
  .catch((err) => {
    process.stderr.write(`[migrate-stage13][session_transcripts][fatal] ${(err as Error).message}\n`);
    process.exit(2);
  });
