#!/usr/bin/env node
// scripts/polarity-latency-probe.ts — T15, memory-polarity spec rev 3.6
// (docs/specs/2026-10-10-memory-polarity-architecture.md §10.6 rev 3.5 bullets, §4.5, §3.3;
// QA-3, QA-19, QA-22, OD-27, OD-28, OD-32; build notes BT-3/BT-4).
//
// Only the rev 3.5 bullets of §10.6 are implemented. The superseded rev 2-3.4 bullets
// (two builds, a test-only global, llama3.2 cold unloads) are history and are not built
// (BT-3, BT-4). The probe never sends keep_alive:0 for any model.
//
// Sections (pick one or more; nothing runs without a section flag):
//   --recall       D1 (§10.6, QA-3/QA-19/QA-22). Calls handleMemoryRecall(args, deps) of THIS
//                  build with every RecallDeps.writes member replaced by a recorder (§4.5) and a
//                  fetch guard installed. Runs A (new behaviour), B (scoring.polarityBoost:false)
//                  and C (polarityBoost:false, polarityOverfetch:false = pre-polarity ranking)
//                  over a fixed list of 30 queries, 3 repetitions in the orders A-B-C, B-C-A,
//                  C-A-B. Reports p50/p95 for A and C (B too), the share of queries whose top-5 id
//                  set differs A/C, A/B and B/C, recorder counts, guard counts and escapes.
//   --store-warm   classifyPolarity against the resident gemma (n default 50). p50/p95,
//                  fallback_reason counts, the B2 regex share, runner reloads (load_duration).
//   --store-e2e    handleMemoryStore with polarity mode ollama vs regex (n default 20 each, ABBA
//                  order). Every Qdrant upsert is answered by the guard and never reaches Qdrant,
//                  and the Postgres mirror is off, so the run makes no writes (deviation from the
//                  rev 3.5 "write, then delete" method, recorded in the header of the report).
//   --contention   QA-5c: (i) one gate-shaped generation in flight while 5 stores are timed;
//                  (ii) a store timed right after a forced polarity timeout; breaker transitions.
//   --burst        B4: 5 idle gate-shaped calls, then a polarity burst (default 100 calls,
//                  concurrency 1, 10 s timeout) with a gate-shaped call after every 10th.
// Every run ends with the B1-B5 table (OD-28: B1-B5 as written); budgets with no input in this
// run print NOT_MEASURED.
//
// Safety:
//   - The fetch guard is installed BEFORE src/index.ts is imported (its load fires a rerank
//     health probe). Recall policy passes only points/search, points/scroll, the embedding call
//     and the rerank call (+ the rerank /health probe); everything else throws. --allow-retrieve
//     additionally passes the two body-checked read shapes GET /collections/{c} and the
//     ids-only POST /collections/{c}/points. Store policy also passes /api/generate and answers
//     PUT /collections/{c}/points locally. An independent write-shape check runs on every request
//     the guard lets through; a hit is an ESCAPE and voids the run (exit 3).
//   - Postgres: the COLD pool is replaced by a read-only pool (server-side
//     default_transaction_read_only=on plus a statement filter); the trace and mirror pools are
//     replaced by pools that refuse every query; STAGE_8/11/13_DUAL_WRITE are unset.
//   - CLAUDE_MEMORY_POLARITY_KEEP_ALIVE defaults to "24h" here (finding 18), so no probe call
//     can shorten the pin the gates and the keepwarm job hold.
//
// Usage:
//   npx tsx scripts/polarity-latency-probe.ts --recall [--rerank env|on|off] [--queries FILE]
//       [--project NAME] [--limit 5] [--allow-retrieve] [--json]
//   npx tsx scripts/polarity-latency-probe.ts --store-warm [--warm-n 50] [--json]
//   npx tsx scripts/polarity-latency-probe.ts --store-e2e [--e2e-n 20]
//   npx tsx scripts/polarity-latency-probe.ts --contention [--contention-stores 5]
//   npx tsx scripts/polarity-latency-probe.ts --burst [--burst-n 100] [--gate-prompt-chars 8000]
// Exit: 0 ok · 1 a budget FAILED · 2 usage error · 3 guard escape (run void).

import { readFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { Pool, type PoolClient, type PoolConfig } from "pg";
import {
  classifyPolarity,
  getPolarityStats,
  parseKeepAlive,
  POLARITY_MODEL,
  POLARITY_NUM_CTX,
  type PolarityDeps,
  type PolarityResult,
} from "../src/polarity.js";

// Types only (erased): the probe loads src/index.ts dynamically, after the guard is installed.
type IndexModule = typeof import("../src/index.js");
type RecallArgs = Parameters<IndexModule["handleMemoryRecall"]>[0];
type RecallDeps = NonNullable<Parameters<IndexModule["handleMemoryRecall"]>[1]>;
type RecallWrites = NonNullable<RecallDeps["writes"]>;
type StoreArgs = Parameters<IndexModule["handleMemoryStore"]>[0];
type StoreDeps = NonNullable<Parameters<IndexModule["handleMemoryStore"]>[1]>;
export interface ToolResult { content: Array<{ type: string; text: string }>; isError?: boolean }
export type RecallFn = (args: RecallArgs, deps?: RecallDeps) => Promise<ToolResult>;
export type StoreFn = (args: StoreArgs, deps?: StoreDeps) => Promise<ToolResult>;

// ── statistics ──────────────────────────────────────────────────────────────
/** Nearest-rank percentile over the values (p in (0,100]); null for an empty list. */
export function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.max(1, Math.ceil((p / 100) * sorted.length));
  return sorted[Math.min(rank, sorted.length) - 1];
}

export interface Summary { n: number; p50: number | null; p95: number | null; max: number | null }
export function summarize(values: number[]): Summary {
  return {
    n: values.length,
    p50: percentile(values, 50),
    p95: percentile(values, 95),
    max: values.length === 0 ? null : Math.max(...values),
  };
}

const fmt = (v: number | null | undefined, unit = "ms"): string =>
  v === null || v === undefined || !Number.isFinite(v) ? "n/a" : `${Math.round(v * 10) / 10} ${unit}`;

/** B2 / O4 (S-4): the regex share excludes mode_regex and empty_content outcomes. */
export const SHARE_EXCLUDED_REASONS: ReadonlySet<string> = new Set(["mode_regex", "empty_content"]);
export function regexShare(results: Array<Pick<PolarityResult, "polarity_source" | "fallback_reason">>): { n: number; regex: number; share: number | null } {
  const counted = results.filter((r) => !(r.fallback_reason && SHARE_EXCLUDED_REASONS.has(r.fallback_reason)));
  const regex = counted.filter((r) => r.polarity_source === "regex").length;
  return { n: counted.length, regex, share: counted.length === 0 ? null : regex / counted.length };
}

export function countReasons(results: Array<Pick<PolarityResult, "fallback_reason">>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const r of results) if (r.fallback_reason) out[r.fallback_reason] = (out[r.fallback_reason] ?? 0) + 1;
  return out;
}

