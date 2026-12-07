// src/past-sessions/jsonl.ts — JSONL session-file source for past-session search.
//
// Streams the raw Claude Code session files under SESSIONS_JSONL_DIR (default
// $HOME/.claude/projects). There is no index: each call walks the tree (at most 3 directory
// levels), reads every main file's header, then pre-filters and line-scans the qualifying
// files newest first.
// Read-only: files are only ever opened for reading.
//
// Identity and age follow the session-file lifecycle rules, with the same header-scan
// window:
//   - the session id is the first record's `sessionId`, never the filename;
//   - a file's date is the first record (within the first 20 lines) that HAS a
//     `timestamp`, never the mtime (early records such as last-prompt or permission-mode
//     carry a sessionId but no timestamp);
//   - the project is the first record's `cwd`;
//   - subagent files at <sid>/subagents/agent-*.jsonl belong to the parent <sid>.
// A file whose header yields no sessionId or no timestamp is skipped, and counted.
//
// Turns are `user` and `assistant` records only; api-request-blob (injected hook context
// with role "user"), attachments and every other type are not turns.
// Each record's text is cut to JSONL_RECORD_MAX_CHARS BEFORE it is matched or masked, and
// a malformed line (such as the unfinished last line of a file still being written) is
// skipped. Records at or after deps.processStart are never hits: each Claude session
// spawns its own server, so this excludes the session asking the question; a record with
// no timestamp inherits the last one seen in its file.
//
// Pre-filter: before a file is line-scanned, its raw text (read whole, at most
// READ_FILE_MAX_BYTES; a larger file is skipped and counted) must contain every query term
// case-insensitively, as a plain substring. That is a superset of the line scan's
// whole-word match on turn text, so it never drops a file the scan would match; only files
// that pass are parsed line by line. Subagent files are looked at only for a session whose
// main file passed the pre-filter.
//
// Bounded: the time budget is checked between files and every 500 lines, and at most
// JSONL_MAX_FILES files are looked at (pre-filtered); hitting either gives status
// `truncated` with `scanned`. Output is masked: the whole turn is masked before a snippet
// is cut from it.

import { createReadStream } from "node:fs";
import { open, readdir, stat, type FileHandle } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { StringDecoder } from "node:string_decoder";
import { maskText } from "./mask.js";
import {
  queryTerms, termRegex, snippetAround, hasScope, NO_SCOPE_STATUS, STOPWORDS,
} from "./summaries.js";
import {
  JSONL_BUDGET_MS, JSONL_MAX_FILES, JSONL_RECORD_MAX_CHARS, JSONL_DEFAULT_SINCE_DAYS, READ_FILE_MAX_BYTES,
  SEARCH_LIMIT_DEFAULT, SEARCH_LIMIT_MAX, LIST_LIMIT_DEFAULT, LIST_LIMIT_MAX,
  clamp,
  type ScopeOpts, type SessionHit, type SourceStatus, type Turn,
} from "./types.js";

/** Leading lines scanned for a file's sessionId, timestamp and cwd. */
const HEADER_SCAN_LINES = 20;

/** Directory levels walked below the root: <project>/<sid>/subagents. */
const MAX_DEPTH = 3;

/** Lines between time-budget checks inside one file. */
const BUDGET_CHECK_LINES = 500;

const DAY_MS = 86_400_000;

export interface JsonlDeps {
  dir: string;
  now: () => number;
  processStart: number;
  budgetMs?: number;
}

/** SESSIONS_JSONL_DIR when set and non-empty, otherwise <home>/.claude/projects. */
export function resolveJsonlDir(env: NodeJS.ProcessEnv, home: string): string {
  const configured = env.SESSIONS_JSONL_DIR?.trim();
  return configured ? configured : join(home, ".claude", "projects");
}

// ---------- records ----------

