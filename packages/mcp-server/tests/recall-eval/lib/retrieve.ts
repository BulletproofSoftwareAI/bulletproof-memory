// tests/recall-eval/lib/retrieve.ts — the two retrieval modes as numbered items
// (see tests/recall-eval/README.md).
//
// Every function takes its handlers as arguments, so it runs against fakes in the unit
// tests and against the harness (env.ts) live. Handler results are MCP ToolResult objects:
// `{ content: [{ type: "text", text }], isError? }`, with the body as JSON in content[0].text.
// Nothing here prints; item text goes only to the caller.

import type { Item, Question } from "./types.js";
import type { Harness } from "./env.js";

export const RECALL_LIMIT = 5;
export const SESSIONS_LIMIT = 5;
export const SESSION_READS = 2;
// Exactly the limit a session uses: the server sizes its rerank candidate pool from `limit`
// (src/index.ts:3081-3092, :3585-3588), so fetching more would change which memories rank top 5.
export const RECALL_FETCH_LIMIT = 5;
/**
 * Requested from sessions_search (its maximum, SEARCH_LIMIT_MAX) only when the first search,
 * at SESSIONS_LIMIT, returned an excluded session (drafting sessions hold the answers
 * verbatim), so the top SESSIONS_LIMIT survivors can still be kept.
 */
export const SESSIONS_FETCH_LIMIT = 25;

/**
 * Rerank `detail`s (src/index.ts:3445-3468, :3831-3841) reported with status "unconfigured":
 * the reranker was up but did not rank every candidate this time. All four are collected, but
 * only scorer_busy and gate_unknown are transient: they are retried, and if they persist the
 * question is ungraded. partial_budget and budget_exhausted are the host's capacity (the
 * steady state on a CPU host, src/index.ts:3452-3460), so they are NOT retried: the question
 * is graded and the detail is recorded as its ranking_note.
 */
const RERANK_RETRY_DETAILS: ReadonlySet<string> = new Set(["scorer_busy", "gate_unknown", "partial_budget", "budget_exhausted"]);
const RERANK_UNGRADED_DETAILS: ReadonlySet<string> = new Set(["scorer_busy", "gate_unknown"]);

/** The parsed JSON body of a ToolResult, or null when it is an error or unparseable. */
function toolBody(result: unknown): unknown {
  const text = toolText(result);
  if (text === null) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/**
 * Items from a memory_recall body. Text is `payload.content` when it is a string, else "".
 * An unparseable body, or one without `memories[]`, gives no items and counts as degraded
 * (unavailable). `rerankDetails` lists the RERANK_RETRY_DETAILS of "rerank" degraded
 * entries. Other entries with status "unconfigured" (an unconfigured tier) are a topology
 * fact, never a retry trigger.
 */
export function buildRecallItems(responseText: string): { items: Item[]; degradedUnavailable: boolean; rerankDetails: string[] } {
  let body: unknown;
  try {
    body = JSON.parse(responseText);
  } catch {
    return { items: [], degradedUnavailable: true, rerankDetails: [] };
  }
  if (!isRecord(body) || !Array.isArray(body.memories)) return { items: [], degradedUnavailable: true, rerankDetails: [] };

  const items: Item[] = body.memories.map((m, i) => {
    const mem = isRecord(m) ? m : {};
    const payload = isRecord(mem.payload) ? mem.payload : {};
    const item: Item = { n: i + 1, kind: "recall", rank: i + 1, text: typeof payload.content === "string" ? payload.content : "" };
    if (typeof mem.id === "string" || typeof mem.id === "number") item.memory_id = String(mem.id);
    if (typeof payload.created_at === "string") item.created_at = payload.created_at;
    if (Array.isArray(payload.tags) && payload.tags.every((t) => typeof t === "string")) item.tags = [...(payload.tags as string[])];
    return item;
  });
  const entries = Array.isArray(body.degraded) ? body.degraded.filter(isRecord) : [];
  const degradedUnavailable = entries.some((d) => d.status === "unavailable");
  const rerankDetails = entries
    .filter((d) => d.component === "rerank" && typeof d.detail === "string" && RERANK_RETRY_DETAILS.has(d.detail))
    .map((d) => d.detail as string);
  return { items, degradedUnavailable, rerankDetails };
}

/** The text of a ToolResult, or null when it is an error result or has no text. */
function toolText(result: unknown): string | null {
  if (result === null || typeof result !== "object") return null;
  const r = result as { content?: unknown; isError?: unknown };
  if (r.isError || !Array.isArray(r.content) || r.content.length === 0) return null;
  const first = r.content[0] as { text?: unknown } | null;
  return first && typeof first.text === "string" ? first.text : null;
}

const realSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * memory_recall with limit 5 (what a session gets) and the question's scope (the full payload
 * is always returned). Items `exclude` matches are dropped (counted in `dropped`) and the survivors
 * renumbered; an excluded item is NOT refilled, because over-fetching changes the ranking.
 * Only three states are retried: unavailable (an "unavailable" degraded entry, an error
 * result, an unparseable body or a throw), and a rerank entry whose detail is scorer_busy or
 * gate_unknown. They are retried up to `retries` times, `delayMs` apart. The last try decides:
 * `degraded` (the question is ungraded) when one of them remains; otherwise a partial_budget
 * or budget_exhausted detail (never retried) becomes `ranking_note` and the question is
 * graded. `dropped` reports the last try.
 */
