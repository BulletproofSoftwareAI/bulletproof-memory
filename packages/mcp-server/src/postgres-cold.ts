// Stage #11 postgres-cold — search and mirror helpers for memory.memories_cold.
//
// Hard rules:
//   - C-S11-A: every value $N parameterized
//   - C-S11-B: no connection-string logs
//   - C-S11-C: single env source (process.env)
//   - C-S11-F: searchColdPostgres failures non-fatal — returns [], never throws
//   - C-S11-G: project scope MUST be applied when include_all_projects=false
//   - C-S11-H: promotion path fire-and-forget

import { Pool, type PoolConfig } from "pg";
import { classifyFailure, rawErrorMessage, type DegradationDetail } from "./degradation-detail.js";
import { configValue } from "./secret-env.js";
import { guardPgPool, pgClient, safeBackendError } from "./backend-error.js";
import { seesPayload, visibilitySql, withinSql } from "./visibility.js";

// process.env, or the <NAME>_FILE the operator named (src/secret-env.ts).
function readEnv(name: string): string {
  const v = configValue(name);
  if (!v || v.length === 0) {
    throw new Error(`postgres-cold: required env var ${name} is not set`);
  }
  return v;
}

let pool: Pool | null = null;

/**
 * The longest wait for one answer from the cold tier. A Postgres that hangs takes a statement and never answers, and
 * the limit that a statement sets on the server does not end it then. Longer than those limits (5 s), so that a
 * Postgres that is only slow ends a statement itself.
 */
export const COLD_QUERY_TIMEOUT_MS = 6_000;

export function coldPoolConfig(): PoolConfig {
  const user = readEnv("CLAUDE_MEMORY_PG_USER");
  const database = readEnv("CLAUDE_MEMORY_PG_DB");
  const password = readEnv("CLAUDE_MEMORY_PG_PASSWORD");
  const host = process.env.CLAUDE_MEMORY_PG_HOST || "127.0.0.1";
  const portStr = process.env.CLAUDE_MEMORY_PG_PORT || "5432";
  const port = Number.parseInt(portStr, 10);
  if (!Number.isFinite(port) || port <= 0 || port > 65535) {
    throw new Error(`postgres-cold: invalid CLAUDE_MEMORY_PG_PORT ${portStr}`);
  }
  return {
    user, database, password, host, port,
    max: 3,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 2_000,
    query_timeout: COLD_QUERY_TIMEOUT_MS,
    application_name: "claude-memory-mcp.stage11-cold",
  };
}

function getPool(): Pool {
  if (pool === null) {
    pool = guardPgPool(new Pool(coldPoolConfig()));
    pool.on("error", (err) => {
      process.stderr.write(`[postgres-cold][pool-error] ${safeBackendError(err)}\n`);
    });
  }
  return pool;
}

/** Whether this server has a cold tier in Postgres at all: without one, a read of it would only log an error. */
export function coldTierConfigured(): boolean {
  if (pool !== null) return true;
  try { coldPoolConfig(); return true; } catch { return false; }
}

/** Test-only: swap in a poisoned pool for failure-mode testing. */
export function setPoolForTests(p: Pool | null): void {
  pool = p === null ? null : guardPgPool(p);
}

/** Test-only: the resolved pool config (where the credentials came from). */
export function __buildPoolConfigForTests(): PoolConfig {
  return coldPoolConfig();
}

/** Test-only: end the current pool and clear it. */
export async function __closePoolForTests(): Promise<void> {
  if (pool !== null) {
    try { await pool.end(); } catch { /* tests may have poisoned */ }
    pool = null;
  }
}

// ---------- searchColdPostgres ----------

export interface SearchColdResult {
  id: string;
  score: number;
  payload: Record<string, unknown>;
}

export interface SearchColdOptions {
  limit?: number;
  project?: string;
  includeAllProjects?: boolean;
  createdAfter?: string | null;       // ISO datetime
  lastAccessedAfter?: string | null;  // ISO datetime
}

/**
 * Outcome-reporting result of a COLD-tier search.
 *
 * `[]` is ambiguous: it means BOTH "the tier answered, nothing matched" and
 * "the tier never answered". Callers that publish an audit trail (which tiers
 * were searched) must be able to tell those apart, so the outcome is reported
 * explicitly here while searchColdPostgres keeps its `[]`-on-failure contract.
 *
 *   unconfigured  — the pool could not be built because a required env var is
 *                   absent: this host has no COLD tier. A topology fact, not a fault.
 *   unavailable   — the pool exists but connect/query failed: a configured tier
 *                   that cannot be reached. A fault.
 *   not_attempted — no COLD query was issued at all (a blank query matches nothing by
 *                   construction). Neither an answer nor a fault: a caller that
 *                   publishes an audit trail must NOT claim this tier ran.
 *   ok            — the query genuinely ran. `rows` may legitimately be empty.
 *
 * C-S11-B: `reason` leaves this process (it reaches remote MCP callers verbatim), so it
 * is a closed-set classifier from ./degradation-detail.js, never driver text. The raw
 * message goes to stderr for the operator.
 */
export type ColdSearchOutcome =
  | { status: "ok"; rows: SearchColdResult[] }
  | { status: "unconfigured"; reason: DegradationDetail }
  | { status: "unavailable"; reason: DegradationDetail }
  | { status: "not_attempted" };