// ── budgets B1-B5 (§10.6, OD-28: accepted as written) ───────────────────────
export interface BudgetInputs {
  b1?: { p95Ollama: number | null; p95Regex: number | null };
  b2?: { share: number | null; n: number };
  b3?: { p95A: number | null; p95C: number | null };
  b4?: { idleP95: number | null; burstP95: number | null; burstMax: number | null };
}
export type BudgetStatus = "PASS" | "FAIL" | "NOT_MEASURED";
export interface BudgetRow { id: "B1" | "B2" | "B3" | "B4" | "B5"; status: BudgetStatus; detail: string }
export const B1_MAX_ADDED_MS = 650;           // 600 ms timeout + 50 ms slack
export const B2_MAX_SHARE = 0.2;              // REQ-POL-017 guard value
export const B4_MAX_OVER_IDLE_MS = 2000;
export const B4_MAX_SINGLE_MS = 30_000;       // half the main gate's 60 s timeout

const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

export function evaluateBudgets(m: BudgetInputs): BudgetRow[] {
  const rows: BudgetRow[] = [];
  if (m.b1 && isNum(m.b1.p95Ollama) && isNum(m.b1.p95Regex)) {
    const added = m.b1.p95Ollama - m.b1.p95Regex;
    rows.push({ id: "B1", status: added <= B1_MAX_ADDED_MS ? "PASS" : "FAIL",
      detail: `p95(ollama) ${fmt(m.b1.p95Ollama)} - p95(regex) ${fmt(m.b1.p95Regex)} = ${fmt(added)} (pass if <= ${B1_MAX_ADDED_MS} ms)` });
  } else {
    rows.push({ id: "B1", status: "NOT_MEASURED", detail: "needs --store-e2e (handleMemoryStore ollama vs regex)" });
  }
  if (m.b2 && isNum(m.b2.share)) {
    rows.push({ id: "B2", status: m.b2.share <= B2_MAX_SHARE ? "PASS" : "FAIL",
      detail: `warm-run regex share ${(m.b2.share * 100).toFixed(1)}% of ${m.b2.n} (excl. mode_regex, empty_content; pass if <= 20%). The O4 24 h share and the gate-error before/after counts are separate (self-test O4, 10.3)` });
  } else {
    rows.push({ id: "B2", status: "NOT_MEASURED", detail: "needs --store-warm (the O4 24 h share comes from self-test O4)" });
  }
  if (m.b3 && isNum(m.b3.p95A) && isNum(m.b3.p95C)) {
    const bound = Math.max(1.25 * m.b3.p95C, m.b3.p95C + 50);
    rows.push({ id: "B3", status: m.b3.p95A <= bound ? "PASS" : "FAIL",
      detail: `p95(A) ${fmt(m.b3.p95A)} vs bound max(1.25 x p95(C), p95(C) + 50) = ${fmt(bound)} (p95(C) ${fmt(m.b3.p95C)})` });
  } else {
    rows.push({ id: "B3", status: "NOT_MEASURED", detail: "needs --recall (D1 runs A and C)" });
  }
  if (m.b4 && isNum(m.b4.idleP95) && isNum(m.b4.burstP95) && isNum(m.b4.burstMax)) {
    const ok = m.b4.burstP95 <= m.b4.idleP95 + B4_MAX_OVER_IDLE_MS && m.b4.burstMax <= B4_MAX_SINGLE_MS;
    rows.push({ id: "B4", status: ok ? "PASS" : "FAIL",
      detail: `gate p95 under burst ${fmt(m.b4.burstP95)} vs idle p95 ${fmt(m.b4.idleP95)} + ${B4_MAX_OVER_IDLE_MS} ms; max ${fmt(m.b4.burstMax)} (pass if <= ${B4_MAX_SINGLE_MS} ms)` });
  } else {
    rows.push({ id: "B4", status: "NOT_MEASURED", detail: "needs --burst" });
  }
  rows.push({ id: "B5", status: "NOT_MEASURED",
    detail: "replica classification is measured by mcp-smoke.mjs on replica1 and replica2 (n=10, 100% mode_regex), not by this probe" });
  return rows;
}

// ── fetch guard ─────────────────────────────────────────────────────────────
export type GuardPolicy = "recall" | "store";
export interface GuardBases { qdrant: string; ollama: string; rerank: string }
export interface GuardDecision { action: "pass" | "stub" | "block"; kind: string }
export interface RequestShape { method: string; url: string; body: unknown }

/** The defaults src/index.ts uses for the same env names (its constants are not exported). */
export function guardBasesFromEnv(env: NodeJS.ProcessEnv = process.env): GuardBases {
  return {
    qdrant: env.QDRANT_URL || "http://localhost:6333",
    ollama: env.OLLAMA_URL || "http://localhost:11434",
    rerank: env.RERANK_URL || "http://127.0.0.1:11435",
  };
}

function originOf(u: string): string | null {
  try { return new URL(u).origin; } catch { return null; }
}

function pathOf(u: string): string {
  try { return new URL(u).pathname; } catch { return ""; }
}

/** Masks ids so a blocked-request summary never carries a memory id. */
export function maskPath(path: string): string {
  return path
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, ":id")
    .replace(/\/\d+(?=\/|$)/g, "/:n");
}

const RETRIEVE_KEYS = new Set(["ids", "with_payload", "with_vector"]);
function isIdsOnlyRetrieve(body: unknown): boolean {
  if (body === null || typeof body !== "object" || Array.isArray(body)) return false;
  const keys = Object.keys(body as Record<string, unknown>);
  return Array.isArray((body as { ids?: unknown }).ids) && keys.every((k) => RETRIEVE_KEYS.has(k));
}

export function classifyRequest(
  policy: GuardPolicy, bases: GuardBases, req: RequestShape, opts: { allowRetrieve?: boolean } = {},
): GuardDecision {
  const method = req.method.toUpperCase();
  const origin = originOf(req.url);
  const path = pathOf(req.url);
  const blocked = (host: string): GuardDecision => ({ action: "block", kind: `${method} ${host}${maskPath(path)}` });
  if (origin === null) return { action: "block", kind: `${method} <unparseable url>` };

  if (origin === originOf(bases.qdrant)) {
    if (method === "POST" && /^\/collections\/[^/]+\/points\/search$/.test(path)) return { action: "pass", kind: "qdrant:search" };
    if (method === "POST" && /^\/collections\/[^/]+\/points\/scroll$/.test(path)) return { action: "pass", kind: "qdrant:scroll" };
    if (opts.allowRetrieve) {
      if (method === "GET" && /^\/collections\/[^/]+$/.test(path)) return { action: "pass", kind: "qdrant:collection-info" };
      if (method === "POST" && /^\/collections\/[^/]+\/points$/.test(path) && isIdsOnlyRetrieve(req.body)) {
        return { action: "pass", kind: "qdrant:retrieve" };
      }
    }
    if (policy === "store" && method === "PUT" && /^\/collections\/[^/]+\/points$/.test(path)) {
      return { action: "stub", kind: "qdrant:upsert" };
    }
    return blocked("qdrant");
  }
  if (origin === originOf(bases.ollama)) {
    if (method === "POST" && (path === "/api/embeddings" || path === "/api/embed")) return { action: "pass", kind: "ollama:embeddings" };
    if (policy === "store" && method === "POST" && path === "/api/generate" && !sendsKeepAliveZero(req.body)) {
      return { action: "pass", kind: "ollama:generate" };
    }
    return blocked("ollama");
  }
  if (origin === originOf(bases.rerank)) {
    if (method === "POST" && path === "/rerank") return { action: "pass", kind: "rerank:rerank" };
    if (method === "GET" && path === "/health") return { action: "pass", kind: "rerank:health" };
    return blocked("rerank");
  }
  return blocked("other");
}