function isObj(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/** Epoch ms of an ISO timestamp, or undefined when absent or unparseable. */
function parseTs(v: unknown): number | undefined {
  if (typeof v !== "string") return undefined;
  const ms = Date.parse(v);
  return Number.isFinite(ms) ? ms : undefined;
}

/** Collects text parts until JSONL_RECORD_MAX_CHARS is reached; later parts are not built. */
class CappedText {
  private parts: string[] = [];
  private length = 0;
  get full(): boolean { return this.length >= JSONL_RECORD_MAX_CHARS; }
  add(s: string): void {
    if (this.full || s === "") return;
    this.parts.push(s);
    this.length += s.length + 1;
  }
  text(): string { return this.parts.join("\n").slice(0, JSONL_RECORD_MAX_CHARS); }
}

/** Text of a tool_result block's content: a string, or the text of its text blocks. */
function addToolResult(content: unknown, out: CappedText): void {
  if (typeof content === "string") out.add(content);
  else if (Array.isArray(content)) {
    for (const b of content) if (isObj(b) && b.type === "text" && typeof b.text === "string") out.add(b.text);
  }
}

/**
 * The searchable text of one JSONL record, or null when it is not a turn. Turns are `user`
 * and `assistant` records; from message.content this keeps string content, `text` blocks,
 * `tool_use.input` as compact JSON and `tool_result` text, and skips `thinking` blocks.
 * The text is cut to JSONL_RECORD_MAX_CHARS. A record with no text left is null too.
 */
export function recordToTurnText(record: unknown): {
  role: "user" | "assistant"; text: string; timestamp?: string; sessionId?: string; cwd?: string;
} | null {
  if (!isObj(record)) return null;
  const role = record.type;
  if (role !== "user" && role !== "assistant") return null;
  const message = record.message;
  if (!isObj(message)) return null;

  const out = new CappedText();
  const content = message.content;
  if (typeof content === "string") out.add(content);
  else if (Array.isArray(content)) {
    for (const block of content) {
      if (out.full) break;
      if (!isObj(block)) continue;
      if (block.type === "text" && typeof block.text === "string") out.add(block.text);
      else if (block.type === "tool_use" && block.input !== undefined) out.add(JSON.stringify(block.input) ?? "");
      else if (block.type === "tool_result") addToolResult(block.content, out);
    }
  }
  const text = out.text();
  if (text === "") return null;

  const turn: { role: "user" | "assistant"; text: string; timestamp?: string; sessionId?: string; cwd?: string } = { role, text };
  if (typeof record.timestamp === "string") turn.timestamp = record.timestamp;
  if (typeof record.sessionId === "string" && record.sessionId !== "") turn.sessionId = record.sessionId;
  if (typeof record.cwd === "string") turn.cwd = record.cwd;
  return turn;
}

// ---------- files ----------

interface JsonlFile { path: string; subagent: boolean }

interface Header { sessionId: string; ts: number; cwd?: string }

interface Candidate extends JsonlFile, Header {}

/** `unavailable` naming the path when the directory cannot be read, else null. */
async function dirProblem(dir: string): Promise<SourceStatus | null> {
  try {
    if ((await stat(dir)).isDirectory()) {
      await readdir(dir);
      return null;
    }
  } catch {
    // fall through
  }
  return { status: "unavailable", reason: `JSONL directory missing or unreadable: ${dir}` };
}

/** Every *.jsonl file at most MAX_DEPTH directory levels below `dir`, in path order. */
async function walk(dir: string): Promise<JsonlFile[]> {
  const out: JsonlFile[] = [];
  const visit = async (d: string, depth: number): Promise<void> => {
    let entries;
    try {
      entries = await readdir(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = join(d, e.name);
      if (e.isDirectory()) {
        if (depth < MAX_DEPTH) await visit(p, depth + 1);
      } else if (e.isFile() && e.name.endsWith(".jsonl")) {
        out.push({ path: p, subagent: depth === MAX_DEPTH && basename(d) === "subagents" });
      }
    }
  };
  await visit(dir, 0);
  return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/**
 * Feed each line of a file to `onLine` (with its 0-based number) until it returns false
 * or the file ends. Returns false when the file could not be read.
 */
async function forEachLine(path: string, onLine: (line: string, n: number) => boolean | void): Promise<boolean> {
  const stream = createReadStream(path, { encoding: "utf8" });
  const rl = createInterface({ input: stream, crlfDelay: Infinity });
  let failed = false;
  stream.on("error", () => { failed = true; rl.close(); });
  try {
    let n = 0;
    for await (const line of rl) {
      if (onLine(line, n++) === false) break;
    }
  } catch {
    failed = true;
  } finally {
    rl.close();
    stream.destroy();
  }
  return !failed;
}

function parseLine(line: string): unknown {
  if (line.trim() === "") return undefined;
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
}

/** sessionId, first timestamp and first cwd from the first HEADER_SCAN_LINES lines. */
async function readHeader(path: string): Promise<Header | null> {
  let sessionId: string | undefined;
  let ts: number | undefined;
  let cwd: string | undefined;
  const ok = await forEachLine(path, (line, n) => {
    if (n >= HEADER_SCAN_LINES) return false;
    const rec = parseLine(line);
    if (!isObj(rec)) return;
    if (sessionId === undefined && typeof rec.sessionId === "string" && rec.sessionId !== "") sessionId = rec.sessionId;
    if (ts === undefined) ts = parseTs(rec.timestamp);
    if (cwd === undefined && typeof rec.cwd === "string") cwd = rec.cwd;
    if (sessionId !== undefined && ts !== undefined && cwd !== undefined) return false;
  });
  if (!ok || sessionId === undefined || ts === undefined) return null;
  return cwd === undefined ? { sessionId, ts } : { sessionId, ts, cwd };
}

// ---------- budget and candidates ----------

interface Clock { over: () => boolean; budgetMs: number }

function clock(deps: JsonlDeps): Clock {
  const budgetMs = deps.budgetMs ?? JSONL_BUDGET_MS;
  const start = deps.now();
  return { budgetMs, over: () => deps.now() - start >= budgetMs };
}

/** True unless the call is scoped to a project and `cwd` is known and outside it. */
function projectAllows(scope: ScopeOpts, cwd: string | undefined): boolean {
  if (scope.include_all_projects === true || !scope.project) return true;
  return cwd === undefined || cwd.startsWith(scope.project);
}

/** True when the call is unscoped by project, or `cwd` is known and inside the project. */
function inProject(scope: ScopeOpts, cwd: string | undefined): boolean {
  if (scope.include_all_projects === true || !scope.project) return true;
  return cwd !== undefined && cwd.startsWith(scope.project);
}

/**
 * Read every file's header and keep those inside the window (scope.since, default
 * JSONL_DEFAULT_SINCE_DAYS; scope.until), before processStart, and inside the project
 * scope when the header names a cwd. Newest first.
 */
async function candidates(
  files: JsonlFile[], scope: ScopeOpts, deps: JsonlDeps, clk: Clock
): Promise<{ list: Candidate[]; skipped: number; outOfTime: boolean }> {
  const since = scope.since ? scope.since.getTime() : deps.now() - JSONL_DEFAULT_SINCE_DAYS * DAY_MS;
  const until = scope.until ? scope.until.getTime() : Infinity;
  const list: Candidate[] = [];
  let skipped = 0;
  for (const f of files) {
    if (clk.over()) return { list: sortNewest(list), skipped, outOfTime: true };
    const h = await readHeader(f.path);
    if (h === null) {
      skipped += 1;
      continue;
    }
    if (h.ts >= deps.processStart || h.ts < since || h.ts > until || !projectAllows(scope, h.cwd)) continue;
    list.push({ ...f, ...h });
  }
  return { list: sortNewest(list), skipped, outOfTime: false };
}

function sortNewest(list: Candidate[]): Candidate[] {
  return list.sort((a, b) => b.ts - a.ts);
}

function finalStatus(scanned: number, skipped: number, cut: string | null, large = 0): SourceStatus {
  const notes: string[] = [];
  if (cut) notes.push(cut);
  if (skipped > 0) {
    notes.push(`${skipped} file(s) skipped: unreadable, or no sessionId or timestamp in the first ${HEADER_SCAN_LINES} lines`);
  }
  if (large > 0) notes.push(`${large} file(s) over ${READ_FILE_MAX_BYTES} bytes not searched`);
  const status: SourceStatus = { status: cut ? "truncated" : "searched", scanned };
  if (notes.length > 0) status.reason = notes.join("; ");
  return status;
}

const budgetNote = (clk: Clock) => `time budget of ${clk.budgetMs} ms reached`;
const FILE_CAP_NOTE = `file cap of ${JSONL_MAX_FILES} reached`;

// ---------- search ----------

interface FileMatch { occurrences: number; turn: number; text: string; cwd: string | undefined; outOfTime: boolean }

/**
 * Line-scan one file for `terms` (every term must occur somewhere in the file). Returns
 * the turn naming the most distinct terms (earliest on a tie) and the total occurrence
 * count, or null when the file does not match.
 */
async function scanFile(c: Candidate, termRes: RegExp[], termGlobal: RegExp[], scope: ScopeOpts, deps: JsonlDeps, clk: Clock): Promise<FileMatch | null> {
  const seen = new Set<number>();
  let occurrences = 0;
  let index = -1;
  let lastTs = c.ts;
  let cwd = c.cwd;
  let best: { turn: number; text: string; distinct: number } | undefined;
  let outOfTime = false;
  let outOfScope = false;

  await forEachLine(c.path, (line, n) => {
    if (n > 0 && n % BUDGET_CHECK_LINES === 0 && clk.over()) {
      outOfTime = true;
      return false;
    }
    const rec = parseLine(line);
    if (!isObj(rec)) return;
    if (cwd === undefined && typeof rec.cwd === "string") {
      cwd = rec.cwd;
      if (!projectAllows(scope, cwd)) {
        outOfScope = true;
        return false;
      }
    }
    const ts = parseTs(rec.timestamp);
    if (ts !== undefined) lastTs = ts;
    const turn = recordToTurnText(rec);
    if (turn === null) return;
    index += 1;
    if (lastTs >= deps.processStart) return;
    let distinct = 0;
    for (let k = 0; k < termRes.length; k += 1) {
      if (!termRes[k].test(turn.text)) continue;
      distinct += 1;
      seen.add(k);
      occurrences += turn.text.match(termGlobal[k])?.length ?? 0;
    }
    if (distinct > (best?.distinct ?? 0)) best = { turn: index, text: turn.text, distinct };
  });

  if (outOfScope || !inProject(scope, cwd) || seen.size < termRes.length || best === undefined) {
    return outOfTime ? { occurrences: 0, turn: -1, text: "", cwd, outOfTime } : null;
  }
  return { occurrences, turn: best.turn, text: best.text, cwd, outOfTime };
}

/** Bytes read per pre-filter chunk; one buffer is reused for every file. */
export const PREFILTER_CHUNK_BYTES = 1024 * 1024;
const prefilterBuf = Buffer.alloc(PREFILTER_CHUNK_BYTES);

/**
 * The raw-text pre-filter: "pass" when the whole file contains every term
 * case-insensitively (plain substring, no word boundaries), "fail" when it does not,
 * "large" when the file is over READ_FILE_MAX_BYTES (never read), "unreadable" on error.
 * The file is read in chunks; each chunk is tested together with the tail of the text
 * before it (`overlap` UTF-16 units, at least twice the longest term), so a term that
 * straddles a chunk edge is still found.
 */
export async function prefilter(path: string, rawRes: RegExp[], overlap: number): Promise<"pass" | "fail" | "large" | "unreadable"> {
  let fh: FileHandle | undefined;
  try {
    if ((await stat(path)).size > READ_FILE_MAX_BYTES) return "large";
    fh = await open(path, "r");
    const decoder = new StringDecoder("utf8");
    const pending = new Set(rawRes);
    let carry = "";
    for (;;) {
      const { bytesRead } = await fh.read(prefilterBuf, 0, PREFILTER_CHUNK_BYTES, null);
      const text = carry + (bytesRead > 0 ? decoder.write(prefilterBuf.subarray(0, bytesRead)) : decoder.end());
      for (const re of pending) if (re.test(text)) pending.delete(re);
      if (pending.size === 0) return "pass";
      if (bytesRead === 0) return "fail";
      carry = text.slice(-overlap);
    }
  } catch {
    return "unreadable";
  } finally {
    await fh?.close().catch(() => undefined);
  }
}

/** Subagent files of a main session file: <dir>/<sessionId or file stem>/subagents/*.jsonl. */
function subagentFilesOf(c: Candidate, byParentDir: Map<string, JsonlFile[]>): JsonlFile[] {
  const dir = dirname(c.path);
  const keys = new Set([join(dir, c.sessionId), join(dir, basename(c.path, ".jsonl"))]);
  return [...keys].flatMap((k) => byParentDir.get(k) ?? []);
}

export async function searchJsonl(
  query: string,
  scope: ScopeOpts,
  limit: number,
  deps: JsonlDeps
): Promise<{ hits: SessionHit[]; status: SourceStatus }> {
  if (!hasScope(scope)) return { hits: [], status: { ...NO_SCOPE_STATUS } };
  const problem = await dirProblem(deps.dir);
  if (problem) return { hits: [], status: problem };

  // Stopwords never match on their own here, as in websearch_to_tsquery('english', …).
  const terms = queryTerms(query).filter((t) => !STOPWORDS.has(t.toLowerCase()));
  if (terms.length === 0) return { hits: [], status: { status: "searched", scanned: 0 } };
  const termRes = terms.map((t) => termRegex([t])!);
  const termGlobal = termRes.map((re) => new RegExp(re.source, `${re.flags}g`));
  // Same case folding as termRes (flags "iu"), without the word boundaries.
  const rawRes = terms.map((t) => new RegExp(t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "iu"));
  const overlap = 2 * Math.max(...terms.map((t) => t.length)) + 1;

  const clk = clock(deps);
  const files = await walk(deps.dir);
  // Subagent files grouped by their <sid> directory: <project>/<sid>/subagents/agent-*.jsonl.
  const byParentDir = new Map<string, JsonlFile[]>();
  for (const f of files) {
    if (!f.subagent) continue;
    const key = dirname(dirname(f.path));
    byParentDir.set(key, [...(byParentDir.get(key) ?? []), f]);
  }
  const { list, skipped: mainSkipped, outOfTime } = await candidates(files.filter((f) => !f.subagent), scope, deps, clk);
  const found: Array<{ hit: SessionHit; ts: number }> = [];
  let skipped = mainSkipped;
  let scanned = 0;
  let large = 0;
  let cut: string | null = outOfTime ? budgetNote(clk) : null;

  /** Pre-filter, then line-scan one file. "stop" when the search must end (cut is set). */
  const examine = async (c: Candidate): Promise<"pass" | "fail" | "stop"> => {
    if (scanned >= JSONL_MAX_FILES) { cut = FILE_CAP_NOTE; return "stop"; }
    if (clk.over()) { cut = budgetNote(clk); return "stop"; }
    scanned += 1;
    const pre = await prefilter(c.path, rawRes, overlap);
    if (pre === "large") large += 1;
    if (pre === "unreadable") skipped += 1;
    if (pre !== "pass") return "fail";
    const m = await scanFile(c, termRes, termGlobal, scope, deps, clk);
    if (m && m.turn >= 0) {
      const hit: SessionHit = {
        session_id: c.sessionId,
        project: maskText(m.cwd ?? "").text,
        date: new Date(c.ts).toISOString(),
        source: "jsonl",
        // A subagent file's turns are not the parent session's turns, so its hits carry no
        // turn pointer (readJsonlTurns reads the parent's main file).
        turn: c.subagent ? null : m.turn,
        snippet: snippetAround(maskText(m.text).text, terms),
        score: m.occurrences,
      };
      if (c.subagent) hit.subagent = true;
      found.push({ hit, ts: c.ts });
    }
    if (m?.outOfTime) { cut = budgetNote(clk); return "stop"; }
    return "pass";
  };

  scan: for (const c of cut ? [] : list) {
    const main = await examine(c);
    if (main === "stop") break;
    if (main === "fail") continue;
    const subFiles = subagentFilesOf(c, byParentDir);
    if (subFiles.length === 0) continue;
    const subs = await candidates(subFiles, scope, deps, clk);
    skipped += subs.skipped;
    if (subs.outOfTime) { cut = budgetNote(clk); break; }
    for (const s of subs.list) {
      if ((await examine(s)) === "stop") break scan;
    }
  }

  const hits = found
    .sort((a, b) => b.hit.score - a.hit.score || b.ts - a.ts)
    .slice(0, clamp(limit, SEARCH_LIMIT_DEFAULT, SEARCH_LIMIT_MAX))
    .map((f) => f.hit);
  return { hits, status: finalStatus(scanned, skipped, cut, large) };
}

// ---------- read ----------

/**
 * All turns of one file, numbered as searchJsonl numbers them, unmasked. With a clock, the
 * budget is checked every BUDGET_CHECK_LINES lines and the scan stops with outOfTime.
 */
async function fileTurns(path: string, clk?: Clock): Promise<{ turns: Turn[]; cwd?: string; outOfTime: boolean } | null> {
  const turns: Turn[] = [];
  let cwd: string | undefined;
  let outOfTime = false;
  const ok = await forEachLine(path, (line, n) => {
    if (clk && n > 0 && n % BUDGET_CHECK_LINES === 0 && clk.over()) {
      outOfTime = true;
      return false;
    }
    const rec = parseLine(line);
    if (cwd === undefined && isObj(rec) && typeof rec.cwd === "string") cwd = rec.cwd;
    const t = recordToTurnText(rec);
    if (t === null) return;
    const turn: Turn = { index: turns.length, role: t.role, text: t.text };
    if (t.timestamp !== undefined) turn.timestamp = t.timestamp;
    turns.push(turn);
  });
  return ok ? { turns, cwd, outOfTime } : null;
}

export async function readJsonlTurns(sessionId: string, deps: JsonlDeps): Promise<{ turns: Turn[] | null; reason?: string }> {
  const problem = await dirProblem(deps.dir);
  if (problem) return { turns: null, reason: problem.reason };

  const mains = (await walk(deps.dir)).filter((f) => !f.subagent);
  // The filename is only a lookup hint: a file counts only when its header names the session.
  const hinted = mains.filter((f) => basename(f.path) === `${sessionId}.jsonl`);
  const order = [...hinted, ...mains.filter((f) => !hinted.includes(f))];
  const clk = clock(deps);
  for (const f of order) {
    if (clk.over()) return { turns: null, reason: `${budgetNote(clk)} before the session file was found` };
    const h = await readHeader(f.path);
    if (h === null || h.sessionId !== sessionId) continue;
    // fileTurns holds every turn of the file in memory, so an oversized file is never read;
    // the caller falls back to the transcript row.
    try {
      if ((await stat(f.path)).size > READ_FILE_MAX_BYTES) return { turns: null, reason: "file too large" };
    } catch {
      return { turns: null, reason: "session file unreadable" };
    }
    const read = await fileTurns(f.path);
    if (read === null) return { turns: null, reason: "session file unreadable" };
    return { turns: read.turns.map((t) => ({ ...t, text: maskText(t.text).text })) };
  }
  return { turns: null, reason: "no session file" };
}

// ---------- list ----------

export async function listJsonlSessions(
  scope: ScopeOpts,
  limit: number,
  deps: JsonlDeps
): Promise<{ rows: { session_id: string; project: string; date: string; turns: number }[]; status: SourceStatus }> {
  if (!hasScope(scope)) return { rows: [], status: { ...NO_SCOPE_STATUS } };
  const problem = await dirProblem(deps.dir);
  if (problem) return { rows: [], status: problem };

  const want = clamp(limit, LIST_LIMIT_DEFAULT, LIST_LIMIT_MAX);
  const clk = clock(deps);
  const mains = (await walk(deps.dir)).filter((f) => !f.subagent);
  const { list, skipped, outOfTime } = await candidates(mains, scope, deps, clk);
  const rows: { session_id: string; project: string; date: string; turns: number }[] = [];
  const listed = new Set<string>();
  let scanned = 0;
  let cut: string | null = outOfTime ? budgetNote(clk) : null;

  for (const c of cut ? [] : list) {
    if (rows.length >= want) break;
    if (listed.has(c.sessionId)) continue;
    if (scanned >= JSONL_MAX_FILES) { cut = FILE_CAP_NOTE; break; }
    if (clk.over()) { cut = budgetNote(clk); break; }
    scanned += 1;
    const read = await fileTurns(c.path, clk);
    if (read === null) continue;
    if (read.outOfTime) { cut = budgetNote(clk); break; }
    const cwd = c.cwd ?? read.cwd;
    if (!inProject(scope, cwd)) continue;
    listed.add(c.sessionId);
    rows.push({
      session_id: c.sessionId,
      project: maskText(cwd ?? "").text,
      date: new Date(c.ts).toISOString(),
      turns: read.turns.length,
    });
  }
  return { rows, status: finalStatus(scanned, skipped, cut) };
}
