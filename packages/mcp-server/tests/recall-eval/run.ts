// tests/recall-eval/run.ts — the recall test set CLI: run, probe, gate, compare
// (see tests/recall-eval/README.md).
//
//   npx tsx tests/recall-eval/run.ts run [--label <name>] [--mode recall|recall+sessions|both] [--only <id>]
//   npx tsx tests/recall-eval/run.ts probe "<query>" [--limit <n>] [--project <name> | --all-projects]
//   npx tsx tests/recall-eval/run.ts gate [--label <name>] [--off-env K=V ...] [--on-env K=V ...] [--off "<cmd>"] [--on "<cmd>"]
//   npx tsx tests/recall-eval/run.ts compare <a.json> <b.json>
//
// Exit codes: 0 PASS or ok, 1 FAIL, 2 VOID / REFUSED / usage error, 3 guard escape.
//
// Write-free: every recall write goes to a recorder and every network and Postgres call
// through the harness guards (lib/env.ts). Only the judge uses the unguarded fetch.
// The terminal gets ids, groups, counts, outcomes and notes only: never item text,
// failed_items, judge reasons or source reasons. Content goes only to the gitignored
// tests/recall-eval/results/*.json.

import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { backupQuestions, localDate } from "./lib/backup.js";
import { installHarness, type Harness } from "./lib/env.js";
import { filterItems, loadExclusions, postDraftingMemoryIds, postDraftingSessionIds, type Exclusions } from "./lib/exclude.js";
import { gatherFingerprint } from "./lib/fingerprint.js";
import { gradeQuestion } from "./lib/grade.js";
import { makeOllamaJudge, type Judge } from "./lib/judge.js";
import { approved, loadQuestions } from "./lib/questions.js";
import { combine, retrieveRecall, retrieveSessions, sessionsDegraded } from "./lib/retrieve.js";
import {
  applyGate, applyOffOnOffGate, fingerprintsEqual, formatGate, scoreMode,
  type Fingerprint, type GateVerdict, type ModeScore, type RunFile,
} from "./lib/score.js";
import { GROUPS, type Item, type Mode, type Question, type QuestionResult } from "./lib/types.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, "..", "..");
const RESULTS_DIR = join(HERE, "results");
const EXCLUDE_MEMORIES = join(HERE, "exclude-memories.json");
const EXCLUDE_SESSIONS = join(HERE, "exclude-sessions.json");

export const DEFAULT_QUESTIONS = "tests/recall-eval/questions.json";
const PROBE_LIMIT_MAX = 50;
// Read by src at load; the mirror pool is denied anyway, so they could only add refusals (as the probe does).
const STAGE_FLAGS = ["STAGE_8_DUAL_WRITE", "STAGE_11_DUAL_WRITE", "STAGE_13_DUAL_WRITE"];

const USAGE = [
  "usage: npx tsx tests/recall-eval/run.ts <command>",
  "  run [--label <name>] [--mode recall|recall+sessions|both] [--only <id>]",
  "  probe \"<query>\" [--limit <1-50>] [--project <name> | --all-projects]",
  "  gate [--label <name>] [--off-env K=V ...] [--on-env K=V ...] [--off \"<cmd>\"] [--on \"<cmd>\"]",
  "  compare <a.json> <b.json>",
  "exit: 0 PASS/ok, 1 FAIL, 2 VOID/REFUSED/usage, 3 guard escape",
].join("\n");

// ── arguments ───────────────────────────────────────────────────────────────

export interface CliOptions {
  cmd: "run" | "probe" | "gate" | "compare";
  label: string;
  mode: Mode | "both";
  only?: string;
  probeQuery?: string;
  probeLimit: number;
  /** probe only: the scope a question would use; absent means the server default. */
  probeScope?: { project: string } | { include_all_projects: true };
  off?: string;
  on?: string;
  /** gate only: env assignments for the off arms and the on arm (`--off-env`, `--on-env`). */
  offEnv?: Record<string, string>;
  onEnv?: Record<string, string>;
  /** run only, hidden: write the RunFile to this path instead of results/ (a gate arm). */
  emit?: string;
  files?: [string, string];
  questions: string;
}