/**
 * Stage #11: full-text + trigram search over memory.memories_cold.
 *
 * Returns shape compatible with searchPoints (id, score, payload).
 * Score is ts_rank normalized to [0, 1] via `LEAST(rank * 10, 1.0)`.
 * Falls back to trigram similarity when ts_rank is zero.
 *
 * C-S11-F: returns [] on any error — never throws.
 * C-S11-G: project scope applied when includeAllProjects=false.
 *
 * Thin delegate over searchColdPostgresOutcome so there is exactly one query
 * implementation; callers that need to distinguish "empty" from "never ran"
 * call the outcome function directly.
 *
 * The try/catch makes C-S11-F structural rather than transitive: this function's
 * contract must hold even if the delegate is one day changed to throw.
 */
export async function searchColdPostgres(
  query: string,
  options: SearchColdOptions = {}
): Promise<SearchColdResult[]> {
  try {
    const outcome = await searchColdPostgresOutcome(query, options);
    return outcome.status === "ok" ? outcome.rows : [];
  } catch {
    return [];   // C-S11-F: never throws, full stop.
  }
}

/**
 * searchColdPostgres with the outcome reported instead of flattened to [].
 * Same query, same scoping, same C-S11-A/B/G guarantees; also never throws.
 */
export async function searchColdPostgresOutcome(
  query: string,
  options: SearchColdOptions = {}
): Promise<ColdSearchOutcome> {
  // A blank query matches nothing by construction — a caller-side no-op, not a tier
  // fault. Reporting it as degradation would be a false alarm, and reporting it as `ok`
  // would let the caller claim the COLD tier was searched when no query ever reached
  // Postgres. It is neither: the tier was not attempted.
  if (typeof query !== "string" || query.trim().length === 0) return { status: "not_attempted" };

  const limit = Math.min(Math.max(options.limit ?? 5, 1), 100);
  const includeAllProjects = options.includeAllProjects === true;
  const project = options.project ?? null;

  // Build WHERE clauses with $N parameters.
  // $1 = query (used by both websearch_to_tsquery and similarity)
  // $2 = limit
  // Additional params appended below.
  const params: unknown[] = [query, limit];
  const where: string[] = [];

  // C-S11-G: project scope.
  if (!includeAllProjects && project !== null) {
    params.push(project);
    where.push(`(project = $${params.length} OR project = 'global' OR project IS NULL)`);
  }

  if (options.createdAfter) {
    params.push(options.createdAfter);
    where.push(`created_at >= $${params.length}`);
  }
  if (options.lastAccessedAfter) {
    params.push(options.lastAccessedAfter);
    where.push(`last_accessed_at >= $${params.length}`);
  }

  // Match clause: websearch_to_tsquery (forgiving) OR trigram similarity > 0.2.
  // The OR ensures fuzzy matches when the user query is loose.
  const matchClause =
    `(content_tsv @@ websearch_to_tsquery('english', $1) OR similarity(content, $1) > 0.2)`;
  where.push(matchClause);

  // Only what the caller sees (src/visibility.ts), before the limit applies.
  const seen = visibilitySql("payload", params.length + 1);
  params.push(...seen.params);
  const whereSql = `WHERE ${where.join(" AND ")}${seen.sql}`;

  // Score = max of normalized ts_rank and similarity, clamped to [0, 1].
  const sql = `
    SELECT
      qdrant_id AS id,
      LEAST(
        GREATEST(
          ts_rank(content_tsv, websearch_to_tsquery('english', $1)) * 10,
          similarity(content, $1)
        ),
        1.0
      ) AS score,
      payload
    FROM memory.memories_cold
    ${whereSql}
    ORDER BY score DESC, last_accessed_at DESC NULLS LAST
    LIMIT $2
  `;

  // Pool construction is attempted in its own try so the two failure classes stay
  // distinguishable: only buildPoolConfig/readEnv throws here, and that means the
  // tier is not configured on this host — not that it is broken.
  let p: Pool;
  try {
    p = getPool();
  } catch (err) {
    // C-S11-F: structured stderr only; never throw. `err` is not guaranteed to be an
    // Error — a non-Error throw must not become a TypeError escaping this function.
    // CISO-F5: the env var NAME is operator detail (stderr), not caller detail.
    process.stderr.write(`[postgres-cold][search] ${rawErrorMessage(err)}\n`);
    return { status: "unconfigured", reason: "not_configured" };
  }

  try {
    const client = await pgClient(p);
    try {
      await client.query("SET LOCAL statement_timeout = '500ms'");
      const r = await client.query(sql, params);
      return {
        status: "ok",
        rows: (r.rows as Array<{ id: string; score: number; payload: Record<string, unknown> }>).filter((row) => seesPayload(row.payload || {})).map((row) => ({
          id: row.id,
          score: typeof row.score === "number" ? row.score : Number.parseFloat(String(row.score)) || 0,
          payload: row.payload || {},
        })),
      };
    } finally {
      client.release();
    }
  } catch (err) {
    // C-S11-F: structured stderr only; never throw. `err` is not guaranteed to be an
    // Error — a non-Error throw must not become a TypeError escaping this function.
    process.stderr.write(`[postgres-cold][search] ${rawErrorMessage(err)}\n`);
    return { status: "unavailable", reason: classifyFailure(err) };
  }
}

// ---------- access counter update + promotion ----------

/**
 * Increment access_count and update last_accessed_at for a cold memory.
 * Fire-and-forget; failures swallowed.
 */
export async function touchColdAccess(qdrantId: string): Promise<void> {
  try {
    const p = getPool();
    const client = await pgClient(p);
    try {
      await client.query("SET LOCAL statement_timeout = '250ms'");
      const seen = visibilitySql("payload", 2);
      await client.query(
        `UPDATE memory.memories_cold
         SET access_count = access_count + 1, last_accessed_at = now()
         WHERE qdrant_id = $1${seen.sql}`,
        [qdrantId, ...seen.params]
      );
    } finally {
      client.release();
    }
  } catch (err) {
    const e = err as Error;
    process.stderr.write(`[postgres-cold][touch][${qdrantId}] ${safeBackendError(e)}\n`);
  }
}

