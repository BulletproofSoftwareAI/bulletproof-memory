// src/past-sessions/service.ts — the past-session search service and tool schemas.
//
// src/index.ts only registers sessions_list / sessions_search / sessions_read and calls the
// handlers here. This module applies the order of sources (summary, transcript, jsonl),
// project scoping, the hard caps from types.ts, masking, and the per-source `sources` block.
//
// Honesty: every response reports all three sources. A source that was called reports its
// own status; a source that threw is `unavailable` with a classified reason (never the raw
// message); a source left out by the caller is `unavailable` with reason `not requested`.
// `searched` is never reported for a source whose function was not called.
//
// Merging: ts_rank scores (summaries, transcripts) and raw JSONL match counts are on
// different scales, so each source's scores are divided by that source's best score in
// this result set (0..1) before the merge. Hits are then deduped on
// (session_id, source, turn), limited to 2 per session, and cut to the clamped limit.
//
// Masking: every string that leaves this module is masked. The sources mask whole texts
// before cutting snippets; this module masks again (idempotent) and, for reads, masks each
// whole turn BEFORE cutting it to READ_TURN_CHARS, so no fragment of a secret survives at
// an edge. Read-only throughout: the sources only SELECT and read files.

import { homedir } from "node:os";
import { z } from "zod";
import * as summariesSource from "./summaries.js";
import * as transcriptsSource from "./transcripts.js";
import * as jsonlSource from "./jsonl.js";
import { resolveJsonlDir, type JsonlDeps } from "./jsonl.js";
import { failureStatus } from "./summaries.js";
import { maskText } from "./mask.js";
import { hideRetired, stillValid, type Hide } from "./retired.js";
import {
  SEARCH_LIMIT_DEFAULT, SEARCH_LIMIT_MAX, LIST_LIMIT_DEFAULT, LIST_LIMIT_MAX,
  READ_MAX_TURNS, READ_TURN_CHARS, READ_MAX_CHARS,
  clamp,
  type ScopeOpts, type SessionHit, type SourceName, type SourceStatus, type SourcesBlock, type Turn,
} from "./types.js";

/** Captured once at module load: JSONL records at or after this are the asking session's own. */
export const PROCESS_START = Date.now();

/** Hits kept per session_id in a merged result (one session's subagent files would fill it). */
export const MAX_HITS_PER_SESSION = 2;

const SOURCE_ORDER: readonly SourceName[] = ["summary", "transcript", "jsonl"];

export interface PastSessionsDeps {
  summaries: Pick<typeof summariesSource, "searchSummaries" | "listSummarySessions">;
  transcripts: Pick<typeof transcriptsSource, "searchTranscripts" | "readTranscriptTurns" | "listTranscriptSessions">;
  jsonl: Pick<typeof jsonlSource, "searchJsonl" | "readJsonlTurns" | "listJsonlSessions">;
  jsonlDeps: JsonlDeps;
  retired?: RetiredReader;
}

export interface RetiredReader {
  /** The texts of the retired memories; `outdated` when a store did not answer and its last known ones were used. Throws when there are none to use. */
  read(): Promise<{ texts: string[]; outdated: boolean }>;
  /** The texts of the memories that are still valid. */
  valid(): Promise<string[]>;
}
let retiredReader: RetiredReader | undefined;
/** Where the server reads the retired memories from (index.ts). */
export function setRetiredReader(reader: RetiredReader): void { retiredReader = reader; }

const RETIRED_UNREADABLE = "the retired memories could not be read, so nothing is shown: a past session may quote one. Try again when the memory store answers";
const RETIRED_OUTDATED = "Not all retired memories could be read just now. The last list this server read is used for the rest: a memory that another server retired since may still be shown, and one that was restored since may still read [RETIRED MEMORY].";
class RetiredUnreadable extends Error {}

/**
 * Run a read with the passages of retired memories replaced. Only when something was replaced are the valid memories
 * read, and the read is repeated without replacing what one of them says too.
 */