/** Never let an unload through: gemma is the gates' judge (finding 8, 2.2.13). */
function sendsKeepAliveZero(body: unknown): boolean {
  if (body === null || typeof body !== "object") return false;
  const ka = (body as { keep_alive?: unknown }).keep_alive;
  return ka === 0 || ka === "0" || ka === "0s" || ka === "0m";
}

/**
 * An independent write-shape test, applied to every request the guard lets through. It does
 * not share code with classifyRequest, so a mistake in the allowlist shows up as an escape.
 */
export function isWriteShaped(bases: GuardBases, req: RequestShape): boolean {
  const method = req.method.toUpperCase();
  const origin = originOf(req.url);
  const path = pathOf(req.url);
  if (origin === null) return true;
  if (origin === originOf(bases.qdrant)) {
    if (method === "PUT" || method === "PATCH" || method === "DELETE") return true;
    if (method === "POST") {
      if (/\/points\/(payload|delete|vectors|batch|overwrite)(\/|$)/.test(path)) return true;
      if (/\/(index|snapshots|aliases)(\/|$)/.test(path)) return true;
      if (/^\/collections\/[^/]+\/points$/.test(path) && !isIdsOnlyRetrieve(req.body)) return true;
    }
    return false;
  }
  if (origin === originOf(bases.ollama)) {
    if (/^\/api\/(pull|push|delete|create|copy|blobs)/.test(path)) return true;
    return sendsKeepAliveZero(req.body);
  }
  if (origin === originOf(bases.rerank)) return !(path === "/rerank" || path === "/health");
  return true;   // an unknown origin is never an allowed read
}

export interface GuardStats {
  passed: Record<string, number>;
  stubbed: Record<string, number>;
  blocked: Record<string, number>;
  escapes: number;
  escapeKinds: string[];
}

export interface FetchGuard {
  fetch: typeof fetch;
  stats: GuardStats;
  setPolicy(p: GuardPolicy): void;
  policy(): GuardPolicy;
}

function bodyOf(init?: RequestInit): unknown {
  if (!init || typeof init.body !== "string") return init?.body === undefined ? undefined : "<non-string body>";
  try { return JSON.parse(init.body); } catch { return "<unparseable body>"; }
}

export const STUB_UPSERT_RESPONSE = { result: { operation_id: 0, status: "acknowledged" }, status: "ok", time: 0 };

export function createFetchGuard(opts: {
  network: typeof fetch;
  bases: GuardBases;
  policy: GuardPolicy;
  allowRetrieve?: boolean;
  /** Test seam: replaces classifyRequest (negative controls only). */
  classify?: (policy: GuardPolicy, bases: GuardBases, req: RequestShape) => GuardDecision;
}): FetchGuard {
  let policy = opts.policy;
  const stats: GuardStats = { passed: {}, stubbed: {}, blocked: {}, escapes: 0, escapeKinds: [] };
  const bump = (m: Record<string, number>, k: string) => { m[k] = (m[k] ?? 0) + 1; };
  const decide = opts.classify ?? ((p: GuardPolicy, b: GuardBases, r: RequestShape) =>
    classifyRequest(p, b, r, { allowRetrieve: opts.allowRetrieve }));
  const guarded = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const isReq = typeof Request !== "undefined" && input instanceof Request;
    const url = isReq ? (input as Request).url : String(input);
    const method = (init?.method ?? (isReq ? (input as Request).method : "GET")).toUpperCase();
    const req: RequestShape = { method, url, body: isReq && init?.body === undefined ? "<request body>" : bodyOf(init) };
    const d = decide(policy, opts.bases, req);
    if (d.action === "block") {
      bump(stats.blocked, d.kind);
      throw new Error(`[probe-guard] blocked ${d.kind}`);
    }
    if (d.action === "stub") {
      bump(stats.stubbed, d.kind);
      return new Response(JSON.stringify(STUB_UPSERT_RESPONSE), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (isWriteShaped(opts.bases, req)) {
      stats.escapes++;
      stats.escapeKinds.push(`${method} ${maskPath(pathOf(url))}`);
    }
    bump(stats.passed, d.kind);
    return opts.network(input as RequestInfo, init);
  }) as typeof fetch;
  return { fetch: guarded, stats, setPolicy: (p) => { policy = p; }, policy: () => policy };
}

// ── Postgres guards ─────────────────────────────────────────────────────────
const PG_WRITE_WORDS = /\b(INSERT|UPDATE|DELETE|MERGE|TRUNCATE|COPY|CALL|CREATE|ALTER|DROP|GRANT|REVOKE)\b/i;
/** True only for statements the COLD read path issues: SELECT/WITH/SHOW and its SET LOCAL timeout. */
export function isReadOnlySql(sql: unknown): boolean {
  const text = typeof sql === "string" ? sql
    : (sql && typeof sql === "object" && typeof (sql as { text?: unknown }).text === "string") ? (sql as { text: string }).text : "";
  const s = text.trim();
  if (s.length === 0 || PG_WRITE_WORDS.test(s)) return false;
  return /^(SELECT|WITH|SHOW)\b/i.test(s) || /^SET\s+LOCAL\s+statement_timeout\b/i.test(s);
}

export interface PgGuardStats { reads: number; refused: number }

/** A pg Pool look-alike that refuses every query (trace and mirror pools). */
export function denyPool(stats: PgGuardStats): Pool {
  const refuse = async (): Promise<never> => { stats.refused++; throw new Error("[probe-guard] postgres write path refused"); };
  return { connect: refuse, query: refuse, on() { return this; }, end: async () => { /* nothing to close */ } } as unknown as Pool;
}