/**
 * Delete a cold memory row that has expired (only recall's expiration sweep uses this; an erasure uses deleteColdPoint).
 * The row may have changed since the search, so the statement itself checks that it is still expired, not pinned and
 * not retired by a rollback (isRetired). A missing date, or one that is no date, is not expired.
 * True when a row was deleted; an error is logged and counts as no.
 */
export async function deleteColdRow(qdrantId: string): Promise<boolean> {
  try {
    const p = getPool();
    const client = await pgClient(p);
    try {
      await client.query("SET LOCAL statement_timeout = '250ms'");
      const seen = visibilitySql("payload", 2);
      const res = await client.query(
        `DELETE FROM memory.memories_cold WHERE qdrant_id = $1${seen.sql}
           AND payload->'pinned' IS DISTINCT FROM 'true'::jsonb
           AND payload->>'status' IS DISTINCT FROM 'retired'
           AND jsonb_typeof(payload->'retired_by_rollback') IS DISTINCT FROM 'string'
           AND CASE WHEN payload->>'expires_at' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}' AND pg_input_is_valid(payload->>'expires_at', 'timestamptz')
             THEN (payload->>'expires_at')::timestamptz < now() ELSE false END`,
        [qdrantId, ...seen.params]
      );
      return (res.rowCount ?? 0) > 0;
    } finally {
      client.release();
    }
  } catch (err) {
    const e = err as Error;
    process.stderr.write(`[postgres-cold][delete][${qdrantId}] ${safeBackendError(e)}\n`);
    return false;
  }
}

/**
 * Read full row by qdrant_id (used by promotion path to grab the
 * authoritative content/payload before re-embedding).
 */
export async function getColdRow(qdrantId: string): Promise<{ id: string; content: string | null; payload: Record<string, unknown> } | null> {
  try {
    const p = getPool();
    const client = await pgClient(p);
    try {
      await client.query("SET LOCAL statement_timeout = '250ms'");
      const seen = visibilitySql("payload", 2);
      const r = await client.query(
        `SELECT qdrant_id AS id, content, payload FROM memory.memories_cold WHERE qdrant_id = $1${seen.sql} LIMIT 1`,
        [qdrantId, ...seen.params]
      );
      if (r.rowCount === 0) return null;
      const row = r.rows[0] as { id: string; content: string | null; payload: Record<string, unknown> };
      if (!seesPayload(row.payload ?? {})) return null;
      return { id: row.id, content: row.content, payload: row.payload ?? {} };
    } finally {
      client.release();
    }
  } catch (err) {
    const e = err as Error;
    process.stderr.write(`[postgres-cold][get][${qdrantId}] ${safeBackendError(e)}\n`);
    return null;
  }
}

// ---------- for a delete (erasure.ts): these throw, so that a row that was not removed is reported ----------

/** A table that does not exist has no rows. */
const noTable = (err: unknown): boolean => (err as { code?: unknown } | null)?.code === "42P01";
interface StoredRow { id: string; content: string | null; payload: Record<string, unknown> | null }
/** A row in the form of a point; the text in its own column is what recall searches. */
const asPoint = (r: StoredRow) => ({ id: String(r.id), payload: { ...r.payload, ...(r.content === null ? {} : { content: r.content }) } as Record<string, unknown> });

/** The row as the caller sees it, or null. */
export async function coldPoint(id: string): Promise<{ id: string; payload: Record<string, unknown> } | null> {
  const seen = visibilitySql("payload", 2);
  try {
    const r = await getPool().query(`SELECT qdrant_id AS id, content, payload FROM memory.memories_cold WHERE qdrant_id = $1${seen.sql}`, [id, ...seen.params]);
    return (r.rows as StoredRow[]).filter((row) => seesPayload(row.payload ?? {})).map(asPoint)[0] ?? null;
  } catch (err) {
    if (noTable(err)) return null;
    throw err;
  }
}

/** A page of the rows whose payload has one of `fields`, in the order of their ids, from `from` on. */
export async function coldPointsWith(fields: readonly string[], limit: number, from = ""): Promise<Array<{ id: string; payload: Record<string, unknown> }>> {
  const seen = visibilitySql("payload", 4);
  try {
    const page: StoredRow[] = [];
    for (;;) {
      const r = await getPool().query(`SELECT qdrant_id AS id, content, payload FROM memory.memories_cold WHERE payload ?| $1::text[] AND qdrant_id >= $2${seen.sql} ORDER BY qdrant_id LIMIT $3`, [[...fields], from, limit, ...seen.params]);
      const rows = r.rows as StoredRow[], last = String(rows[rows.length - 1]?.id);
      page.push(...rows.filter((row) => seesPayload(row.payload ?? {}) && !page.some((p) => p.id === row.id)));
      // A short page is the last one for the caller, so one that lost rows here is filled up.
      if (rows.length < limit || page.length >= limit || last === from) return page.map(asPoint);
      from = last;
    }
  } catch (err) {
    if (noTable(err)) return [];
    throw err;
  }
}

/** Delete the row while it has this text. */
export async function deleteColdPoint(id: string, content: unknown): Promise<void> {
  const seen = visibilitySql("payload", 3);
  await getPool().query(`DELETE FROM memory.memories_cold WHERE qdrant_id = $1 AND coalesce(content, payload->>'content') IS NOT DISTINCT FROM $2::text${seen.sql}`, [id, typeof content === "string" ? content : null, ...seen.params]);
}