async function withoutRetired<T extends object>(deps: PastSessionsDeps, run: (hide: Hide) => Promise<T>): Promise<T & { note?: string }> {
  if (!deps.retired) return run((t) => t);
  let list: { texts: string[]; outdated: boolean };
  try { list = await deps.retired.read(); } catch (err) {
    failureStatus(err, "service:retired"); // logged there
    throw new RetiredUnreadable(RETIRED_UNREADABLE);
  }
  const found = new Set<string>();
  let out = await run(hideRetired(list.texts, { found }));
  if (found.size > 0) {
    let valid: string[] = [];
    try { valid = await deps.retired.valid(); } catch (err) { failureStatus(err, "service:valid"); } // then all of it stays replaced
    const keep = stillValid(found, valid);
    if (keep.size > 0) out = await run(hideRetired(list.texts, { keep }));
  }
  return list.outdated ? { ...out, note: RETIRED_OUTDATED } : out;
}

function defaultDeps(): PastSessionsDeps {
  return {
    summaries: summariesSource,
    transcripts: transcriptsSource,
    jsonl: jsonlSource,
    jsonlDeps: { dir: resolveJsonlDir(process.env, homedir()), now: Date.now, processStart: PROCESS_START },
    ...(retiredReader ? { retired: retiredReader } : {}),
  };
}

const NOT_REQUESTED: SourceStatus = { status: "unavailable", reason: "not requested" };

const mask = (s: string): string => maskText(s).text;
// Session ids are not secrets, and masking a UUID (an all-digit segment can read as PHONE) breaks the
// pointer sessions_read needs. UUID-shaped ids pass through; anything else is still masked.
const SESSION_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const maskId = (s: string): string => (SESSION_UUID_RE.test(s) ? s : mask(s));

/** Mask a status's reason: a source's reason can carry a path (jsonl names its directory). */
function maskStatus(s: SourceStatus): SourceStatus {
  return s.reason === undefined ? s : { ...s, reason: mask(s.reason) };
}

/** Run one source; a throw becomes `unavailable` with a classified reason. The reason is masked. */
async function runSource<T extends { status: SourceStatus }>(
  name: SourceName, empty: Omit<T, "status">, call: () => Promise<T>
): Promise<T> {
  let r: T;
  try {
    r = await call();
  } catch (err) {
    r = { ...empty, status: failureStatus(err, `service:${name}`) } as T;
  }
  return { ...r, status: maskStatus(r.status) };
}

// ---------- search ----------

/** Divide each hit's score by the best score of its source in this set (0..1). */
function normalise(hits: SessionHit[]): SessionHit[] {
  const max = hits.reduce((m, h) => (Number.isFinite(h.score) && h.score > m ? h.score : m), 0);
  return hits.map((h) => ({ ...h, score: max > 0 && Number.isFinite(h.score) ? Math.max(0, h.score) / max : 0 }));
}

export async function sessionsSearch(
  args: { query: string; sources?: SourceName[]; limit?: number } & ScopeOpts,
  deps: PastSessionsDeps = defaultDeps()
): Promise<{ hits: SessionHit[]; sources: SourcesBlock; note?: string }> {
  return withoutRetired(deps, (hide) => searchHiding(args, deps, hide));
}

