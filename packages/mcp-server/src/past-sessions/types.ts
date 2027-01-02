// src/past-sessions/types.ts — shared types and hard caps for past-session search.
//
// Caps are hard limits: tool inputs are clamped to them and can never raise them.

// ---------- caps ----------

export const SEARCH_LIMIT_DEFAULT = 10;
export const SEARCH_LIMIT_MAX = 25;
export const LIST_LIMIT_DEFAULT = 20;
export const LIST_LIMIT_MAX = 100;
export const SNIPPET_CHARS = 300;
export const READ_MAX_TURNS = 20;
export const READ_TURN_CHARS = 2000;
export const READ_MAX_CHARS = 12000;
export const PG_TIMEOUT_MS = 2000;
export const JSONL_BUDGET_MS = 2000;
export const JSONL_MAX_FILES = 1000;
export const JSONL_RECORD_MAX_CHARS = 20000;
export const JSONL_DEFAULT_SINCE_DAYS = 14;
/** A session file larger than this is never read whole by sessions_read (transcript fallback). */
export const READ_FILE_MAX_BYTES = 50 * 1024 * 1024;

// ---------- types ----------

export type SourceName = "summary" | "transcript" | "jsonl";

export interface SourceStatus {
  status: "searched" | "unavailable" | "truncated";
  reason?: string;
  scanned?: number;
}

export type SourcesBlock = Record<SourceName, SourceStatus>;

export interface SessionHit {
  session_id: string;
  project: string;
  date: string;
  source: SourceName;
  turn: number | null;
  snippet: string;
  score: number;
  subagent?: boolean;
}

export interface Turn {
  index: number;
  role: "user" | "assistant";
  text: string;
  timestamp?: string;
}

export interface ScopeOpts {
  project?: string;
  /** `project` is exactly that working directory, not the start of one. */
  exact_project?: boolean;
  include_all_projects?: boolean;
  since?: Date;
  until?: Date;
}

/**
 * Clamp a caller-supplied count to [1, max]. A missing or non-finite value gets `def`;
 * a fractional value is floored. The result never exceeds `max`.
 */
export function clamp(n: number | undefined, def: number, max: number): number {
  const v = typeof n === "number" && Number.isFinite(n) ? Math.floor(n) : def;
  return Math.min(max, Math.max(1, v));
}