/** Replace text and payload of the row while it has the text that was read. False when it has another one. */
export async function rewriteColdPoint(id: string, content: unknown, next: Record<string, unknown>): Promise<boolean> {
  const seen = visibilitySql("payload", 5);
  const r = await getPool().query(`UPDATE memory.memories_cold SET content = $3, payload = $4::jsonb WHERE qdrant_id = $1 AND coalesce(content, payload->>'content') IS NOT DISTINCT FROM $2::text${seen.sql}`,
    [id, typeof content === "string" ? content : null, typeof next.content === "string" ? next.content : null, JSON.stringify(next), ...seen.params]);
  return (r.rowCount ?? 0) > 0;
}

/**
 * Give a row the new text of `memory`, whose copy it is, while it has the one that was read, is not retired, and nobody
 * sees it who does not see the memory. The fields in `fields` change with it, the others stay as they are by then.
 */
export async function changeColdText(id: string, was: unknown, content: string, fields: Record<string, unknown>, memory: Record<string, unknown>): Promise<boolean> {
  const within = withinSql("payload", 5, memory), seen = visibilitySql("payload", 5 + within.params.length);
  const r = await getPool().query(`UPDATE memory.memories_cold SET content = $3, payload = payload || $4::jsonb WHERE qdrant_id = $1 AND coalesce(content, payload->>'content') IS NOT DISTINCT FROM $2::text`
    + ` AND payload->>'status' IS DISTINCT FROM 'retired' AND jsonb_typeof(payload->'retired_by_rollback') IS DISTINCT FROM 'string'${within.sql}${seen.sql}`,
    [id, typeof was === "string" ? was : null, content, JSON.stringify({ ...fields, content }), ...within.params, ...seen.params]);
  return (r.rowCount ?? 0) > 0;
}

/**
 * The texts of the rows that a rollback retired, everybody's: each with its payload, by which the caller of this decides
 * who may know of it. Throws; a table that does not exist has none.
 */
export async function retiredColdTexts(): Promise<Array<{ id: string; text: string; payload: Record<string, unknown> | null }>> {
  try {
    const r = await getPool().query("SELECT qdrant_id AS id, content, payload->>'content' AS stored, payload FROM memory.memories_cold WHERE payload ? 'retired_by_rollback' OR payload->>'status' = 'retired'");
    return (r.rows as Array<{ id: unknown; content?: unknown; stored?: unknown; payload?: Record<string, unknown> | null }>).flatMap((row) =>
      [row.content, row.stored].filter((t): t is string => typeof t === "string").map((text) => ({ id: String(row.id), text, payload: row.payload ?? null })));
  } catch (err) {
    if (noTable(err)) return [];
    throw err;
  }
}

/** Up to 50,000 rows that the caller sees and that are neither retired nor superseded. Throws; a table that does not exist has none. */
export async function coldMemories(): Promise<Array<{ id: string; payload: Record<string, unknown> }>> {
  const seen = visibilitySql("payload", 1);
  try {
    const r = await getPool().query(`SELECT qdrant_id AS id, payload, content FROM memory.memories_cold WHERE coalesce(payload->>'status', '') NOT IN ('superseded', 'retired') AND NOT (payload ? 'retired_by_rollback')${seen.sql} LIMIT 50000`, seen.params);
    return (r.rows as Array<{ id: string; payload: Record<string, unknown> | null; content?: unknown }>).filter((row) => seesPayload(row.payload ?? {})).map((row) => ({ id: String(row.id), payload: { ...row.payload, content: row.content ?? row.payload?.content } }));
  } catch (err) {
    if (noTable(err)) return [];
    throw err;
  }
}

/** How many rows no project sees: what isShared in visibility.ts says of their payload. Throws; a table that does not exist has none. */
export async function coldRowsNotShared(): Promise<number> {
  try {
    const r = await getPool().query("SELECT count(*)::int AS n FROM memory.memories_cold WHERE payload->>'visibility' IS DISTINCT FROM 'project' OR payload->>'owner' IS NULL OR jsonb_typeof(payload->'project') IS DISTINCT FROM 'string' OR payload->>'project' = ''");
    return Number((r.rows[0] as { n: unknown }).n);
  } catch (err) {
    if (noTable(err)) return 0;
    throw err;
  }
}

/** For callers that read as the system and check the owner themselves: the rows with these ids, and those whose payload has one of `fields`. Throws. */
export async function coldRowsLinked(ids: string[], fields: readonly string[]): Promise<Array<{ id: string; payload: Record<string, unknown> }>> {
  try {
    const r = await getPool().query("SELECT qdrant_id AS id, content, payload FROM memory.memories_cold WHERE qdrant_id = ANY($1::text[]) OR payload ?| $2::text[]", [ids, [...fields]]);
    return (r.rows as StoredRow[]).map((row) => asPoint({ ...row, content: row.content ?? null }));
  } catch (err) {
    if (noTable(err)) return [];
    throw err;
  }
}
/** Set payload fields of a row while it is this owner's (null: nobody's) and, with `read`, while it has the text that was read. Throws. */
export async function changeColdRow(id: string, fields: Record<string, unknown>, owner: string | null, read?: { content?: unknown }): Promise<void> {
  const text = read ? " AND coalesce(content, payload->>'content') IS NOT DISTINCT FROM $4::text" : "";
  await getPool().query(`UPDATE memory.memories_cold SET payload = payload || $2::jsonb WHERE qdrant_id = $1 AND payload->>'owner' IS NOT DISTINCT FROM $3::text${text}`,
    [id, JSON.stringify(fields), owner, ...(read ? [typeof read.content === "string" ? read.content : null] : [])]);
}