export async function retrieveRecall(
  q: Question,
  recall: Harness["recall"],
  opts: { retries?: number; delayMs?: number; sleep?: (ms: number) => Promise<void> } = {},
  exclude?: (it: Item) => boolean,
): Promise<{ items: Item[]; retries: number; degraded: boolean; dropped: number; ranking_note?: string }> {
  const maxRetries = opts.retries ?? 2;
  const delayMs = opts.delayMs ?? 5000;
  const sleep = opts.sleep ?? realSleep;
  const args: Record<string, unknown> = { query: q.query, limit: RECALL_FETCH_LIMIT, ...q.scope };

  let retries = 0;
  for (;;) {
    let built: { items: Item[]; degradedUnavailable: boolean; rerankDetails: string[] };
    try {
      const text = toolText(await recall(args));
      built = text === null ? { items: [], degradedUnavailable: true, rerankDetails: [] } : buildRecallItems(text);
    } catch {
      built = { items: [], degradedUnavailable: true, rerankDetails: [] };
    }
    const retryable = built.degradedUnavailable || built.rerankDetails.some((d) => RERANK_UNGRADED_DETAILS.has(d));
    if (!retryable || retries >= maxRetries) {
      const survivors = exclude ? built.items.filter((it) => !exclude(it)) : built.items;
      const items = survivors.slice(0, RECALL_LIMIT).map((it, i) => ({ ...it, n: i + 1, rank: i + 1 }));
      const degraded = built.degradedUnavailable || built.rerankDetails.some((d) => RERANK_UNGRADED_DETAILS.has(d));
      const out: { items: Item[]; retries: number; degraded: boolean; dropped: number; ranking_note?: string } =
        { items, retries, degraded, dropped: built.items.length - survivors.length };
      if (!degraded && built.rerankDetails.length > 0) out.ranking_note = [...new Set(built.rerankDetails)].join(", ");
      return out;
    }
    retries++;
    await sleep(delayMs);
  }
}

/** "status" or "status: reason" for one entry of a sessions_search `sources` block. */
function sourceStatus(v: unknown): string {
  if (!isRecord(v) || typeof v.status !== "string") return "error";
  return typeof v.reason === "string" && v.reason.length > 0 ? `${v.status}: ${v.reason}` : v.status;
}

/**
 * sessions_search with the query, include_all_projects true and limit 5, the size a session
 * asks for. Only when a hit's session_id is in `excludeSessionIds` is it searched again with
 * limit 25 (`refetched`), and that response is used. Excluded hits are dropped first (counted
 * in `droppedSessions`); the top 5 survivors become snippet items, and sessions_read runs around the turn of the top 2
 * of those 5 that have one (with the hit's source). Snippet items come first, then one item
 * per read window, its turns joined as "[role] text" lines in turn order, with `focus` at the
 * start of the hit turn's line when the window holds that turn.
 * Each item keeps its hit's `date` when that is a string.
 * `sources` holds the status of each search source; a failed search (first or refetch) is
 * `search: "error"` with no items, and a read that failed or found nothing is `read:<k>` with
 * no item.
 */
