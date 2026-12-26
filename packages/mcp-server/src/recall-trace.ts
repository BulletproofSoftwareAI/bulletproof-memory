// src/recall-trace.ts — Feature 2. Fail-open recall-trace persistence in COLD Postgres.
//
// HARD RULE: no function here may throw or reject in a way that reaches the recall
// handler. This copies the exact resilience contract of src/postgres-cold.ts:
//   - single env source (process.env), same CLAUDE_MEMORY_PG_* keys
//   - SET LOCAL statement_timeout on every txn
//   - stderr-only logging, no connection-string logs
//   - writeRecallTrace NEVER throws (swallows all errors, returns void)
//
// Pool-sharing decision (spec §2.3): this module keeps its OWN Pool + its OWN
// setPoolForTests, rather than importing postgres-cold.ts's private pool. Reason:
// the CISO Condition C connect-fail test must poison THIS module's pool
// independently (point it at an unreachable host so pool.connect() itself rejects)
// without disturbing the cold-search pool. Duplication is intentional and small.

import { Pool, type PoolConfig } from "pg";
import { fingerprint } from "./audit-text.js";
import { IS_DIGEST } from "./erasure.js";
import { configValue } from "./secret-env.js";
import { guardPgPool, pgClient, safeBackendError } from "./backend-error.js";

// process.env, or the <NAME>_FILE the operator named (src/secret-env.ts).
function readEnv(name: string): string {
  const v = configValue(name);
  if (!v || v.length === 0) {
    throw new Error(`recall-trace: required env var ${name} is not set`);
  }
  return v;
}

let pool: Pool | null = null;

function buildPoolConfig(): PoolConfig {
  const user = readEnv("CLAUDE_MEMORY_PG_USER");
  const database = readEnv("CLAUDE_MEMORY_PG_DB");
  const password = readEnv("CLAUDE_MEMORY_PG_PASSWORD");
  const host = process.env.CLAUDE_MEMORY_PG_HOST || "127.0.0.1";
  const portStr = process.env.CLAUDE_MEMORY_PG_PORT || "5432";
  const port = Number.parseInt(portStr, 10);
  if (!Number.isFinite(port) || port <= 0 || port > 65535) {
    throw new Error(`recall-trace: invalid CLAUDE_MEMORY_PG_PORT ${portStr}`);
  }
  return {
    user, database, password, host, port,
    max: 3,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 2_000,
    // Connection-level backstop. pg sends this in the startup packet, so EVERY
    // statement on EVERY client from this pool is bounded from the first byte —
    // including the BEGIN/SET LOCAL that open a transaction, which a SET LOCAL
    // issued inside that transaction can never protect. Without it a wedged
    // Postgres could pin a pooled client on the recall hot path indefinitely.
    // Set to the loosest per-operation budget in this module (feedback, 500ms);
    // tighter per-transaction budgets are narrowed with SET LOCAL after BEGIN.
    statement_timeout: 500,
    // That limit is the server's own. A server that hangs does not keep it, and callers wait for these statements.
    query_timeout: 1_000,
    application_name: "claude-memory-mcp.recall-trace",
  };
}

function getPool(): Pool {
  if (pool === null) {
    pool = guardPgPool(new Pool(buildPoolConfig()));
    pool.on("error", (err) => {
      process.stderr.write(`[recall-trace][pool-error] ${safeBackendError(err)}\n`);
    });
  }
  return pool;
}

/** Test-only: swap in a poisoned pool for failure-mode testing (CISO Condition C). */
export function setPoolForTests(p: Pool | null): void {
  pool = p === null ? null : guardPgPool(p);
}

/** Test-only: expose the resolved pool config so tests can assert the connection-level timeout. */
export function __buildPoolConfigForTests(): PoolConfig {
  return buildPoolConfig();
}

/** Test-only: end the current pool and clear it. */
export async function __closePoolForTests(): Promise<void> {
  if (pool !== null) {
    try { await pool.end(); } catch { /* tests may have poisoned */ }
    pool = null;
  }
}

export interface TraceResultInput {
  memory_id: string;
  rank: number;              // 1-based
  score: number | null;
  tier: string | null;
}

export interface WriteTraceInput {
  trace_id: string;          // caller-generated uuid (response can include it BEFORE the write completes)
  /** What was asked. The row gets its fingerprint (audit-text.ts), never the words. */
  query: string;
  project: string | null;
  strategy: string | null;
  session_id?: string | null;
  agent_id?: string | null;
  results: TraceResultInput[];
}

/**
 * Persist a recall trace + its result rows. Fire-and-forget from the caller's view.
 * Returns void. NEVER throws. On any failure, logs to stderr and returns.
 * Uses a single transaction; a failed BEGIN/INSERT is rolled back and swallowed.
 * Result rows are capped at 50 to bound the payload.
 */