// ---------- mirrorMemoryCold ----------

export interface MemoriesColdPayload {
  content?: unknown;
  type?: unknown;
  tags?: unknown;
  project?: unknown;
  sensitivity?: unknown;
  created_at?: unknown;
  last_accessed_at?: unknown;
  access_count?: unknown;
  expires_at?: unknown;
  source?: unknown;
  [k: string]: unknown;
}

function asString(v: unknown): string | null {
  return typeof v === "string" ? v : null;
}
function asTimestamp(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? v : null;
}
function asInteger(v: unknown): number | null {
  return typeof v === "number" && Number.isInteger(v) ? v : null;
}
function asStringArray(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  const out: string[] = [];
  for (const item of v) if (typeof item === "string") out.push(item);
  return out;
}

function dualWriteEnabled(): boolean {
  return process.env.STAGE_11_DUAL_WRITE === "true";
}

/**
 * Mirror a memories_cold row write into memory.memories_cold.
 * Flag-gated by STAGE_11_DUAL_WRITE.
 * C-S11-E: failures non-fatal.
 */
export async function mirrorMemoryCold(id: string, payload: MemoriesColdPayload): Promise<void> {
  if (!dualWriteEnabled()) return;

  const cols = [
    "id", "qdrant_id",
    "content", "type", "tags", "project", "sensitivity",
    "created_at", "last_accessed_at", "access_count",
    "expires_at", "source",
    "payload", "migrated_at",
  ];
  // $N=positions: 1=id, 2=qdrant_id, 3..12 hot, 13=payload, 14=migrated_at
  const placeholders = cols.map((c, i) => {
    if (c === "payload") return `$${i + 1}::jsonb`;
    if (c === "tags") return `$${i + 1}::text[]`;
    return `$${i + 1}`;
  }).join(", ");
  const sql =
    `INSERT INTO memory.memories_cold (${cols.join(", ")}) VALUES (${placeholders}) ` +
    `ON CONFLICT (qdrant_id) DO NOTHING`;

  const params: unknown[] = [
    id, id,
    asString(payload.content),
    asString(payload.type),
    asStringArray(payload.tags),
    asString(payload.project),
    asString(payload.sensitivity),
    asTimestamp(payload.created_at),
    asTimestamp(payload.last_accessed_at),
    asInteger(payload.access_count) ?? 0,
    asTimestamp(payload.expires_at),
    asString(payload.source),
    JSON.stringify(payload),
    null,
  ];

  try {
    const p = getPool();
    const client = await pgClient(p);
    try {
      await client.query("SET LOCAL statement_timeout = '250ms'");
      await client.query(sql, params);
    } finally {
      client.release();
    }
  } catch (err) {
    const e = err as Error;
    process.stderr.write(`[postgres-cold][mirror][${id}] ${safeBackendError(e)}\n`);
    // C-S11-E: must not throw.
    return;
  }
}

// ---------- polarity backfill helpers (spec 2026-10-10 §6.1, §6.5, §6.6, §6.7, §6.9; T9) ----------
//
// Used only by the backfill / sweep tool (src/polarity-backfill*.ts), never by the
// hot path. Unlike the search helpers above these THROW: a scan or write that
// silently returned [] would make the backfill believe it had finished.
//
//   - C-S11-A / C-POL-9d: every statement is a static string in COLD_POLARITY_SQL with
//     $N placeholders only; no value is ever interpolated into SQL text.
//   - C-POL-9b: only `polarity`, `polarity_source` and `polarity_backfill_run` are
//     written. `gov_approval_status` never appears.
//   - §6.6: one transaction per batch (`BEGIN; SET LOCAL statement_timeout = '5s'`),
//     COMMIT, or ROLLBACK on any error. Reads run in a READ ONLY transaction so their
//     SET LOCAL takes effect too (adversarial finding B1).
//   - Inputs are validated before the pool is touched: a bad batch issues zero
//     statements.

export const COLD_POLARITY_STATEMENT_TIMEOUT_SQL = "SET LOCAL statement_timeout = '5s'";
export const COLD_POLARITY_MAX_BATCH = 500;   // §6.2 --batch-size upper bound
export const COLD_POLARITY_MAX_SCAN = 1000;