export async function retrieveSessions(
  q: Question,
  search: Harness["sessionsSearch"],
  read: Harness["sessionsRead"],
  excludeSessionIds: Set<string>,
): Promise<{ items: Item[]; sources: Record<string, string>; droppedSessions: number; refetched: boolean }> {
  const searchBody = async (limit: number): Promise<Record<string, unknown> & { hits: unknown[] } | null> => {
    let b: unknown;
    try {
      b = toolBody(await search({ query: q.query, include_all_projects: true, limit }));
    } catch {
      b = null;
    }
    return isRecord(b) && Array.isArray(b.hits) ? (b as Record<string, unknown> & { hits: unknown[] }) : null;
  };
  const excluded = (h: Record<string, unknown>) => typeof h.session_id === "string" && excludeSessionIds.has(h.session_id);

  let body = await searchBody(SESSIONS_LIMIT);
  if (body === null) return { items: [], sources: { search: "error" }, droppedSessions: 0, refetched: false };
  const refetched = body.hits.filter(isRecord).some(excluded);
  if (refetched) {
    body = await searchBody(SESSIONS_FETCH_LIMIT);
    if (body === null) return { items: [], sources: { search: "error" }, droppedSessions: 0, refetched };
  }

  const sources: Record<string, string> = {};
  if (isRecord(body.sources)) {
    for (const [name, v] of Object.entries(body.sources)) sources[name] = sourceStatus(v);
  }

  const all = body.hits.filter(isRecord);
  const survivors = all.filter((h) => !excluded(h));
  const droppedSessions = all.length - survivors.length;
  const hits = survivors.slice(0, SESSIONS_LIMIT);
  const items: Item[] = hits.map((h, i) => {
    const item: Item = { n: i + 1, kind: "snippet", rank: i + 1, text: typeof h.snippet === "string" ? h.snippet : "" };
    if (typeof h.session_id === "string") item.session_id = h.session_id;
    if (typeof h.date === "string") item.date = h.date;
    return item;
  });

  const toRead = hits
    .filter((h) => typeof h.session_id === "string" && typeof h.turn === "number"
      && (h.source === "jsonl" || h.source === "transcript"))
    .slice(0, SESSION_READS);
  let readRank = 0;
  for (const [k, h] of toRead.entries()) {
    const key = `read:${k + 1}`;
    let r: unknown;
    try {
      r = toolBody(await read({ session_id: h.session_id, source: h.source, around_turn: h.turn }));
    } catch {
      r = null;
    }
    if (!isRecord(r) || typeof r.found !== "boolean" || !Array.isArray(r.turns)) { sources[key] = "error"; continue; }
    if (!r.found) { sources[key] = "not found"; continue; }
    const ordered = r.turns
      .filter(isRecord)
      .map((t, i) => ({ t, order: typeof t.index === "number" ? t.index : i }))
      .sort((a, b) => a.order - b.order);
    const lines = ordered
      .map(({ t }) => `[${typeof t.role === "string" ? t.role : "?"}] ${typeof t.text === "string" ? t.text : ""}`);
    readRank++;
    const item: Item = { n: items.length + 1, kind: "read", rank: readRank, text: lines.join("\n"), session_id: h.session_id as string };
    if (typeof h.date === "string") item.date = h.date;
    const hitLine = ordered.findIndex(({ t }) => t.index === h.turn);
    if (hitLine >= 0) item.focus = lines.slice(0, hitLine).reduce((sum, l) => sum + l.length + 1, 0);
    items.push(item);
  }
  return { items, sources, droppedSessions, refetched };
}

/**
 * True when any `sources` status from retrieveSessions is "error" (a failed search or read, or
 * a malformed source entry) or starts with "unavailable". "truncated", "searched" and
 * "not found" are not degraded.
 */
export function sessionsDegraded(sources: Record<string, string>): boolean {
  return Object.values(sources).some((v) => v === "error" || v.startsWith("error:") || v.startsWith("unavailable"));
}

/** Recall items first, then session items, with `n` renumbered over the whole list. */
export function combine(recallItems: Item[], sessionItems: Item[]): Item[] {
  return [...recallItems, ...sessionItems].map((it, i) => ({ ...it, n: i + 1 }));
}
