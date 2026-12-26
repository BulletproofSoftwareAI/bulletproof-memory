// src/past-sessions/summaries.ts — summaries source for past-session search.
//
// Searches memory.session_concepts, the only source that reaches sessions older than the
// verbatim window. Read-only: every statement is a SELECT run through
// inColdReadOnlyTransaction (BEGIN READ ONLY + SET LOCAL statement_timeout), with every
// value $N-bound. Only the open record per session (valid_until IS NULL) is searched;
// `rejected` summaries are skipped, `pending_review` ones are searched.
//
// Output is masked: the whole flattened scr text is masked BEFORE a snippet is cut from
// it, so no fragment of a secret can survive at a snippet edge. Project names are masked
// too. Failures never throw: they become `unavailable` with a classified reason
// (never the raw driver message, which goes to stderr only).

import { inColdReadOnlyTransaction } from "../postgres-cold.js";
import { ownRows, ownRowsSql } from "../visibility.js";
import { classifyFailure, rawErrorMessage } from "../degradation-detail.js";
import { maskText } from "./mask.js";
import type { Hide } from "./retired.js";
import {
  PG_TIMEOUT_MS, SNIPPET_CHARS,
  SEARCH_LIMIT_DEFAULT, SEARCH_LIMIT_MAX, LIST_LIMIT_DEFAULT, LIST_LIMIT_MAX,
  clamp,
  type ScopeOpts, type SessionHit, type SourceStatus,
} from "./types.js";

// ---------- helpers shared with the other Postgres-backed source ----------

/** Characters of context kept before the first query-term occurrence in a snippet. */
const SNIPPET_LEAD = Math.floor(SNIPPET_CHARS / 4);

/**
 * A small fixed English stopword list. These words say nothing about where an answer is,
 * so they are dropped before turn pointers and snippet windows are chosen. (The SQL side
 * needs no list: websearch_to_tsquery('english', …) applies Postgres's own.)
 */
export const STOPWORDS: ReadonlySet<string> = new Set([
  "a", "about", "an", "and", "are", "as", "at", "be", "but", "by", "can", "did", "do", "does",
  "for", "from", "had", "has", "have", "how", "i", "if", "in", "into", "is", "it", "its", "me",
  "my", "no", "not", "of", "on", "or", "our", "so", "that", "the", "their", "them", "then",
  "there", "these", "they", "this", "to", "was", "we", "were", "what", "when", "where",
  "which", "who", "why", "will", "with", "you", "your",
]);

/**
 * Distinct word terms of a query, for choosing turn pointers and snippet windows. Never
 * used in SQL. Stopwords and terms shorter than 2 characters are dropped; when that would
 * leave nothing (a query like "the"), the original terms are kept instead.
 */
export function queryTerms(query: string): string[] {
  const all = [...new Set(query.match(/[\p{L}\p{N}_]+/gu) ?? [])];
  const kept = all.filter((t) => t.length >= 2 && !STOPWORDS.has(t.toLowerCase()));
  return kept.length > 0 ? kept : all;
}

/**
 * A case-insensitive regex matching any of `terms` as a whole word: not preceded or
 * followed by a Unicode letter, digit or underscore. Terms are regex-escaped. Exact words
 * only, with no prefix stemming: "tier" does not match "tiered" (Postgres stems on the SQL
 * side; this only places the pointer and snippet). Null when there are no terms.
 */
export function termRegex(terms: string[]): RegExp | null {
  if (terms.length === 0) return null;
  const alt = terms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  return new RegExp(`(?<![\\p{L}\\p{N}_])(?:${alt})(?![\\p{L}\\p{N}_])`, "iu");
}

/**
 * Cut a snippet of at most SNIPPET_CHARS from text that is ALREADY MASKED: a window
 * around the first whole-word, case-insensitive occurrence of any term, else from the start.
 */
export function snippetAround(masked: string, terms: string[]): string {
  let start = 0;
  const re = termRegex(terms);
  if (re) {
    const at = masked.search(re);
    if (at > 0) start = Math.min(Math.max(0, at - SNIPPET_LEAD), Math.max(0, masked.length - SNIPPET_CHARS));
  }
  return masked.slice(start, start + SNIPPET_CHARS);
}

/** A timestamptz from pg (Date) or a driver string as ISO-8601; anything else as text. */
export function toIsoDate(v: unknown): string {
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? "" : v.toISOString();
  if (typeof v === "string" || typeof v === "number") {
    const d = new Date(v);
    return Number.isNaN(d.getTime()) ? String(v) : d.toISOString();
  }
  return "";
}

/** True when the caller scoped the call (repo convention: project or include_all_projects). */
export function hasScope(scope: ScopeOpts): boolean {
  return scope.include_all_projects === true || (typeof scope.project === "string" && scope.project.length > 0);
}