/** Wraps a real pool: only isReadOnlySql statements reach it. */
export function readOnlyPool(real: Pool, stats: PgGuardStats): Pool {
  const check = (sql: unknown) => {
    if (!isReadOnlySql(sql)) { stats.refused++; throw new Error("[probe-guard] non-read statement refused"); }
    stats.reads++;
  };
  const wrapClient = (c: PoolClient): PoolClient => new Proxy(c, {
    get(target, prop, receiver) {
      if (prop === "query") {
        return (sql: unknown, ...rest: unknown[]) => { check(sql); return (target.query as (...a: unknown[]) => unknown)(sql, ...rest); };
      }
      const v = Reflect.get(target, prop, receiver);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
  return {
    connect: async () => wrapClient(await real.connect()),
    query: (sql: unknown, ...rest: unknown[]) => { check(sql); return (real.query as (...a: unknown[]) => unknown)(sql, ...rest); },
    on(ev: string, fn: (...a: unknown[]) => void) { real.on(ev as "error", fn as () => void); return this; },
    end: () => real.end(),
  } as unknown as Pool;
}

/** The COLD pool config from the same env names src/postgres-cold.ts reads, made read-only. */
export function readOnlyPgConfig(env: NodeJS.ProcessEnv = process.env): PoolConfig | null {
  const user = env.CLAUDE_MEMORY_PG_USER, database = env.CLAUDE_MEMORY_PG_DB, password = env.CLAUDE_MEMORY_PG_PASSWORD;
  if (!user || !database || !password) return null;
  const port = Number.parseInt(env.CLAUDE_MEMORY_PG_PORT || "5432", 10);
  if (!Number.isFinite(port) || port <= 0 || port > 65535) return null;
  return {
    user, database, password, host: env.CLAUDE_MEMORY_PG_HOST || "127.0.0.1", port,
    max: 3, idleTimeoutMillis: 30_000, connectionTimeoutMillis: 2_000,
    application_name: "polarity-latency-probe",
    options: "-c default_transaction_read_only=on",
  };
}

// ── recorders (§4.5) ────────────────────────────────────────────────────────
export const RECALL_WRITE_MEMBERS = [
  "updatePayload", "upsertHot", "copyColdToWarm", "touchColdAccess",
  "recordCoactivation", "writeTrace", "logAudit", "deleteExpired",
] as const;

export function makeRecorders(): { writes: Required<RecallWrites>; counts: Record<string, number> } {
  const counts: Record<string, number> = Object.fromEntries(RECALL_WRITE_MEMBERS.map((k) => [k, 0]));
  const rec = (name: string) => async (): Promise<void> => { counts[name]++; };
  const writes: Required<RecallWrites> = {
    updatePayload: rec("updatePayload"),
    upsertHot: rec("upsertHot"),
    copyColdToWarm: rec("copyColdToWarm"),
    touchColdAccess: rec("touchColdAccess"),
    recordCoactivation: rec("recordCoactivation"),
    writeTrace: rec("writeTrace"),
    logAudit: async () => { counts.logAudit++; return null; },
    deleteExpired: rec("deleteExpired"),
  };
  return { writes, counts };
}

// ── D1 ──────────────────────────────────────────────────────────────────────
export type Variant = "A" | "B" | "C";
export const D1_SCORING: Record<Variant, { polarityBoost: boolean; polarityOverfetch: boolean }> = {
  A: { polarityBoost: true, polarityOverfetch: true },     // new behaviour
  B: { polarityBoost: false, polarityOverfetch: true },    // the over-fetch alone
  C: { polarityBoost: false, polarityOverfetch: false },   // pre-polarity ranking (stands in for the old build)
};
/** Counterbalanced: each variant once in each position across the 3 repetitions. */
export const D1_ORDERS: ReadonlyArray<readonly Variant[]> = [["A", "B", "C"], ["B", "C", "A"], ["C", "A", "B"]];

export const DEFAULT_D1_QUERIES: readonly string[] = [
  "memory recall reranking cross-encoder budget",
  "postgres cold tier search tsvector trigram",
  "qdrant hot tier auto-promotion after access count",
  "memory_store provenance use-policy gate",
  "governance HTTP bridge API key",
  "self-test categories and failure semantics",
  "coactivation boost recency weight",
  "graph-first recall anchor resolution",
  "memgraph mgconsole transport docker exec",
  "recall trace retention in audit schema",
  "sensitivity classifier model and fallback",
  "STAGE_8 dual write mirror audit log",
  "launchd daemon runs dist index without build",
  "decay half-life per sector",
  "exact token boost rare tokens",
  "n8n workflow export manifest",
  "memory polarity constraint boost",
  "backfill classification dry run manifest",
  "rollback of tier moves",
  "embedding model nomic 768 dimensions",
  "project scoping include_all_projects",
  "expired memories deleted on recall",
  "session transcript lifecycle redaction",
  "migration stage parity check",
  "contradiction detection between memories",
  "A2A gateway delegate transport",
  "rerank fetch limit overfetch",
  "verify_top explicit verification",
  "replica sync backend",
  "load project memory session start hook",
];

export interface D1Observation { variant: Variant; rep: number; query: number; ms: number; ok: boolean; ids: string[] }
export interface MemorySeen { id: string; tier: string; access_count: unknown; last_accessed_at: unknown }
export interface D1Result {
  observations: D1Observation[];
  latency: Record<Variant, Summary>;
  errors: Record<Variant, number>;
  diff: { AC: number | null; AB: number | null; BC: number | null };
  instability: Record<Variant, number>;
  recorderCounts: Record<string, number>;
  seen: Map<string, MemorySeen>;
  payloadDrift: number;
}

const setKey = (ids: string[]): string => [...ids].sort().join(",");

/** Share of queries whose top-5 id SET differs between two variants (rep-1 sets; failed recalls excluded). */
export function diffShare(obs: D1Observation[], a: Variant, b: Variant, rep = 0): number | null {
  const pick = (v: Variant) => new Map(obs.filter((o) => o.variant === v && o.rep === rep && o.ok).map((o) => [o.query, setKey(o.ids)]));
  const ma = pick(a), mb = pick(b);
  const common = [...ma.keys()].filter((q) => mb.has(q));
  if (common.length === 0) return null;
  return common.filter((q) => ma.get(q) !== mb.get(q)).length / common.length;
}

/** Queries whose top-5 set changed across the repetitions of ONE variant (noise; expected 0). */
export function instabilityCount(obs: D1Observation[], v: Variant): number {
  const byQuery = new Map<number, Set<string>>();
  for (const o of obs) if (o.variant === v && o.ok) {
    if (!byQuery.has(o.query)) byQuery.set(o.query, new Set());
    byQuery.get(o.query)!.add(setKey(o.ids));
  }
  return [...byQuery.values()].filter((s) => s.size > 1).length;
}

export async function runD1(opts: {
  recall: RecallFn;
  queries: readonly string[];
  limit: number;
  project: string;
  now?: () => number;
}): Promise<D1Result> {
  const now = opts.now ?? (() => performance.now());
  const { writes, counts } = makeRecorders();
  const observations: D1Observation[] = [];
  const seen = new Map<string, MemorySeen>();
  let payloadDrift = 0;
  for (let rep = 0; rep < D1_ORDERS.length; rep++) {
    for (let q = 0; q < opts.queries.length; q++) {
      for (const variant of D1_ORDERS[rep]) {
        const args = {
          query: opts.queries[q], limit: opts.limit, include_short_term: true,
          include_all_projects: false, verify_top: false, project: opts.project,
        } as RecallArgs;
        const t0 = now();
        let ok = false;
        let ids: string[] = [];
        try {
          const res = await opts.recall(args, { writes, scoring: { ...D1_SCORING[variant] } });
          const text = res?.content?.[0]?.text ?? "";
          if (!res.isError) {
            const parsed = JSON.parse(text) as { memories?: Array<{ id: string; tier?: string; payload?: Record<string, unknown> }> };
            const mems = parsed.memories ?? [];
            ids = mems.slice(0, 5).map((m) => String(m.id));
            ok = true;
            for (const m of mems) {
              const cur: MemorySeen = { id: String(m.id), tier: String(m.tier ?? ""),
                access_count: m.payload?.access_count ?? null, last_accessed_at: m.payload?.last_accessed_at ?? null };
              const prev = seen.get(cur.id);
              if (!prev) seen.set(cur.id, cur);
              else if (prev.access_count !== cur.access_count || prev.last_accessed_at !== cur.last_accessed_at) payloadDrift++;
            }
          }
        } catch {
          ok = false;
        }
        observations.push({ variant, rep, query: q, ms: now() - t0, ok, ids });
      }
    }
  }
  const lat = (v: Variant) => summarize(observations.filter((o) => o.variant === v && o.ok).map((o) => o.ms));
  const err = (v: Variant) => observations.filter((o) => o.variant === v && !o.ok).length;
  return {
    observations,
    latency: { A: lat("A"), B: lat("B"), C: lat("C") },
    errors: { A: err("A"), B: err("B"), C: err("C") },
    diff: { AC: diffShare(observations, "A", "C"), AB: diffShare(observations, "A", "B"), BC: diffShare(observations, "B", "C") },
    instability: { A: instabilityCount(observations, "A"), B: instabilityCount(observations, "B"), C: instabilityCount(observations, "C") },
    recorderCounts: { ...counts },
    seen,
    payloadDrift,
  };
}

// ── store latency (gemma, OD-27, OD-32 body) ────────────────────────────────
export const SYNTHETIC_CONTENTS: readonly string[] = [
  "Never commit generated build output to the probe fixture branch.",
  "Always run the synthetic smoke check before tagging a probe release.",
  "I prefer short commit subjects in the probe repository.",
  "Do not open port 9 on the synthetic test host.",
  "Use the staging bucket for every probe upload.",
  "The probe dashboard looks better with a light theme.",
  "Must not store real customer data in probe fixtures.",
  "Run the linter on save in the probe editor profile.",
  "Tabs are nicer than spaces in probe makefiles.",
  "Avoid restarting the synthetic queue during a probe window.",
];

/** Taps an Ollama /api/generate response for load_duration without consuming the caller's body. */
export function tapGenerate(base: typeof fetch, sink: Array<Promise<number | null>>): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const res = await base(input as RequestInfo, init);
    if (String(input).endsWith("/api/generate")) {
      sink.push(res.clone().json()
        .then((b: { load_duration?: unknown }) => (typeof b?.load_duration === "number" ? b.load_duration / 1e6 : null))
        .catch(() => null));
    }
    return res;
  }) as typeof fetch;
}

