// tests/recall-eval/lib/score.ts — per-mode scores, corpus fingerprint
// comparison and the fresh A/B gate
// (see tests/recall-eval/README.md).
//
// Gate rule: mode `recall` passes only when the total pass count goes up and
// no group's pass count drops; mode `recall+sessions` passes only when no
// group's pass count drops. Nothing here ever handles memory or transcript
// content: verdicts and rendered lines carry ids and counts only.

import { GROUPS } from "./types.js";
import type { Group, Mode, QuestionResult } from "./types.js";

export interface Tally {
  pass: number;
  fail: number;
  ungraded: number;
  total: number;
}

export interface ModeScore {
  groups: Record<Group, Tally>;
  total: Tally;
  complete: boolean;
}

export interface Fingerprint {
  collections: Record<string, number | null>;
  cold_rows: number | null;
  cold_latest_created_at: string | null;
  /** Read failures while taking the fingerprint; any entry makes it unusable. */
  errors: string[];
}

export interface RunFile {
  at: string;
  label: string;
  git_commit: string;
  mode: Mode | "both";
  question_ids: string[];
  fingerprint: Fingerprint;
  fingerprint_after?: Fingerprint;
  scores: Partial<Record<Mode, ModeScore>>;
  results: QuestionResult[];
  recorder_counts: Record<string, number>;
  guard: { passed: Record<string, number>; blocked: Record<string, number>; escapes: number };
  pg: { reads: number; refused: number };
  notes: string[];
}

export interface GateLine {
  mode: Mode;
  group: Group | "total";
  off: number;
  on: number;
  ok: boolean;
}

export interface GateVerdict {
  verdict: "PASS" | "FAIL" | "VOID" | "REFUSED";
  reason: string;
  lines: GateLine[];
  exit: 0 | 1 | 2;
}

const MODES: readonly Mode[] = ["recall", "recall+sessions"];

function emptyTally(): Tally {
  return { pass: 0, fail: 0, ungraded: 0, total: 0 };
}

function add(t: Tally, outcome: QuestionResult["outcome"]): void {
  t[outcome] += 1;
  t.total += 1;
}

/** Tally the results of one mode per group and overall. */
export function scoreMode(results: QuestionResult[], mode: Mode): ModeScore {
  const groups = {} as Record<Group, Tally>;
  for (const g of GROUPS) groups[g] = emptyTally();
  const total = emptyTally();
  for (const r of results) {
    if (r.mode !== mode) continue;
    add(groups[r.group], r.outcome);
    add(total, r.outcome);
  }
  return { groups, total, complete: total.ungraded === 0 };
}

/**
 * True only when both fingerprints name the same collections with the same
 * counts and the cold-tier fields match. A collection present on one side
 * only is a mismatch. `null` (not configured) equals only `null` on the
 * other side. A fingerprint with read errors never equals anything: a null
 * that hides a failed read says nothing about whether memory changed. A
 * missing or non-array `errors` counts as an error, and a missing or
 * non-object `collections` on either side is never equal.
 */
export function fingerprintsEqual(a: Fingerprint, b: Fingerprint): boolean {
  if (!Array.isArray(a?.errors) || !Array.isArray(b?.errors)) return false;
  const isMap = (c: unknown) => c !== null && typeof c === "object" && !Array.isArray(c);
  if (!isMap(a.collections) || !isMap(b.collections)) return false;
  if (a.errors.length > 0 || b.errors.length > 0) return false;
  const ka = Object.keys(a.collections).sort();
  const kb = Object.keys(b.collections).sort();
  if (ka.length !== kb.length) return false;
  for (let i = 0; i < ka.length; i++) {
    if (ka[i] !== kb[i]) return false;
    if (a.collections[ka[i]] !== b.collections[kb[i]]) return false;
  }
  return a.cold_rows === b.cold_rows && a.cold_latest_created_at === b.cold_latest_created_at;
}

function sameIdSet(a: string[], b: string[]): boolean {
  const sa = new Set(a);
  const sb = new Set(b);
  if (sa.size !== sb.size) return false;
  for (const id of sa) if (!sb.has(id)) return false;
  return true;
}

function refused(reason: string): GateVerdict {
  return { verdict: "REFUSED", reason, lines: [], exit: 2 };
}

function voided(reason: string): GateVerdict {
  return { verdict: "VOID", reason, lines: [], exit: 2 };
}

