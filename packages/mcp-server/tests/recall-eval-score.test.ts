// tests/recall-eval-score.test.ts — recall test set (scores, gate).
//
// Drives tests/recall-eval/lib/score.ts. Every fixture is SYNTHETIC
// (EXAMPLE ids and collection names). Never paste real memory or transcript
// text into this file.

import { describe, it, expect } from "vitest";
import {
  scoreMode,
  fingerprintsEqual,
  applyGate,
  applyOffOnOffGate,
  formatGate,
  type Fingerprint,
  type ModeScore,
  type RunFile,
  type Tally,
} from "./recall-eval/lib/score.js";
import { GROUPS } from "./recall-eval/lib/types.js";
import type { Group, Mode, Outcome, QuestionResult } from "./recall-eval/lib/types.js";

function result(id: string, group: Group, mode: Mode, outcome: Outcome): QuestionResult {
  return {
    id,
    group,
    mode,
    outcome,
    grader: outcome === "ungraded" ? null : "phrase",
    answering_item: outcome === "pass" ? 1 : null,
    stale_hit: false,
    dropped: { memory: 0, session: 0 },
    post_drafting_memory_ids: [],
    post_drafting_session_ids: [],
    degraded_retries: 0,
  };
}

function tally(pass: number, fail: number, ungraded = 0): Tally {
  return { pass, fail, ungraded, total: pass + fail + ungraded };
}

/** Three questions per group. */
const GROUP_IDS: Record<Group, string[]> = {
  decision: ["RE-001", "RE-002", "RE-003"],
  stale: ["RE-004", "RE-005", "RE-006"],
  old_chat: ["RE-007", "RE-008", "RE-009"],
  buried: ["RE-010", "RE-011", "RE-012"],
};

interface ModeSpec {
  passes: Record<Group, number>;
  ungraded: Partial<Record<Group, number>>;
}

/** Per-group pass counts; each group has 3 questions: passes first, then ungraded, the rest fail. */
function modeScore(passes: Record<Group, number>, ungraded: Partial<Record<Group, number>> = {}): ModeSpec {
  return { passes, ungraded };
}

/** One result per question id for `mode`, matching the spec. */
function modeResults(mode: Mode, spec: ModeSpec): QuestionResult[] {
  return GROUPS.flatMap((g) =>
    GROUP_IDS[g].map((id, i) => {
      const u = spec.ungraded[g] ?? 0;
      const outcome: Outcome = i < spec.passes[g] ? "pass" : i < spec.passes[g] + u ? "ungraded" : "fail";
      return result(id, g, mode, outcome);
    }),
  );
}

function fp(overrides: Partial<Fingerprint> = {}): Fingerprint {
  return {
    collections: { example_hot: 10, example_warm: 20 },
    cold_rows: 100,
    cold_latest_created_at: "2026-12-01T00:00:00.000Z",
    errors: [],
    ...overrides,
  };
}

const IDS = GROUPS.flatMap((g) => GROUP_IDS[g]);
const BASE = { decision: 1, stale: 1, old_chat: 1, buried: 1 };

/** A run whose results match `specs`; `scores` holds the matching stored tallies. */
function run(specs: Partial<Record<Mode, ModeSpec>>, overrides: Partial<RunFile> = {}): RunFile {
  const results: QuestionResult[] = [];
  const scores: Partial<Record<Mode, ModeScore>> = {};
  for (const m of Object.keys(specs) as Mode[]) {
    const rs = modeResults(m, specs[m]!);
    results.push(...rs);
    scores[m] = scoreMode(rs, m);
  }
  return {
    at: "2026-12-07T00:00:00.000Z",
    label: "example",
    git_commit: "0000000",
    mode: "both",
    question_ids: [...IDS],
    fingerprint: fp(),
    fingerprint_after: fp(),
    scores,
    results,
    recorder_counts: {},
    guard: { passed: {}, blocked: {}, escapes: 0 },
    pg: { reads: 0, refused: 0 },
    notes: [],
    ...overrides,
  };
}

