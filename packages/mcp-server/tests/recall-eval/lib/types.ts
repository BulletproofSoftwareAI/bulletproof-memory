// tests/recall-eval/lib/types.ts — shared types for the recall test set
// (see tests/recall-eval/README.md).

export type Group = "decision" | "stale" | "old_chat" | "buried";

export const GROUPS: readonly Group[] = ["decision", "stale", "old_chat", "buried"];

export type Mode = "recall" | "recall+sessions";

export interface Question {
  id: string;
  group: Group;
  query: string;
  scope: { project: string } | { include_all_projects: true };
  answer: { summary: string; phrases: string[][]; stale_phrases?: string[] };
  origin: string;
  verified_on: string;
  approved: boolean;
}

export interface QuestionFile {
  drafting_started_at: string;
  questions: Question[];
}

/**
 * One graded unit of text. `n` is 1-based over the whole list; `rank` is
 * 1-based within its kind.
 */
export interface Item {
  n: number;
  kind: "recall" | "snippet" | "read";
  rank: number;
  text: string;
  memory_id?: string;
  session_id?: string;
  created_at?: string;
  /** Session items: the sessions_search hit's `date`, as the tool returned it. */
  date?: string;
  tags?: string[];
  /** Read items: char offset in `text` where the hit turn's line begins; the judge cut centres on it. */
  focus?: number;
}

export type Outcome = "pass" | "fail" | "ungraded";

export interface QuestionResult {
  id: string;
  group: Group;
  mode: Mode;
  outcome: Outcome;
  grader: "phrase" | "judge" | null;
  answering_item: number | null;
  stale_hit: boolean;
  reason?: string;
  dropped: { memory: number; session: number };
  post_drafting_memory_ids: string[];
  /** Session ids of graded session hits dated on or after the date part of drafting_started_at. */
  post_drafting_session_ids: string[];
  degraded_retries: number;
  session_sources?: Record<string, string>;
  failed_items?: Item[];
  /** Items the judge saw cut or omitted (judge.ts judgeCutItems); set only when non-empty. */
  judge_cut?: number[];
  /** Rerank detail (partial_budget, budget_exhausted) still reported after the retries; the question was graded anyway. */
  ranking_note?: string;
}
