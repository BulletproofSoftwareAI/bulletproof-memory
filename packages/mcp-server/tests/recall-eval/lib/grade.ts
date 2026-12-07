// tests/recall-eval/lib/grade.ts — per-question grading
// (see tests/recall-eval/README.md).
//
// Phrase groups first (every phrase of one group in the same item), then the
// judge, then the stale rule for stale-group passes.

import { judgeCutItems, type Judge } from "./judge.js";
import type { Item, Question, QuestionResult } from "./types.js";

/** Lowercase and collapse runs of whitespace to one space (trimmed). */
export function normalise(s: string): string {
  return s.toLowerCase().replace(/\s+/g, " ").trim();
}

// Session text (snippet, read) is masked by the past-session tools, yet it is
// matched literally: question validation rejects any phrase that masking would
// change, so a valid phrase reads the same in masked text.
function itemHas(item: Item, phrase: string): boolean {
  return normalise(item.text).includes(normalise(phrase));
}

/** `n` of the first item (list order) containing every phrase of any one group. */
export function phraseAnswer(items: Item[], phrases: string[][]): number | null {
  for (const item of items) {
    if (phrases.some((group) => group.every((p) => itemHas(item, p)))) return item.n;
  }
  return null;
}

/**
 * The stale rule. Recall answer at rank k: true if a recall item ranked above k
 * carries a stale phrase. Session answer or none: true if any recall item does.
 */
export function staleHit(items: Item[], answeringN: number | null, stalePhrases: string[]): boolean {
  const answering = answeringN === null ? undefined : items.find((it) => it.n === answeringN);
  const limit = answering?.kind === "recall" ? answering.rank : Number.POSITIVE_INFINITY;
  return items.some(
    (it) => it.kind === "recall" && it.rank < limit && stalePhrases.some((p) => itemHas(it, p)),
  );
}

export async function gradeQuestion(
  q: Question,
  items: Item[],
  judge: Judge | null,
): Promise<Pick<QuestionResult, "outcome" | "grader" | "answering_item" | "stale_hit" | "reason" | "judge_cut">> {
  let result: Pick<QuestionResult, "outcome" | "grader" | "answering_item" | "stale_hit" | "reason" | "judge_cut">;

  const n = phraseAnswer(items, q.answer.phrases);
  if (n !== null) {
    result = { outcome: "pass", grader: "phrase", answering_item: n, stale_hit: false };
  } else if (judge === null) {
    return { outcome: "fail", grader: "phrase", answering_item: null, stale_hit: false, reason: "phrase-only" };
  } else {
    let v: Awaited<ReturnType<Judge>>;
    try {
      v = await judge(q, items);
    } catch (err) {
      v = { error: `judge threw: ${(err as Error).message}` };
    }
    // Items the judge saw cut or omitted; recorded only when there are any.
    const cut = judgeCutItems(items, q);
    const judgeCut = cut.length > 0 ? { judge_cut: cut } : {};
    if ("error" in v) {
      return { outcome: "ungraded", grader: null, answering_item: null, stale_hit: false, reason: v.error, ...judgeCut };
    }
    result = {
      outcome: v.verdict,
      grader: "judge",
      answering_item: v.answering_item,
      stale_hit: false,
      reason: v.reason,
      ...judgeCut,
    };
  }

  if (q.group === "stale" && result.outcome === "pass") {
    if (staleHit(items, result.answering_item, q.answer.stale_phrases ?? [])) {
      result = { ...result, outcome: "fail", stale_hit: true, reason: "stale-hit" };
    }
  }
  return result;
}