async function searchHiding(
  args: Parameters<typeof sessionsSearch>[0], deps: PastSessionsDeps, hide: Hide
): Promise<{ hits: SessionHit[]; sources: SourcesBlock }> {
  const scope: ScopeOpts = { project: args.project, exact_project: args.exact_project, include_all_projects: args.include_all_projects, since: args.since, until: args.until };
  const limit = clamp(args.limit, SEARCH_LIMIT_DEFAULT, SEARCH_LIMIT_MAX);
  const requested = new Set<SourceName>(args.sources && args.sources.length > 0 ? args.sources : SOURCE_ORDER);
  const sources: SourcesBlock = { summary: { ...NOT_REQUESTED }, transcript: { ...NOT_REQUESTED }, jsonl: { ...NOT_REQUESTED } };
  const runs: Record<SourceName, () => Promise<{ hits: SessionHit[]; status: SourceStatus }>> = {
    summary: () => deps.summaries.searchSummaries(args.query, scope, limit, hide),
    transcript: () => deps.transcripts.searchTranscripts(args.query, scope, limit, hide),
    jsonl: () => deps.jsonl.searchJsonl(args.query, scope, limit, deps.jsonlDeps, hide),
  };

  // Each hit remembers its source's position, so equal normalised scores stay in source order.
  const merged: Array<{ hit: SessionHit; order: number }> = [];
  for (const [order, name] of SOURCE_ORDER.entries()) {
    if (!requested.has(name)) continue;
    const r = await runSource(name, { hits: [] as SessionHit[] }, runs[name]);
    sources[name] = r.status;
    for (const hit of normalise(r.hits)) merged.push({ hit, order });
  }

  merged.sort((a, b) => b.hit.score - a.hit.score || a.order - b.order || (a.hit.date < b.hit.date ? 1 : a.hit.date > b.hit.date ? -1 : 0));

  const seen = new Set<string>();
  const perSession = new Map<string, number>();
  const hits: SessionHit[] = [];
  for (const { hit } of merged) {
    if (hits.length >= limit) break;
    const key = JSON.stringify([hit.session_id, hit.source, hit.turn]);
    if (seen.has(key)) continue;
    const n = perSession.get(hit.session_id) ?? 0;
    if (n >= MAX_HITS_PER_SESSION) continue;
    seen.add(key);
    perSession.set(hit.session_id, n + 1);
    hits.push({ ...hit, session_id: maskId(hit.session_id), project: mask(hit.project), date: mask(hit.date), snippet: mask(hit.snippet) });
  }
  return { hits, sources };
}

// ---------- list ----------

type ListRow = { session_id: string; project: string; date: string; turns?: number };

export async function sessionsList(
  args: { limit?: number } & ScopeOpts,
  deps: PastSessionsDeps = defaultDeps()
): Promise<{ sessions: { session_id: string; project: string; date: string; turns: number | null; sources: SourceName[] }[]; sources: SourcesBlock }> {
  const scope: ScopeOpts = { project: args.project, exact_project: args.exact_project, include_all_projects: args.include_all_projects, since: args.since, until: args.until };
  const limit = clamp(args.limit, LIST_LIMIT_DEFAULT, LIST_LIMIT_MAX);
  const runs: Record<SourceName, () => Promise<{ rows: ListRow[]; status: SourceStatus }>> = {
    summary: () => deps.summaries.listSummarySessions(scope, limit),
    transcript: () => deps.transcripts.listTranscriptSessions(scope, limit),
    jsonl: () => deps.jsonl.listJsonlSessions(scope, limit, deps.jsonlDeps),
  };
  const sources = {} as SourcesBlock;
  const bySession = new Map<string, { session_id: string; project: string; date: string; turns: number | null; sources: SourceName[] }>();

  // Later sources overwrite project, date and turns: JSONL's file facts beat the transcript
  // row's, which beat the summary's (a summary's date is when it was written, not the start).
  for (const name of SOURCE_ORDER) {
    const r = await runSource(name, { rows: [] as ListRow[] }, runs[name]);
    sources[name] = r.status;
    for (const row of r.rows) {
      const cur = bySession.get(row.session_id) ?? { session_id: maskId(row.session_id), project: "", date: "", turns: null, sources: [] };
      cur.project = mask(row.project);
      cur.date = mask(row.date);
      if (typeof row.turns === "number") cur.turns = row.turns;
      if (!cur.sources.includes(name)) cur.sources.push(name);
      bySession.set(row.session_id, cur);
    }
  }

  const sessions = [...bySession.values()]
    .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0))
    .slice(0, limit);
  return { sessions, sources };
}

// ---------- read ----------

