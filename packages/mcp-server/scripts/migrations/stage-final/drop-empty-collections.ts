#!/usr/bin/env node
/**
 * Sub-task C / Stage #15 — Drop empty/legacy Qdrant collections with zero
 * references anywhere in source code, n8n workflows, or installed plugins.
 *
 * Evaluation rationale captured in COMPLETE/stage-15/EVAL.md.
 *
 * Final drop list (2 collections):
 *   - a2a_registry (0 pts, 0 refs)
 *   - fi_crm_chunks (0 pts, 0 refs)
 *
 * Safety:
 *   - Hardcoded allowlist.
 *   - Pre-drop point-count must be 0 (defense-in-depth — if data lands
 *     unexpectedly, HALT).
 *   - Audit log entry per drop.
 *   - /tmp/conductor-drops.log line per drop.
 */

import { appendFileSync, closeSync, constants as fsc, openSync } from "node:fs";
import pg from "pg";
import { qdrantConfig, pgConn } from "../stage-8/lib/env.js";

const { Pool } = pg;
const dryRun = process.argv.includes("--dry-run");

const ALLOWLIST = ["a2a_registry", "fi_crm_chunks"] as const;
const LOG_FILE = "/tmp/conductor-drops.log";

if (ALLOWLIST.length === 0) throw new Error("ALLOWLIST cannot be empty");

// LOG_FILE is a fixed name in a shared directory: never follow a link planted there, and
// create it readable by the operator only. It records our own lines; Qdrant's answer text
// goes to stderr (remoteDetail), never into the file.
function logLine(line: string): void {
  const fd = openSync(LOG_FILE, fsc.O_WRONLY | fsc.O_APPEND | fsc.O_CREAT | fsc.O_NOFOLLOW, 0o600);
  try {
    appendFileSync(fd, line + "\n", { encoding: "utf8" });
  } finally {
    closeSync(fd);
  }
  process.stdout.write(line + "\n");
}

function remoteDetail(collection: string, what: string, body: string): void {
  process.stderr.write(`[stage-15-drop][${collection}] ${what} answer: ${body}\n`);
}

async function qdrantPointCount(collection: string): Promise<number | null> {
  const { url, apiKey } = qdrantConfig();
  const res = await fetch(`${url}/collections/${encodeURIComponent(collection)}`, {
    method: "GET",
    headers: { "api-key": apiKey },
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`qdrantPointCount(${collection}): ${res.status}`);
  const body = (await res.json()) as { result?: { points_count?: unknown } };
  const n = body.result?.points_count ?? 0;
  // Logged and compared below: a count, or a HALT, never whatever text the answer held.
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0) {
    throw new Error(`qdrantPointCount(${collection}): points_count is not a count`);
  }
  return n;
}

async function qdrantDelete(collection: string): Promise<{ ok: boolean; status: number; body: string }> {
  const { url, apiKey } = qdrantConfig();
  const res = await fetch(`${url}/collections/${encodeURIComponent(collection)}`, {
    method: "DELETE",
    headers: { "api-key": apiKey },
  });
  return { ok: res.ok, status: res.status, body: (await res.text()).slice(0, 400) };
}

async function qdrantVerifyGone(collection: string): Promise<boolean> {
  const { url, apiKey } = qdrantConfig();
  const res = await fetch(`${url}/collections/${encodeURIComponent(collection)}`, {
    method: "GET",
    headers: { "api-key": apiKey },
  });
  return res.status === 404;
}

async function pgAuditDrop(pool: pg.Pool, collection: string): Promise<void> {
  const sql = `
    INSERT INTO operational.audit_log (id, qdrant_id, action, timestamp, session_id, project, sensitivity, details, payload)
    VALUES (gen_random_uuid(), $1, $2, NOW(), $3, $4, $5, $6::jsonb, $7::jsonb)
  `;
  const details = JSON.stringify({
    collection,
    stage: "#15",
    points_dropped: 0,
    sub_task: "C",
    pre_authorized_by: "operator",
    rationale: "empty AND unreferenced (see COMPLETE/stage-15/EVAL.md)",
  });
  const payload = JSON.stringify({
    action: "qdrant_collection_drop",
    collection,
    points: 0,
    reason: "stage-15-cleanup",
  });
  await pool.query(sql, [
    `stage-15-drop-${collection}-${Date.now()}`,
    "qdrant_collection_drop",
    "conductor-stage-final",
    "claude-memory-mcp",
    "low",
    details,
    payload,
  ]);
}

async function main(): Promise<void> {
  logLine(`[stage-15-drop][start] ${new Date().toISOString()} dryRun=${dryRun}`);
  logLine(`[stage-15-drop][allowlist] ${ALLOWLIST.length} collections: ${ALLOWLIST.join(", ")}`);

  const conn = pgConn();
  const pool = new Pool({
    user: conn.user,
    database: conn.database,
    password: conn.password,
    host: conn.host,
    port: conn.port,
    max: 2,
  });

  let okCount = 0;
  const results: Array<{ collection: string; ok: boolean; reason: string | null }> = [];

  try {
    for (const collection of ALLOWLIST) {
      const r = { collection, ok: false, reason: null as string | null };

      const pts = await qdrantPointCount(collection);
      if (pts === null) {
        r.ok = true;
        r.reason = "already absent";
        results.push(r);
        logLine(`[stage-15-drop][${collection}] already absent`);
        continue;
      }
      if (pts !== 0) {
        r.reason = `EXPECTED 0 points; found ${pts} — HALT`;
        results.push(r);
        logLine(`[stage-15-drop][${collection}] HALT — ${r.reason}`);
        throw new Error(r.reason);
      }

      if (dryRun) {
        r.ok = true;
        r.reason = "dry-run";
        results.push(r);
        logLine(`[stage-15-drop][${collection}] DRY-RUN: would drop (0 pts)`);
        continue;
      }

      const del = await qdrantDelete(collection);
      if (!del.ok) {
        r.reason = `DELETE ${del.status}`;
        results.push(r);
        remoteDetail(collection, "DELETE", del.body);
        logLine(`[stage-15-drop][${collection}] HALT — ${r.reason}`);
        throw new Error(r.reason);
      }

      const gone = await qdrantVerifyGone(collection);
      if (!gone) {
        r.reason = "post-drop GET did not return 404";
        results.push(r);
        logLine(`[stage-15-drop][${collection}] HALT — ${r.reason}`);
        throw new Error(r.reason);
      }

      try {
        await pgAuditDrop(pool, collection);
      } catch (e) {
        logLine(`[stage-15-drop][${collection}] WARN audit insert: ${(e as Error).message.slice(0, 200)}`);
      }

      r.ok = true;
      results.push(r);
      okCount++;
      logLine(`[stage-15-drop][${collection}] OK — dropped (0 pts)`);
    }
  } finally {
    await pool.end();
  }

  logLine("");
  logLine("[stage-15-drop][SUMMARY]");
  for (const r of results) {
    logLine(`  ${r.collection.padEnd(28)} ${r.ok ? "OK" : "FAIL"}${r.reason ? ` (${r.reason})` : ""}`);
  }
  logLine(`[stage-15-drop][TOTAL] ${okCount}/${results.length} succeeded (dryRun=${dryRun})`);
  logLine(`[stage-15-drop][end] ${new Date().toISOString()}`);

  process.exit(okCount === results.length || dryRun ? 0 : 1);
}

main().catch((err) => {
  logLine(`[stage-15-drop][fatal] ${(err as Error).message}`);
  process.exit(2);
});