/** A run carrying both modes: `recall` as given, `recall+sessions` at BASE (unchanged between runs). */
function withSessions(recall: ModeSpec, overrides: Partial<RunFile> = {}): RunFile {
  return run({ recall, "recall+sessions": modeScore(BASE) }, overrides);
}

const OPEN = { requireSameFingerprint: false };
const STRICT = { requireSameFingerprint: true };

describe("scoreMode", () => {
  it("tallies per group and total, and complete is false when any question is ungraded", () => {
    const results = [
      result("RE-001", "decision", "recall", "pass"),
      result("RE-002", "decision", "recall", "fail"),
      result("RE-003", "stale", "recall", "pass"),
      result("RE-004", "buried", "recall", "ungraded"),
      // Other mode: must not be counted.
      result("RE-001", "decision", "recall+sessions", "fail"),
    ];
    const s = scoreMode(results, "recall");
    expect(s.groups.decision).toEqual(tally(1, 1));
    expect(s.groups.stale).toEqual(tally(1, 0));
    expect(s.groups.old_chat).toEqual(tally(0, 0));
    expect(s.groups.buried).toEqual(tally(0, 0, 1));
    expect(s.total).toEqual(tally(2, 1, 1));
    expect(s.complete).toBe(false);

    const sessions = scoreMode(results, "recall+sessions");
    expect(sessions.total).toEqual(tally(0, 1));
    expect(sessions.complete).toBe(true);
  });
});

describe("fingerprintsEqual", () => {
  it("is true for identical fingerprints regardless of key order", () => {
    const b = fp({ collections: { example_warm: 20, example_hot: 10 } });
    expect(fingerprintsEqual(fp(), b)).toBe(true);
  });

  it("treats a missing collection as different", () => {
    const withExtra = fp({ collections: { example_hot: 10, example_warm: 20, example_long: 0 } });
    expect(fingerprintsEqual(fp(), withExtra)).toBe(false);
    expect(fingerprintsEqual(withExtra, fp())).toBe(false);
    // Present but unreadable (null) on one side is still a mismatch.
    const nulled = fp({ collections: { example_hot: 10, example_warm: null } });
    expect(fingerprintsEqual(fp(), nulled)).toBe(false);
  });

  it("detects count, cold row and latest created_at changes", () => {
    expect(fingerprintsEqual(fp(), fp({ collections: { example_hot: 11, example_warm: 20 } }))).toBe(false);
    expect(fingerprintsEqual(fp(), fp({ cold_rows: 101 }))).toBe(false);
    expect(fingerprintsEqual(fp(), fp({ cold_latest_created_at: "2026-12-02T00:00:00.000Z" }))).toBe(false);
  });

  it("treats null on both sides (no cold tier) as equal", () => {
    const noCold = fp({ cold_rows: null, cold_latest_created_at: null });
    expect(fingerprintsEqual(noCold, { ...noCold })).toBe(true);
  });

  it("is false when either side recorded a read error, even if both values are null", () => {
    const unread = fp({ collections: { example_hot: null }, cold_rows: null, cold_latest_created_at: null });
    const failed = { ...unread, errors: ["example_hot: count failed"] };
    expect(fingerprintsEqual(unread, { ...unread })).toBe(true);
    expect(fingerprintsEqual(failed, { ...failed })).toBe(false);
    expect(fingerprintsEqual(unread, failed)).toBe(false);
    expect(fingerprintsEqual(failed, unread)).toBe(false);
    expect(fingerprintsEqual(fp({ errors: ["cold: query failed"] }), fp())).toBe(false);
  });

  it("a missing or non-object collections field on either side is false, without throwing", () => {
    const { collections: _dropped, ...rest } = fp();
    const missing = rest as Fingerprint;
    for (const broken of [
      missing,
      fp({ collections: null as unknown as Fingerprint["collections"] }),
      fp({ collections: "none" as unknown as Fingerprint["collections"] }),
      fp({ collections: 7 as unknown as Fingerprint["collections"] }),
      fp({ collections: [10, 20] as unknown as Fingerprint["collections"] }),
    ]) {
      expect(() => fingerprintsEqual(broken, fp())).not.toThrow();
      expect(() => fingerprintsEqual(fp(), broken)).not.toThrow();
      expect(fingerprintsEqual(broken, fp())).toBe(false);
      expect(fingerprintsEqual(fp(), broken)).toBe(false);
      expect(fingerprintsEqual(broken, { ...broken })).toBe(false);
    }
  });

  it("a missing or non-array errors field counts as an error, without throwing", () => {
    const { errors: _dropped, ...rest } = fp();
    const missing = rest as Fingerprint;
    for (const broken of [missing, fp({ errors: null as unknown as string[] }), fp({ errors: "none" as unknown as string[] })]) {
      expect(() => fingerprintsEqual(broken, fp())).not.toThrow();
      expect(fingerprintsEqual(broken, fp())).toBe(false);
      expect(fingerprintsEqual(fp(), broken)).toBe(false);
      expect(fingerprintsEqual(broken, { ...broken })).toBe(false);
    }
  });
});