/** The [from, to] turn indexes (inclusive) to return, and whether the caps narrowed them. */
function readWindow(
  count: number, args: { around_turn?: number; from_turn?: number; to_turn?: number }
): { from: number; to: number; narrowed: boolean } {
  const last = Math.max(0, count - 1);
  if (typeof args.around_turn === "number") {
    const centre = Math.min(Math.max(0, Math.floor(args.around_turn)), last);
    const from = Math.max(0, Math.min(centre - Math.floor(READ_MAX_TURNS / 2), count - READ_MAX_TURNS));
    return { from, to: Math.min(last, from + READ_MAX_TURNS - 1), narrowed: false };
  }
  const from = Math.max(0, Math.floor(args.from_turn ?? 0));
  const wantedTo = typeof args.to_turn === "number" ? Math.floor(args.to_turn) : last;
  const to = Math.min(wantedTo, last, from + READ_MAX_TURNS - 1);
  return { from, to, narrowed: Math.min(wantedTo, last) > to };
}

export async function sessionsRead(
  args: { session_id: string; source?: "jsonl" | "transcript"; around_turn?: number; from_turn?: number; to_turn?: number },
  deps: PastSessionsDeps = defaultDeps()
): Promise<ReadAnswer & { note?: string }> {
  return withoutRetired(deps, (hide) => readHiding(args, deps, hide));
}

/** `cut`: the turn is longer than its text here. `more`: turns after the last one here were asked for and left out. */
type ReadAnswer = { found: boolean; reason?: string; source?: "jsonl" | "transcript"; turns: Array<Turn & { cut?: true }>; truncated: boolean; more?: true };

async function readHiding(args: Parameters<typeof sessionsRead>[0], deps: PastSessionsDeps, hide: Hide): Promise<ReadAnswer> {
  const order: Array<"jsonl" | "transcript"> = args.source ? [args.source] : ["jsonl", "transcript"];
  const reasons: string[] = [];
  for (const name of order) {
    let read: { turns: Turn[] | null; reason?: string };
    try {
      read = name === "jsonl"
        ? await deps.jsonl.readJsonlTurns(args.session_id, deps.jsonlDeps)
        : await deps.transcripts.readTranscriptTurns(args.session_id);
    } catch (err) {
      read = { turns: null, reason: failureStatus(err, `service:read:${name}`).reason };
    }
    if (read.turns === null || read.turns.length === 0) {
      reasons.push(`${name}: ${read.turns === null ? (read.reason ?? "not found") : "no turns"}`);
      continue;
    }

    const { from, to, narrowed } = readWindow(read.turns.length, args);
    let truncated = narrowed, more = narrowed;
    let budget = READ_MAX_CHARS;
    const turns: ReadAnswer["turns"] = [];
    for (const t of read.turns) {
      if (t.index < from || t.index > to) continue;
      if (budget <= 0) { truncated = more = true; break; }
      // Mask the whole turn first, then cut: an edge can never split an unmasked secret, or a retired text.
      const masked = hide(mask(t.text));
      const cap = Math.min(READ_TURN_CHARS, budget);
      const text = masked.slice(0, cap);
      budget -= text.length;
      const out: ReadAnswer["turns"][number] = { index: t.index, role: t.role, text };
      if (masked.length > cap) truncated = out.cut = true;
      if (t.timestamp !== undefined) out.timestamp = mask(t.timestamp);
      turns.push(out);
    }
    return { found: true, source: name, turns, truncated, ...(more ? { more } : {}) };
  }
  return { found: false, reason: mask(reasons.join("; ")), turns: [], truncated: false };
}

// ---------- for a program that acts for one signed-in person (person-routes.ts) ----------

/** The rows in Postgres only: the session files on this server's disk belong to whoever runs it. */
function storedOnly(): PastSessionsDeps {
  const status: SourceStatus = { status: "unavailable", reason: "session files on the server's disk are not read here" };
  return {
    ...defaultDeps(),
    jsonl: {
      searchJsonl: async () => ({ hits: [], status }),
      listJsonlSessions: async () => ({ rows: [], status }),
      readJsonlTurns: async () => ({ turns: null, reason: status.reason }),
    },
  };
}
export const personSessions = {
  list: (limit?: number) => sessionsList({ include_all_projects: true, limit }, storedOnly()),
  search: (query: string, limit?: number) => sessionsSearch({ query, include_all_projects: true, limit }, storedOnly()),
  read: (session_id: string, from_turn?: number) => sessionsRead({ session_id, source: "transcript", from_turn }, storedOnly()),
};