export const RELOAD_LOAD_MS = 500;   // a load_duration above this is a runner (re)load, not a warm call

export interface WarmResult {
  latency: Summary; wall: Summary; reasons: Record<string, number>;
  share: ReturnType<typeof regexShare>; ollama: number; reloads: number; loadMax: number | null;
}

export async function runStoreWarm(opts: {
  n: number; classify: (content: string, deps: PolarityDeps) => Promise<PolarityResult>;
  keepAlive: string | undefined; ollamaUrl: string; fetchImpl: typeof fetch; now?: () => number;
}): Promise<WarmResult> {
  const now = opts.now ?? (() => performance.now());
  const results: PolarityResult[] = [];
  const wall: number[] = [];
  const loads: Array<Promise<number | null>> = [];
  const tapped = tapGenerate(opts.fetchImpl, loads);
  for (let i = 0; i < opts.n; i++) {
    const t0 = now();
    const r = await opts.classify(SYNTHETIC_CONTENTS[i % SYNTHETIC_CONTENTS.length], {
      mode: "ollama", keepAlive: opts.keepAlive, ollamaUrl: opts.ollamaUrl, fetchImpl: tapped,
    });
    wall.push(now() - t0);
    results.push(r);
  }
  const loadMs = (await Promise.all(loads)).filter(isNum);
  return {
    latency: summarize(results.map((r) => r.latency_ms)),
    wall: summarize(wall),
    reasons: countReasons(results),
    share: regexShare(results),
    ollama: results.filter((r) => r.polarity_source === "ollama").length,
    reloads: loadMs.filter((ms) => ms > RELOAD_LOAD_MS).length,
    loadMax: loadMs.length === 0 ? null : Math.max(...loadMs),
  };
}

/** ABBA: ollama, regex, regex, ollama, ... so drift hits both modes equally. */
export function abbaModes(nPerMode: number): Array<"ollama" | "regex"> {
  const out: Array<"ollama" | "regex"> = [];
  for (let i = 0; out.length < 2 * nPerMode; i++) out.push(i % 4 === 0 || i % 4 === 3 ? "ollama" : "regex");
  return out;
}

export interface StoreTiming { mode: "ollama" | "regex"; ms: number; ok: boolean; polarity?: PolarityResult }

export function storeArgs(content: string, project: string): StoreArgs {
  return { content, type: "fact", tags: ["polarity-probe"], project, temporal_class: "permanent" } as StoreArgs;
}

/** One timed handleMemoryStore call with the polarity mode forced through the classifier seam. */
export async function timedStore(opts: {
  store: StoreFn; mode: "ollama" | "regex"; content: string; project: string;
  classify: (content: string, deps: PolarityDeps) => Promise<PolarityResult>;
  keepAlive: string | undefined; now?: () => number;
}): Promise<StoreTiming> {
  const now = opts.now ?? (() => performance.now());
  let polarity: PolarityResult | undefined;
  const classifier = async (c: string, d: PolarityDeps): Promise<PolarityResult> => {
    polarity = await opts.classify(c, { ...d, mode: opts.mode, keepAlive: opts.keepAlive });
    return polarity;
  };
  const t0 = now();
  let ok = false;
  try {
    const res = await opts.store(storeArgs(opts.content, opts.project), { classifyPolarity: classifier });
    ok = !res.isError;
  } catch {
    ok = false;
  }
  return { mode: opts.mode, ms: now() - t0, ok, polarity };
}

export interface E2EResult { ollama: Summary; regex: Summary; failures: number; reasons: Record<string, number>; addedP95: number | null }

export async function runStoreE2E(opts: {
  nPerMode: number; store: StoreFn; project: string;
  classify: (content: string, deps: PolarityDeps) => Promise<PolarityResult>;
  keepAlive: string | undefined; now?: () => number;
}): Promise<E2EResult> {
  const timings: StoreTiming[] = [];
  const modes = abbaModes(opts.nPerMode);
  for (let i = 0; i < modes.length; i++) {
    timings.push(await timedStore({ ...opts, mode: modes[i], content: SYNTHETIC_CONTENTS[i % SYNTHETIC_CONTENTS.length] }));
  }
  const ok = (m: "ollama" | "regex") => timings.filter((t) => t.mode === m && t.ok).map((t) => t.ms);
  const ollama = summarize(ok("ollama")), regex = summarize(ok("regex"));
  return {
    ollama, regex,
    failures: timings.filter((t) => !t.ok).length,
    reasons: countReasons(timings.filter((t) => t.mode === "ollama" && t.polarity).map((t) => t.polarity!)),
    addedP95: isNum(ollama.p95) && isNum(regex.p95) ? ollama.p95 - regex.p95 : null,
  };
}

// ── gate-shaped request (P23 shape, OD-32) ──────────────────────────────────
export const GATE_KEEP_ALIVE = "24h";
export function syntheticGatePrompt(chars: number): string {
  const unit = "Synthetic completion-gate probe text: the agent reports the task finished and lists evidence. ";
  let s = "";
  while (s.length < chars) s += unit;
  return `${s.slice(0, chars)}\nAnswer PASS or FAIL.`;
}

export function gateShapedBody(chars: number): Record<string, unknown> {
  return {
    model: POLARITY_MODEL, prompt: syntheticGatePrompt(chars), stream: false, think: false,
    keep_alive: GATE_KEEP_ALIVE,
    options: { num_ctx: POLARITY_NUM_CTX, temperature: 0, num_predict: 16 },
  };
}

export interface GateCall { ms: number; loadMs: number | null; ok: boolean }

export async function gateShapedCall(fetchImpl: typeof fetch, ollamaUrl: string, chars: number,
  timeoutMs = 120_000, now: () => number = () => performance.now()): Promise<GateCall> {
  const t0 = now();
  try {
    const res = await fetchImpl(`${ollamaUrl}/api/generate`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      signal: AbortSignal.timeout(timeoutMs), body: JSON.stringify(gateShapedBody(chars)),
    });
    const body = (await res.json().catch(() => ({}))) as { load_duration?: unknown };
    return { ms: now() - t0, loadMs: isNum(body.load_duration) ? body.load_duration / 1e6 : null, ok: res.ok };
  } catch {
    return { ms: now() - t0, loadMs: null, ok: false };
  }
}