export const COLD_POLARITY_SQL = Object.freeze({
  // §6.1 scanColdPolarity: keyset scan. $1 = last qdrant_id seen (or NULL), $2 = limit.
  scan:
    "SELECT qdrant_id::text AS qdrant_id, content, " +
    "payload->>'polarity' AS polarity, payload->>'polarity_source' AS polarity_source, " +
    "payload->>'polarity_backfill_run' AS polarity_backfill_run, (payload IS NULL) AS payload_null, " +
    "payload->>'sensitivity' AS sensitivity " +
    "FROM memory.memories_cold " +
    "WHERE ($1::text IS NULL OR qdrant_id::text > $1) ORDER BY qdrant_id LIMIT $2",
  // §6.1 labelColdPolarityBatch, per row. $1 polarity, $2 polarity_source, $3 run id, $4 qdrant_id.
  label:
    "UPDATE memory.memories_cold SET payload = " +
    "jsonb_set(jsonb_set(jsonb_set(payload,'{polarity}',to_jsonb($1::text)),'{polarity_source}',to_jsonb($2::text)),'{polarity_backfill_run}',to_jsonb($3::text)) " +
    "WHERE qdrant_id = $4 AND payload IS NOT NULL AND COALESCE(payload->>'polarity','') = '' " +
    "AND COALESCE(payload->>'polarity_source','') <> 'explicit'",
  // §6.1 stampColdLegacyBatch, per row. $1 run id, $2 qdrant_id.
  stampLegacy:
    "UPDATE memory.memories_cold SET payload = " +
    "jsonb_set(jsonb_set(payload,'{polarity_source}',to_jsonb('legacy'::text)),'{polarity_backfill_run}',to_jsonb($1::text)) " +
    "WHERE qdrant_id = $2 AND payload IS NOT NULL AND COALESCE(payload->>'polarity','') <> '' " +
    "AND COALESCE(payload->>'polarity_source','') = ''",
  // §6.1 / §6.7 step 1 (snapshot phase), per row. The three keys are removed, then each
  // key the before-image held is set back to its recorded jsonb value; a key the
  // before-image lacked stays absent. Covers (a) "lacked the key" and (b) legacy rows.
  // $1 qdrant_id, $2 run id, $3/$5/$7 had_* flags, $4/$6/$8 recorded jsonb values.
  restoreSnapshot:
    "UPDATE memory.memories_cold SET payload = " +
    "(payload - 'polarity' - 'polarity_source' - 'polarity_backfill_run') " +
    "|| CASE WHEN $3::boolean THEN jsonb_build_object('polarity', $4::jsonb) ELSE '{}'::jsonb END " +
    "|| CASE WHEN $5::boolean THEN jsonb_build_object('polarity_source', $6::jsonb) ELSE '{}'::jsonb END " +
    "|| CASE WHEN $7::boolean THEN jsonb_build_object('polarity_backfill_run', $8::jsonb) ELSE '{}'::jsonb END " +
    "WHERE qdrant_id = $1 AND payload->>'polarity_backfill_run' = $2 " +
    "AND COALESCE(payload->>'polarity_source','') <> 'explicit'",
  // §6.7 step 2 (marker phase), per row, by the derived rule: legacy loses source and
  // marker; backfill_* loses all three keys; explicit (and anything else) is untouched.
  // $1 qdrant_id, $2 run id.
  restoreMarker:
    "UPDATE memory.memories_cold SET payload = CASE " +
    "WHEN payload->>'polarity_source' = 'legacy' THEN payload - 'polarity_source' - 'polarity_backfill_run' " +
    "ELSE payload - 'polarity' - 'polarity_source' - 'polarity_backfill_run' END " +
    "WHERE qdrant_id = $1 AND payload->>'polarity_backfill_run' = $2 " +
    "AND (payload->>'polarity_source' = 'legacy' OR payload->>'polarity_source' LIKE 'backfill\\_%')",
  // §6.1 scanColdByRun: keyset scan of the rows carrying a run marker. $1 run id, $2 after, $3 limit.
  scanByRun:
    "SELECT qdrant_id::text AS qdrant_id, payload->>'polarity' AS polarity, " +
    "payload->>'polarity_source' AS polarity_source, payload->>'polarity_backfill_run' AS polarity_backfill_run " +
    "FROM memory.memories_cold " +
    "WHERE payload->>'polarity_backfill_run' = $1 AND ($2::text IS NULL OR qdrant_id::text > $2) " +
    "ORDER BY qdrant_id LIMIT $3",
  // §6.5 snapshot before-images, content-free. $1 qdrant_id text[].
  snapshot:
    "SELECT qdrant_id::text AS qdrant_id, " +
    "COALESCE(payload ? 'polarity', false) AS had_polarity, payload->'polarity' AS polarity, " +
    "COALESCE(payload ? 'polarity_source', false) AS had_polarity_source, payload->'polarity_source' AS polarity_source, " +
    "COALESCE(payload ? 'polarity_backfill_run', false) AS had_polarity_backfill_run, " +
    "payload->'polarity_backfill_run' AS polarity_backfill_run " +
    "FROM memory.memories_cold WHERE qdrant_id::text = ANY($1::text[]) ORDER BY qdrant_id",
  // §6.9 post-run counts. $1 run id.
  count:
    "SELECT count(*) FILTER (WHERE payload IS NOT NULL AND COALESCE(payload->>'polarity','') = '') AS empty_polarity, " +
    "count(*) FILTER (WHERE payload IS NULL) AS null_payload, " +
    "count(*) FILTER (WHERE payload->>'polarity_backfill_run' = $1) AS marked " +
    "FROM memory.memories_cold",
});

const COLD_LABEL_POLARITIES: ReadonlySet<string> = new Set(["constraint", "directive", "preference"]);   // = POLARITY_VALUES
const COLD_LABEL_SOURCES: ReadonlySet<string> = new Set(["backfill_ollama", "backfill_regex"]);       // §1.2: backfill/sweep only
const COLD_RUN_ID_RE = /^(?:bf|sweep)-[A-Za-z0-9._:-]{1,80}$/;   // PG is never propagated, so no prop- ids (C-POL-14b)

function assertColdRunId(runId: unknown): asserts runId is string {
  if (typeof runId !== "string" || !COLD_RUN_ID_RE.test(runId)) {
    throw new Error("postgres-cold: invalid polarity run id");
  }
}
function assertColdId(id: unknown): asserts id is string {
  if (typeof id !== "string" || id.length === 0 || id.length > 128) {
    throw new Error("postgres-cold: invalid qdrant_id");
  }
}
function assertColdBatch(rows: unknown, max: number): asserts rows is unknown[] {
  if (!Array.isArray(rows) || rows.length > max) {
    throw new Error(`postgres-cold: batch must be an array of at most ${max} entries`);
  }
}
function assertColdLimit(limit: unknown): asserts limit is number {
  if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > COLD_POLARITY_MAX_SCAN) {
    throw new Error(`postgres-cold: limit must be an integer in [1, ${COLD_POLARITY_MAX_SCAN}]`);
  }
}
function assertColdAfter(after: unknown): asserts after is string | null {
  if (after !== null) assertColdId(after);
}
function rowCountOf(r: { rowCount?: number | null }): number {
  return typeof r.rowCount === "number" ? r.rowCount : 0;
}