const OUTCOMES: readonly string[] = ["pass", "fail", "ungraded"];

/** A run's results; a missing or non-array field reads as none. */
function resultsOf(r: RunFile): QuestionResult[] {
  return Array.isArray(r.results) ? r.results : [];
}

/**
 * Modes a run claims: any mode with a result or a stored score. A stored
 * score is never used as a tally; naming a mode only obliges the run to
 * carry that mode's results.
 */
function claimedModes(r: RunFile): Mode[] {
  const stored = Object.entries(r.scores ?? {}).filter(([, v]) => v !== undefined).map(([k]) => k);
  const fromResults = resultsOf(r).map((x) => x?.mode);
  return MODES.filter((m) => stored.includes(m) || fromResults.includes(m));
}

/**
 * Null when `r` has exactly one well-formed result per id in its
 * question_ids for each mode in `modes`, and no other results; otherwise
 * why not (ids only, never content).
 */
function resultsProblem(side: "off" | "on", r: RunFile, modes: Mode[]): string | null {
  const results = resultsOf(r);
  const bad = results.findIndex(
    (x) => !x || !(modes as string[]).includes(x.mode) || !GROUPS.includes(x.group) || !OUTCOMES.includes(x.outcome),
  );
  if (bad >= 0) return `${side}: result ${String(results[bad]?.id)} has an unknown mode, group or outcome`;
  const ids = new Set(r.question_ids);
  for (const m of modes) {
    const seen = new Map<string, number>();
    for (const x of results) if (x.mode === m) seen.set(x.id, (seen.get(x.id) ?? 0) + 1);
    const missing = [...ids].filter((id) => !seen.has(id));
    const extra = [...seen.keys()].filter((id) => !ids.has(id));
    const dup = [...seen.entries()].filter(([id, n]) => n > 1 && ids.has(id)).map(([id]) => id);
    const parts: string[] = [];
    if (missing.length > 0) parts.push(`missing ${missing.join(", ")}`);
    if (extra.length > 0) parts.push(`extra ${extra.join(", ")}`);
    if (dup.length > 0) parts.push(`duplicate ${dup.join(", ")}`);
    if (parts.length > 0) return `${side} ${m}: ${parts.join("; ")}`;
  }
  return null;
}

/** Zero escapes, proven: a missing or non-numeric count is not proof. */
function guardClean(r: RunFile): boolean {
  const escapes = (r.guard as RunFile["guard"] | undefined)?.escapes;
  return typeof escapes === "number" && escapes === 0;
}

/** Proven refusals only: a run whose read-only Postgres pool refused any statement. */
function pgRefused(r: RunFile): boolean {
  const refusedCount = (r.pg as RunFile["pg"] | undefined)?.refused;
  return typeof refusedCount === "number" && refusedCount > 0;
}

/** Lines for one mode: every group, then total. */
function modeLines(mode: Mode, off: ModeScore, on: ModeScore): GateLine[] {
  const lines: GateLine[] = GROUPS.map((g) => {
    const o = off.groups[g].pass;
    const n = on.groups[g].pass;
    return { mode, group: g, off: o, on: n, ok: n >= o };
  });
  const o = off.total.pass;
  const n = on.total.pass;
  // `recall` needs the total to go up; `recall+sessions` only needs no drop.
  lines.push({ mode, group: "total", off: o, on: n, ok: mode === "recall" ? n > o : n >= o });
  return lines;
}

/**
 * Fresh A/B gate: `off` is the run with the stage off, `on` with it on.
 * Stored `scores` are never trusted: every tally is recomputed from
 * `results`. Both modes must be in both runs: recall+sessions alone can
 * never show the total going up, and recall alone hides a drop with sessions.
 * `opts.fingerprints`, when given, is the pair requireSameFingerprint compares (taken by the
 * caller around both runs) instead of off.fingerprint and on.fingerprint_after.
 */