export interface BurstResult {
  idle: Summary; idleCalls: GateCall[]; gates: GateCall[]; gate: Summary;
  polarity: Summary; polarityReasons: Record<string, number>; over30s: number; gateReloads: number;
}

export const BURST_TIMEOUT_MS = 10_000;   // the backfill's timeout (6.2)

export async function runBurst(opts: {
  n: number; gateChars: number; fetchImpl: typeof fetch; ollamaUrl: string; keepAlive: string | undefined;
  classify: (content: string, deps: PolarityDeps) => Promise<PolarityResult>;
  gate?: typeof gateShapedCall; now?: () => number;
}): Promise<BurstResult> {
  const gate = opts.gate ?? gateShapedCall;
  const idleCalls: GateCall[] = [];
  for (let i = 0; i < 5; i++) idleCalls.push(await gate(opts.fetchImpl, opts.ollamaUrl, opts.gateChars));
  const gates: GateCall[] = [];
  const results: PolarityResult[] = [];
  for (let i = 1; i <= opts.n; i++) {
    results.push(await opts.classify(SYNTHETIC_CONTENTS[i % SYNTHETIC_CONTENTS.length], {
      mode: "ollama", keepAlive: opts.keepAlive, ollamaUrl: opts.ollamaUrl, fetchImpl: opts.fetchImpl,
      timeoutMs: BURST_TIMEOUT_MS, bypassCap: true,
    }));
    if (i % 10 === 0) gates.push(await gate(opts.fetchImpl, opts.ollamaUrl, opts.gateChars));
  }
  const gateMs = gates.filter((g) => g.ok).map((g) => g.ms);
  return {
    idle: summarize(idleCalls.filter((g) => g.ok).map((g) => g.ms)), idleCalls, gates,
    gate: summarize(gateMs),
    polarity: summarize(results.map((r) => r.latency_ms)),
    polarityReasons: countReasons(results),
    over30s: gates.filter((g) => g.ms > B4_MAX_SINGLE_MS).length,
    gateReloads: gates.filter((g) => isNum(g.loadMs) && g.loadMs > RELOAD_LOAD_MS).length,
  };
}

export interface ContentionResult {
  duringGate: StoreTiming[]; gateCall: GateCall; afterTimeout: StoreTiming; forced: PolarityResult;
  breakerBefore: { opens: number; state: string }; breakerAfter: { opens: number; state: string }; breakerLines: string[];
}

export async function runContention(opts: {
  stores: number; store: StoreFn; project: string; gateChars: number; fetchImpl: typeof fetch; ollamaUrl: string;
  keepAlive: string | undefined; classify: (content: string, deps: PolarityDeps) => Promise<PolarityResult>;
  stats?: () => { breaker_opens: number; breaker_state: string };
  gate?: typeof gateShapedCall; now?: () => number;
}): Promise<ContentionResult> {
  const stats = opts.stats ?? getPolarityStats;
  const gate = opts.gate ?? gateShapedCall;
  const lines: string[] = [];
  const origError = console.error;
  console.error = (...a: unknown[]) => {
    const s = a.map(String).join(" ");
    if (s.startsWith("[polarity] breaker")) lines.push(s);
    origError(...a);
  };
  try {
    const b0 = stats();
    const inFlight = gate(opts.fetchImpl, opts.ollamaUrl, opts.gateChars);
    const duringGate: StoreTiming[] = [];
    for (let i = 0; i < opts.stores; i++) {
      duringGate.push(await timedStore({ ...opts, mode: "ollama", content: SYNTHETIC_CONTENTS[i % SYNTHETIC_CONTENTS.length] }));
    }
    const gateCall = await inFlight;
    // (ii) a hot-path polarity call that times out (50 ms), then one store straight after it.
    const forced = await opts.classify(SYNTHETIC_CONTENTS[0], {
      mode: "ollama", keepAlive: opts.keepAlive, ollamaUrl: opts.ollamaUrl, fetchImpl: opts.fetchImpl, timeoutMs: 50,
    });
    const afterTimeout = await timedStore({ ...opts, mode: "ollama", content: SYNTHETIC_CONTENTS[1] });
    const b1 = stats();
    return {
      duringGate, gateCall, afterTimeout, forced,
      breakerBefore: { opens: b0.breaker_opens, state: b0.breaker_state },
      breakerAfter: { opens: b1.breaker_opens, state: b1.breaker_state },
      breakerLines: lines,
    };
  } finally {
    console.error = origError;
  }
}

// ── CLI ─────────────────────────────────────────────────────────────────────
export interface ProbeOptions {
  recall: boolean; storeWarm: boolean; storeE2E: boolean; contention: boolean; burst: boolean;
  warmN: number; e2eN: number; burstN: number; contentionStores: number;
  queriesFile: string | null; project: string; limit: number; rerank: "env" | "on" | "off";
  allowRetrieve: boolean; gateChars: number; json: boolean; help: boolean;
}

const INT_FLAGS: Record<string, { key: keyof ProbeOptions; min: number; max: number }> = {
  "--warm-n": { key: "warmN", min: 1, max: 200 },
  "--e2e-n": { key: "e2eN", min: 1, max: 100 },
  "--burst-n": { key: "burstN", min: 10, max: 200 },
  "--contention-stores": { key: "contentionStores", min: 1, max: 20 },
  "--limit": { key: "limit", min: 1, max: 50 },
  "--gate-prompt-chars": { key: "gateChars", min: 100, max: 100_000 },
};

export function parseArgs(argv: string[]): ProbeOptions {
  const o: ProbeOptions = {
    recall: false, storeWarm: false, storeE2E: false, contention: false, burst: false,
    warmN: 50, e2eN: 20, burstN: 100, contentionStores: 5,
    queriesFile: null, project: "claude-memory-mcp", limit: 5, rerank: "env",
    allowRetrieve: false, gateChars: 8000, json: false, help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = (): string => {
      const v = argv[++i];
      if (v === undefined || v.startsWith("--")) throw new Error(`${a} needs a value`);
      return v;
    };
    switch (a) {
      case "--recall": o.recall = true; break;
      case "--store-warm": o.storeWarm = true; break;
      case "--store-e2e": o.storeE2E = true; break;
      case "--contention": o.contention = true; break;
      case "--burst": o.burst = true; break;
      case "--allow-retrieve": o.allowRetrieve = true; break;
      case "--json": o.json = true; break;
      case "--help": case "-h": o.help = true; break;
      case "--queries": o.queriesFile = val(); break;
      case "--project": {
        const v = val();
        if (!/^[A-Za-z0-9._-]{1,100}$/.test(v)) throw new Error("--project must match [A-Za-z0-9._-]{1,100}");
        o.project = v;
        break;
      }
      case "--rerank": {
        const v = val();
        if (v !== "env" && v !== "on" && v !== "off") throw new Error("--rerank must be env, on or off");
        o.rerank = v;
        break;
      }
      default: {
        const spec = INT_FLAGS[a];
        if (!spec) throw new Error(`unknown flag ${a}`);
        const raw = val();
        const n = Number(raw);
        if (!Number.isInteger(n) || n < spec.min || n > spec.max) throw new Error(`${a} must be an integer in [${spec.min}, ${spec.max}]`);
        (o as unknown as Record<string, number>)[spec.key] = n;
      }
    }
  }
  if (!o.help && !(o.recall || o.storeWarm || o.storeE2E || o.contention || o.burst)) {
    throw new Error("choose at least one of --recall --store-warm --store-e2e --contention --burst");
  }
  return o;
}