/**
 * One transaction on one client: BEGIN [READ ONLY]; SET LOCAL statement_timeout; work;
 * COMMIT. Any error issues ROLLBACK and rethrows. A client whose ROLLBACK also failed is
 * released as broken so the pool discards it instead of reusing an aborted session.
 */
async function inColdPolarityTransaction<T>(
  readOnly: boolean,
  work: (q: (sql: string, params: unknown[]) => Promise<{ rowCount?: number | null; rows: any[] }>) => Promise<T>
): Promise<T> {
  const client = await pgClient(getPool());
  let broken: Error | undefined;
  try {
    await client.query(readOnly ? "BEGIN READ ONLY" : "BEGIN");
    await client.query(COLD_POLARITY_STATEMENT_TIMEOUT_SQL);
    const out = await work((sql, params) => client.query(sql, params));
    await client.query("COMMIT");
    return out;
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch (rollbackErr) {
      broken = rollbackErr instanceof Error ? rollbackErr : new Error("rollback failed");
    }
    throw err;
  } finally {
    client.release(broken);
  }
}

/**
 * Past-session search: one read-only transaction on one client. BEGIN READ ONLY;
 * SET LOCAL statement_timeout = '<timeoutMs>ms'; work; COMMIT. Any error issues ROLLBACK
 * and rethrows; a client whose ROLLBACK also failed is released as broken. The timeout
 * literal is built only from a validated positive integer, checked before a client is
 * taken from the pool.
 */
export async function inColdReadOnlyTransaction<T>(
  timeoutMs: number,
  work: (q: (sql: string, params: unknown[]) => Promise<{ rows: any[] }>) => Promise<T>
): Promise<T> {
  if (typeof timeoutMs !== "number" || !Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    throw new Error("postgres-cold: read-only timeout must be a positive integer of milliseconds");
  }
  const timeoutSql = `SET LOCAL statement_timeout = '${timeoutMs}ms'`;
  const client = await pgClient(getPool());
  let broken: Error | undefined;
  try {
    await client.query("BEGIN READ ONLY");
    await client.query(timeoutSql);
    const out = await work((sql, params) => client.query(sql, params));
    await client.query("COMMIT");
    return out;
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch (rollbackErr) {
      broken = rollbackErr instanceof Error ? rollbackErr : new Error("rollback failed");
    }
    throw err;
  } finally {
    client.release(broken);
  }
}

export interface ColdPolarityScanRow {
  qdrant_id: string;
  content: string | null;
  polarity: string | null;
  polarity_source: string | null;
  polarity_backfill_run: string | null;
  payload_null: boolean;
  sensitivity: string | null;
}

/** §6.1: keyset page of memory.memories_cold for the dry run. Pass the last row's qdrant_id as `after`. */
export async function scanColdPolarity(after: string | null, limit: number): Promise<ColdPolarityScanRow[]> {
  assertColdAfter(after);
  assertColdLimit(limit);
  return inColdPolarityTransaction(true, async (q) => {
    const r = await q(COLD_POLARITY_SQL.scan, [after, limit]);
    return r.rows.map((row) => ({
      qdrant_id: String(row.qdrant_id),
      content: typeof row.content === "string" ? row.content : null,
      polarity: typeof row.polarity === "string" ? row.polarity : null,
      polarity_source: typeof row.polarity_source === "string" ? row.polarity_source : null,
      polarity_backfill_run: typeof row.polarity_backfill_run === "string" ? row.polarity_backfill_run : null,
      payload_null: row.payload_null === true,
      sensitivity: typeof row.sensitivity === "string" ? row.sensitivity : null,
    }));
  });
}

export interface ColdLabelRow {
  qdrant_id: string;
  polarity: "constraint" | "directive" | "preference";
  polarity_source: "backfill_ollama" | "backfill_regex";
}

/**
 * §6.1 / §6.6: label one batch in one transaction. Conditional per row (empty polarity,
 * non-null payload, source not explicit), so a re-sent batch is harmless. Returns the
 * per-row rowCount in input order (0 = the row no longer qualified or does not exist).
 */
export async function labelColdPolarityBatch(runId: string, rows: ColdLabelRow[]): Promise<number[]> {
  assertColdRunId(runId);
  assertColdBatch(rows, COLD_POLARITY_MAX_BATCH);
  for (const row of rows) {
    assertColdId(row?.qdrant_id);
    if (!COLD_LABEL_POLARITIES.has(row.polarity)) throw new Error("postgres-cold: invalid polarity value");
    if (!COLD_LABEL_SOURCES.has(row.polarity_source)) throw new Error("postgres-cold: invalid polarity_source value");
  }
  if (rows.length === 0) return [];
  return inColdPolarityTransaction(false, async (q) => {
    const counts: number[] = [];
    for (const row of rows) {
      counts.push(rowCountOf(await q(COLD_POLARITY_SQL.label, [row.polarity, row.polarity_source, runId, row.qdrant_id])));
    }
    return counts;
  });
}

/** §6.1 / C-POL-9f: stamp `polarity_source: legacy` on rows that have a polarity and no source. */
export async function stampColdLegacyBatch(runId: string, qdrantIds: string[]): Promise<number[]> {
  assertColdRunId(runId);
  assertColdBatch(qdrantIds, COLD_POLARITY_MAX_BATCH);
  for (const id of qdrantIds) assertColdId(id);
  if (qdrantIds.length === 0) return [];
  return inColdPolarityTransaction(false, async (q) => {
    const counts: number[] = [];
    for (const id of qdrantIds) counts.push(rowCountOf(await q(COLD_POLARITY_SQL.stampLegacy, [runId, id])));
    return counts;
  });
}