const COMMANDS = ["run", "probe", "gate", "compare"] as const;
const VALUE_FLAGS = new Set(["--label", "--mode", "--only", "--limit", "--project", "--off", "--on", "--emit"]);
const BOOL_FLAGS = new Set(["--all-projects"]);
// Value flags that may repeat; each value is collected.
const REPEAT_FLAGS = new Set(["--off-env", "--on-env"]);
const FLAGS_BY_CMD: Record<CliOptions["cmd"], ReadonlySet<string>> = {
  run: new Set(["--label", "--mode", "--only", "--emit"]),
  probe: new Set(["--limit", "--project", "--all-projects"]),
  gate: new Set(["--off", "--on", "--off-env", "--on-env", "--label"]),
  compare: new Set(),
};
const LABEL = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
// The longest arm suffix ("-off1", "-off2") must still fit a 64-character label.
const GATE_LABEL_MAX = 64 - "-off1".length;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** `K=V` assignments into an env map; the value may be empty or hold '='. */
function parseEnvAssignments(flag: string, values: string[]): { env: Record<string, string> } | { error: string } {
  const out: Record<string, string> = {};
  for (const v of values) {
    const eq = v.indexOf("=");
    const name = eq < 0 ? "" : v.slice(0, eq);
    if (!ENV_NAME.test(name)) return { error: `${flag} needs NAME=value with a valid variable name` };
    if (Object.hasOwn(out, name)) return { error: `${flag} sets ${name} twice` };
    out[name] = v.slice(eq + 1);
  }
  return { env: out };
}

export function parseArgs(argv: string[], env: NodeJS.ProcessEnv = process.env): CliOptions | { error: string } {
  const [cmd, ...rest] = argv;
  if (cmd === undefined) return { error: "missing command: run, probe, gate or compare" };
  if (!(COMMANDS as readonly string[]).includes(cmd)) return { error: `unknown command ${cmd} (run, probe, gate or compare)` };
  const c = cmd as CliOptions["cmd"];

  const flags = new Map<string, string | true>();
  const repeated = new Map<string, string[]>();
  const positional: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (!a.startsWith("--")) { positional.push(a); continue; }
    if (!VALUE_FLAGS.has(a) && !BOOL_FLAGS.has(a) && !REPEAT_FLAGS.has(a)) return { error: `unknown option ${a}` };
    if (!FLAGS_BY_CMD[c].has(a)) return { error: `${a} is not a ${c} option` };
    if (REPEAT_FLAGS.has(a)) {
      if (i + 1 >= rest.length) return { error: `${a} needs a value` };
      repeated.set(a, [...(repeated.get(a) ?? []), rest[++i]]);
      continue;
    }
    if (flags.has(a)) return { error: `${a} given twice` };
    if (BOOL_FLAGS.has(a)) { flags.set(a, true); continue; }
    if (i + 1 >= rest.length) return { error: `${a} needs a value` };
    flags.set(a, rest[++i]);
  }
  const str = (k: string): string | undefined => {
    const v = flags.get(k);
    return typeof v === "string" ? v : undefined;
  };

  const o: CliOptions = {
    cmd: c,
    label: "adhoc",
    mode: "both",
    probeLimit: 20,
    questions: env.RECALL_EVAL_QUESTIONS || DEFAULT_QUESTIONS,
  };

  const label = str("--label");
  if (label !== undefined) {
    if (!LABEL.test(label)) return { error: "--label must be 1-64 letters, digits, dots, dashes or underscores" };
    o.label = label;
  }
  const mode = str("--mode");
  if (mode !== undefined) {
    if (mode !== "recall" && mode !== "recall+sessions" && mode !== "both") return { error: "--mode must be recall, recall+sessions or both" };
    o.mode = mode;
  }
  const only = str("--only");
  if (only !== undefined) {
    if (only.trim().length === 0) return { error: "--only needs a question id" };
    o.only = only;
  }
  const emit = str("--emit");
  if (emit !== undefined) {
    if (emit.trim().length === 0) return { error: "--emit needs a path" };
    o.emit = emit;
  }

  if (c === "run" || c === "gate") {
    if (positional.length > 0) return { error: `unexpected argument ${positional[0]}` };
  }
  if (c === "probe") {
    if (positional.length > 1) return { error: "probe takes one query (quote it)" };
    if (positional.length === 0 || positional[0].trim().length === 0) return { error: "probe needs a query" };
    o.probeQuery = positional[0];
    const limit = str("--limit");
    if (limit !== undefined) {
      const n = /^\d+$/.test(limit) ? Number(limit) : NaN;
      if (!Number.isInteger(n) || n < 1 || n > PROBE_LIMIT_MAX) return { error: `--limit must be an integer from 1 to ${PROBE_LIMIT_MAX}` };
      o.probeLimit = n;
    }
    const project = str("--project");
    if (project !== undefined && flags.has("--all-projects")) return { error: "--project and --all-projects are mutually exclusive" };
    if (project !== undefined) {
      if (project.trim().length === 0) return { error: "--project needs a name" };
      o.probeScope = { project };
    } else if (flags.has("--all-projects")) {
      o.probeScope = { include_all_projects: true };
    }
  }
  if (c === "gate") {
    if (o.label.length > GATE_LABEL_MAX) return { error: `--label must be at most ${GATE_LABEL_MAX} characters for gate (arm suffixes)` };
    const off = str("--off");
    const on = str("--on");
    if (off !== undefined && off.trim().length === 0) return { error: "--off needs a command" };
    if (on !== undefined && on.trim().length === 0) return { error: "--on needs a command" };
    const offEnv = parseEnvAssignments("--off-env", repeated.get("--off-env") ?? []);
    if ("error" in offEnv) return offEnv;
    const onEnv = parseEnvAssignments("--on-env", repeated.get("--on-env") ?? []);
    if ("error" in onEnv) return onEnv;
    if (off === undefined && on === undefined && !repeated.has("--off-env") && !repeated.has("--on-env")) {
      return { error: "gate needs a switch: --on-env, --off-env, --on or --off" };
    }
    o.off = off;
    o.on = on;
    o.offEnv = offEnv.env;
    o.onEnv = onEnv.env;
  }
  if (c === "compare") {
    if (positional.length !== 2) return { error: "compare needs two result files" };
    o.files = [positional[0], positional[1]];
  }
  return o;
}