export function applyGate(
  off: RunFile,
  on: RunFile,
  opts: { requireSameFingerprint: boolean; fingerprints?: { before: Fingerprint; after: Fingerprint } },
): GateVerdict {
  // 1. Different question id sets.
  if (!sameIdSet(off.question_ids, on.question_ids)) {
    return refused("the two runs have different question id sets");
  }

  // 2. Both modes in both runs.
  const offModes = claimedModes(off);
  const onModes = claimedModes(on);
  const absent = MODES.map((m) => {
    const sides = (["off", "on"] as const).filter((side) => !(side === "off" ? offModes : onModes).includes(m));
    return sides.length > 0 ? `mode ${m} missing from the ${sides.join(" and ")} run` : null;
  }).filter((x): x is string => x !== null);
  if (absent.length > 0) return refused(absent.join("; "));
  const modes = [...MODES];

  // 3. Exactly one well-formed result per question id per mode, then recompute.
  const problem = resultsProblem("off", off, modes) ?? resultsProblem("on", on, modes);
  if (problem !== null) return refused(problem);
  const offScores = new Map(modes.map((m) => [m, scoreMode(resultsOf(off).filter((r) => r.mode === m), m)]));
  const onScores = new Map(modes.map((m) => [m, scoreMode(resultsOf(on).filter((r) => r.mode === m), m)]));

  // 4. Any incomplete mode (ungraded questions) in either run.
  const incomplete: string[] = [];
  for (const m of modes) {
    if (!offScores.get(m)!.complete) incomplete.push(`off ${m}`);
    if (!onScores.get(m)!.complete) incomplete.push(`on ${m}`);
  }
  if (incomplete.length > 0) {
    return refused(`ungraded questions in ${incomplete.join(", ")}`);
  }

  // 5. A guard escape means a write may have reached memory, gate or compare.
  if (!guardClean(off) || !guardClean(on)) return voided("guard escape");

  // 5b. A refused Postgres statement means a read path did not run as it would live.
  if (pgRefused(off) || pgRefused(on)) return voided("postgres refused a statement");

  // 6. Memory changed between the fingerprint before `off` and after `on`.
  if (opts.requireSameFingerprint && opts.fingerprints !== undefined) {
    if (!fingerprintsEqual(opts.fingerprints.before, opts.fingerprints.after)) return voided("memory changed during the run");
  } else if (opts.requireSameFingerprint) {
    if (on.fingerprint_after == null) return voided("no after-run fingerprint");
    if (!fingerprintsEqual(off.fingerprint, on.fingerprint_after)) return voided("memory changed during the run");
  }

  // 7. The rule.
  const lines = modes.flatMap((m) => modeLines(m, offScores.get(m)!, onScores.get(m)!));
  const bad = lines.filter((l) => !l.ok);
  if (bad.length === 0) {
    return { verdict: "PASS", reason: `${modes.join(", ")}: all checks passed`, lines, exit: 0 };
  }
  const reason = bad
    .map((l) => `${l.mode} ${l.group} ${l.group === "total" && l.mode === "recall" ? "not up" : "down"} (${l.off} -> ${l.on})`)
    .join("; ");
  return { verdict: "FAIL", reason, lines, exit: 1 };
}

/** Pass count per mode and group; malformed results are skipped, never thrown on. */
function passCounts(r: RunFile): string {
  const counts = MODES.map((m) => GROUPS.map((g) =>
    resultsOf(r).filter((x) => x?.mode === m && x.group === g && x.outcome === "pass").length));
  return JSON.stringify(counts);
}

/**
 * The gate over three runs, off, on, off again, with `fingerprints` taken before the first and
 * after the last. VOID when the two off runs disagree on any group's pass count in either mode
 * (the measurement is noisier than the change it would judge); otherwise applyGate(off1, on)
 * with requireSameFingerprint over `fingerprints`.
 */
export function applyOffOnOffGate(
  off1: RunFile,
  on: RunFile,
  off2: RunFile,
  fingerprints: { before: Fingerprint; after: Fingerprint },
): GateVerdict {
  if (passCounts(off1) !== passCounts(off2)) return voided("unstable baseline: two identical off runs disagree");
  return applyGate(off1, on, { requireSameFingerprint: true, fingerprints });
}

/** Terminal rendering: a verdict line, then one line per GateLine. */
export function formatGate(v: GateVerdict): string[] {
  const out = [`${v.verdict}: ${v.reason} (exit ${v.exit})`];
  for (const l of v.lines) {
    const mark = l.ok ? "ok" : l.group === "total" && l.mode === "recall" ? "FAIL not up" : "FAIL down";
    out.push(`  ${l.mode.padEnd(15)} ${l.group.padEnd(8)} ${String(l.off).padStart(3)} -> ${String(l.on).padEnd(3)} ${mark}`);
  }
  return out;
}