/** A §6.5 snapshot entry (content-free before-image), or a §6.7 marker-phase entry. */
export type ColdRestoreEntry =
  | {
      kind: "snapshot";
      qdrant_id: string;
      had_polarity: boolean; polarity?: unknown;
      had_polarity_source: boolean; polarity_source?: unknown;
      had_polarity_backfill_run: boolean; polarity_backfill_run?: unknown;
    }
  | { kind: "marker"; qdrant_id: string };

function jsonbParam(v: unknown): string {
  return JSON.stringify(v === undefined ? null : v);
}

/**
 * §6.7 rollback for memory.memories_cold, one transaction per batch. Only rows still
 * carrying this run's marker and not explicit are touched. Snapshot entries get their
 * recorded before-image of all three keys back; marker entries follow the derived rule.
 * Returns the per-entry rowCount in input order.
 */
export async function restoreColdPolarityBatch(runId: string, entries: ColdRestoreEntry[]): Promise<number[]> {
  assertColdRunId(runId);
  assertColdBatch(entries, COLD_POLARITY_MAX_BATCH);
  for (const e of entries) {
    assertColdId(e?.qdrant_id);
    if (e.kind === "snapshot") {
      if (typeof e.had_polarity !== "boolean" || typeof e.had_polarity_source !== "boolean"
        || typeof e.had_polarity_backfill_run !== "boolean") {
        throw new Error("postgres-cold: snapshot entry needs boolean had_* flags");
      }
    } else if (e.kind !== "marker") {
      throw new Error("postgres-cold: invalid restore entry kind");
    }
  }
  if (entries.length === 0) return [];
  return inColdPolarityTransaction(false, async (q) => {
    const counts: number[] = [];
    for (const e of entries) {
      const r = e.kind === "snapshot"
        ? await q(COLD_POLARITY_SQL.restoreSnapshot, [
            e.qdrant_id, runId,
            e.had_polarity, jsonbParam(e.polarity),
            e.had_polarity_source, jsonbParam(e.polarity_source),
            e.had_polarity_backfill_run, jsonbParam(e.polarity_backfill_run),
          ])
        : await q(COLD_POLARITY_SQL.restoreMarker, [e.qdrant_id, runId]);
      counts.push(rowCountOf(r));
    }
    return counts;
  });
}

export interface ColdRunRow {
  qdrant_id: string;
  polarity: string | null;
  polarity_source: string | null;
  polarity_backfill_run: string;
}

/** §6.1 / §6.7 step 2: keyset page of the rows carrying `runId` as their marker. */
export async function scanColdByRun(runId: string, after: string | null = null, limit = COLD_POLARITY_MAX_BATCH): Promise<ColdRunRow[]> {
  assertColdRunId(runId);
  assertColdAfter(after);
  assertColdLimit(limit);
  return inColdPolarityTransaction(true, async (q) => {
    const r = await q(COLD_POLARITY_SQL.scanByRun, [runId, after, limit]);
    return r.rows.map((row) => ({
      qdrant_id: String(row.qdrant_id),
      polarity: typeof row.polarity === "string" ? row.polarity : null,
      polarity_source: typeof row.polarity_source === "string" ? row.polarity_source : null,
      polarity_backfill_run: String(row.polarity_backfill_run),
    }));
  });
}

export interface ColdSnapshotRow {
  qdrant_id: string;
  had_polarity: boolean; polarity: unknown;
  had_polarity_source: boolean; polarity_source: unknown;
  had_polarity_backfill_run: boolean; polarity_backfill_run: unknown;
}

/** §6.5: fresh content-free before-images of the three keys for the given ids. */
export async function snapshotColdPolarity(qdrantIds: string[]): Promise<ColdSnapshotRow[]> {
  assertColdBatch(qdrantIds, COLD_POLARITY_MAX_SCAN);
  for (const id of qdrantIds) assertColdId(id);
  if (qdrantIds.length === 0) return [];
  return inColdPolarityTransaction(true, async (q) => {
    const r = await q(COLD_POLARITY_SQL.snapshot, [qdrantIds]);
    return r.rows.map((row) => ({
      qdrant_id: String(row.qdrant_id),
      had_polarity: row.had_polarity === true,
      polarity: row.had_polarity === true ? row.polarity : null,
      had_polarity_source: row.had_polarity_source === true,
      polarity_source: row.had_polarity_source === true ? row.polarity_source : null,
      had_polarity_backfill_run: row.had_polarity_backfill_run === true,
      polarity_backfill_run: row.had_polarity_backfill_run === true ? row.polarity_backfill_run : null,
    }));
  });
}

export interface ColdPolarityCounts { empty_polarity: number; null_payload: number; marked: number }

/** §6.9: post-run counts (empty polarity among non-null payloads, NULL payloads, rows with the marker). */
export async function countColdPolarity(runId: string): Promise<ColdPolarityCounts> {
  assertColdRunId(runId);
  return inColdPolarityTransaction(true, async (q) => {
    const row = (await q(COLD_POLARITY_SQL.count, [runId])).rows[0] ?? {};
    const n = (v: unknown) => { const x = Number.parseInt(String(v ?? "0"), 10); return Number.isFinite(x) ? x : 0; };
    return { empty_polarity: n(row.empty_polarity), null_payload: n(row.null_payload), marked: n(row.marked) };
  });
}
