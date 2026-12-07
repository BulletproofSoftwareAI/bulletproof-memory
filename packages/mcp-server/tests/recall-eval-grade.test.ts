// tests/recall-eval-grade.test.ts — recall test set (grading).
//
// Drives tests/recall-eval/lib/grade.ts. Every fixture is SYNTHETIC
// (example.com, EXAMPLE placeholders). Never paste real memory or transcript
// text into this file.

import { describe, it, expect, vi } from "vitest";
import { normalise, phraseAnswer, staleHit, gradeQuestion } from "./recall-eval/lib/grade.js";
import type { Judge } from "./recall-eval/lib/judge.js";
import type { Item, Question } from "./recall-eval/lib/types.js";

function item(n: number, kind: Item["kind"], rank: number, text: string): Item {
  return { n, kind, rank, text };
}

function q(overrides: Partial<Question> = {}): Question {
  return {
    id: "RE-X",
    group: "decision",
    query: "which relay host did we settle on for EXAMPLE",
    scope: { project: "example-project" },
    answer: { summary: "The EXAMPLE relay runs on relay.example.com.", phrases: [["relay.example.com"]] },
    origin: "memory EXAMPLE-0001",
    verified_on: "2026-12-07",
    approved: true,
    ...overrides,
  };
}

function staleQ(phrases: string[][], stale: string[]): Question {
  return q({ group: "stale", answer: { summary: "EXAMPLE moved to 9443.", phrases, stale_phrases: stale } });
}

describe("normalise", () => {
  it("lowercases and collapses whitespace", () => {
    expect(normalise("  Alpha \n\t BETA  ")).toBe("alpha beta");
  });
});

describe("phraseAnswer", () => {
  it("phrase group must match within one item", () => {
    const items = [
      item(1, "recall", 1, "EXAMPLE alpha only"),
      item(2, "recall", 2, "EXAMPLE beta only"),
      item(3, "recall", 3, "EXAMPLE Alpha  BETA together"),
    ];
    expect(phraseAnswer(items.slice(0, 2), [["alpha", "beta"]])).toBeNull();
    expect(phraseAnswer(items, [["alpha", "beta"]])).toBe(3);
  });

  it("first matching item wins in list order", () => {
    const items = [
      item(1, "recall", 1, "EXAMPLE nothing here"),
      item(2, "recall", 2, "EXAMPLE gamma"),
      item(3, "snippet", 1, "EXAMPLE delta epsilon"),
      item(4, "read", 1, "EXAMPLE gamma again"),
    ];
    expect(phraseAnswer(items, [["delta", "epsilon"], ["gamma"]])).toBe(2);
  });

  it("matches session text literally: a masked token never stands in for a phrase", () => {
    // Validation rejects phrases that masking would change; a masked [EMAIL]
    // could be any address, so it must not match one.
    const phrases = [["ops@example.com", "pager"]];
    expect(phraseAnswer([item(1, "snippet", 1, "EXAMPLE pager goes to [EMAIL]")], phrases)).toBeNull();
    expect(phraseAnswer([item(1, "read", 1, "EXAMPLE pager goes to [EMAIL]")], phrases)).toBeNull();
    expect(phraseAnswer([item(1, "snippet", 1, "EXAMPLE pager goes to ops@example.com")], phrases)).toBe(1);
  });
});

describe("staleHit", () => {
  const items = [
    item(1, "recall", 1, "EXAMPLE dashboard on 8080"),
    item(2, "recall", 2, "EXAMPLE dashboard moved to 9443"),
    item(3, "snippet", 1, "EXAMPLE session says 9443"),
  ];

  it("is true only for recall items ranked above a recall answer", () => {
    expect(staleHit(items, 2, ["8080"])).toBe(true);
    expect(staleHit(items, 1, ["8080"])).toBe(false);
  });

  it("checks every recall item when the answer is session text or unknown", () => {
    expect(staleHit(items, 3, ["8080"])).toBe(true);
    expect(staleHit(items, null, ["8080"])).toBe(true);
    expect(staleHit(items, 3, ["1234"])).toBe(false);
  });
});