/** The judge, or null (phrase-only) when neither the env nor the default names a model. */
export function judgeFromEnv(
  env: NodeJS.ProcessEnv,
  defaultModel: string | undefined,
  fetchImpl: typeof fetch,
  ollamaUrl: string,
): Judge | null {
  const model = env.RECALL_EVAL_JUDGE_MODEL ?? defaultModel;
  if (!model) return null;
  return makeOllamaJudge({ fetchImpl, ollamaUrl, model });
}

// ── one question ────────────────────────────────────────────────────────────

/** The recall exclusion, by the same rules filterItems applies (tag recall-eval, listed memory id). */
export function recallExclude(ex: Exclusions): (it: Item) => boolean {
  return (it) => filterItems([it], ex).kept.length === 0;
}

export interface EvalContext {
  judge: Judge | null;
  ex: Exclusions;
  draftingStartedAt: string;
  /** Test seam for retrieveRecall's retry timing. */
  retry?: { retries?: number; delayMs?: number; sleep?: (ms: number) => Promise<void> };
}

/**
 * One question in each selected mode. Recall is asked once and its items are reused by
 * both modes; sessions are searched only for recall+sessions. Recall that stayed degraded
 * makes the question ungraded in every mode; a rerank capacity detail that remained after the
 * retries is kept as `ranking_note`. In recall+sessions, a session source that is "error" or
 * "unavailable" (or a failed search or read) makes the question ungraded ("sessions degraded");
 * "truncated" is graded. `failed_items` is kept on fails only.
 */
export async function evaluateQuestion(
  q: Question,
  modes: Mode[],
  h: Pick<Harness, "recall" | "sessionsSearch" | "sessionsRead">,
  ctx: EvalContext,
): Promise<QuestionResult[]> {
  const rec = await retrieveRecall(q, h.recall, ctx.retry ?? {}, recallExclude(ctx.ex));
  const postDrafting = postDraftingMemoryIds(rec.items, ctx.draftingStartedAt);
  const out: QuestionResult[] = [];
  for (const mode of modes) {
    if (rec.degraded) {
      out.push({
        id: q.id, group: q.group, mode, outcome: "ungraded", grader: null, answering_item: null, stale_hit: false,
        reason: "recall degraded", dropped: { memory: rec.dropped, session: 0 },
        post_drafting_memory_ids: postDrafting, post_drafting_session_ids: [], degraded_retries: rec.retries,
      });
      continue;
    }
    let items = rec.items;
    let sessionDropped = 0;
    let sources: Record<string, string> | undefined;
    let postDraftingSessions: string[] = [];
    if (mode === "recall+sessions") {
      const s = await retrieveSessions(q, h.sessionsSearch, h.sessionsRead, ctx.ex.sessionIds);
      items = combine(rec.items, s.items);
      sessionDropped = s.droppedSessions;
      sources = s.sources;
      postDraftingSessions = postDraftingSessionIds(s.items, ctx.draftingStartedAt);
      if (sessionsDegraded(s.sources)) {
        out.push({
          id: q.id, group: q.group, mode, outcome: "ungraded", grader: null, answering_item: null, stale_hit: false,
          reason: "sessions degraded", dropped: { memory: rec.dropped, session: sessionDropped },
          post_drafting_memory_ids: postDrafting, post_drafting_session_ids: postDraftingSessions,
          degraded_retries: rec.retries, session_sources: sources,
        });
        continue;
      }
    }
    const g = await gradeQuestion(q, items, ctx.judge);
    const r: QuestionResult = {
      id: q.id, group: q.group, mode, outcome: g.outcome, grader: g.grader, answering_item: g.answering_item,
      stale_hit: g.stale_hit, dropped: { memory: rec.dropped, session: sessionDropped },
      post_drafting_memory_ids: postDrafting, post_drafting_session_ids: postDraftingSessions, degraded_retries: rec.retries,
    };
    if (g.reason !== undefined) r.reason = g.reason;
    if (sources !== undefined) r.session_sources = sources;
    if (g.judge_cut !== undefined) r.judge_cut = g.judge_cut;
    if (rec.ranking_note !== undefined) r.ranking_note = rec.ranking_note;
    if (g.outcome === "fail") r.failed_items = items;
    out.push(r);
  }
  return out;
}

