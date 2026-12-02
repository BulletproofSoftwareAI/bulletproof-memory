#!/usr/bin/env node
/**
 * Sub-task B — Drop the 16 operator-pre-authorized Qdrant collections.
 *
 * Operator pre-authorization captured in COMPLETE/stage-final/ARCHITECT-subtask-B.md
 * (parity delta=0 across all 4 stages IS the APPROVE token per operator brief).
 *
 * Safety enforced (CISO C-SB-A..D):
 *   - Hardcoded allowlist of exactly 16 collections. Any other name refused.
 *   - QDRANT_API_KEY from the stack .env (never logged).
 *   - Pre-drop Postgres source-of-truth count snapshot. Post-drop must be ≥ snapshot.
 *   - Audit log entry per drop in operational.audit_log.
 *   - /tmp/conductor-drops.log line per drop.
 *
 * Usage:
 *   tsx scripts/migrations/stage-final/drop-qdrant-collections.ts [--dry-run]
 */

import { appendFileSync, closeSync, constants as fsc, openSync } from "node:fs";
import pg from "pg";
import { qdrantConfig, pgConn } from "../stage-8/lib/env.js";

const { Pool } = pg;
const dryRun = process.argv.includes("--dry-run");

// ─────────────────────────────────────────────────────────────────────────────
// Allowlist (C-SB-D)
// ─────────────────────────────────────────────────────────────────────────────

interface DropTarget {
  collection: string;
  stage: string;
  preserved_in: string;
  pg_table?: string; // null if memgraph-backed
  memgraph_relcount?: boolean;
}

const ALLOWLIST: DropTarget[] = [
  // Stage #8 — empties first
  { collection: "forensic_events", stage: "#8", preserved_in: "postgres", pg_table: "operational.forensic_events" },
  { collection: "guardian_audit_log", stage: "#8", preserved_in: "postgres", pg_table: "operational.guardian_audit_log" },
  { collection: "benchmark_runs", stage: "#8", preserved_in: "postgres", pg_table: "operational.benchmark_runs" },
  { collection: "agent_identity_sessions", stage: "#8", preserved_in: "postgres", pg_table: "operational.agent_identity_sessions" },
  { collection: "compliance_dashboard", stage: "#8", preserved_in: "postgres", pg_table: "operational.compliance_dashboard" },
  { collection: "compliance_trends", stage: "#8", preserved_in: "postgres", pg_table: "operational.compliance_trends" },
  // Stage #8 — small
  { collection: "nhi_transitions", stage: "#8", preserved_in: "postgres", pg_table: "operational.nhi_transitions" },
  { collection: "delegation_tokens", stage: "#8", preserved_in: "postgres", pg_table: "operational.delegation_tokens" },
  { collection: "nhi_lifecycle", stage: "#8", preserved_in: "postgres", pg_table: "operational.nhi_lifecycle" },
  { collection: "benchmarks", stage: "#8", preserved_in: "postgres", pg_table: "operational.benchmarks" },
  // Stage #8 — medium
  { collection: "consolidation_cycles", stage: "#8", preserved_in: "postgres", pg_table: "operational.consolidation_cycles" },
  // Stage #8 — large (audit_log last so its drop event survives)
  { collection: "audit_log", stage: "#8", preserved_in: "postgres", pg_table: "operational.audit_log" },
  // Stage #13
  { collection: "episodes", stage: "#13", preserved_in: "postgres", pg_table: "memory.episodes" },
  { collection: "session_transcripts", stage: "#13", preserved_in: "postgres", pg_table: "memory.session_transcripts" },
  // Stage #11
  { collection: "memories_cold", stage: "#11", preserved_in: "postgres", pg_table: "memory.memories_cold" },
  // Stage #12 (Memgraph-backed)
  { collection: "memory_links", stage: "#12", preserved_in: "memgraph", memgraph_relcount: true },
];

if (ALLOWLIST.length !== 16) {
  throw new Error(`Allowlist must be exactly 16 collections, got ${ALLOWLIST.length}`);
}

const LOG_FILE = "/tmp/conductor-drops.log";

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
  process.stderr.write(`[drop-qdrant][${collection}] ${what} answer: ${body}\n`);
}

// ─────────────────────────────────────────────────────────────────────────────
// Qdrant helpers (no shell — direct fetch())
// ─────────────────────────────────────────────────────────────────────────────

async function qdrantPointCount(collection: string): Promise<number | null> {
  const { url, apiKey } = qdrantConfig();
  const res = await fetch(`${url}/collections/${encodeURIComponent(collection)}`, {
    method: "GET",
    headers: { "api-key": apiKey },
  });
  if (res.status === 404) return null;
  if (!res.ok) {
    remoteDetail(collection, "GET", (await res.text()).slice(0, 200));
    throw new Error(`qdrantPointCount(${collection}): ${res.status}`);
  }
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
  const body = await res.text();
  return { ok: res.ok, status: res.status, body: body.slice(0, 400) };
}

