// src/past-sessions/transcripts.ts — transcripts source for past-session search.
//
// Searches memory.session_transcripts.content_tsv (GIN-indexed). Read-only: every
// statement is a SELECT run through inColdReadOnlyTransaction (BEGIN READ ONLY + SET LOCAL
// statement_timeout), with every value $N-bound. The encrypted archive is never touched:
// rows with content IS NULL or lifecycle_state = 'archived' are skipped in every query.
// lifecycle_state is optional: whether the table has it is read once per process from
// information_schema (inside the same read-only transaction); without it, only the
// content IS NOT NULL filter applies.
//
// Transcript `project` is the session's working directory, so `project` matches as a
// prefix. The prefix is a bound value whose LIKE metacharacters (% _ \) are escaped, with
// an explicit ESCAPE clause.
//
// Turns follow the stored transcript format: "[USER]\n<text>" / "[ASSISTANT]\n<text>"
// blocks joined by blank lines. Each turn is masked BEFORE a snippet is cut from it, and
// turns returned by readTranscriptTurns are masked too. Failures never throw: they become
// `unavailable` (or `turns: null`) with a classified reason.

import { inColdReadOnlyTransaction } from "../postgres-cold.js";
import { ownRows } from "../visibility.js";
import { maskText } from "./mask.js";
import type { Hide } from "./retired.js";
import {
  queryTerms, termRegex, snippetAround, toIsoDate, hasScope, failureStatus, NO_SCOPE_STATUS, ownSessions,
} from "./summaries.js";
import {
  PG_TIMEOUT_MS,
  SEARCH_LIMIT_DEFAULT, SEARCH_LIMIT_MAX, LIST_LIMIT_DEFAULT, LIST_LIMIT_MAX,
  clamp,
  type ScopeOpts, type SessionHit, type SourceStatus, type Turn,
} from "./types.js";

/** A turn boundary: a line that STARTS with [USER] or [ASSISTANT]. */
const TURN_MARKER = /^\[(USER|ASSISTANT)\]/;

/** Same rule as TURN_MARKER, counted in Postgres (newline-sensitive, so ^ is line start). */
const SQL_TURN_COUNT = `(SELECT count(*) FROM regexp_matches(content, '^\\[(?:USER|ASSISTANT)\\]', 'gn'))`;

/** Rows whose verbatim text is still live (never the archive). */
const LIVE_ROW = ["content IS NOT NULL", "lifecycle_state <> 'archived'"];

/** LIVE_ROW for a table without lifecycle_state. */
const LIVE_ROW_NO_LIFECYCLE = ["content IS NOT NULL"];

/** The table's column names, as information_schema reports them. */
const COLUMNS_SQL =
  `SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2`;

/** Whether session_transcripts has lifecycle_state; undefined until detected once. */
let hasLifecycleState: boolean | undefined;

/** Forget the detected schema shape (tests only). */
export function resetSchemaCacheForTests(): void {
  hasLifecycleState = undefined;
}

type Query = (sql: string, params: unknown[]) => Promise<{ rows: any[] }>;

/**
 * The live-row filters for this table, detecting lifecycle_state on first use. When the
 * table is absent (no columns), nothing is cached: the caller's query then fails as
 * `table missing`, and a later call detects again.
 */
async function liveRowFilters(q: Query): Promise<string[]> {
  if (hasLifecycleState === undefined) {
    const rows = (await q(COLUMNS_SQL, ["memory", "session_transcripts"])).rows;
    if (rows.length === 0) return LIVE_ROW_NO_LIFECYCLE;
    hasLifecycleState = rows.some((r) => r.column_name === "lifecycle_state");
  }
  return hasLifecycleState ? LIVE_ROW : LIVE_ROW_NO_LIFECYCLE;
}

/** The session's start as stored; created_at when the capture recorded no time. */
const STARTED_AT = "coalesce(recorded_at, created_at)";

/**
 * Split a stored transcript into turns. Any text before the first marker line has no role
 * and is dropped. The elision marker `[... N characters elided ...]` is not a turn
 * boundary, so it stays inside the turn that holds it.
 */
export function splitTranscriptTurns(content: string): Turn[] {
  const turns: Turn[] = [];
  let role: Turn["role"] | null = null;
  let lines: string[] = [];
  const flush = () => {
    if (role !== null) turns.push({ index: turns.length, role, text: lines.join("\n").replace(/^\n+|\n+$/g, "") });
  };
  for (const line of content.split("\n")) {
    const m = TURN_MARKER.exec(line);
    if (m) {
      flush();
      role = m[1] === "USER" ? "user" : "assistant";
      const rest = line.slice(m[0].length).trimStart();
      lines = rest === "" ? [] : [rest];
    } else if (role !== null) {
      lines.push(line);
    }
  }
  flush();
  return turns;
}

/** Whose a transcript is stands in its payload, as in memories_cold. */
const ownTranscripts = (params: unknown[]) => ownSessions("payload->>'owner'", "payload->>'owner_assurance'", params);

/** Escape LIKE metacharacters so a project path matches literally as a prefix. */
function likePrefix(value: string): string {
  return value.replace(/[\\%_]/g, "\\$&");
}

/** WHERE clauses shared by search and list. Appends bound values to `params`. */
function transcriptFilters(scope: ScopeOpts, params: unknown[], live: string[]): string[] {
  const where = [...live];
  if (scope.include_all_projects !== true && scope.project) {
    params.push(scope.exact_project === true ? scope.project : likePrefix(scope.project));
    where.push(scope.exact_project === true ? `project = $${params.length}` : `project LIKE $${params.length} || '%' ESCAPE '\\'`);
  }
  if (scope.since) {
    params.push(scope.since);
    where.push(`${STARTED_AT} >= $${params.length}`);
  }
  if (scope.until) {
    params.push(scope.until);
    where.push(`${STARTED_AT} <= $${params.length}`);
  }
  return where;
}