// ---------- tool schemas ----------

const scopeShape = {
  project: z.string().optional()
    .describe("Project scope: the session's working directory, or the exact summary project name. With the all_projects grant also the start of a working directory; without it exactly that directory, and \"/\" is refused"),
  include_all_projects: z.boolean().optional()
    .describe("Set true to search every project. Needs the all_projects grant: a session with BPM_ACCESS_DEFAULT=agent, the default, is refused and names a project instead"),
  since: z.string().datetime({ offset: true }).optional()
    .describe("ISO 8601 datetime; only sessions at or after this instant (JSONL defaults to the last 14 days)"),
  until: z.string().datetime({ offset: true }).optional()
    .describe("ISO 8601 datetime; only sessions at or before this instant"),
};

const scoped = (a: { project?: string; include_all_projects?: boolean }): boolean =>
  a.include_all_projects === true || (typeof a.project === "string" && a.project.length > 0);
const SCOPE_MESSAGE = "project or include_all_projects: true is required";

export const SessionsSearchShape = {
  query: z.string().describe("Words to find in past sessions (full-text; every term must match in JSONL files)"),
  sources: z.array(z.enum(["summary", "transcript", "jsonl"])).optional()
    .describe("Sources to search (default all three, in the order summary, transcript, jsonl)"),
  limit: z.number().optional()
    .describe(`Maximum hits (default ${SEARCH_LIMIT_DEFAULT}, capped at ${SEARCH_LIMIT_MAX})`),
  ...scopeShape,
};
export const SessionsSearchSchema = z.object(SessionsSearchShape).refine(scoped, { message: SCOPE_MESSAGE });

export const SessionsListShape = {
  limit: z.number().optional()
    .describe(`Maximum sessions (default ${LIST_LIMIT_DEFAULT}, capped at ${LIST_LIMIT_MAX})`),
  ...scopeShape,
};
export const SessionsListSchema = z.object(SessionsListShape).refine(scoped, { message: SCOPE_MESSAGE });

export const SessionsReadShape = {
  session_id: z.string().min(1).describe("Session id from sessions_search or sessions_list"),
  source: z.enum(["jsonl", "transcript"]).optional()
    .describe("Read only this source; required with around_turn, from_turn or to_turn (pass the hit's `source`). " +
      "Without turn arguments the default is the JSONL file, then the stored transcript"),
  around_turn: z.number().int().min(0).optional()
    .describe(`Return up to ${READ_MAX_TURNS} turns centred on this turn (a hit's \`turn\`); wins over from_turn/to_turn`),
  from_turn: z.number().int().min(0).optional().describe("First turn of a range (inclusive)"),
  to_turn: z.number().int().min(0).optional().describe(`Last turn of a range (inclusive; at most ${READ_MAX_TURNS} turns are returned)`),
};
export const SessionsReadSchema = z.object(SessionsReadShape).refine(
  (a) => a.from_turn === undefined || a.to_turn === undefined || a.from_turn <= a.to_turn,
  { message: "from_turn must be at most to_turn" }
).refine(
  // Turn numbers differ between a JSONL file and its transcript row, so a turn is only
  // meaningful together with the source that numbered it.
  (a) => a.source !== undefined || (a.around_turn === undefined && a.from_turn === undefined && a.to_turn === undefined),
  {
    message: "source is required with around_turn, from_turn or to_turn: jsonl and transcript number turns " +
      "differently, so pass the hit's source with its turn",
    path: ["source"],
  }
);

// ---------- tool descriptions ----------

const WHEN_TO_USE =
  "Use before concluding that something is unknown, when memory_recall returns little or conflicting results, " +
  "or when the exact wording or the order of events matters.";
const GUARANTEES =
  "Read-only. Name the working directory of the sessions as project; include_all_projects: true needs the all_projects grant, which a session does not have by default. " +
  "The encrypted archive is never searched. Passages of memories that a rollback retired read [RETIRED MEMORY]. All output is masked (emails, keys, tokens, phone numbers become [EMAIL], [APIKEY] and so on). " +
  "Every response has a `sources` block: searched, unavailable (with reason) or truncated (with scanned).";

