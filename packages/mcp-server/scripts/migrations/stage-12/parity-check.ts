#!/usr/bin/env node
// Stage #12 parity check via docker-exec mgconsole (matches migrate path).

import { qdrantCount, qdrantScroll } from "../stage-8/lib/qdrant.js";
import { execFileSync } from "node:child_process";

const TOLERANCE = 2;
const SAMPLE_SIZE = 10;
const SAMPLE_SCAN_BUDGET = 200;
const CONTAINER = process.env.MEMGRAPH_CONTAINER || "memgraph";

function escapeStringLit(v: unknown): string {
  if (v === null || v === undefined) return "null";
  const s = String(v).replace(/\\/g, "\\\\").replace(/'/g, "\\'");
  return `'${s}'`;
}

function runCypher(cypher: string): { stdout: string; ok: boolean } {
  try {
    const stdout = execFileSync(
      "docker",
      ["exec", "-i", CONTAINER, "mgconsole", "--host", "127.0.0.1", "--port", "7687", "--use_ssl=false"],
      { input: cypher + "\n", encoding: "utf8", maxBuffer: 8 * 1024 * 1024, timeout: 10_000 }
    );
    if (/Client received query exception|Failed query/i.test(stdout)) {
      return { stdout, ok: false };
    }
    return { stdout, ok: true };
  } catch (e) {
    return { stdout: (e as Error).message, ok: false };
  }
}

function parseSingleCount(stdout: string): number {
  const m = stdout.match(/\|\s*(\d+)\s*\|/);
  return m ? Number.parseInt(m[1]!, 10) || 0 : 0;
}

interface Result {
  collection: string;
  q_count: number;
  memgraph_rel_count: number;
  delta: number;
  within_tolerance: boolean;
  memgraph_has_rels_when_qdrant_has_points: boolean;
  sampled: number;
  missing: string[];
  error: string | null;
}

async function check(): Promise<Result> {
  const result: Result = {
    collection: "memory_links",
    q_count: 0, memgraph_rel_count: 0, delta: 0,
    within_tolerance: false, memgraph_has_rels_when_qdrant_has_points: false,
    sampled: 0, missing: [], error: null,
  };
  try {
    result.q_count = await qdrantCount("memory_links");
    const r1 = runCypher("MATCH ()-[r]->() RETURN count(r) AS c;");
    if (!r1.ok) {
      result.error = "memgraph count failed: " + r1.stdout.slice(0, 200);
      return result;
    }
    result.memgraph_rel_count = parseSingleCount(r1.stdout);
    result.delta = Math.abs(result.q_count - result.memgraph_rel_count);
    result.within_tolerance = result.delta <= TOLERANCE;
    result.memgraph_has_rels_when_qdrant_has_points =
      result.q_count === 0 || result.memgraph_rel_count > 0;

    if (result.q_count > 0) {
      const { points } = await qdrantScroll("memory_links", SAMPLE_SCAN_BUDGET, null);
      const sample = points.slice(0, SAMPLE_SIZE);
      result.sampled = sample.length;
      for (const p of sample) {
        const sid = (p.payload as Record<string, unknown> | null)?.source_id as string | undefined;
        const tid = (p.payload as Record<string, unknown> | null)?.target_id as string | undefined;
        if (!sid || !tid) {
          result.missing.push(String(p.id));
          continue;
        }
        const r = runCypher(
          `MATCH (a:Memory {node_id: ${escapeStringLit(sid)}})-[r]->(b:Memory {node_id: ${escapeStringLit(tid)}}) RETURN count(r) AS c;`
        );
        const c = parseSingleCount(r.stdout);
        if (c === 0) result.missing.push(String(p.id));
      }
    }
  } catch (e) {
    result.error = (e as Error).message;
  }
  return result;
}

async function main(): Promise<void> {
  const r = await check();
  const overall =
    r.within_tolerance && r.missing.length === 0 && r.memgraph_has_rels_when_qdrant_has_points && r.error === null;
  const summary = {
    overall,
    tolerance: TOLERANCE,
    sample_size: SAMPLE_SIZE,
    checked_at: new Date().toISOString(),
    transport: "docker-exec-mgconsole",
    result: r,
  };
  process.stderr.write(JSON.stringify(summary, null, 2) + "\n");
  process.exit(overall ? 0 : 1);
}

main().catch((err) => {
  process.stderr.write(`[parity-check-stage12][fatal] ${(err as Error).message}\n`);
  process.exit(2);
});
