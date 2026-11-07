#!/usr/bin/env node
// Stage #12 migration: Qdrant memory_links → Memgraph nodes + RELATED relationships.
//
// FALLBACK PATH: uses docker exec mgconsole because neo4j-driver from the host
// hits an auth handshake mismatch with the running Memgraph (well-documented
// neo4j-driver-v5/6 + Memgraph-community 3.x interop issue — works via mgconsole
// in-container but rejects basic-auth from off-host clients).
//
// This is a documented Stage #12 LIMITATION:
//   - Migration WORK uses this docker-exec path (works)
//   - Runtime graph-tools.ts uses neo4j-driver (currently blocked — flagged for follow-up)
//
// Idempotent: MERGE on (Memory {node_id}) and on the relationship pair.
// CISO C-S12-A: relationship type sanitized; values passed inline AFTER sanitization.

import { qdrantScroll, qdrantCount } from "../stage-8/lib/qdrant.js";
import { execFileSync } from "node:child_process";

const BATCH = 100;
const CONTAINER = process.env.MEMGRAPH_CONTAINER || "memgraph";

const dryRun = process.argv.includes("--dry-run");

interface LinkPayload {
  source_id?: unknown;
  target_id?: unknown;
  relationship?: unknown;
  strength?: unknown;
  source_preview?: unknown;
  target_preview?: unknown;
  source_type?: unknown;
  source_project?: unknown;
  created_at?: unknown;
}

function asString(v: unknown): string | null {
  return typeof v === "string" ? v : null;
}
function asNumber(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

// C-S12-A: sanitize relationship type (uppercase, alnum + underscore only).
function sanitizeRelType(v: unknown): string {
  const s = typeof v === "string" ? v : "RELATED";
  return s.toUpperCase().replace(/[^A-Z0-9_]/g, "") || "RELATED";
}

// C-S12-A: escape string values for inline Cypher literals.
// Single-quote string-literal escaping: replace ' with \' and \ with \\.
// (mgconsole doesn't support parameter binding in a way friendly to one-shot scripts;
// we sanitize values strictly before interpolating.)
function escapeStringLit(v: unknown): string {
  if (v === null || v === undefined) return "null";
  const s = String(v).replace(/\\/g, "\\\\").replace(/'/g, "\\'");
  return `'${s}'`;
}
function escapeNumericLit(v: unknown): string {
  return typeof v === "number" && Number.isFinite(v) ? String(v) : "null";
}

function runCypher(cypher: string): { stdout: string; ok: boolean } {
  try {
    const stdout = execFileSync(
      "docker",
      ["exec", "-i", CONTAINER, "mgconsole", "--host", "127.0.0.1", "--port", "7687", "--use_ssl=false"],
      {
        input: cypher + "\n",
        encoding: "utf8",
        maxBuffer: 8 * 1024 * 1024,
        timeout: 10_000,
      }
    );
    // mgconsole prints "Client received query exception" on error — detect.
    if (/Client received query exception|Failed query/i.test(stdout)) {
      return { stdout, ok: false };
    }
    return { stdout, ok: true };
  } catch (e) {
    return { stdout: (e as Error).message, ok: false };
  }
}

async function mergeLinks(batch: Array<{ id: string; payload: LinkPayload }>): Promise<{ ok: number; err: number }> {
  let ok = 0, err = 0;
  // Batch as multiple statements in one mgconsole call for efficiency.
  const stmts: string[] = [];
  for (const item of batch) {
    const p = item.payload;
    const sourceId = asString(p.source_id);
    const targetId = asString(p.target_id);
    if (!sourceId || !targetId) {
      err++;
      continue;
    }
    const relType = sanitizeRelType(p.relationship);
    const createdAt = escapeStringLit(p.created_at);
    stmts.push(
      `MERGE (a:Memory {node_id: ${escapeStringLit(sourceId)}}) ON CREATE SET a.valid_from = ${createdAt};`
    );
    stmts.push(
      `MERGE (b:Memory {node_id: ${escapeStringLit(targetId)}}) ON CREATE SET b.valid_from = ${createdAt};`
    );
    stmts.push(
      `MATCH (a:Memory {node_id: ${escapeStringLit(sourceId)}}), (b:Memory {node_id: ${escapeStringLit(targetId)}}) ` +
      `MERGE (a)-[r:${relType}]->(b) SET r.strength = ${escapeNumericLit(p.strength)}, ` +
      `r.created_at = ${createdAt}, r.source_preview = ${escapeStringLit(p.source_preview)}, ` +
      `r.target_preview = ${escapeStringLit(p.target_preview)}, r.source_type = ${escapeStringLit(p.source_type)}, ` +
      `r.source_project = ${escapeStringLit(p.source_project)}, r.qdrant_id = ${escapeStringLit(item.id)};`
    );
  }
  const cypher = stmts.join("\n");
  if (cypher.length === 0) return { ok, err };

  const result = runCypher(cypher);
  if (result.ok) {
    ok += batch.length - err; // approximation: any per-item failure prior to call
  } else {
    err += batch.length;
    process.stderr.write(
      `[migrate-stage12][batch-failed] ${result.stdout.slice(0, 400)}\n`
    );
  }
  return { ok, err };
}

async function memgraphRelCount(): Promise<number> {
  const r = runCypher("MATCH ()-[r]->() RETURN count(r) AS c;");
  if (!r.ok) return 0;
  // Parse mgconsole table output. Look for a line of digits.
  const m = r.stdout.match(/\|\s*(\d+)\s*\|/);
  if (m) return Number.parseInt(m[1]!, 10) || 0;
  return 0;
}

async function main(): Promise<void> {
  const startedAt = new Date().toISOString();
  let scrolled = 0, merged = 0, errored = 0;
  const qBefore = await qdrantCount("memory_links").catch(() => 0);

  let offset: string | number | null = null;
  // eslint-disable-next-line no-constant-condition
  while (true) {
    const { points, nextOffset } = await qdrantScroll("memory_links", BATCH, offset);
    if (points.length === 0) {
      if (nextOffset === null) break;
      offset = nextOffset;
      continue;
    }
    scrolled += points.length;
    if (!dryRun) {
      const batch = points.map((p) => ({ id: String(p.id), payload: (p.payload || {}) as LinkPayload }));
      const r = await mergeLinks(batch);
      merged += r.ok;
      errored += r.err;
    }
    if (nextOffset === null) break;
    offset = nextOffset;
  }

  const memgraphRelCountAfter = await memgraphRelCount();
  const report = {
    collection: "memory_links",
    target: "memgraph",
    startedAt,
    completedAt: new Date().toISOString(),
    qCountBefore: qBefore,
    memgraphRelCountAfter,
    scrolled,
    merged,
    errored,
    dryRun,
    transport: "docker-exec-mgconsole",
  };
  process.stderr.write(JSON.stringify(report) + "\n");
  process.exit(errored === 0 ? 0 : 1);
}

main().catch((err) => {
  process.stderr.write(`[migrate-stage12][fatal] ${(err as Error).message}\n`);
  process.exit(2);
});
