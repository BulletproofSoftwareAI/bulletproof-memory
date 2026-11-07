#!/usr/bin/env node
// Feature 2 — recall-traces migration runner.
// Applies 001_recall_traces.sql to the COLD-tier Postgres using CLAUDE_MEMORY_PG_*.
// Idempotent (all DDL is IF NOT EXISTS / OR REPLACE). Never logs the password.
//
// Run: node --env-file=.env scripts/... OR (with plist env exported) npx tsx run.ts
//   npx tsx scripts/migrations/feature-recall-traces/run.ts

import { Pool, type PoolConfig } from "pg";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const __dirname = dirname(fileURLToPath(import.meta.url));

function readEnv(name: string): string {
  const v = process.env[name];
  if (!v || v.length === 0) {
    throw new Error(`recall-traces migration: required env var ${name} is not set`);
  }
  return v;
}

function buildPoolConfig(): PoolConfig {
  const user = readEnv("CLAUDE_MEMORY_PG_USER");
  const database = readEnv("CLAUDE_MEMORY_PG_DB");
  const password = readEnv("CLAUDE_MEMORY_PG_PASSWORD");
  const host = process.env.CLAUDE_MEMORY_PG_HOST || "127.0.0.1";
  const portStr = process.env.CLAUDE_MEMORY_PG_PORT || "5432";
  const port = Number.parseInt(portStr, 10);
  if (!Number.isFinite(port) || port <= 0 || port > 65535) {
    throw new Error(`recall-traces migration: invalid CLAUDE_MEMORY_PG_PORT ${portStr}`);
  }
  return {
    user, database, password, host, port,
    max: 1,
    connectionTimeoutMillis: 5_000,
    application_name: "claude-memory-mcp.recall-trace-migration",
  };
}

(async () => {
  const sqlPath = join(__dirname, "001_recall_traces.sql");
  const sql = readFileSync(sqlPath, "utf8");
  const pool = new Pool(buildPoolConfig());
  try {
    const client = await pool.connect();
    try {
      await client.query(sql);
      // Verify the tables now exist.
      const r = await client.query(
        `SELECT table_name FROM information_schema.tables
         WHERE table_schema = 'audit'
           AND table_name IN ('recall_trace', 'recall_trace_result')
         ORDER BY table_name`
      );
      const present = r.rows.map((row) => row.table_name);
      process.stdout.write(
        `[recall-traces migration] applied OK. audit tables present: ${present.join(", ")}\n`
      );
      if (present.length !== 2) {
        throw new Error(`expected 2 tables, found ${present.length}: ${present.join(", ")}`);
      }
    } finally {
      client.release();
    }
  } finally {
    await pool.end();
  }
})().catch((err) => {
  process.stderr.write(`[recall-traces migration][fatal] ${(err as Error).message}\n`);
  process.exit(2);
});