export async function writeRecallTrace(input: WriteTraceInput): Promise<void> {
  try {
    const p = getPool();
    const client = await pgClient(p);
    try {
      // BEGIN FIRST, THEN SET LOCAL. `SET LOCAL` outside a transaction block is a
      // no-op: Postgres emits `WARNING: SET LOCAL can only be used in transaction
      // blocks` (a warning, not an error, so pg resolves the query and the bug is
      // silent) and the timeout stays unlimited. The connection-level
      // statement_timeout in buildPoolConfig covers the BEGIN itself.
      await client.query("BEGIN");
      try {
        await client.query("SET LOCAL statement_timeout = '400ms'");
        await client.query(
          `INSERT INTO audit.recall_trace
             (trace_id, query, project, strategy, result_count, session_id, agent_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7)
           ON CONFLICT (trace_id) DO NOTHING`,
          [input.trace_id, fingerprint(input.query), input.project, input.strategy,
           input.results.length, input.session_id ?? null, input.agent_id ?? null]
        );
        for (const r of input.results.slice(0, 50)) {
          await client.query(
            `INSERT INTO audit.recall_trace_result
               (trace_id, memory_id, rank, score, tier)
             VALUES ($1,$2,$3,$4,$5)
             ON CONFLICT (trace_id, memory_id) DO NOTHING`,
            [input.trace_id, r.memory_id, r.rank, r.score, r.tier]
          );
        }
        await client.query("COMMIT");
      } catch (e) {
        try { await client.query("ROLLBACK"); } catch { /* ignore */ }
        throw e; // caught by the outer catch -> swallowed
      }
    } finally {
      client.release();
    }
  } catch (err) {
    process.stderr.write(`[recall-trace][write][${input.trace_id}] ${safeBackendError(err)}\n`);
    // FAIL-OPEN: never rethrow.
  }
}

export interface FeedbackInput {
  trace_id: string;
  used_memory_ids: string[];                          // which returned memories were actually used
  ignored?: { memory_id: string; reason: string }[];  // why others were skipped
}

export interface FeedbackResult { updated: number; ok: boolean; error?: string; }

/**
 * Record which memories from a prior trace were used/ignored.
 * Returns a small status object (this one CAN report failure to the tool caller,
 * because it is an explicit user-invoked tool, not the hot recall path).
 * Still never throws — returns { ok:false, error } on failure.
 */
export async function recordTraceFeedback(input: FeedbackInput): Promise<FeedbackResult> {
  try {
    const p = getPool();
    const client = await pgClient(p);
    try {
      // The UPDATE loop runs inside ONE transaction. Two reasons:
      //   1. `SET LOCAL` only takes effect inside a transaction block — issued
      //      outside one it is a warning-only no-op and the statement timeout
      //      stays unlimited (the bug this replaces).
      //   2. Without BEGIN each UPDATE was its own implicit transaction, so a
      //      partial failure left half the feedback applied.
      await client.query("BEGIN");
      try {
        await client.query("SET LOCAL statement_timeout = '500ms'");
        let updated = 0;
        const now = new Date().toISOString();
        for (const mid of input.used_memory_ids) {
          const r = await client.query(
            `UPDATE audit.recall_trace_result
               SET was_used = true, feedback_at = $3
             WHERE trace_id = $1 AND memory_id = $2`,
            [input.trace_id, mid, now]
          );
          updated += r.rowCount ?? 0;
        }
        for (const ig of input.ignored ?? []) {
          const r = await client.query(
            `UPDATE audit.recall_trace_result
               SET was_used = false, ignore_reason = $3, feedback_at = $4
             WHERE trace_id = $1 AND memory_id = $2`,
            [input.trace_id, ig.memory_id, ig.reason, now]
          );
          updated += r.rowCount ?? 0;
        }
        await client.query("COMMIT");
        return { updated, ok: true };
      } catch (e) {
        try { await client.query("ROLLBACK"); } catch { /* ignore */ }
        throw e; // caught by the outer catch -> reported as { ok:false }
      }
    } finally {
      client.release();
    }
  } catch (err) {
    process.stderr.write(`[recall-trace][feedback][${input.trace_id}] ${safeBackendError(err)}\n`);
    return { updated: 0, ok: false, error: safeBackendError(err) };
  }
}

export interface TraceStripResult {
  /** False when the sink is not configured (CLAUDE_MEMORY_PG_USER / _DB / _PASSWORD unset): nothing was ever written. */
  configured: boolean;
  stripped: number;
  /** Set when the sink is configured but could not be read whole or written: the erasure is not complete. */
  error?: string;
}

const TRACE_PAGE = 500;

/**
 * Erasure (memory_forget, cascading_delete): every audit.recall_trace row is
 * read, page by page, and a `query` that `matches` (it quotes an erased id or
 * holds an erased text, erasure.ts erasedTextMatcher) is replaced by
 * `digest(query)`. The row, its time and its result rows (ids only) stay.
 * Unlike the recall write, this reports failure: an unreachable sink, a
 * query error or a timeout is returned in `error`. A missing table (the
 * sink's schema never applied) holds nothing and is not an error.
 */