/** A JSON array of strings, or one query per non-empty line. Exactly 30 are required (D1). */
export function loadQueries(text: string): string[] {
  const t = text.trim();
  let qs: unknown;
  if (t.startsWith("[")) qs = JSON.parse(t);
  else qs = t.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.length > 0 && !l.startsWith("#"));
  if (!Array.isArray(qs) || !qs.every((q) => typeof q === "string" && q.length > 0 && q.length <= 500)) {
    throw new Error("queries must be non-empty strings of at most 500 chars");
  }
  if (qs.length !== 30) throw new Error(`D1 uses a fixed list of 30 queries; got ${qs.length}`);
  return qs as string[];
}

const TIER_COLLECTION: Record<string, string> = {   // mirrors src/index.ts COLLECTIONS (not exported)
  hot: "memories_hot", warm: "memories_warm", long_term: "claude_memories", short_term: "short_term_memory",
};

async function qdrantRead(network: typeof fetch, base: string, method: string, path: string, body?: unknown): Promise<any> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (process.env.QDRANT_API_KEY) headers["api-key"] = process.env.QDRANT_API_KEY;
  const res = await network(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(5000) });
  if (!res.ok) throw new Error(`qdrant ${res.status}`);
  return res.json();
}

/** Out-of-band, read-only: did any observed memory's access fields change, and did HOT grow? */
async function postCheck(network: typeof fetch, base: string, seen: Map<string, MemorySeen>):
  Promise<{ checked: number; changed: number; skippedCold: number; error?: string }> {
  const byTier = new Map<string, MemorySeen[]>();
  let skippedCold = 0;
  for (const m of seen.values()) {
    if (!TIER_COLLECTION[m.tier]) { skippedCold++; continue; }
    if (!byTier.has(m.tier)) byTier.set(m.tier, []);
    byTier.get(m.tier)!.push(m);
  }
  let checked = 0, changed = 0;
  try {
    for (const [tier, mems] of byTier) {
      const r = await qdrantRead(network, base, "POST", `/collections/${TIER_COLLECTION[tier]}/points`,
        { ids: mems.map((m) => m.id), with_payload: true, with_vector: false });
      const now = new Map<string, Record<string, unknown>>((r?.result ?? []).map((p: any) => [String(p.id), p.payload ?? {}]));
      for (const m of mems) {
        const p = now.get(m.id);
        if (!p) continue;
        checked++;
        if ((p.access_count ?? null) !== m.access_count || (p.last_accessed_at ?? null) !== m.last_accessed_at) changed++;
      }
    }
  } catch (e) {
    return { checked, changed, skippedCold, error: (e as Error).message };
  }
  return { checked, changed, skippedCold };
}

async function hotCount(network: typeof fetch, base: string): Promise<number | null> {
  try {
    const r = await qdrantRead(network, base, "GET", `/collections/${TIER_COLLECTION.hot}`);
    return r?.result?.points_count ?? null;
  } catch { return null; }
}

async function ollamaPs(network: typeof fetch, base: string): Promise<string> {
  try {
    const res = await network(`${base}/api/ps`, { signal: AbortSignal.timeout(3000) });
    const b = (await res.json()) as { models?: Array<Record<string, unknown>> };
    return (b.models ?? []).map((m) => `${m.name} ctx=${m.context_length ?? "?"} until=${m.expires_at ?? "?"}`).join("; ") || "(none loaded)";
  } catch (e) { return `unavailable (${(e as Error).message})`; }
}

const USAGE = "usage: npx tsx scripts/polarity-latency-probe.ts (--recall | --store-warm | --store-e2e | --contention | --burst)... [flags]; see the file header";