export const SESSIONS_SEARCH_DESCRIPTION =
  "Search past Claude Code sessions word for word: session summaries, stored transcripts (about 14 days) and raw " +
  "JSONL session files (default last 14 days). " + WHEN_TO_USE + " Returns ranked hits with session_id, date, " +
  "source, turn and a masked snippet; to read around a hit, pass session_id, source and turn to sessions_read " +
  "(turn as around_turn). " + GUARANTEES;

export const SESSIONS_LIST_DESCRIPTION =
  "List recent past Claude Code sessions with project, start date, turn count and which sources hold each " +
  "(summary, transcript, jsonl). " + WHEN_TO_USE + " " + GUARANTEES;

export const SESSIONS_READ_DESCRIPTION =
  `Read a bounded window (at most ${READ_MAX_TURNS} turns, ${READ_TURN_CHARS} characters per turn, ` +
  `${READ_MAX_CHARS} in total) of one past session, from its JSONL file or else its stored transcript. ` +
  "Use after sessions_search to see the exact words around a hit. Returns {found: false, reason} when the " +
  "session file was pruned and the transcript is archived. Read-only. The encrypted archive is never read. " +
  "Passages of memories that a rollback retired read [RETIRED MEMORY]. " +
  "All output is masked.";

// ---------- handlers (registered in src/index.ts with exactly one argument, QA-19) ----------

type ToolResult = { content: Array<{ type: "text"; text: string }>; isError?: true };

const ok = (result: unknown): ToolResult => ({ content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] });

function invalid(error: z.ZodError): ToolResult {
  const msg = error.issues.map((i) => (i.path.length > 0 ? `${i.path.join(".")}: ${i.message}` : i.message)).join("; ");
  return { content: [{ type: "text" as const, text: `Invalid arguments: ${msg}` }], isError: true };
}

function failed(err: unknown): ToolResult {
  if (err instanceof RetiredUnreadable) return { content: [{ type: "text" as const, text: `Error: ${err.message}` }], isError: true };
  return { content: [{ type: "text" as const, text: `Error: ${mask(failureStatus(err, "service").reason ?? "")}` }], isError: true };
}

/** May the caller read across projects? Set by the server (index.ts); until then nobody may. */
let mayReadAllProjects: () => boolean = () => false;
export const setAllProjectsSource = (source: () => boolean): void => { mayReadAllProjects = source; };
/** Without that grant `project` is one working directory: the start of one ("/home") would be every project again. */
const exactly = (): { exact_project?: true } => (mayReadAllProjects() ? {} : { exact_project: true });

const toDate = (s: string | undefined): Date | undefined => (s === undefined ? undefined : new Date(s));

export async function handleSessionsSearch(args: unknown, deps?: PastSessionsDeps): Promise<ToolResult> {
  const p = SessionsSearchSchema.safeParse(args);
  if (!p.success) return invalid(p.error);
  try {
    return ok(await sessionsSearch({ ...p.data, ...exactly(), since: toDate(p.data.since), until: toDate(p.data.until) }, deps));
  } catch (err) {
    return failed(err);
  }
}

export async function handleSessionsList(args: unknown, deps?: PastSessionsDeps): Promise<ToolResult> {
  const p = SessionsListSchema.safeParse(args);
  if (!p.success) return invalid(p.error);
  try {
    return ok(await sessionsList({ ...p.data, ...exactly(), since: toDate(p.data.since), until: toDate(p.data.until) }, deps));
  } catch (err) {
    return failed(err);
  }
}

export async function handleSessionsRead(args: unknown, deps?: PastSessionsDeps): Promise<ToolResult> {
  const p = SessionsReadSchema.safeParse(args);
  if (!p.success) return invalid(p.error);
  try {
    return ok(await sessionsRead(p.data, deps));
  } catch (err) {
    return failed(err);
  }
}