// ── terminal rendering (ids, groups, counts, outcomes, notes only) ──────────

function tallyLine(name: string, t: { pass: number; fail: number; ungraded: number; total: number }): string {
  return `    ${name.padEnd(9)} pass ${String(t.pass).padStart(3)}  fail ${String(t.fail).padStart(3)}  ungraded ${String(t.ungraded).padStart(3)}  total ${String(t.total).padStart(3)}`;
}

const fmtCounts = (m: Record<string, number>): string => {
  const parts = Object.entries(m).map(([k, v]) => `${k} ${v}`);
  return parts.length > 0 ? parts.join(", ") : "none";
};

/** The terminal report for one run. Never prints text, failed_items, reasons or source reasons. */
export function renderRun(run: RunFile, path: string | null): string[] {
  const out = [`recall-eval ${run.label} @ ${run.git_commit.slice(0, 12)}${path ? ` -> ${path}` : ""}`];
  const modes = (["recall", "recall+sessions"] as Mode[]).filter((m) => run.results.some((r) => r.mode === m));
  for (const m of modes) {
    const mine = run.results.filter((r) => r.mode === m);
    const s: ModeScore = scoreMode(mine, m);
    out.push(`  mode ${m}${s.complete ? "" : " (INCOMPLETE: ungraded questions)"}`);
    for (const g of GROUPS) out.push(tallyLine(g, s.groups[g]));
    out.push(tallyLine("total", s.total));
    const ids = (o: QuestionResult["outcome"]) => mine.filter((r) => r.outcome === o).map((r) => r.id);
    if (ids("fail").length > 0) out.push(`    failing: ${ids("fail").join(", ")}`);
    if (ids("ungraded").length > 0) out.push(`    ungraded: ${ids("ungraded").join(", ")}`);
  }
  const perQ = (pick: (r: QuestionResult) => string | null) =>
    run.results.map((r) => { const v = pick(r); return v === null ? null : `${r.id} ${r.mode} ${v}`; }).filter((x): x is string => x !== null);
  const postDrafting = perQ((r) => (r.post_drafting_memory_ids.length > 0 ? `(${r.post_drafting_memory_ids.join(", ")})` : null));
  if (postDrafting.length > 0) out.push(`  post-drafting memory hits: ${postDrafting.join("; ")}`);
  const postDraftingSessions = perQ((r) => (r.post_drafting_session_ids.length > 0 ? `(${r.post_drafting_session_ids.join(", ")})` : null));
  if (postDraftingSessions.length > 0) out.push(`  post-drafting session hits: ${postDraftingSessions.join("; ")}`);
  const dropped = perQ((r) => (r.dropped.memory + r.dropped.session > 0 ? `memory ${r.dropped.memory} session ${r.dropped.session}` : null));
  if (dropped.length > 0) out.push(`  dropped hits: ${dropped.join("; ")}`);
  const retried = perQ((r) => (r.degraded_retries > 0 ? `${r.degraded_retries}` : null));
  if (retried.length > 0) out.push(`  degraded retries: ${retried.join("; ")}`);
  const cut = perQ((r) => (r.judge_cut && r.judge_cut.length > 0 ? `[${r.judge_cut.join(",")}]` : null));
  if (cut.length > 0) out.push(`  judge saw cut items: ${cut.join("; ")}`);
  // Source statuses: the status word only, never the reason after it.
  const sourceCounts: Record<string, number> = {};
  for (const r of run.results) {
    for (const [name, v] of Object.entries(r.session_sources ?? {})) {
      const k = `${name}=${v.split(":")[0]}`;
      sourceCounts[k] = (sourceCounts[k] ?? 0) + 1;
    }
  }
  if (Object.keys(sourceCounts).length > 0) out.push(`  session sources: ${fmtCounts(sourceCounts)}`);
  out.push(`  recorders (diverted writes): ${fmtCounts(run.recorder_counts)}`);
  out.push(`  guard: passed {${fmtCounts(run.guard.passed)}} blocked {${fmtCounts(run.guard.blocked)}} escapes ${run.guard.escapes}`);
  out.push(`  pg: reads ${run.pg.reads} refused ${run.pg.refused}`);
  const fp = run.fingerprint;
  out.push(`  fingerprint: ${fmtCounts(Object.fromEntries(Object.entries(fp.collections).map(([k, v]) => [k, v ?? -1])))}; cold rows ${fp.cold_rows ?? "n/a"}; errors ${fp.errors.length}`);
  for (const n of run.notes) out.push(`  note: ${n}`);
  if (run.guard.escapes > 0) out.push("  GUARD ESCAPE: this run is void (exit 3)");
  return out;
}