describe("applyGate", () => {
  it("gate PASS: recall total up by 1 and no group down; recall+sessions groups equal", () => {
    const off = run({ recall: modeScore(BASE), "recall+sessions": modeScore(BASE) });
    const on = run({ recall: modeScore({ ...BASE, stale: 2 }), "recall+sessions": modeScore(BASE) });
    const v = applyGate(off, on, STRICT);
    expect(v.verdict).toBe("PASS");
    expect(v.exit).toBe(0);
    // Every group plus total, in both modes.
    expect(v.lines).toHaveLength(10);
    expect(v.lines.every((l) => l.ok)).toBe(true);
    expect(v.lines.find((l) => l.mode === "recall" && l.group === "total")).toEqual({
      mode: "recall",
      group: "total",
      off: 4,
      on: 5,
      ok: true,
    });
  });

  it("gate FAIL: recall total up but one group down", () => {
    const off = run({ recall: modeScore(BASE), "recall+sessions": modeScore(BASE) });
    const on = run({
      recall: modeScore({ decision: 0, stale: 3, old_chat: 1, buried: 1 }),
      "recall+sessions": modeScore(BASE),
    });
    const v = applyGate(off, on, STRICT);
    expect(v.verdict).toBe("FAIL");
    expect(v.exit).toBe(1);
    const decision = v.lines.find((l) => l.mode === "recall" && l.group === "decision");
    expect(decision).toEqual({ mode: "recall", group: "decision", off: 1, on: 0, ok: false });
    expect(v.lines.find((l) => l.mode === "recall" && l.group === "total")?.ok).toBe(true);
  });

  it("gate FAIL: recall total equal (not up)", () => {
    const off = run({ recall: modeScore(BASE), "recall+sessions": modeScore(BASE) });
    const on = run({ recall: modeScore(BASE), "recall+sessions": modeScore(BASE) });
    const v = applyGate(off, on, STRICT);
    expect(v.verdict).toBe("FAIL");
    expect(v.exit).toBe(1);
    expect(v.lines.find((l) => l.mode === "recall" && l.group === "total")?.ok).toBe(false);
    expect(v.lines.filter((l) => !l.ok)).toHaveLength(1);
  });

  it("gate FAIL: recall+sessions group down while recall passes", () => {
    const off = run({ recall: modeScore(BASE), "recall+sessions": modeScore(BASE) });
    const on = run({
      recall: modeScore({ ...BASE, buried: 2 }),
      "recall+sessions": modeScore({ ...BASE, old_chat: 0, buried: 3 }),
    });
    const v = applyGate(off, on, STRICT);
    expect(v.verdict).toBe("FAIL");
    expect(v.exit).toBe(1);
    expect(v.lines.filter((l) => l.mode === "recall").every((l) => l.ok)).toBe(true);
    const failing = v.lines.filter((l) => !l.ok);
    expect(failing).toEqual([{ mode: "recall+sessions", group: "old_chat", off: 1, on: 0, ok: false }]);
  });

  it("recall+sessions alone is REFUSED: mode recall is required in both runs", () => {
    const off = run({ "recall+sessions": modeScore(BASE) }, { mode: "recall+sessions" });
    const on = run({ "recall+sessions": modeScore({ ...BASE, stale: 2 }) }, { mode: "recall+sessions" });
    for (const opts of [STRICT, OPEN]) {
      const v = applyGate(off, on, opts);
      expect(v.verdict).toBe("REFUSED");
      expect(v.exit).toBe(2);
      expect(v.reason).toMatch(/mode recall missing/);
      expect(v.lines).toEqual([]);
    }
  });

  it("REFUSED unless both modes are present in both runs", () => {
    const recallOnly = (stale: number) => run({ recall: modeScore({ ...BASE, stale }) }, { mode: "recall" });
    for (const opts of [STRICT, OPEN]) {
      const v = applyGate(recallOnly(1), recallOnly(2), opts);
      expect(v).toMatchObject({ verdict: "REFUSED", exit: 2, lines: [] });
      expect(v.reason).toMatch(/mode recall\+sessions missing from the off and on run/);
    }
    const both = withSessions(modeScore({ ...BASE, stale: 2 }));
    expect(applyGate(recallOnly(1), both, STRICT).reason).toMatch(/mode recall\+sessions missing from the off run/);
    expect(applyGate(withSessions(modeScore(BASE)), recallOnly(2), STRICT).reason).toMatch(/mode recall\+sessions missing from the on run/);
    // Control: the same recall counts with both modes present pass.
    expect(applyGate(withSessions(modeScore(BASE)), both, STRICT).verdict).toBe("PASS");
  });

  it("REFUSED when mode recall is missing from one run only", () => {
    const both = run({ recall: modeScore(BASE), "recall+sessions": modeScore(BASE) });
    const sessionsOnly = run({ "recall+sessions": modeScore(BASE) }, { mode: "recall+sessions" });
    expect(applyGate(both, sessionsOnly, STRICT)).toMatchObject({ verdict: "REFUSED", exit: 2 });
    expect(applyGate(both, sessionsOnly, STRICT).reason).toMatch(/mode recall missing from the on run/);
    expect(applyGate(sessionsOnly, both, STRICT).reason).toMatch(/mode recall missing from the off run/);
  });

  it("never trusts stored scores: a stored PASS over FAIL results gives FAIL", () => {
    const off = withSessions(modeScore(BASE));
    const on = withSessions(modeScore(BASE));
    // The stored tally claims stale went up; the results say it did not.
    on.scores = { recall: scoreMode(modeResults("recall", modeScore({ ...BASE, stale: 3 })), "recall") };
    const v = applyGate(off, on, STRICT);
    expect(v.verdict).toBe("FAIL");
    expect(v.lines.find((l) => l.group === "total")).toEqual({ mode: "recall", group: "total", off: 4, on: 4, ok: false });
  });

  it("never trusts stored scores: a stored complete tally over ungraded results is REFUSED", () => {
    const off = withSessions(modeScore(BASE));
    const on = withSessions(modeScore({ ...BASE, stale: 2 }, { buried: 1 }));
    on.scores = { recall: scoreMode(modeResults("recall", modeScore({ ...BASE, stale: 2 })), "recall") };
    expect(on.scores.recall!.complete).toBe(true);
    const v = applyGate(off, on, STRICT);
    expect(v.verdict).toBe("REFUSED");
    expect(v.reason).toMatch(/ungraded/);
  });

  it("scores from results even when stored scores are absent", () => {
    const off = withSessions(modeScore(BASE), { scores: {} });
    const on = withSessions(modeScore({ ...BASE, stale: 2 }), { scores: {} });
    expect(applyGate(off, on, STRICT).verdict).toBe("PASS");
  });

  it("REFUSED unless each mode has exactly one result per question id", () => {
    const off = withSessions(modeScore(BASE));
    const better = () => withSessions(modeScore({ ...BASE, stale: 2 }));
    expect(applyGate(off, better(), STRICT).verdict).toBe("PASS");

    const missing = better();
    missing.results = missing.results.filter((r) => r.id !== "RE-012");
    expect(applyGate(off, missing, STRICT)).toMatchObject({ verdict: "REFUSED", exit: 2, lines: [] });
    expect(applyGate(off, missing, STRICT).reason).toContain("RE-012");

    const extra = better();
    extra.results.push(result("RE-099", "buried", "recall", "pass"));
    expect(applyGate(off, extra, STRICT).verdict).toBe("REFUSED");
    expect(applyGate(off, extra, STRICT).reason).toContain("RE-099");

    const duplicate = better();
    duplicate.results.push(result("RE-005", "stale", "recall", "pass"));
    expect(applyGate(off, duplicate, STRICT).verdict).toBe("REFUSED");
    expect(applyGate(off, duplicate, STRICT).reason).toContain("RE-005");

    // The off run is checked too.
    const offMissing = withSessions(modeScore(BASE));
    offMissing.results = offMissing.results.slice(1);
    expect(applyGate(offMissing, better(), STRICT).verdict).toBe("REFUSED");
  });

  it("REFUSED when a stored score names a mode with no results", () => {
    const off = run({ recall: modeScore(BASE) }, { mode: "recall" });
    const on = run({ recall: modeScore({ ...BASE, stale: 2 }) }, { mode: "recall" });
    const claimed = scoreMode(modeResults("recall+sessions", modeScore(BASE)), "recall+sessions");
    off.scores["recall+sessions"] = claimed;
    on.scores["recall+sessions"] = claimed;
    const v = applyGate(off, on, STRICT);
    expect(v.verdict).toBe("REFUSED");
    expect(v.reason).toContain("recall+sessions");
  });

  it("REFUSED, without throwing, on a result with an unknown mode, group or outcome", () => {
    const off = withSessions(modeScore(BASE));
    const bad: Array<Partial<QuestionResult>> = [
      { mode: "sessions" as Mode },
      { group: "other" as Group },
      { outcome: "maybe" as Outcome },
    ];
    for (const change of bad) {
      const on = withSessions(modeScore({ ...BASE, stale: 2 }));
      on.results[0] = { ...on.results[0], ...change };
      expect(() => applyGate(off, on, STRICT)).not.toThrow();
      expect(applyGate(off, on, STRICT).verdict).toBe("REFUSED");
    }
    const nullResult = withSessions(modeScore({ ...BASE, stale: 2 }));
    nullResult.results[0] = null as unknown as QuestionResult;
    expect(() => applyGate(off, nullResult, STRICT)).not.toThrow();
    expect(applyGate(off, nullResult, STRICT).verdict).toBe("REFUSED");
  });

  it("REFUSED when off's question ids are a strict subset of on's (id-set size check)", () => {
    const off = withSessions(modeScore(BASE));
    // RE-012 is a buried fail in BASE; dropping it leaves off's pass counts unchanged.
    off.question_ids = IDS.filter((id) => id !== "RE-012");
    off.results = off.results.filter((r) => r.id !== "RE-012");
    const on = withSessions(modeScore({ ...BASE, stale: 2 }));
    const v = applyGate(off, on, STRICT);
    expect(v.verdict).toBe("REFUSED");
    expect(v.reason).toMatch(/question id/);
  });

  it("VOID on a guard escape in either run, in gate and compare mode alike", () => {
    const off = () => withSessions(modeScore(BASE));
    const on = () => withSessions(modeScore({ ...BASE, stale: 2 }));
    const escaped = (r: RunFile, n: number) => ({ ...r, guard: { ...r.guard, escapes: n } });
    for (const opts of [STRICT, OPEN]) {
      expect(applyGate(escaped(off(), 1), on(), opts)).toEqual({ verdict: "VOID", reason: "guard escape", lines: [], exit: 2 });
      expect(applyGate(off(), escaped(on(), 2), opts)).toEqual({ verdict: "VOID", reason: "guard escape", lines: [], exit: 2 });
    }
    // Control: zero escapes in both runs passes.
    expect(applyGate(off(), on(), OPEN).verdict).toBe("PASS");
    // A missing guard block cannot prove zero escapes.
    const noGuard = { ...on(), guard: undefined } as unknown as RunFile;
    expect(applyGate(off(), noGuard, OPEN)).toMatchObject({ verdict: "VOID", reason: "guard escape" });
    // A guard escape is named even when the fingerprint also changed.
    const both = escaped(withSessions(modeScore({ ...BASE, stale: 2 }), { fingerprint_after: fp({ cold_rows: 1 }) }), 1);
    expect(applyGate(off(), both, STRICT).reason).toBe("guard escape");
  });

  it("VOID when either run has pg.refused > 0, in gate and compare mode alike", () => {
    const off = () => withSessions(modeScore(BASE));
    const on = () => withSessions(modeScore({ ...BASE, stale: 2 }));
    const refusedPg = (r: RunFile, n: number) => ({ ...r, pg: { reads: 3, refused: n } });
    const want = { verdict: "VOID", reason: "postgres refused a statement", lines: [], exit: 2 };
    for (const opts of [STRICT, OPEN]) {
      expect(applyGate(refusedPg(off(), 1), on(), opts)).toEqual(want);
      expect(applyGate(off(), refusedPg(on(), 4), opts)).toEqual(want);
    }
    // Control: reads with no refusal pass.
    expect(applyGate(refusedPg(off(), 0), refusedPg(on(), 0), STRICT).verdict).toBe("PASS");
    // A guard escape is still named first.
    const escaped = { ...refusedPg(on(), 1), guard: { passed: {}, blocked: {}, escapes: 1 } };
    expect(applyGate(off(), escaped, STRICT).reason).toBe("guard escape");
  });

  it("gate REFUSED on an ungraded question", () => {
    const off = run({ recall: modeScore(BASE), "recall+sessions": modeScore(BASE) });
    const on = run({
      recall: modeScore({ ...BASE, stale: 2 }),
      "recall+sessions": modeScore(BASE, { buried: 1 }),
    });
    const v = applyGate(off, on, STRICT);
    expect(v.verdict).toBe("REFUSED");
    expect(v.exit).toBe(2);
    expect(v.reason).toContain("recall+sessions");
    expect(v.lines).toEqual([]);
  });

  it("REFUSED on different question ids", () => {
    const off = run({ recall: modeScore(BASE), "recall+sessions": modeScore(BASE) });
    const on = run(
      { recall: modeScore({ ...BASE, stale: 2 }), "recall+sessions": modeScore(BASE) },
      { question_ids: ["RE-001", "RE-002", "RE-099"] },
    );
    const v = applyGate(off, on, STRICT);
    expect(v.verdict).toBe("REFUSED");
    expect(v.exit).toBe(2);
    expect(v.lines).toEqual([]);
  });

  it("same question ids in a different order are not refused", () => {
    const off = withSessions(modeScore(BASE));
    const on = withSessions(modeScore({ ...BASE, stale: 2 }), { question_ids: [...IDS].reverse() });
    expect(applyGate(off, on, STRICT).verdict).toBe("PASS");
  });

  it("different id sets win over an incomplete mode (check order)", () => {
    const off = withSessions(modeScore(BASE, { decision: 1 }));
    const on = withSessions(modeScore(BASE), { question_ids: ["RE-001"] });
    const v = applyGate(off, on, STRICT);
    expect(v.verdict).toBe("REFUSED");
    expect(v.reason).toMatch(/question id/);
  });

  it("REFUSED when a mode is present in only one run", () => {
    const off = run({ recall: modeScore(BASE), "recall+sessions": modeScore(BASE) });
    const on = run({ recall: modeScore({ ...BASE, stale: 2 }) }, { mode: "recall" });
    const v = applyGate(off, on, STRICT);
    expect(v.verdict).toBe("REFUSED");
    expect(v.exit).toBe(2);
    expect(v.reason).toContain("recall+sessions");
  });

  it("REFUSED when neither run has a scored mode", () => {
    const v = applyGate(run({}), run({}), STRICT);
    expect(v.verdict).toBe("REFUSED");
    expect(v.exit).toBe(2);
  });

  it("gate VOID when fingerprints differ and requireSameFingerprint", () => {
    const off = run({ recall: modeScore(BASE), "recall+sessions": modeScore(BASE) });
    const on = run(
      { recall: modeScore({ ...BASE, stale: 2 }), "recall+sessions": modeScore(BASE) },
      { fingerprint_after: fp({ cold_rows: 101 }) },
    );
    const v = applyGate(off, on, STRICT);
    expect(v).toEqual({ verdict: "VOID", reason: "memory changed during the run", lines: [], exit: 2 });

    const open = applyGate(off, on, OPEN);
    expect(open.verdict).toBe("PASS");
    expect(open.exit).toBe(0);

    const failing = run(
      { recall: modeScore(BASE), "recall+sessions": modeScore(BASE) },
      { fingerprint_after: fp({ cold_rows: 101 }) },
    );
    expect(applyGate(off, failing, STRICT).verdict).toBe("VOID");
    expect(applyGate(off, failing, OPEN).verdict).toBe("FAIL");
  });

  it("compares off.fingerprint with on.fingerprint_after and never falls back to on.fingerprint", () => {
    const off = withSessions(modeScore(BASE));
    const better = modeScore({ ...BASE, stale: 2 });
    // on.fingerprint differs but fingerprint_after matches: not VOID.
    const onAfter = withSessions(better, { fingerprint: fp({ cold_rows: 5 }), fingerprint_after: fp() });
    expect(applyGate(off, onAfter, STRICT).verdict).toBe("PASS");
    // No fingerprint_after: VOID even though on.fingerprint matches off.fingerprint.
    const onNoAfter = withSessions(better, { fingerprint: fp(), fingerprint_after: undefined });
    expect(applyGate(off, onNoAfter, STRICT)).toEqual({ verdict: "VOID", reason: "no after-run fingerprint", lines: [], exit: 2 });
    // Compare mode does not require it.
    expect(applyGate(off, onNoAfter, OPEN).verdict).toBe("PASS");
  });

  it("VOID when on.fingerprint_after lacks a usable errors array, without throwing", () => {
    const off = withSessions(modeScore(BASE));
    const { errors: _dropped, ...noErrors } = fp();
    const on = withSessions(modeScore({ ...BASE, stale: 2 }), { fingerprint_after: noErrors as Fingerprint });
    expect(() => applyGate(off, on, STRICT)).not.toThrow();
    expect(applyGate(off, on, STRICT)).toMatchObject({ verdict: "VOID", reason: "memory changed during the run" });
  });

  it("with explicit fingerprints, compares those and ignores the runs' own", () => {
    const off = withSessions(modeScore(BASE), { fingerprint: fp({ cold_rows: 1 }) });
    const on = withSessions(modeScore({ ...BASE, stale: 2 }), { fingerprint_after: undefined });
    // The runs' own fingerprints differ (and on has no after), but the given pair matches.
    expect(applyGate(off, on, { ...STRICT, fingerprints: { before: fp(), after: fp() } }).verdict).toBe("PASS");
    // The given pair differs, though the runs' own would match.
    const same = withSessions(modeScore({ ...BASE, stale: 2 }));
    expect(applyGate(withSessions(modeScore(BASE)), same, { ...STRICT, fingerprints: { before: fp(), after: fp({ cold_rows: 7 }) } }))
      .toEqual({ verdict: "VOID", reason: "memory changed during the run", lines: [], exit: 2 });
    // A read error in the given pair is VOID too.
    expect(applyGate(off, on, { ...STRICT, fingerprints: { before: fp(), after: fp({ errors: ["qdrant EXAMPLE: HTTP 500"] }) } }).verdict)
      .toBe("VOID");
    // Ignored when requireSameFingerprint is false.
    expect(applyGate(off, on, { ...OPEN, fingerprints: { before: fp(), after: fp({ cold_rows: 7 }) } }).verdict).toBe("PASS");
  });

  it("incomplete wins over a fingerprint change (check order)", () => {
    const off = withSessions(modeScore(BASE, { stale: 1 }));
    const on = withSessions(modeScore(BASE), { fingerprint_after: fp({ cold_rows: 101 }) });
    expect(applyGate(off, on, STRICT).verdict).toBe("REFUSED");
  });
});