/** The clause that keeps a query to the caller's own sessions, and the columns to check them by. */
export function ownSessions(owner: string, assurance: string, params: unknown[]): { where: string[]; columns: string } {
  const own = ownRowsSql(owner, assurance, params.length + 1);
  params.push(...own.params);
  return own.sql === "" ? { where: [], columns: "" } : { where: [own.sql], columns: `, ${owner} AS owner, ${assurance} AS owner_assurance` };
}

export const NO_SCOPE_STATUS: SourceStatus = {
  status: "unavailable",
  reason: "project or include_all_projects required",
};

const COLUMN_MISSING = "a column is missing: run bulletproof-memory-init to bring the tables up to date";
/** A source failure as a remote-safe status. 42P01 is reported as `table missing`, 42703 as a missing column. */
export function failureStatus(err: unknown, where: string): SourceStatus {
  process.stderr.write(`[past-sessions][${where}] ${rawErrorMessage(err)}\n`);
  const code = err !== null && typeof err === "object" ? (err as { code?: unknown }).code : undefined;
  return { status: "unavailable", reason: code === "42P01" ? "table missing" : code === "42703" ? COLUMN_MISSING : classifyFailure(err) };
}

// ---------- summaries ----------

/** Flatten the string leaves of an scr jsonb value, in document order. */
function flattenStrings(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) for (const v of value) flattenStrings(v, out);
  else if (value !== null && typeof value === "object") for (const v of Object.values(value)) flattenStrings(v, out);
  return out;
}

/** WHERE clauses shared by search and list. Appends bound values to `params`. */
function summaryFilters(scope: ScopeOpts, params: unknown[]): string[] {
  const where = ["valid_until IS NULL", "review_state <> 'rejected'"];
  if (scope.include_all_projects !== true && scope.project) {
    params.push(scope.project);
    where.push(`project = $${params.length}`);
  }
  if (scope.since) {
    params.push(scope.since);
    where.push(`created_at >= $${params.length}`);
  }
  if (scope.until) {
    params.push(scope.until);
    where.push(`created_at <= $${params.length}`);
  }
  return where;
}

export async function searchSummaries(
  query: string,
  scope: ScopeOpts,
  limit: number,
  hide: Hide = (t) => t
): Promise<{ hits: SessionHit[]; status: SourceStatus }> {
  if (!hasScope(scope)) return { hits: [], status: { ...NO_SCOPE_STATUS } };
  if (query.trim() === "") return { hits: [], status: { status: "searched" } };

  const params: unknown[] = [query];
  const own = ownSessions("owner", "owner_assurance", params);
  const where = ["scr_tsv @@ websearch_to_tsquery('english', $1)", ...summaryFilters(scope, params), ...own.where];
  params.push(clamp(limit, SEARCH_LIMIT_DEFAULT, SEARCH_LIMIT_MAX));
  const sql =
    `SELECT session_id, project, created_at, scr, ` +
    `ts_rank(scr_tsv, websearch_to_tsquery('english', $1)) AS score${own.columns} ` +
    `FROM memory.session_concepts ` +
    `WHERE ${where.join(" AND ")} ` +
    `ORDER BY score DESC, created_at DESC ` +
    `LIMIT $${params.length}`;

  try {
    const rows = await inColdReadOnlyTransaction(PG_TIMEOUT_MS, async (q) => ownRows((await q(sql, params)).rows));
    const terms = queryTerms(query);
    const hits: SessionHit[] = rows.map((row) => ({
      session_id: String(row.session_id),
      project: maskText(String(row.project ?? "")).text,
      date: toIsoDate(row.created_at),
      source: "summary",
      turn: null,
      snippet: snippetAround(hide(maskText(flattenStrings(row.scr).join("\n")).text), terms),
      score: Number(row.score) || 0,
    }));
    return { hits, status: { status: "searched" } };
  } catch (err) {
    return { hits: [], status: failureStatus(err, "summaries") };
  }
}

export async function listSummarySessions(
  scope: ScopeOpts,
  limit: number
): Promise<{ rows: { session_id: string; project: string; date: string }[]; status: SourceStatus }> {
  if (!hasScope(scope)) return { rows: [], status: { ...NO_SCOPE_STATUS } };

  const params: unknown[] = [];
  const own = ownSessions("owner", "owner_assurance", params);
  const where = [...summaryFilters(scope, params), ...own.where];
  params.push(clamp(limit, LIST_LIMIT_DEFAULT, LIST_LIMIT_MAX));
  const sql =
    `SELECT session_id, project, created_at${own.columns} ` +
    `FROM memory.session_concepts ` +
    `WHERE ${where.join(" AND ")} ` +
    `ORDER BY created_at DESC ` +
    `LIMIT $${params.length}`;

  try {
    const rows = await inColdReadOnlyTransaction(PG_TIMEOUT_MS, async (q) => ownRows((await q(sql, params)).rows));
    return {
      rows: rows.map((row) => ({
        session_id: String(row.session_id),
        project: maskText(String(row.project ?? "")).text,
        date: toIsoDate(row.created_at),
      })),
      status: { status: "searched" },
    };
  } catch (err) {
    return { rows: [], status: failureStatus(err, "summaries") };
  }
}