// ── live helpers ────────────────────────────────────────────────────────────

function say(lines: string | string[]): void {
  for (const l of Array.isArray(lines) ? lines : [lines]) console.log(l);
}

function readOptional(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
}

function gitCommit(): string {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], { cwd: REPO, stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
  } catch {
    return "unknown";
  }
}

// Local calendar date, the same as the backup names (lib/backup.ts localDate).
const today = (): string => localDate(new Date());

/** Writes JSON (mode 0600) without ever overwriting: `<base>.json`, then `<base>-2.json`, … */
function writeResults(base: string, data: unknown): string {
  mkdirSync(RESULTS_DIR, { recursive: true, mode: 0o700 });
  const body = `${JSON.stringify(data, null, 2)}\n`;
  for (let k = 1; ; k++) {
    const path = join(RESULTS_DIR, `${base}${k === 1 ? "" : `-${k}`}.json`);
    try {
      writeFileSync(path, body, { flag: "wx", mode: 0o600 });
      return path;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
  }
}

function clearStageFlags(): string[] {
  const cleared = STAGE_FLAGS.filter((k) => process.env[k] !== undefined);
  for (const k of cleared) delete process.env[k];
  return cleared;
}

interface Prepared {
  questions: Question[];
  draftingStartedAt: string;
  ex: Exclusions;
  notes: string[];
}

/**
 * The questions backup and its note. RECALL_EVAL_BACKUP_DIR has no default: unset (or empty)
 * means no backup is taken, and the note says so.
 */
export function backupStep(questionsPath: string, backupDir: string | undefined, now: Date): { note: string; warning: string | null } {
  if (!backupDir) return { note: "questions backup: none (RECALL_EVAL_BACKUP_DIR unset)", warning: null };
  const backup = backupQuestions(questionsPath, backupDir, now);
  if (backup.warning) return { note: `questions backup: ${backup.warning}`, warning: backup.warning };
  return {
    note: backup.written ? `questions backup written: ${backup.written.split("/").pop()}` : "questions backup: unchanged since the newest copy",
    warning: null,
  };
}

/** Questions, exclusions and the backup; a number is an exit code. */
function prepare(o: CliOptions): Prepared | number {
  let text: string;
  try {
    text = readFileSync(o.questions, "utf8");
  } catch (e) {
    console.error(`[recall-eval] cannot read the questions file ${o.questions} (${(e as NodeJS.ErrnoException).code ?? "error"})`);
    return 2;
  }
  let file;
  try {
    file = loadQuestions(text);
  } catch (e) {
    console.error(`[recall-eval] invalid questions file ${o.questions}:\n${(e as Error).message}`);
    return 2;
  }
  let questions = approved(file);
  if (o.only !== undefined) questions = questions.filter((q) => q.id === o.only);
  if (questions.length === 0) {
    console.error(`[recall-eval] ${o.only !== undefined ? `--only ${o.only} matches no approved question` : "no approved questions"}`);
    return 2;
  }
  let ex: Exclusions;
  try {
    ex = loadExclusions(readOptional(EXCLUDE_MEMORIES), readOptional(EXCLUDE_SESSIONS));
  } catch (e) {
    console.error(`[recall-eval] ${(e as Error).message}`);
    return 2;
  }
  const notes = [`exclusions: ${ex.memoryIds.size} memory id(s), ${ex.sessionIds.size} session id(s), plus tag recall-eval`];
  const backup = backupStep(o.questions, process.env.RECALL_EVAL_BACKUP_DIR, new Date());
  if (backup.warning) console.error(`[recall-eval] warning: ${backup.warning}`);
  notes.push(backup.note);
  return { questions, draftingStartedAt: file.drafting_started_at, ex, notes };
}

function modesOf(m: CliOptions["mode"]): Mode[] {
  return m === "both" ? ["recall", "recall+sessions"] : [m];
}

function fingerprint(h: Harness): Promise<Fingerprint> {
  // Through the installed guard: GET /collections/{c} is an allowed read.
  return gatherFingerprint(globalThis.fetch, h.bases.qdrant, process.env.QDRANT_API_KEY, h.coldQuery);
}

function diffCounts(after: Record<string, number>, before: Record<string, number>, keepZero: boolean): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(after)) {
    const d = v - (before[k] ?? 0);
    if (d !== 0 || keepZero) out[k] = d;
  }
  return out;
}