describe("applyOffOnOffGate", () => {
  const FPS = { before: fp(), after: fp() };
  const UNSTABLE = { verdict: "VOID", reason: "unstable baseline: two identical off runs disagree", lines: [], exit: 2 };

  it("two agreeing off runs: the verdict is applyGate(off1, on) over the given fingerprints", () => {
    const off1 = withSessions(modeScore(BASE));
    const off2 = withSessions(modeScore(BASE), { fingerprint: fp({ cold_rows: 3 }) });
    const on = withSessions(modeScore({ ...BASE, stale: 2 }), { fingerprint_after: undefined });
    expect(applyOffOnOffGate(off1, on, off2, FPS)).toEqual(applyGate(off1, on, { requireSameFingerprint: true, fingerprints: FPS }));
    expect(applyOffOnOffGate(off1, on, off2, FPS).verdict).toBe("PASS");
    expect(applyOffOnOffGate(off1, on, off2, { before: fp(), after: fp({ cold_rows: 9 }) }).reason).toBe("memory changed during the run");
    // FAIL stays FAIL.
    expect(applyOffOnOffGate(off1, withSessions(modeScore(BASE)), off2, FPS).verdict).toBe("FAIL");
  });

  it("VOID when the off runs differ in any group pass count, in either mode", () => {
    const off1 = withSessions(modeScore(BASE));
    const on = withSessions(modeScore({ ...BASE, stale: 2 }));
    // recall mode: one group differs.
    expect(applyOffOnOffGate(off1, on, withSessions(modeScore({ ...BASE, buried: 2 })), FPS)).toEqual(UNSTABLE);
    // recall+sessions mode only.
    const sessionsDiffer = run({ recall: modeScore(BASE), "recall+sessions": modeScore({ ...BASE, old_chat: 0 }) });
    expect(applyOffOnOffGate(off1, on, sessionsDiffer, FPS)).toEqual(UNSTABLE);
    // Same totals but moved between groups is still a disagreement.
    const moved = withSessions(modeScore({ ...BASE, decision: 2, stale: 0 }));
    expect(applyOffOnOffGate(off1, on, moved, FPS)).toEqual(UNSTABLE);
  });

  it("the unstable-baseline check never throws on a malformed off run", () => {
    const off1 = withSessions(modeScore(BASE));
    const on = withSessions(modeScore({ ...BASE, stale: 2 }));
    const broken = { ...withSessions(modeScore(BASE)), results: [null, { id: "RE-001", group: "nope", mode: "recall", outcome: "pass" }] } as unknown as RunFile;
    expect(() => applyOffOnOffGate(off1, on, broken, FPS)).not.toThrow();
    expect(applyOffOnOffGate(off1, on, broken, FPS)).toEqual(UNSTABLE);
  });
});