export async function main(argv: string[]): Promise<number> {
  let o: ProbeOptions;
  try { o = parseArgs(argv); } catch (e) { console.error(`[probe] ${(e as Error).message}\n${USAGE}`); return 2; }
  if (o.help) { console.log(USAGE); return 0; }
  let queries: readonly string[] = DEFAULT_D1_QUERIES;
  if (o.queriesFile) {
    try { queries = loadQueries(readFileSync(o.queriesFile, "utf8")); }
    catch (e) { console.error(`[probe] --queries: ${(e as Error).message}`); return 2; }
  }

  // Environment BEFORE src/index.ts loads (RERANK_ENABLED and the mirror flags are read at load).
  if (!process.env.CLAUDE_MEMORY_POLARITY_KEEP_ALIVE) process.env.CLAUDE_MEMORY_POLARITY_KEEP_ALIVE = "24h";   // finding 18
  const keepAlive = parseKeepAlive(process.env.CLAUDE_MEMORY_POLARITY_KEEP_ALIVE) ?? GATE_KEEP_ALIVE;
  if (o.rerank === "on") delete process.env.RERANK_ENABLED;
  if (o.rerank === "off") process.env.RERANK_ENABLED = "false";
  for (const k of ["STAGE_8_DUAL_WRITE", "STAGE_11_DUAL_WRITE", "STAGE_13_DUAL_WRITE"]) delete process.env[k];

  const bases = guardBasesFromEnv();
  const network = globalThis.fetch;
  const out: Record<string, unknown> = { at: new Date().toISOString(), keep_alive: keepAlive,
    polarity_mode_env: process.env.CLAUDE_MEMORY_POLARITY_MODE ?? "(unset: ollama)", model: POLARITY_MODEL, num_ctx: POLARITY_NUM_CTX };
  const say = (s: string) => console.log(`[probe] ${s}`);
  say(`model ${POLARITY_MODEL} num_ctx ${POLARITY_NUM_CTX} keep_alive ${keepAlive} (never 0); polarity mode env ${out.polarity_mode_env}`);

  const hotBefore = o.recall ? await hotCount(network, bases.qdrant) : null;
  const guard = createFetchGuard({ network, bases, policy: "store", allowRetrieve: o.allowRetrieve });
  globalThis.fetch = guard.fetch;
  const pg: PgGuardStats = { reads: 0, refused: 0 };
  let coldPool: Pool | null = null;
  const budgets: BudgetInputs = {};
  try {
    const index: IndexModule = await import("../src/index.js");
    const cold = await import("../src/postgres-cold.js");
    const trace = await import("../src/recall-trace.js");
    const mirror = await import("../src/postgres-mirror.js");
    trace.setPoolForTests(denyPool(pg));
    mirror.setPoolForTests(denyPool(pg));
    const cfg = readOnlyPgConfig();
    if (cfg) { coldPool = new Pool(cfg); cold.setPoolForTests(readOnlyPool(coldPool, pg)); }
    say(`COLD tier: ${cfg ? "read-only pool (default_transaction_read_only=on)" : "CLAUDE_MEMORY_PG_* not set, unconfigured"}`);
    const store: StoreFn = (a, d) => index.handleMemoryStore(a, d) as Promise<ToolResult>;

    if (o.storeWarm || o.burst || o.contention) say(`ollama ps before: ${await ollamaPs(network, bases.ollama)}`);
    if (o.storeWarm) {
      const w = await runStoreWarm({ n: o.warmN, classify: classifyPolarity, keepAlive, ollamaUrl: bases.ollama, fetchImpl: guard.fetch });
      say(`store-warm n=${w.latency.n}: latency_ms p50 ${fmt(w.latency.p50)} p95 ${fmt(w.latency.p95)} max ${fmt(w.latency.max)}; ollama ${w.ollama}, fallbacks ${JSON.stringify(w.reasons)}; reloads ${w.reloads} (max load ${fmt(w.loadMax)}; completed calls only, a timed-out call returns no load_duration)`);
      budgets.b2 = { share: w.share.share, n: w.share.n };
      out.store_warm = w;
    }
    if (o.storeE2E) {
      say("store-e2e: Qdrant upserts are answered by the guard; the sensitivity classifier (index.ts ollamaGenerate) sends no num_ctx, as in production");
      const e = await runStoreE2E({ nPerMode: o.e2eN, store, project: o.project, classify: classifyPolarity, keepAlive });
      say(`store-e2e n=${o.e2eN}/mode: ollama p50 ${fmt(e.ollama.p50)} p95 ${fmt(e.ollama.p95)}; regex p50 ${fmt(e.regex.p50)} p95 ${fmt(e.regex.p95)}; added p95 ${fmt(e.addedP95)}; failures ${e.failures}; ollama-mode fallbacks ${JSON.stringify(e.reasons)}`);
      budgets.b1 = { p95Ollama: e.ollama.p95, p95Regex: e.regex.p95 };
      out.store_e2e = e;
    }
    if (o.contention) {
      const c = await runContention({ stores: o.contentionStores, store, project: o.project, gateChars: o.gateChars,
        fetchImpl: guard.fetch, ollamaUrl: bases.ollama, keepAlive, classify: classifyPolarity });
      say(`contention (i): gate ${fmt(c.gateCall.ms)} (load ${fmt(c.gateCall.loadMs)}); stores ${c.duringGate.map((t) => `${fmt(t.ms)}/${t.polarity?.fallback_reason ?? t.polarity?.polarity_source ?? "?"}`).join(", ")}`);
      say(`contention (ii): forced ${c.forced.fallback_reason ?? c.forced.polarity_source}; next store ${fmt(c.afterTimeout.ms)}/${c.afterTimeout.polarity?.fallback_reason ?? c.afterTimeout.polarity?.polarity_source ?? "?"}; breaker ${c.breakerBefore.state}(${c.breakerBefore.opens}) -> ${c.breakerAfter.state}(${c.breakerAfter.opens}); lines ${c.breakerLines.length}`);
      out.contention = c;
    }
    if (o.burst) {
      const b = await runBurst({ n: o.burstN, gateChars: o.gateChars, fetchImpl: guard.fetch, ollamaUrl: bases.ollama, keepAlive, classify: classifyPolarity });
      say(`burst: idle gate p95 ${fmt(b.idle.p95)}; gate under burst p95 ${fmt(b.gate.p95)} max ${fmt(b.gate.max)} reloads ${b.gateReloads} over30s ${b.over30s}; polarity p50 ${fmt(b.polarity.p50)} p95 ${fmt(b.polarity.p95)} fallbacks ${JSON.stringify(b.polarityReasons)}`);
      budgets.b4 = { idleP95: b.idle.p95, burstP95: b.gate.p95, burstMax: b.gate.max };
      out.burst = b;
    }
    if (o.storeWarm || o.burst || o.contention) say(`ollama ps after: ${await ollamaPs(network, bases.ollama)}`);

    if (o.recall) {
      guard.setPolicy("recall");
      // The same expression src/index.ts evaluates at load (RERANK_ENABLED).
      const rerankOn = process.env.RERANK_ENABLED !== "false";
      if (rerankOn) await index.probeRerankHealth();
      say(`D1: ${queries.length} queries x 3 reps x A/B/C, limit ${o.limit}, project ${o.project}, rerank ${rerankOn ? `on (gate ${index.rerankGate})` : "off"}, guard ${o.allowRetrieve ? "spec + retrieve reads" : "spec allowlist"}`);
      const d = await runD1({ recall: (a, dd) => index.handleMemoryRecall(a, dd) as Promise<ToolResult>, queries, limit: o.limit, project: o.project });
      say(`D1 latency: A p50 ${fmt(d.latency.A.p50)} p95 ${fmt(d.latency.A.p95)} | B p50 ${fmt(d.latency.B.p50)} p95 ${fmt(d.latency.B.p95)} | C p50 ${fmt(d.latency.C.p50)} p95 ${fmt(d.latency.C.p95)}; errors ${JSON.stringify(d.errors)}`);
      const pct = (v: number | null) => (v === null ? "n/a" : `${(v * 100).toFixed(1)}%`);
      say(`D1 top-5 set changed: A/C ${pct(d.diff.AC)} (all polarity) | A/B ${pct(d.diff.AB)} (boost) | B/C ${pct(d.diff.BC)} (over-fetch); within-variant instability ${JSON.stringify(d.instability)}; payload drift ${d.payloadDrift}`);
      say(`D1 would-be writes (recorders): ${JSON.stringify(d.recorderCounts)}`);
      budgets.b3 = { p95A: d.latency.A.p95, p95C: d.latency.C.p95 };
      out.d1 = { ...d, seen: d.seen.size, observations: d.observations.length };
      globalThis.fetch = network;
      const pc = await postCheck(network, bases.qdrant, d.seen);
      const hotAfter = await hotCount(network, bases.qdrant);
      say(`D1 post-check (read-only): ${pc.checked} memories re-read, ${pc.changed} changed access fields, ${pc.skippedCold} cold not re-read${pc.error ? `, error ${pc.error}` : ""}; memories_hot points ${hotBefore ?? "?"} -> ${hotAfter ?? "?"}`);
      out.d1_postcheck = { ...pc, hotBefore, hotAfter };
      if (pc.changed > 0 || (hotBefore !== null && hotAfter !== null && hotAfter !== hotBefore)) {
        say("D1 post-check SUSPECT: a field or count moved; another writer (the live server) or an escape. Re-run in a quiet window before using these numbers.");
      }
    }
  } finally {
    globalThis.fetch = network;
    if (coldPool) await coldPool.end().catch(() => {});
  }

  say(`guard: passed ${JSON.stringify(guard.stats.passed)} stubbed ${JSON.stringify(guard.stats.stubbed)} blocked ${JSON.stringify(guard.stats.blocked)} escapes ${guard.stats.escapes}`);
  say(`postgres: read statements ${pg.reads}, refused ${pg.refused}`);
  out.guard = guard.stats;
  out.postgres = pg;
  const rows = evaluateBudgets(budgets);
  for (const r of rows) say(`${r.id} ${r.status}: ${r.detail}`);
  out.budgets = rows;
  if (guard.stats.escapes > 0) {
    say(`RUN VOID: ${guard.stats.escapes} guard escape(s): ${guard.stats.escapeKinds.join(", ")}`);
  } else {
    say("no production writes: 0 guard escapes; every recall write went to a recorder and every store upsert to the guard");
  }
  if (o.json) console.log(`PROBE_RESULT_JSON ${JSON.stringify(out)}`);
  if (guard.stats.escapes > 0) return 3;
  return rows.some((r) => r.status === "FAIL") ? 1 : 0;
}

const isDirectRun = (() => {
  try { return process.argv[1] ? import.meta.url === new URL(`file://${process.argv[1]}`).href : false; } catch { return false; }
})();
if (isDirectRun) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (e) => {
    console.error(`[probe] fatal: ${(e as Error).message}`);
    process.exit(2);
  });
}