/**
 * The turn naming the most distinct query terms (whole-word, case-insensitive); a tie goes
 * to the earliest turn. Undefined when no turn names any term.
 */
function bestTurn(turns: Turn[], termRes: RegExp[]): Turn | undefined {
  let best: Turn | undefined;
  let bestCount = 0;
  for (const t of turns) {
    let count = 0;
    for (const re of termRes) if (re.test(t.text)) count += 1;
    if (count > bestCount) {
      best = t;
      bestCount = count;
    }
  }
  return best;
}

export async function searchTranscripts(
  query: string,
  scope: ScopeOpts,
  limit: number,
  hide: Hide = (t) => t
): Promise<{ hits: SessionHit[]; status: SourceStatus }> {
  if (!hasScope(scope)) return { hits: [], status: { ...NO_SCOPE_STATUS } };
  if (query.trim() === "") return { hits: [], status: { status: "searched" } };

  const sql = (live: string[], params: unknown[]): string => {
    const own = ownTranscripts(params);
    const where = ["content_tsv @@ websearch_to_tsquery('english', $1)", ...transcriptFilters(scope, params, live), ...own.where];
    params.push(clamp(limit, SEARCH_LIMIT_DEFAULT, SEARCH_LIMIT_MAX));
    return `SELECT session_id, project, ${STARTED_AT} AS started_at, content, ` +
      `ts_rank(content_tsv, websearch_to_tsquery('english', $1)) AS score${own.columns} ` +
      `FROM memory.session_transcripts ` +
      `WHERE ${where.join(" AND ")} ` +
      `ORDER BY score DESC, started_at DESC ` +
      `LIMIT $${params.length}`;
  };

  try {
    const rows = await inColdReadOnlyTransaction(PG_TIMEOUT_MS, async (q) => {
      const params: unknown[] = [query];
      const text = sql(await liveRowFilters(q), params);
      return ownRows((await q(text, params)).rows);
    });
    const terms = queryTerms(query);
    const termRes = terms.map((t) => termRegex([t])!);
    const hits: SessionHit[] = rows.map((row) => {
      const content = String(row.content ?? "");
      const hit = bestTurn(splitTranscriptTurns(content), termRes);
      // Mask the whole turn (or the whole content when no turn names a term), then cut.
      const source = hit ? hit.text : content;
      return {
        session_id: String(row.session_id),
        project: maskText(String(row.project ?? "")).text,
        date: toIsoDate(row.started_at),
        source: "transcript",
        turn: hit ? hit.index : null,
        snippet: snippetAround(hide(maskText(source).text), terms),
        score: Number(row.score) || 0,
      };
    });
    return { hits, status: { status: "searched" } };
  } catch (err) {
    return { hits: [], status: failureStatus(err, "transcripts") };
  }
}

export async function readTranscriptTurns(sessionId: string): Promise<{ turns: Turn[] | null; reason?: string }> {
  const params: unknown[] = [sessionId], own = ownTranscripts(params);
  const sql = (live: string[]): string =>
    `SELECT content${own.columns} FROM memory.session_transcripts ` +
    `WHERE session_id = $1 AND ${[...live, ...own.where].join(" AND ")} ` +
    `LIMIT 1`;
  try {
    const rows = await inColdReadOnlyTransaction(PG_TIMEOUT_MS, async (q) => ownRows((await q(sql(await liveRowFilters(q)), params)).rows));
    if (rows.length === 0 || typeof rows[0].content !== "string") return { turns: null, reason: "archived or absent" };
    return {
      turns: splitTranscriptTurns(rows[0].content).map((t) => ({ ...t, text: maskText(t.text).text })),
    };
  } catch (err) {
    return { turns: null, reason: failureStatus(err, "transcripts").reason };
  }
}

export async function listTranscriptSessions(
  scope: ScopeOpts,
  limit: number
): Promise<{ rows: { session_id: string; project: string; date: string; turns: number }[]; status: SourceStatus }> {
  if (!hasScope(scope)) return { rows: [], status: { ...NO_SCOPE_STATUS } };

  const sql = (live: string[], params: unknown[]): string => {
    const own = ownTranscripts(params);
    const where = [...transcriptFilters(scope, params, live), ...own.where];
    params.push(clamp(limit, LIST_LIMIT_DEFAULT, LIST_LIMIT_MAX));
    return `SELECT session_id, project, ${STARTED_AT} AS started_at, ${SQL_TURN_COUNT} AS turns${own.columns} ` +
      `FROM memory.session_transcripts ` +
      `WHERE ${where.join(" AND ")} ` +
      `ORDER BY started_at DESC ` +
      `LIMIT $${params.length}`;
  };

  try {
    const rows = await inColdReadOnlyTransaction(PG_TIMEOUT_MS, async (q) => {
      const params: unknown[] = [];
      const text = sql(await liveRowFilters(q), params);
      return ownRows((await q(text, params)).rows);
    });
    return {
      rows: rows.map((row) => ({
        session_id: String(row.session_id),
        project: maskText(String(row.project ?? "")).text,
        date: toIsoDate(row.started_at),
        turns: Number(row.turns) || 0,
      })),
      status: { status: "searched" },
    };
  } catch (err) {
    return { rows: [], status: failureStatus(err, "transcripts") };
  }
}