describe("formatGate", () => {
  it("renders a verdict line and one line per GateLine with ids and counts only", () => {
    const off = run({ recall: modeScore(BASE), "recall+sessions": modeScore(BASE) });
    const on = run({
      recall: modeScore({ decision: 0, stale: 3, old_chat: 1, buried: 1 }),
      "recall+sessions": modeScore(BASE),
    });
    const v = applyGate(off, on, STRICT);
    const out = formatGate(v);
    expect(out).toHaveLength(1 + v.lines.length);
    expect(out[0]).toContain("FAIL");
    expect(out[0]).toContain("exit 1");
    const decision = out.find((l) => /\brecall\b/.test(l) && !l.includes("recall+sessions") && l.includes("decision"));
    expect(decision).toMatch(/1 -> 0/);
    expect(decision).toMatch(/DROP|FAIL/);
    const total = out.find((l) => /\brecall\b/.test(l) && !l.includes("recall+sessions") && l.includes("total"));
    expect(total).toMatch(/4 -> 5/);
    expect(total).toMatch(/\bok\b/);
  });

  it("renders VOID and REFUSED as a single line", () => {
    const off = withSessions(modeScore(BASE));
    const on = withSessions(modeScore(BASE), { fingerprint_after: fp({ cold_rows: 1 }) });
    const out = formatGate(applyGate(off, on, STRICT));
    expect(out).toEqual(["VOID: memory changed during the run (exit 2)"]);
  });
});
