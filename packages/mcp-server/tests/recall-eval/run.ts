// tests/recall-eval/run.ts — the recall test set CLI: run, probe, gate, compare
// (see tests/recall-eval/README.md).
//
//   npx tsx tests/recall-eval/run.ts run [--label <name>] [--mode recall|recall+sessions|both] [--only <id>]
//   npx tsx tests/recall-eval/run.ts probe "<query>" [--limit <n>] [--project <name> | --all-projects]
//   npx tsx tests/recall-eval/run.ts gate --off "<cmd>" --on "<cmd>" [--label <name>]
//   npx tsx tests/recall-eval/run.ts compare <a.json> <b.json>
//
// Exit codes: 0 PASS or ok, 1 FAIL, 2 VOID / REFUSED / usage error, 3 guard escape.
//
// Write-free: every recall write goes to a recorder and every network and Postgres call
// through the harness guards (lib/env.ts). Only the judge uses the unguarded fetch.
// The terminal gets ids, groups, counts, outcomes and notes only: never item text,
// failed_items, judge reasons or source reasons. Content goes only to the gitignored
// tests/recall-eval/results/*.json.

import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { backupQuestions } from "./lib/backup.js";
import { installHarness, type Harness } from "./lib/env.js";
import { filterItems, loadExclusions, postDraftingMemoryIds, type Exclusions } from "./lib/exclude.js";
import { gatherFingerprint } from "./lib/fingerprint.js";
import { gradeQuestion } from "./lib/grade.js";
import { makeOllamaJudge, type Judge } from "./lib/judge.js";
import { approved, loadQuestions } from "./lib/questions.js";
import { combine, retrieveRecall, retrieveSessions } from "./lib/retrieve.js";
import { applyGate, fingerprintsEqual, formatGate, scoreMode, type Fingerprint, type ModeScore, type RunFile } from "./lib/score.js";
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
  "  gate --off \"<cmd>\" --on \"<cmd>\" [--label <name>]",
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
  files?: [string, string];
  questions: string;
}

const COMMANDS = ["run", "probe", "gate", "compare"] as const;
const VALUE_FLAGS = new Set(["--label", "--mode", "--only", "--limit", "--project", "--off", "--on"]);
const BOOL_FLAGS = new Set(["--all-projects"]);
const FLAGS_BY_CMD: Record<CliOptions["cmd"], ReadonlySet<string>> = {
  run: new Set(["--label", "--mode", "--only"]),
  probe: new Set(["--limit", "--project", "--all-projects"]),
  gate: new Set(["--off", "--on", "--label"]),
  compare: new Set(),
};
const LABEL = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export function parseArgs(argv: string[], env: NodeJS.ProcessEnv = process.env): CliOptions | { error: string } {
  const [cmd, ...rest] = argv;
  if (cmd === undefined) return { error: "missing command: run, probe, gate or compare" };
  if (!(COMMANDS as readonly string[]).includes(cmd)) return { error: `unknown command ${cmd} (run, probe, gate or compare)` };
  const c = cmd as CliOptions["cmd"];

  const flags = new Map<string, string | true>();
  const positional: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (!a.startsWith("--")) { positional.push(a); continue; }
    if (!VALUE_FLAGS.has(a) && !BOOL_FLAGS.has(a)) return { error: `unknown option ${a}` };
    if (!FLAGS_BY_CMD[c].has(a)) return { error: `${a} is not a ${c} option` };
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
    const off = str("--off");
    const on = str("--on");
    if (off === undefined || off.trim().length === 0) return { error: "gate needs --off \"<cmd>\"" };
    if (on === undefined || on.trim().length === 0) return { error: "gate needs --on \"<cmd>\"" };
    o.off = off;
    o.on = on;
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
 * retries is kept as `ranking_note`. `failed_items` is kept on fails only.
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
        post_drafting_memory_ids: postDrafting, degraded_retries: rec.retries,
      });
      continue;
    }
    let items = rec.items;
    let sessionDropped = 0;
    let sources: Record<string, string> | undefined;
    if (mode === "recall+sessions") {
      const s = await retrieveSessions(q, h.sessionsSearch, h.sessionsRead, ctx.ex.sessionIds);
      items = combine(rec.items, s.items);
      sessionDropped = s.droppedSessions;
      sources = s.sources;
    }
    const g = await gradeQuestion(q, items, ctx.judge);
    const r: QuestionResult = {
      id: q.id, group: q.group, mode, outcome: g.outcome, grader: g.grader, answering_item: g.answering_item,
      stale_hit: g.stale_hit, dropped: { memory: rec.dropped, session: sessionDropped },
      post_drafting_memory_ids: postDrafting, degraded_retries: rec.retries,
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

const today = (): string => new Date().toISOString().slice(0, 10);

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
    const path = writeResults(`${today()}-${o.label}`, run);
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

async function cmdGate(o: CliOptions): Promise<number> {
  const p = prepare(o);
  if (typeof p === "number") return p;
  const cleared = clearStageFlags();
  const h = await installHarness();
  try {
    const judge = judgeFromEnv(process.env, undefined, h.network, h.bases.ollama);
    const notes = [
      ...p.notes, ...harnessNotes(h, cleared), judgeNote(judge),
      "gate: one in-process harness for both runs; src is imported once, so the switch must act on a running process",
    ];
    const before = await fingerprint(h);
    if (runSwitch("--off", o.off!) !== 0) return 2;
    const off = await executeRun(h, p, { label: `${o.label}-off`, mode: "both", fingerprint: before, judge, notes });
    if (runSwitch("--on", o.on!) !== 0) return 2;
    const onStart = await fingerprint(h);
    const on = await executeRun(h, p, { label: `${o.label}-on`, mode: "both", fingerprint: onStart, judge, notes });
    on.fingerprint_after = await fingerprint(h);
    const verdict = applyGate(off, on, { requireSameFingerprint: true });
    const path = writeResults(`${today()}-gate-${o.label}`, { at: off.at, label: o.label, off, on, verdict });
    say(renderRun(off, null));
    say(renderRun(on, null));
    say(`gate ${o.label} -> ${path}`);
    say(formatGate(verdict));
    if (off.guard.escapes + on.guard.escapes > 0) {
      say("GUARD ESCAPE: the gate is void (exit 3)");
      return 3;
    }
    return verdict.exit;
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