export async function stripRecallTraceQueries(
  matches: (text: string) => boolean,
  digest: (text: string) => string,
): Promise<TraceStripResult> {
  if (!traceStoreConfigured()) return { configured: false, stripped: 0 };
  let stripped = 0;
  try {
    const client = await pgClient(getPool());
    try {
      let after: string | null = null;
      for (;;) {
        const page: { rows: Array<{ trace_id: string; query: string }> } = await client.query(
          `SELECT trace_id::text AS trace_id, query FROM audit.recall_trace
            WHERE ($1::uuid IS NULL OR trace_id > $1::uuid)
            ORDER BY trace_id LIMIT ${TRACE_PAGE}`,
          [after],
        );
        for (const row of page.rows) {
          if (typeof row.query === "string" && matches(row.query)) {
            await client.query("UPDATE audit.recall_trace SET query = $2 WHERE trace_id = $1::uuid", [row.trace_id, digest(row.query)]);
            stripped++;
          }
        }
        if (page.rows.length < TRACE_PAGE) break;
        after = page.rows[page.rows.length - 1].trace_id;
      }
    } finally {
      client.release();
    }
    return { configured: true, stripped };
  } catch (err) {
    if ((err as { code?: string }).code === "42P01") return { configured: true, stripped }; // no audit.recall_trace table
    return { configured: true, stripped, error: `audit.recall_trace: ${safeBackendError(err)}` };
  }
}

export interface ReadableTrace { trace_id: string; query: string }
const traceStoreConfigured = (): boolean => pool !== null || ["CLAUDE_MEMORY_PG_USER", "CLAUDE_MEMORY_PG_DB", "CLAUDE_MEMORY_PG_PASSWORD"].every((k) => !!configValue(k));

/** The recall records whose query is not a keyed fingerprint: readable, or a plain digest from an earlier delete (audit-clean.ts); null when Postgres is not configured. */
export function readableTraces(): AsyncIterable<ReadableTrace> | null {
  if (!traceStoreConfigured()) return null;
  return (async function* () {
    let after: string | null = null;
    for (;;) {
      let rows: ReadableTrace[];
      const client = await pgClient(getPool());
      try {
        rows = (await client.query(
          `SELECT trace_id::text AS trace_id, query FROM audit.recall_trace
            WHERE ($1::uuid IS NULL OR trace_id > $1::uuid)
            ORDER BY trace_id LIMIT ${TRACE_PAGE}`,
          [after],
        )).rows;
      } catch (err) {
        if ((err as { code?: string }).code === "42P01") return; // no audit.recall_trace table
        throw new Error(`audit.recall_trace: ${safeBackendError(err)}`);
      } finally {
        client.release();
      }
      for (const row of rows) if (typeof row.query === "string" && row.query !== "" && !(row.query.startsWith("hmac-") && IS_DIGEST.test(row.query))) yield row;
      if (rows.length < TRACE_PAGE) return;
      after = rows[rows.length - 1].trace_id;
    }
  })();
}
/** Replaces the query of one record while it is as it was read. */
export async function replaceTraceQuery(trace: ReadableTrace, query: string): Promise<boolean> {
  const client = await pgClient(getPool());
  try {
    return ((await client.query("UPDATE audit.recall_trace SET query = $3 WHERE trace_id = $1::uuid AND query = $2", [trace.trace_id, trace.query, query])).rowCount ?? 0) > 0;
  } finally {
    client.release();
  }
}

/** How long after a delete was finished a row may still have been written by a recall that had begun before. */
const TRACE_LATE = "10 minutes";
/**
 * The rows of recalls that returned a memory while it was being deleted, and that ended before they had looked: their
 * `query` is replaced as stripRecallTraceQueries does. `times`: when each delete ran (deletion-note.ts deleteTimes).
 */
export async function settleRecallTraces(times: ReadonlyArray<{ ids: string[]; from: string; to?: string }>, digest: (text: string) => string): Promise<void> {
  const rows = times.flatMap((t) => t.ids.map((id) => [id, t.from, t.to ?? null] as const));
  const configured = pool !== null || ["CLAUDE_MEMORY_PG_USER", "CLAUDE_MEMORY_PG_DB", "CLAUDE_MEMORY_PG_PASSWORD"].every((k) => !!configValue(k));
  if (!configured || rows.length === 0) return;
  try {
    const found: { rows: Array<{ trace_id: string; query: string }> } = await getPool().query(
      `SELECT DISTINCT t.trace_id::text AS trace_id, t.query FROM audit.recall_trace t
         JOIN audit.recall_trace_result r ON r.trace_id = t.trace_id
         JOIN unnest($1::text[], $2::timestamptz[], $3::timestamptz[]) AS d(id, began, ended) ON r.memory_id = d.id
        WHERE t.query NOT LIKE 'sha256:%' AND t.query NOT LIKE 'hmac-sha256:%' AND t.created_at >= d.began - interval '1 minute'
          AND (d.ended IS NULL OR t.created_at <= d.ended + interval '${TRACE_LATE}')`,
      [rows.map((r) => r[0]), rows.map((r) => r[1]), rows.map((r) => r[2])],
    );
    for (const row of found.rows) await getPool().query("UPDATE audit.recall_trace SET query = $2 WHERE trace_id = $1::uuid", [row.trace_id, digest(row.query)]);
  } catch (err) {
    if ((err as { code?: string }).code !== "42P01") throw new Error(safeBackendError(err));
  }
}