/** One full run over the questions with the harness already up; counters are this run's deltas. */
async function executeRun(
  h: Harness,
  p: Prepared,
  meta: { label: string; mode: CliOptions["mode"]; fingerprint: Fingerprint; judge: Judge | null; notes: string[] },
): Promise<RunFile> {
  const at = new Date().toISOString();
  const rec0 = { ...h.recorderCounts };
  const guard0 = h.guardStats();
  const pg0 = { ...h.pgStats };
  const modes = modesOf(meta.mode);
  const ctx: EvalContext = { judge: meta.judge, ex: p.ex, draftingStartedAt: p.draftingStartedAt };
  const results: QuestionResult[] = [];
  for (const [i, q] of p.questions.entries()) {
    process.stderr.write(`[recall-eval] ${meta.label} ${i + 1}/${p.questions.length} ${q.id}\n`);
    results.push(...(await evaluateQuestion(q, modes, h, ctx)));
  }
  const guard1 = h.guardStats();
  const scores: RunFile["scores"] = {};
  for (const m of modes) scores[m] = scoreMode(results, m);
  return {
    at,
    label: meta.label,
    git_commit: gitCommit(),
    mode: meta.mode,
    question_ids: p.questions.map((q) => q.id),
    fingerprint: meta.fingerprint,
    scores,
    results,
    recorder_counts: diffCounts(h.recorderCounts, rec0, true),
    guard: {
      passed: diffCounts(guard1.passed, guard0.passed, false),
      blocked: diffCounts(guard1.blocked, guard0.blocked, false),
      escapes: guard1.escapes - guard0.escapes,
    },
    pg: { reads: h.pgStats.reads - pg0.reads, refused: h.pgStats.refused - pg0.refused },
    notes: meta.notes,
  };
}

/** The run note for the grader. There is no default judge model: unset means phrase-only. */
export function judgeNote(judge: Judge | null, env: NodeJS.ProcessEnv = process.env): string {
  if (judge !== null) return `judge: ollama ${env.RECALL_EVAL_JUDGE_MODEL}`;
  return `phrase-only grading (RECALL_EVAL_JUDGE_MODEL ${env.RECALL_EVAL_JUDGE_MODEL === undefined ? "unset" : "empty"})`;
}

function harnessNotes(h: Harness, cleared: string[]): string[] {
  const notes = [...h.notes];
  if (cleared.length > 0) notes.push(`cleared for this process before import: ${cleared.join(", ")}`);
  return notes;
}

// ── commands ────────────────────────────────────────────────────────────────

async function cmdRun(o: CliOptions): Promise<number> {
  const p = prepare(o);
  if (typeof p === "number") return p;
  const cleared = clearStageFlags();
  const h = await installHarness();
  try {
    const judge = judgeFromEnv(process.env, undefined, h.network, h.bases.ollama);
    const fp = await fingerprint(h);
    const run = await executeRun(h, p, {
      label: o.label, mode: o.mode, fingerprint: fp, judge,
      notes: [...p.notes, ...harnessNotes(h, cleared), judgeNote(judge)],
    });
    // A gate arm (--emit) hands its run to the gate, which saves all three in one file.
    let path: string | null = null;
    if (o.emit !== undefined) writeFileSync(o.emit, `${JSON.stringify(run, null, 2)}\n`, { flag: "wx", mode: 0o600 });
    else path = writeResults(`${today()}-${o.label}`, run);
    say(renderRun(run, path));
    return run.guard.escapes > 0 ? 3 : 0;
  } finally {
    await h.close();
  }
}