describe("gradeQuestion", () => {
  it("passes with grader phrase without calling the judge", async () => {
    const judge = vi.fn<Judge>();
    const r = await gradeQuestion(q(), [item(1, "recall", 1, "EXAMPLE relay is relay.example.com")], judge);
    expect(r).toMatchObject({ outcome: "pass", grader: "phrase", answering_item: 1, stale_hit: false });
    expect(judge).toHaveBeenCalledTimes(0);
  });

  it("falls back to the judge and records its answering_item", async () => {
    const judge = vi.fn<Judge>(async () => ({ verdict: "pass", answering_item: 2, reason: "item 2 names the relay" }));
    const items = [item(1, "recall", 1, "EXAMPLE unrelated"), item(2, "recall", 2, "EXAMPLE the relay box")];
    const r = await gradeQuestion(q(), items, judge);
    expect(r).toMatchObject({ outcome: "pass", grader: "judge", answering_item: 2, stale_hit: false });
    expect(judge).toHaveBeenCalledTimes(1);
  });

  it("records a judge fail as fail with grader judge", async () => {
    const judge: Judge = async () => ({ verdict: "fail", answering_item: null, reason: "not present" });
    const r = await gradeQuestion(q(), [item(1, "recall", 1, "EXAMPLE unrelated")], judge);
    expect(r).toMatchObject({ outcome: "fail", grader: "judge", answering_item: null, reason: "not present" });
  });

  it("judge error gives ungraded, never fail", async () => {
    const erroring: Judge = async () => ({ error: "ollama unreachable" });
    const r = await gradeQuestion(q(), [item(1, "recall", 1, "EXAMPLE unrelated")], erroring);
    expect(r).toMatchObject({ outcome: "ungraded", grader: null, answering_item: null, reason: "ollama unreachable" });
    const throwing: Judge = async () => {
      throw new Error("boom");
    };
    const t = await gradeQuestion(q(), [item(1, "recall", 1, "EXAMPLE unrelated")], throwing);
    expect(t.outcome).toBe("ungraded");
  });

  it("no judge and no phrase match gives fail with reason phrase-only", async () => {
    const r = await gradeQuestion(q(), [item(1, "recall", 1, "EXAMPLE unrelated")], null);
    expect(r).toMatchObject({ outcome: "fail", answering_item: null, stale_hit: false, reason: "phrase-only" });
  });

  it("stale: a stale phrase in a higher-ranked recall item fails the question", async () => {
    const items = [item(1, "recall", 1, "EXAMPLE dashboard on 8080"), item(2, "recall", 2, "EXAMPLE now on 9443")];
    const r = await gradeQuestion(staleQ([["9443"]], ["8080"]), items, null);
    expect(r).toMatchObject({ outcome: "fail", grader: "phrase", answering_item: 2, stale_hit: true });
  });

  it("stale phrase in the answering item does not fail", async () => {
    const items = [item(1, "recall", 1, "EXAMPLE dashboard was 8080, now 9443"), item(2, "recall", 2, "EXAMPLE 8080")];
    const r = await gradeQuestion(staleQ([["9443"]], ["8080"]), items, null);
    expect(r).toMatchObject({ outcome: "pass", answering_item: 1, stale_hit: false });
  });

  it("stale: an answer found only in session text fails when any recall item carries a stale phrase", async () => {
    const items = [
      item(1, "recall", 1, "EXAMPLE unrelated"),
      item(2, "recall", 2, "EXAMPLE dashboard on 8080"),
      item(3, "snippet", 1, "EXAMPLE moved to 9443"),
    ];
    const r = await gradeQuestion(staleQ([["9443"]], ["8080"]), items, null);
    expect(r).toMatchObject({ outcome: "fail", answering_item: 3, stale_hit: true });
  });

  it("stale: a stale phrase only in snippet or read text does not fail a recall-1 answer", async () => {
    const items = [
      item(1, "recall", 1, "EXAMPLE now on 9443"),
      item(2, "snippet", 1, "EXAMPLE dashboard on 8080"),
      item(3, "read", 1, "EXAMPLE dashboard on 8080"),
    ];
    const r = await gradeQuestion(staleQ([["9443"]], ["8080"]), items, null);
    expect(r).toMatchObject({ outcome: "pass", answering_item: 1, stale_hit: false });
  });

  it("stale: a judge pass at recall rank k fails when a recall item above k is stale", async () => {
    const items = [
      item(1, "recall", 1, "EXAMPLE unrelated"),
      item(2, "recall", 2, "EXAMPLE dashboard on 8080"),
      item(3, "recall", 3, "EXAMPLE the dashboard port changed"),
      item(4, "recall", 4, "EXAMPLE 8080 again"),
    ];
    const judgeAt = (k: number): Judge => async () => ({ verdict: "pass", answering_item: k, reason: `item ${k}` });
    const r = await gradeQuestion(staleQ([["9443"]], ["8080"]), items, judgeAt(3));
    expect(r).toMatchObject({ outcome: "fail", grader: "judge", answering_item: 3, stale_hit: true, reason: "stale-hit" });
    // Control: the stale items are ranked 2 and 4, so an answer at rank 2 passes.
    const ok = await gradeQuestion(staleQ([["9443"]], ["8080"]), items, judgeAt(2));
    expect(ok).toMatchObject({ outcome: "pass", grader: "judge", answering_item: 2, stale_hit: false });
  });

  it("stale: a judge pass with answering_item null fails when any recall item is stale", async () => {
    const items = [
      item(1, "recall", 1, "EXAMPLE the dashboard port changed"),
      item(2, "snippet", 1, "EXAMPLE unrelated"),
      item(3, "recall", 2, "EXAMPLE dashboard on 8080"),
    ];
    const judge: Judge = async () => ({ verdict: "pass", answering_item: null, reason: "answered" });
    const r = await gradeQuestion(staleQ([["9443"]], ["8080"]), items, judge);
    expect(r).toMatchObject({ outcome: "fail", grader: "judge", answering_item: null, stale_hit: true });
    const clean = await gradeQuestion(staleQ([["9443"]], ["8080"]), items.slice(0, 2), judge);
    expect(clean).toMatchObject({ outcome: "pass", grader: "judge", answering_item: null, stale_hit: false });
  });

  it("judge_cut lists the items the judge saw cut, only when the judge was consulted", async () => {
    const longRead = item(2, "read", 1, "EXAMPLE ".repeat(1500));
    const items = [item(1, "recall", 1, "EXAMPLE unrelated"), longRead];
    const judge: Judge = async () => ({ verdict: "fail", answering_item: null, reason: "not present" });
    expect((await gradeQuestion(q(), items, judge)).judge_cut).toEqual([2]);
    // Short items only: the judge saw everything, so no field.
    expect("judge_cut" in (await gradeQuestion(q(), items.slice(0, 1), judge))).toBe(false);
    // Phrase pass: the judge was never consulted.
    const phraseItems = [item(1, "recall", 1, "EXAMPLE relay.example.com"), longRead];
    expect("judge_cut" in (await gradeQuestion(q(), phraseItems, judge))).toBe(false);
    // No judge at all.
    expect("judge_cut" in (await gradeQuestion(q(), items, null))).toBe(false);
  });

  it("a judge fail on cut evidence is a fail (judge_cut still recorded); a judge pass on cut evidence stays a pass", async () => {
    const longRead = item(2, "read", 1, "EXAMPLE ".repeat(1500));
    const items = [item(1, "recall", 1, "EXAMPLE unrelated"), longRead];
    const failing: Judge = async () => ({ verdict: "fail", answering_item: null, reason: "not present" });
    expect(await gradeQuestion(q(), items, failing)).toEqual({
      outcome: "fail",
      grader: "judge",
      answering_item: null,
      stale_hit: false,
      reason: "not present",
      judge_cut: [2],
    });
    const passing: Judge = async () => ({ verdict: "pass", answering_item: 2, reason: "item 2" });
    expect(await gradeQuestion(q(), items, passing)).toMatchObject({
      outcome: "pass",
      grader: "judge",
      answering_item: 2,
      judge_cut: [2],
    });
    // Control: a fail on uncut evidence is a fail with no judge_cut.
    const uncut = await gradeQuestion(q(), items.slice(0, 1), failing);
    expect(uncut.outcome).toBe("fail");
    expect("judge_cut" in uncut).toBe(false);
  });

  it("stale rule is not applied to non-stale groups", async () => {
    const items = [item(1, "recall", 1, "EXAMPLE old.example.com"), item(2, "recall", 2, "EXAMPLE relay.example.com")];
    const nonStale = q({
      group: "decision",
      answer: { summary: "s", phrases: [["relay.example.com"]], stale_phrases: ["old.example.com"] },
    });
    const r = await gradeQuestion(nonStale, items, null);
    expect(r).toMatchObject({ outcome: "pass", answering_item: 2, stale_hit: false });
  });
});