async function qdrantVerifyGone(collection: string): Promise<boolean> {
  const { url, apiKey } = qdrantConfig();
  const res = await fetch(`${url}/collections/${encodeURIComponent(collection)}`, {
    method: "GET",
    headers: { "api-key": apiKey },
  });
  return res.status === 404;
}

// ─────────────────────────────────────────────────────────────────────────────
// Postgres count snapshot
// ─────────────────────────────────────────────────────────────────────────────

async function pgCount(pool: pg.Pool, tableQualified: string): Promise<number> {
  // tableQualified is `schema.table`. SQL-safe — comes from the allowlist
  // (not user input), so no parameterization needed for identifier.
  const validIdent = /^[a-z_][a-z0-9_]*\.[a-z_][a-z0-9_]*$/i;
  if (!validIdent.test(tableQualified)) {
    throw new Error(`pgCount: invalid table identifier ${tableQualified}`);
  }
  const res = await pool.query(`SELECT COUNT(*)::bigint AS n FROM ${tableQualified}`);
  return Number(res.rows[0].n);
}

async function pgAuditDrop(
  pool: pg.Pool,
  target: DropTarget,
  pointsDropped: number,
  preDropPgCount: number,
  postDropPgCount: number
): Promise<void> {
  // Note: operational.audit_log has both `details` (jsonb, nullable) and
  // `payload` (jsonb, NOT NULL). Both populated to match schema.
  const sql = `
    INSERT INTO operational.audit_log (id, qdrant_id, action, timestamp, session_id, project, sensitivity, details, payload)
    VALUES (gen_random_uuid(), $1, $2, NOW(), $3, $4, $5, $6::jsonb, $7::jsonb)
  `;
  const details = JSON.stringify({
    collection: target.collection,
    stage: target.stage,
    points_dropped: pointsDropped,
    preserved_in: target.preserved_in,
    pg_table: target.pg_table ?? null,
    pg_count_pre: preDropPgCount,
    pg_count_post: postDropPgCount,
    sub_task: "B",
    pre_authorized_by: "operator",
    parity_overall_pre_drop: true,
  });
  const payload = JSON.stringify({
    action: "qdrant_collection_drop",
    collection: target.collection,
    points: pointsDropped,
  });
  await pool.query(sql, [
    `stage-final-drop-${target.collection}-${Date.now()}`,
    "qdrant_collection_drop",
    "conductor-stage-final",
    "claude-memory-mcp",
    "medium",
    details,
    payload,
  ]);
}