async function cmdProbe(o: CliOptions): Promise<number> {
  let ex: Exclusions;
  try {
    ex = loadExclusions(readOptional(EXCLUDE_MEMORIES), readOptional(EXCLUDE_SESSIONS));
  } catch (e) {
    console.error(`[recall-eval] ${(e as Error).message}`);
    return 2;
  }
  const excluded = recallExclude(ex);
  const cleared = clearStageFlags();
  const h = await installHarness();
  try {
    const args: Record<string, unknown> = { query: o.probeQuery, limit: o.probeLimit, ...(o.probeScope ?? {}) };
    const res = (await h.recall(args)) as { content?: Array<{ text?: unknown }>; isError?: boolean } | null;
    const text = res && !res.isError && Array.isArray(res.content) ? res.content[0]?.text : undefined;
    let body: { memories?: unknown; degraded?: unknown } | null = null;
    try {
      body = typeof text === "string" ? JSON.parse(text) : null;
    } catch {
      body = null;
    }
    if (body === null || !Array.isArray(body.memories)) {
      say("probe: recall returned an error or unparseable result");
      return 1;
    }
    say(`probe limit ${o.probeLimit}, scope ${o.probeScope ? JSON.stringify(o.probeScope) : "server default"}: ${body.memories.length} hit(s)`);
    say("  rank tier        memory_id                             score    created_at");
    body.memories.forEach((m: any, i: number) => {
      const p = m && typeof m.payload === "object" && m.payload ? m.payload : {};
      const score = typeof m?.combined_score === "number" ? m.combined_score : typeof m?.score === "number" ? m.score : null;
      const item: Item = { n: i + 1, kind: "recall", rank: i + 1, text: "", memory_id: String(m?.id) };
      if (Array.isArray(p.tags) && p.tags.every((t: unknown) => typeof t === "string")) item.tags = p.tags;
      const created = typeof p.created_at === "string" ? p.created_at : "-";
      say(`  ${String(i + 1).padStart(4)} ${String(m?.tier ?? p.tier ?? "?").padEnd(11)} ${String(m?.id).padEnd(37)} ${score === null ? "   -   " : score.toFixed(4)}  ${created}${excluded(item) ? "  [excluded]" : ""}`);
    });
    if (Array.isArray(body.degraded)) {
      for (const d of body.degraded as any[]) say(`  degraded: ${String(d?.component ?? "?")} ${String(d?.status ?? "?")}`);
    }
    const g = h.guardStats();
    say(`  recorders (diverted writes): ${fmtCounts(h.recorderCounts)}`);
    say(`  guard escapes ${g.escapes}; pg reads ${h.pgStats.reads} refused ${h.pgStats.refused}`);
    for (const n of harnessNotes(h, cleared)) say(`  note: ${n}`);
    return g.escapes > 0 ? 3 : 0;
  } finally {
    await h.close();
  }
}

function runSwitch(which: "--off" | "--on", cmd: string): number {
  const r = spawnSync("/bin/sh", ["-c", cmd], { stdio: "inherit" });
  const code = r.status ?? 1;
  if (code !== 0) console.error(`[recall-eval] gate: the ${which} command exited ${r.status ?? r.signal ?? "?"}`);
  return code;
}

export type GateArm = "off1" | "on" | "off2";

/** One gate arm: a child `run` process. `run` is the RunFile it emitted, when it emitted one. */
export type RunArm = (args: string[], env: NodeJS.ProcessEnv) => Promise<{ exitCode: number; run?: RunFile }>;

export interface GateDeps {
  runArm: RunArm;
  /** Runs an --off/--on shell command; its exit code. */
  runSwitch: (which: "--off" | "--on", cmd: string) => number;
  /** The corpus fingerprint, taken by the gate process itself. */
  fingerprint: () => Promise<Fingerprint>;
  /** The env every arm starts from; each arm's assignments are merged over a copy. */
  env: NodeJS.ProcessEnv;
}

export interface GateOutcome {
  exit: number;
  fingerprint_before: Fingerprint;
  fingerprint_after?: Fingerprint;
  runs: Partial<Record<GateArm, RunFile>>;
  /** Set when all three arms completed. */
  verdict?: GateVerdict;
  /** Why the gate stopped before a verdict (ids and exit codes only). */
  stopped?: string;
}

/**
 * The gate: fingerprint, then off1, on and off2, each a fresh `run` child (`--label
 * <label>-<arm>`) whose env is `deps.env` merged with that arm's assignments, so a stage
 * switched by an env variable is read when src loads. An arm's --off/--on command runs just
 * before it. Then the fingerprint again, and applyOffOnOffGate. A switch command that fails,
 * or a child that fails or emits no run, stops the gate with exit 2; a child exit of 3 (guard
 * escape) stops it with exit 3.
 */
export async function runGate(o: CliOptions, deps: GateDeps): Promise<GateOutcome> {
  const arms: Array<{ arm: GateArm; which: "--off" | "--on"; cmd?: string; env: Record<string, string> }> = [
    { arm: "off1", which: "--off", cmd: o.off, env: o.offEnv ?? {} },
    { arm: "on", which: "--on", cmd: o.on, env: o.onEnv ?? {} },
    { arm: "off2", which: "--off", cmd: o.off, env: o.offEnv ?? {} },
  ];
  const before = await deps.fingerprint();
  const runs: GateOutcome["runs"] = {};
  const stop = (exit: number, stopped: string): GateOutcome => ({ exit, fingerprint_before: before, runs, stopped });
  for (const a of arms) {
    if (a.cmd !== undefined) {
      const code = deps.runSwitch(a.which, a.cmd);
      if (code !== 0) return stop(2, `the ${a.which} command before ${a.arm} exited ${code}`);
    }
    const r = await deps.runArm(["run", "--label", `${o.label}-${a.arm}`], { ...deps.env, ...a.env });
    if (r.run !== undefined) runs[a.arm] = r.run;
    if (r.exitCode === 3) return stop(3, `guard escape in the ${a.arm} run`);
    if (r.exitCode !== 0 || r.run === undefined) {
      return stop(2, `the ${a.arm} run failed (exit ${r.exitCode}${r.run === undefined ? ", no run emitted" : ""})`);
    }
  }
  const after = await deps.fingerprint();
  const verdict = applyOffOnOffGate(runs.off1!, runs.on!, runs.off2!, { before, after });
  return { exit: verdict.exit, fingerprint_before: before, fingerprint_after: after, runs, verdict };
}