async function memgraphRelCount(): Promise<number> {
  const { execFileSync } = await import("node:child_process");
  try {
    const out = execFileSync(
      "docker",
      ["exec", "-i", "memgraph", "mgconsole", "--host", "127.0.0.1", "--port", "7687", "--use_ssl=false"],
      { input: "MATCH ()-[r]->() RETURN count(r) AS c;\n", encoding: "utf8", timeout: 5000 }
    ) as string;
    const m = out.match(/\|\s*(\d+)\s*\|/);
    return m ? Number.parseInt(m[1]!, 10) : -1;
  } catch {
    return -1;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Main
// ─────────────────────────────────────────────────────────────────────────────

interface DropResult {
  collection: string;
  stage: string;
  points_dropped: number;
  pg_count_pre: number | null;
  pg_count_post: number | null;
  memgraph_pre: number | null;
  memgraph_post: number | null;
  ok: boolean;
  reason: string | null;
}

async function main(): Promise<void> {
  logLine(`[drop-qdrant][start] ${new Date().toISOString()} dryRun=${dryRun}`);
  logLine(`[drop-qdrant][allowlist] ${ALLOWLIST.length} collections`);

  const conn = pgConn();
  const pool = new Pool({
    user: conn.user,
    database: conn.database,
    password: conn.password,
    host: conn.host,
    port: conn.port,
    max: 4,
  });

  const results: DropResult[] = [];

  try {
    for (const target of ALLOWLIST) {
      const r: DropResult = {
        collection: target.collection,
        stage: target.stage,
        points_dropped: 0,
        pg_count_pre: null,
        pg_count_post: null,
        memgraph_pre: null,
        memgraph_post: null,
        ok: false,
        reason: null,
      };

      // 1) pre-drop point count
      try {
        const qc = await qdrantPointCount(target.collection);
        if (qc === null) {
          r.reason = "collection already absent";
          r.ok = true;
          results.push(r);
          logLine(`[drop-qdrant][${target.collection}] already absent — skipping`);
          continue;
        }
        r.points_dropped = qc;
      } catch (e) {
        r.reason = `qdrant count failed: ${(e as Error).message}`;
        results.push(r);
        logLine(`[drop-qdrant][${target.collection}] HALT — ${r.reason}`);
        throw new Error(r.reason);
      }

      // 2) pre-drop source-of-truth count
      if (target.pg_table) {
        try {
          r.pg_count_pre = await pgCount(pool, target.pg_table);
        } catch (e) {
          r.reason = `pg count failed: ${(e as Error).message}`;
          results.push(r);
          logLine(`[drop-qdrant][${target.collection}] HALT — ${r.reason}`);
          throw new Error(r.reason);
        }
      }
      if (target.memgraph_relcount) {
        r.memgraph_pre = await memgraphRelCount();
        if (r.memgraph_pre < 0) {
          r.reason = "memgraph pre-count failed";
          results.push(r);
          logLine(`[drop-qdrant][${target.collection}] HALT — ${r.reason}`);
          throw new Error(r.reason);
        }
      }

      // 3) DELETE
      if (dryRun) {
        logLine(
          `[drop-qdrant][${target.collection}] DRY-RUN: would drop ${r.points_dropped} points (pg_pre=${r.pg_count_pre} memgraph_pre=${r.memgraph_pre})`
        );
        r.ok = true;
        results.push(r);
        continue;
      }

      const del = await qdrantDelete(target.collection);
      if (!del.ok) {
        r.reason = `DELETE ${del.status}`;
        results.push(r);
        remoteDetail(target.collection, "DELETE", del.body);
        logLine(`[drop-qdrant][${target.collection}] HALT — ${r.reason}`);
        throw new Error(r.reason);
      }

      // 4) verify 404
      const gone = await qdrantVerifyGone(target.collection);
      if (!gone) {
        r.reason = "post-drop GET did not return 404";
        results.push(r);
        logLine(`[drop-qdrant][${target.collection}] HALT — ${r.reason}`);
        throw new Error(r.reason);
      }

      // 5) post-drop source-of-truth count must be >= pre
      if (target.pg_table) {
        r.pg_count_post = await pgCount(pool, target.pg_table);
        if (r.pg_count_post < (r.pg_count_pre ?? 0)) {
          r.reason = `pg count regressed: pre=${r.pg_count_pre} post=${r.pg_count_post}`;
          results.push(r);
          logLine(`[drop-qdrant][${target.collection}] HALT — ${r.reason}`);
          throw new Error(r.reason);
        }
      }
      if (target.memgraph_relcount) {
        r.memgraph_post = await memgraphRelCount();
        if (r.memgraph_post < (r.memgraph_pre ?? 0)) {
          r.reason = `memgraph relcount regressed: pre=${r.memgraph_pre} post=${r.memgraph_post}`;
          results.push(r);
          logLine(`[drop-qdrant][${target.collection}] HALT — ${r.reason}`);
          throw new Error(r.reason);
        }
      }

      // 6) audit log entry (Postgres-direct write)
      try {
        await pgAuditDrop(
          pool,
          target,
          r.points_dropped,
          r.pg_count_pre ?? r.memgraph_pre ?? 0,
          r.pg_count_post ?? r.memgraph_post ?? 0
        );
      } catch (e) {
        // Non-fatal per spec (advisory); log and continue.
        logLine(
          `[drop-qdrant][${target.collection}] WARN audit insert failed: ${(e as Error).message.slice(0, 200)}`
        );
      }

      r.ok = true;
      results.push(r);
      logLine(
        `[drop-qdrant][${target.collection}] OK — dropped ${r.points_dropped} points; preserved in ${target.preserved_in}` +
          (target.pg_table ? ` (pg_post=${r.pg_count_post})` : "") +
          (target.memgraph_relcount ? ` (memgraph_post=${r.memgraph_post})` : "")
      );
    }
  } finally {
    await pool.end();
  }

  // Summary
  logLine("");
  logLine("[drop-qdrant][SUMMARY]");
  let totalPoints = 0;
  let okCount = 0;
  for (const r of results) {
    totalPoints += r.points_dropped;
    if (r.ok) okCount++;
    logLine(
      `  ${r.collection.padEnd(28)} ${r.stage.padEnd(4)} pts=${String(r.points_dropped).padStart(5)} ${
        r.ok ? "OK" : "FAIL"
      }${r.reason ? ` (${r.reason})` : ""}`
    );
  }
  logLine("");
  logLine(`[drop-qdrant][TOTAL] ${okCount}/${results.length} succeeded, ${totalPoints} Qdrant points dropped (dryRun=${dryRun})`);
  logLine(`[drop-qdrant][end] ${new Date().toISOString()}`);

  process.exit(okCount === results.length ? 0 : 1);
}

main().catch((err) => {
  logLine(`[drop-qdrant][fatal] ${(err as Error).message}`);
  process.exit(2);
});