const RUN_TS = fileURLToPath(import.meta.url);

/**
 * The live RunArm: `process.execPath --import <tsx loader> run.ts <args> --emit <tmp>`, stdio
 * inherited. The emitted RunFile is read back and its temp dir (inside the gitignored results
 * folder, never /tmp: it holds memory text) removed.
 */
const spawnArm: RunArm = (args, env) => {
  mkdirSync(RESULTS_DIR, { recursive: true, mode: 0o700 });
  const dir = mkdtempSync(join(RESULTS_DIR, ".arm-"));
  const emit = join(dir, "run.json");
  const tsx = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
  return new Promise((resolve) => {
    const finish = (exitCode: number) => {
      let run: RunFile | undefined;
      try {
        run = JSON.parse(readFileSync(emit, "utf8")) as RunFile;
      } catch {
        run = undefined;
      }
      rmSync(dir, { recursive: true, force: true });
      resolve({ exitCode, run });
    };
    const child = spawn(process.execPath, ["--import", tsx, RUN_TS, ...args, "--emit", emit], { env, stdio: "inherit" });
    child.on("error", () => finish(2));
    child.on("exit", (code) => finish(code ?? 2));
  });
};

async function cmdGate(o: CliOptions): Promise<number> {
  // Validated here so a bad file fails before any switch or child; each arm loads it again.
  const p = prepare(o);
  if (typeof p === "number") return p;
  clearStageFlags();
  // This process only fingerprints; the arms import src in their own processes.
  const h = await installHarness();
  try {
    const at = new Date().toISOString();
    const g = await runGate(o, { runArm: spawnArm, runSwitch, fingerprint: () => fingerprint(h), env: process.env });
    if (Object.keys(g.runs).length > 0) {
      const path = writeResults(`${today()}-gate-${o.label}`, {
        at, label: o.label, fingerprint_before: g.fingerprint_before, fingerprint_after: g.fingerprint_after,
        ...g.runs, verdict: g.verdict ?? null, stopped: g.stopped ?? null,
      });
      say(`gate ${o.label} -> ${path}`);
    }
    if (g.verdict !== undefined) say(formatGate(g.verdict));
    if (g.stopped !== undefined) say(`gate stopped: ${g.stopped} (exit ${g.exit})`);
    if (h.guardStats().escapes > 0) {
      say("GUARD ESCAPE in the gate process: the gate is void (exit 3)");
      return 3;
    }
    return g.exit;
  } finally {
    await h.close();
  }
}

function cmdCompare(o: CliOptions): number {
  const runs: RunFile[] = [];
  for (const f of o.files!) {
    try {
      runs.push(JSON.parse(readFileSync(f, "utf8")) as RunFile);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      console.error(`[recall-eval] compare: cannot read ${f} (${code ?? "not JSON"})`);
      return 2;
    }
  }
  const [a, b] = runs;
  try {
    if (!fingerprintsEqual(a.fingerprint, b.fingerprint_after ?? b.fingerprint)) say("NOT A GATE: memory differed");
    const v = applyGate(a, b, { requireSameFingerprint: false });
    say(formatGate(v));
    return v.exit;
  } catch (e) {
    console.error(`[recall-eval] compare: malformed result file (${(e as Error).name})`);
    return 2;
  }
}

export async function main(argv: string[]): Promise<number> {
  const o = parseArgs(argv);
  if ("error" in o) {
    console.error(`[recall-eval] ${o.error}\n${USAGE}`);
    return 2;
  }
  switch (o.cmd) {
    case "run": return cmdRun(o);
    case "probe": return cmdProbe(o);
    case "gate": return cmdGate(o);
    case "compare": return cmdCompare(o);
  }
}

const isDirectRun = (() => {
  try { return process.argv[1] ? import.meta.url === new URL(`file://${process.argv[1]}`).href : false; } catch { return false; }
})();
if (isDirectRun) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (e) => {
    console.error(`[recall-eval] fatal: ${(e as Error).name}: ${(e as Error).message}`);
    process.exit(2);
  });
}
