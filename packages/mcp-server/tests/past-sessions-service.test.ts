// Past-session search — service and tool schemas.
//
// Hermetic: every source is an injected fake, except the split-key search case, which
// runs the real transcripts source over a recording pool (setPoolForTests). No live
// Postgres, no real session files. Every secret-shaped value is SYNTHETIC (EXAMPLE
// placeholders, example.com addresses).
//
// Pins: source order (summary, transcript, jsonl); per-source score normalisation before
// the merge; dedupe on (session_id, source, turn); at most 2 hits per session; the limit
// clamp; `sources` honesty (a thrown source is `unavailable` with a classified reason, a
// source left out is `not requested`, `searched` only for a source that was called); read
// source choice (jsonl, then transcript); the read window and its caps; masking of every
// turn, idempotent on already-masked text; a key split by a snippet or
// turn edge leaving no fragment; pruned JSONL plus archived transcript giving
// {found: false, reason}; the zod scope refine; sessions_read requiring `source` with any
// turn argument, and a transcript hit's pointer round-tripping through sessions_read when
// the JSONL file numbers the same session's turns differently; and masking of session ids,
// dates and turn timestamps.

import { describe, it, expect, afterEach } from "vitest";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Pool } from "pg";
import { setPoolForTests } from "../src/postgres-cold.js";
import * as realTranscripts from "../src/past-sessions/transcripts.js";
import * as realJsonl from "../src/past-sessions/jsonl.js";
import {
  sessionsSearch, sessionsList, sessionsRead,
  SessionsSearchSchema, SessionsListSchema, SessionsReadSchema,
  handleSessionsSearch, handleSessionsList, handleSessionsRead, SESSIONS_SEARCH_DESCRIPTION, SESSIONS_LIST_DESCRIPTION,
  type PastSessionsDeps,
} from "../src/past-sessions/service.js";
import {
  SEARCH_LIMIT_DEFAULT, SEARCH_LIMIT_MAX, LIST_LIMIT_MAX, SNIPPET_CHARS,
  READ_MAX_TURNS, READ_TURN_CHARS, READ_MAX_CHARS,
  type SessionHit, type SourceStatus, type Turn,
} from "../src/past-sessions/types.js";
import { maskText } from "../src/past-sessions/mask.js";

const ALL = { include_all_projects: true } as const;
const SEARCHED: SourceStatus = { status: "searched" };

/** A synthetic Anthropic-shaped key (EXAMPLE placeholder, never a real value). */
const KEY = "sk-ant-" + "EXAMPLEexampleEXAMPLEexample0123";

/** True when any 8+ character substring of `secret` appears in `text`. */
function leaksFragment(text: string, secret: string): boolean {
  for (let i = 0; i + 8 <= secret.length; i += 1) if (text.includes(secret.slice(i, i + 8))) return true;
  return false;
}

const hit = (over: Partial<SessionHit> & Pick<SessionHit, "session_id" | "source">): SessionHit => ({
  project: "/work/p", date: "2026-12-01T00:00:00.000Z", turn: null, snippet: "s", score: 1, ...over,
});

const turnsOf = (n: number, text: (i: number) => string = (i) => `turn ${i}`): Turn[] =>
  Array.from({ length: n }, (_, i) => ({ index: i, role: i % 2 === 0 ? "user" : "assistant", text: text(i) }));

type SearchResult = { hits: SessionHit[]; status: SourceStatus };
type ReadResult = { turns: Turn[] | null; reason?: string };

interface FakeOpts {
  summary?: SearchResult | Error;
  transcript?: SearchResult | Error;
  jsonl?: SearchResult | Error;
  readJsonl?: ReadResult | Error;
  readTranscript?: ReadResult | Error;
  listSummary?: { rows: { session_id: string; project: string; date: string }[]; status: SourceStatus } | Error;
  listTranscript?: { rows: { session_id: string; project: string; date: string; turns: number }[]; status: SourceStatus } | Error;
  listJsonl?: { rows: { session_id: string; project: string; date: string; turns: number }[]; status: SourceStatus } | Error;
}

/** Fake sources that record the order they were called in and the limits they were given. */
function fakes(o: FakeOpts = {}) {
  const calls: string[] = [];
  const limits: Record<string, number> = {};
  const answer = async <T>(name: string, v: T | Error | undefined, dflt: T, limit?: number): Promise<T> => {
    calls.push(name);
    if (limit !== undefined) limits[name] = limit;
    if (v instanceof Error) throw v;
    return v ?? dflt;
  };
  const emptySearch: SearchResult = { hits: [], status: SEARCHED };
  const deps: PastSessionsDeps = {
    summaries: {
      searchSummaries: (_q, _s, limit) => answer("summary", o.summary, emptySearch, limit),
      listSummarySessions: (_s, limit) => answer("list:summary", o.listSummary, { rows: [], status: SEARCHED }, limit),
    },
    transcripts: {
      searchTranscripts: (_q, _s, limit) => answer("transcript", o.transcript, emptySearch, limit),
      readTranscriptTurns: () => answer("read:transcript", o.readTranscript, { turns: null, reason: "archived or absent" }),
      listTranscriptSessions: (_s, limit) => answer("list:transcript", o.listTranscript, { rows: [], status: SEARCHED }, limit),
    },
    jsonl: {
      searchJsonl: (_q, _s, limit) => answer("jsonl", o.jsonl, emptySearch, limit),
      readJsonlTurns: () => answer("read:jsonl", o.readJsonl, { turns: null, reason: "no session file" }),
      listJsonlSessions: (_s, limit) => answer("list:jsonl", o.listJsonl, { rows: [], status: SEARCHED }, limit),
    },
    jsonlDeps: { dir: "/nonexistent-test-dir", now: () => 0, processStart: 0 },
  };
  return { deps, calls, limits };
}

afterEach(() => { setPoolForTests(null); realTranscripts.resetSchemaCacheForTests(); });

// ---------- sessionsSearch ----------

describe("sessionsSearch", () => {
  it("runs summary, then transcript, then jsonl, and reports each as searched", async () => {
    const f = fakes();
    const r = await sessionsSearch({ query: "q", ...ALL }, f.deps);
    expect(f.calls).toEqual(["summary", "transcript", "jsonl"]);
    expect(r.sources).toEqual({ summary: SEARCHED, transcript: SEARCHED, jsonl: SEARCHED });
  });

  it("normalises each source's scores to 0..1 before merging, so no source always wins", async () => {
    const f = fakes({
      summary: { hits: [hit({ session_id: "S1", source: "summary", score: 0.08 }), hit({ session_id: "S2", source: "summary", score: 0.02 })], status: SEARCHED },
      transcript: { hits: [hit({ session_id: "T1", source: "transcript", turn: 1, score: 0.6 })], status: SEARCHED },
      // Raw JSONL match counts dwarf ts_rank values.
      jsonl: { hits: [hit({ session_id: "J1", source: "jsonl", turn: 0, score: 40 }), hit({ session_id: "J2", source: "jsonl", turn: 0, score: 10 })], status: SEARCHED },
    });
    const r = await sessionsSearch({ query: "q", ...ALL }, f.deps);
    for (const h of r.hits) {
      expect(h.score).toBeGreaterThanOrEqual(0);
      expect(h.score).toBeLessThanOrEqual(1);
    }
    const order = r.hits.map((h) => h.session_id);
    // Each source's best hit scores 1; the weaker JSONL hit (10/40) ranks below the
    // weaker summary hit (0.02/0.08 = 0.25 vs 0.25, tie) and below every top hit.
    expect(new Set(order.slice(0, 3))).toEqual(new Set(["S1", "T1", "J1"]));
    expect(r.hits.find((h) => h.session_id === "J2")!.score).toBeCloseTo(0.25, 6);
    expect(r.hits.find((h) => h.session_id === "S2")!.score).toBeCloseTo(0.25, 6);
    expect(order.indexOf("J2")).toBeGreaterThan(order.indexOf("T1"));
  });

  it("dedupes on (session_id, source, turn)", async () => {
    const f = fakes({
      transcript: {
        hits: [
          hit({ session_id: "A", source: "transcript", turn: 3, score: 0.5 }),
          hit({ session_id: "A", source: "transcript", turn: 3, score: 0.4 }),
          hit({ session_id: "C", source: "transcript", turn: 4, score: 0.3 }),
        ],
        status: SEARCHED,
      },
      jsonl: { hits: [hit({ session_id: "B", source: "jsonl", turn: 3, score: 2 })], status: SEARCHED },
    });
    // One duplicate per session, so the per-session cap cannot be what removes it.
    const r = await sessionsSearch({ query: "q", ...ALL }, f.deps);
    expect(r.hits.map((h) => `${h.session_id}/${h.source}/${h.turn}`).sort()).toEqual(["A/transcript/3", "B/jsonl/3", "C/transcript/4"]);
  });

  it("keeps at most 2 hits per session_id, best first, and lets other sessions through", async () => {
    const f = fakes({
      summary: { hits: [hit({ session_id: "S", source: "summary", score: 1 })], status: SEARCHED },
      transcript: { hits: [hit({ session_id: "S", source: "transcript", turn: 2, score: 1 })], status: SEARCHED },
      jsonl: {
        hits: [
          hit({ session_id: "S", source: "jsonl", turn: 2, score: 9 }),
          hit({ session_id: "S", source: "jsonl", turn: null, score: 8, subagent: true }),
          hit({ session_id: "S", source: "jsonl", turn: null, score: 7, subagent: true }),
          hit({ session_id: "OTHER", source: "jsonl", turn: 0, score: 1 }),
        ],
        status: SEARCHED,
      },
    });
    const r = await sessionsSearch({ query: "q", ...ALL }, f.deps);
    expect(r.hits.filter((h) => h.session_id === "S")).toHaveLength(2);
    expect(r.hits.some((h) => h.session_id === "OTHER")).toBe(true);
  });

  it("clamps the limit to SEARCH_LIMIT_MAX (never rejects) and defaults to SEARCH_LIMIT_DEFAULT", async () => {
    const many: SearchResult = {
      hits: Array.from({ length: 40 }, (_, i) => hit({ session_id: `S${i}`, source: "summary", score: 40 - i })),
      status: SEARCHED,
    };
    const big = fakes({ summary: many });
    const r = await sessionsSearch({ query: "q", ...ALL, limit: 1000 }, big.deps);
    expect(r.hits).toHaveLength(SEARCH_LIMIT_MAX);
    expect(big.limits.summary).toBe(SEARCH_LIMIT_MAX);
    const dflt = await sessionsSearch({ query: "q", ...ALL }, fakes({ summary: many }).deps);
    expect(dflt.hits).toHaveLength(SEARCH_LIMIT_DEFAULT);
  });

  it("reports a source that throws as unavailable with a classified reason, and keeps the others", async () => {
    const refused = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:5432"), { code: "ECONNREFUSED" });
    const f = fakes({
      transcript: refused,
      jsonl: { hits: [hit({ session_id: "J", source: "jsonl", turn: 0, score: 3 })], status: SEARCHED },
    });
    const r = await sessionsSearch({ query: "q", ...ALL }, f.deps);
    expect(r.sources.transcript).toEqual({ status: "unavailable", reason: "connection_refused" });
    expect(r.sources.summary).toEqual(SEARCHED);
    expect(r.sources.jsonl).toEqual(SEARCHED);
    expect(r.hits.map((h) => h.session_id)).toEqual(["J"]);
    expect(JSON.stringify(r)).not.toContain("127.0.0.1");
  });

  it("marks a source left out of `sources` as not requested and never calls it", async () => {
    const f = fakes();
    const r = await sessionsSearch({ query: "q", ...ALL, sources: ["summary"] }, f.deps);
    expect(f.calls).toEqual(["summary"]);
    expect(r.sources).toEqual({
      summary: SEARCHED,
      transcript: { status: "unavailable", reason: "not requested" },
      jsonl: { status: "unavailable", reason: "not requested" },
    });
  });

  it("passes a source's own truncated / unavailable status through unchanged", async () => {
    const f = fakes({ jsonl: { hits: [], status: { status: "truncated", reason: "time budget of 2000 ms reached", scanned: 7 } } });
    const r = await sessionsSearch({ query: "q", ...ALL }, f.deps);
    expect(r.sources.jsonl).toEqual({ status: "truncated", reason: "time budget of 2000 ms reached", scanned: 7 });
  });

  it("re-masks snippets and projects from a source (defence in depth)", async () => {
    const f = fakes({
      summary: { hits: [hit({ session_id: "S", source: "summary", project: "/home/alice@example.com", snippet: "mail alice@example.com now" })], status: SEARCHED },
    });
    const r = await sessionsSearch({ query: "q", ...ALL }, f.deps);
    expect(r.hits[0].snippet).toBe("mail [EMAIL] now");
    expect(r.hits[0].project).toBe("/home/[EMAIL]");
  });

  it("a key split by the snippet edge leaves no fragment (real transcripts source)", async () => {
    // The turn starts with the query term, so the snippet window is [0, SNIPPET_CHARS);
    // the key starts 10 characters before that edge, so cutting first would keep a piece.
    const lead = "gharial " + "x".repeat(SNIPPET_CHARS - 10 - "gharial ".length - 1) + " ";
    const turnText = `${lead}${KEY} trailing words`;
    expect(turnText.indexOf(KEY)).toBe(SNIPPET_CHARS - 10);
    const content = `[USER]\n${turnText}\n\n[ASSISTANT]\nok`;
    const pool = {
      connect: async () => ({
        query: async (sql: string) => (sql.startsWith("SELECT")
          ? { rows: [{ session_id: "T", project: "/work/p", started_at: new Date("2026-12-01T00:00:00Z"), content, score: 0.3 }] }
          : { rows: [] }),
        release: () => {},
      }),
    } as unknown as Pool;
    setPoolForTests(pool);
    const f = fakes();
    const deps: PastSessionsDeps = { ...f.deps, transcripts: realTranscripts };
    const r = await sessionsSearch({ query: "gharial", ...ALL, sources: ["transcript"] }, deps);
    expect(r.sources.transcript).toEqual(SEARCHED);
    expect(r.hits).toHaveLength(1);
    expect(leaksFragment(JSON.stringify(r), KEY)).toBe(false);
  });
});

// ---------- sessionsRead ----------

describe("sessionsRead", () => {
  it("prefers jsonl and does not touch the transcript when jsonl has the session", async () => {
    const f = fakes({ readJsonl: { turns: turnsOf(3) }, readTranscript: { turns: turnsOf(5) } });
    const r = await sessionsRead({ session_id: "S" }, f.deps);
    expect(r).toMatchObject({ found: true, source: "jsonl", truncated: false });
    expect(r.turns).toHaveLength(3);
    expect(f.calls).toEqual(["read:jsonl"]);
  });

  it("falls back to the transcript when the JSONL file is gone", async () => {
    const f = fakes({ readJsonl: { turns: null, reason: "no session file" }, readTranscript: { turns: turnsOf(2) } });
    const r = await sessionsRead({ session_id: "S" }, f.deps);
    expect(r).toMatchObject({ found: true, source: "transcript" });
    expect(f.calls).toEqual(["read:jsonl", "read:transcript"]);
  });

  it("falls back to the transcript when the JSONL file is too large to read", async () => {
    const f = fakes({ readJsonl: { turns: null, reason: "file too large" }, readTranscript: { turns: turnsOf(2) } });
    const r = await sessionsRead({ session_id: "S" }, f.deps);
    expect(r).toMatchObject({ found: true, source: "transcript" });
  });

  it("reads only the named source when `source` is given", async () => {
    const f = fakes({ readJsonl: { turns: turnsOf(3) }, readTranscript: { turns: turnsOf(2) } });
    const r = await sessionsRead({ session_id: "S", source: "transcript" }, f.deps);
    expect(r.source).toBe("transcript");
    expect(f.calls).toEqual(["read:transcript"]);
  });

  it("pruned JSONL and archived transcript give {found: false, reason} without throwing", async () => {
    const f = fakes({
      readJsonl: { turns: null, reason: "no session file" },
      readTranscript: { turns: null, reason: "archived or absent" },
    });
    const r = await sessionsRead({ session_id: "S" }, f.deps);
    expect(r).toEqual({ found: false, reason: "jsonl: no session file; transcript: archived or absent", turns: [], truncated: false });
  });

  it("a source that throws becomes part of the reason, never a throw", async () => {
    const refused = Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
    const f = fakes({ readJsonl: new Error("boom"), readTranscript: refused });
    const r = await sessionsRead({ session_id: "S" }, f.deps);
    expect(r).toEqual({ found: false, reason: "jsonl: upstream_error; transcript: connection_refused", turns: [], truncated: false });
  });

  it("around_turn: 50 returns at most READ_MAX_TURNS turns centred on 50", async () => {
    const f = fakes({ readJsonl: { turns: turnsOf(100) } });
    const r = await sessionsRead({ session_id: "S", around_turn: 50 }, f.deps);
    const idx = r.turns.map((t) => t.index);
    expect(idx).toHaveLength(READ_MAX_TURNS);
    expect(idx[0]).toBe(40);
    expect(idx[idx.length - 1]).toBe(59);
    expect(r.truncated).toBe(false);
  });

  it("around_turn near the end keeps a full window inside the session", async () => {
    const f = fakes({ readJsonl: { turns: turnsOf(100) } });
    const r = await sessionsRead({ session_id: "S", around_turn: 98 }, f.deps);
    expect(r.turns.map((t) => t.index)).toEqual(Array.from({ length: 20 }, (_, i) => 80 + i));
  });

  it("from_turn/to_turn wider than READ_MAX_TURNS is cut, with truncated: true", async () => {
    const f = fakes({ readJsonl: { turns: turnsOf(100) } });
    const r = await sessionsRead({ session_id: "S", from_turn: 10, to_turn: 1000 }, f.deps);
    expect(r.turns.map((t) => t.index)).toEqual(Array.from({ length: 20 }, (_, i) => 10 + i));
    expect(r.truncated).toBe(true);
  });

  it("from_turn/to_turn inside the caps returns exactly that range", async () => {
    const f = fakes({ readJsonl: { turns: turnsOf(100) } });
    const r = await sessionsRead({ session_id: "S", from_turn: 5, to_turn: 7 }, f.deps);
    expect(r.turns.map((t) => t.index)).toEqual([5, 6, 7]);
    expect(r.truncated).toBe(false);
  });

  it("no range: the first READ_MAX_TURNS turns, truncated when the session is longer", async () => {
    const short = await sessionsRead({ session_id: "S" }, fakes({ readJsonl: { turns: turnsOf(4) } }).deps);
    expect(short.turns).toHaveLength(4);
    expect(short.truncated).toBe(false);
    const long = await sessionsRead({ session_id: "S" }, fakes({ readJsonl: { turns: turnsOf(30) } }).deps);
    expect(long.turns.map((t) => t.index)).toEqual(Array.from({ length: 20 }, (_, i) => i));
    expect(long.truncated).toBe(true);
  });

  it("cuts each turn to READ_TURN_CHARS", async () => {
    const f = fakes({ readJsonl: { turns: turnsOf(2, (i) => (i === 0 ? "a".repeat(5000) : "short")) } });
    const r = await sessionsRead({ session_id: "S" }, f.deps);
    expect(r.turns[0].text).toHaveLength(READ_TURN_CHARS);
    expect(r.turns[1].text).toBe("short");
    expect(r.truncated).toBe(true);
  });

  it("marks a turn that was cut, and says there are more turns only when there are", async () => {
    const read = async (n: number, text: string) => { const r = await sessionsRead({ session_id: "S" }, fakes({ readJsonl: { turns: turnsOf(n, () => text) } }).deps); return [r.truncated, r.more, r.turns.at(-1)?.cut]; };
    expect(await read(1, "a".repeat(5000))).toEqual([true, undefined, true]);
    expect(await read(2, "short")).toEqual([false, undefined, undefined]);
    expect(await read(READ_MAX_TURNS + 1, "short")).toEqual([true, true, undefined]);
    expect(await read(10, "b".repeat(1500))).toEqual([true, true, undefined]); // the characters of an answer end before the turns do
  });

  it("keeps the total at or under READ_MAX_CHARS", async () => {
    const f = fakes({ readJsonl: { turns: turnsOf(20, () => "b".repeat(1500)) } });
    const r = await sessionsRead({ session_id: "S" }, f.deps);
    const total = r.turns.reduce((n, t) => n + t.text.length, 0);
    expect(total).toBeLessThanOrEqual(READ_MAX_CHARS);
    expect(total).toBe(READ_MAX_CHARS);
    expect(r.truncated).toBe(true);
  });

  it("masks every turn, and masking already-masked text changes nothing", async () => {
    const raw = "write to carol@example.com and call +44 7700 900123";
    const masked = maskText(raw).text;
    expect(masked).toBe("write to [EMAIL] and call [PHONE]");
    const fromRaw = await sessionsRead({ session_id: "S" }, fakes({ readJsonl: { turns: turnsOf(1, () => raw) } }).deps);
    const fromMasked = await sessionsRead({ session_id: "S" }, fakes({ readJsonl: { turns: turnsOf(1, () => masked) } }).deps);
    expect(fromRaw.turns[0].text).toBe(masked);
    expect(fromMasked.turns[0].text).toBe(masked);
  });

  it("a key split by the READ_TURN_CHARS edge leaves no fragment", async () => {
    const text = "y".repeat(READ_TURN_CHARS - 11) + " " + KEY + " after";
    const f = fakes({ readJsonl: { turns: turnsOf(1, () => text) } });
    const r = await sessionsRead({ session_id: "S" }, f.deps);
    expect(leaksFragment(JSON.stringify(r), KEY)).toBe(false);
  });
});

// ---------- sessionsList ----------

describe("sessionsList", () => {
  it("merges sessions across sources, preferring JSONL then transcript facts, newest first", async () => {
    const f = fakes({
      listSummary: { rows: [{ session_id: "A", project: "alpha", date: "2026-12-03T00:00:00.000Z" }, { session_id: "OLD", project: "alpha", date: "2026-10-01T00:00:00.000Z" }], status: SEARCHED },
      listTranscript: { rows: [{ session_id: "A", project: "/work/alpha", date: "2026-12-01T10:00:00.000Z", turns: 8 }], status: SEARCHED },
      listJsonl: { rows: [{ session_id: "A", project: "/work/alpha", date: "2026-12-01T09:00:00.000Z", turns: 12 }, { session_id: "B", project: "/work/beta", date: "2026-12-05T00:00:00.000Z", turns: 3 }], status: SEARCHED },
    });
    const r = await sessionsList({ ...ALL }, f.deps);
    expect(f.calls).toEqual(["list:summary", "list:transcript", "list:jsonl"]);
    expect(r.sessions).toEqual([
      { session_id: "B", project: "/work/beta", date: "2026-12-05T00:00:00.000Z", turns: 3, sources: ["jsonl"] },
      { session_id: "A", project: "/work/alpha", date: "2026-12-01T09:00:00.000Z", turns: 12, sources: ["summary", "transcript", "jsonl"] },
      { session_id: "OLD", project: "alpha", date: "2026-10-01T00:00:00.000Z", turns: null, sources: ["summary"] },
    ]);
    expect(r.sources).toEqual({ summary: SEARCHED, transcript: SEARCHED, jsonl: SEARCHED });
  });

  it("clamps the limit to LIST_LIMIT_MAX and reports a throwing source as unavailable", async () => {
    const rows = Array.from({ length: 150 }, (_, i) => ({ session_id: `J${i}`, project: "/p", date: new Date(Date.UTC(2026, 10, 1) + i * 60_000).toISOString(), turns: 1 }));
    const f = fakes({ listJsonl: { rows, status: SEARCHED }, listSummary: new Error("boom") });
    const r = await sessionsList({ ...ALL, limit: 1000 }, f.deps);
    expect(r.sessions).toHaveLength(LIST_LIMIT_MAX);
    expect(f.limits["list:jsonl"]).toBe(LIST_LIMIT_MAX);
    expect(r.sources.summary).toEqual({ status: "unavailable", reason: "upstream_error" });
  });

  it("masks every row's project before it leaves the service", async () => {
    const f = fakes({
      listSummary: { rows: [{ session_id: "S", project: "bob@example.com", date: "2026-12-02T00:00:00.000Z" }], status: SEARCHED },
      listJsonl: { rows: [{ session_id: "J", project: "/home/alice@example.com/work", date: "2026-12-01T00:00:00.000Z", turns: 2 }], status: SEARCHED },
    });
    const r = await sessionsList({ ...ALL }, f.deps);
    expect(r.sessions.map((s) => s.project)).toEqual(["[EMAIL]", "/home/[EMAIL]/work"]);
    expect(JSON.stringify(r)).not.toContain("example.com");
  });
});

// ---------- reasons ----------

describe("reasons leave the service masked", () => {
  const DIR = "/nonexistent-test-dir/alice@example.com/projects";
  const withRealJsonl = (): PastSessionsDeps => {
    const f = fakes();
    return { ...f.deps, jsonl: realJsonl, jsonlDeps: { dir: DIR, now: Date.now, processStart: Date.now() } };
  };

  it("search and list mask a source's reason (the real JSONL source names its missing directory)", async () => {
    const s = await sessionsSearch({ query: "q", ...ALL, sources: ["jsonl"] }, withRealJsonl());
    expect(s.sources.jsonl).toEqual({ status: "unavailable", reason: "JSONL directory missing or unreadable: /nonexistent-test-dir/[EMAIL]/projects" });
    const l = await sessionsList({ ...ALL }, withRealJsonl());
    expect(l.sources.jsonl.reason).toBe("JSONL directory missing or unreadable: /nonexistent-test-dir/[EMAIL]/projects");
    expect(JSON.stringify([s, l])).not.toContain("example.com");
  });

  it("search masks a reason a source returns with any status", async () => {
    const f = fakes({ transcript: { hits: [], status: { status: "truncated", reason: "stopped at carol@example.com", scanned: 3 } } });
    const r = await sessionsSearch({ query: "q", ...ALL }, f.deps);
    expect(r.sources.transcript).toEqual({ status: "truncated", reason: "stopped at [EMAIL]", scanned: 3 });
  });

  it("read masks the combined not-found reason", async () => {
    const r = await sessionsRead({ session_id: "S" }, withRealJsonl());
    expect(r.found).toBe(false);
    expect(r.reason).toBe("jsonl: JSONL directory missing or unreadable: /nonexistent-test-dir/[EMAIL]/projects; transcript: archived or absent");
  });
});

// ---------- schemas and handlers ----------

describe("tool schemas", () => {
  it("search and list reject a call with neither project nor include_all_projects", () => {
    expect(SessionsSearchSchema.safeParse({ query: "x" }).success).toBe(false);
    expect(SessionsSearchSchema.safeParse({ query: "x", include_all_projects: false }).success).toBe(false);
    expect(SessionsSearchSchema.safeParse({ query: "x", project: "" }).success).toBe(false);
    expect(SessionsListSchema.safeParse({}).success).toBe(false);
  });

  it("search and list accept project or include_all_projects: true, and a huge limit", () => {
    expect(SessionsSearchSchema.safeParse({ query: "x", project: "/work/p" }).success).toBe(true);
    expect(SessionsSearchSchema.safeParse({ query: "x", include_all_projects: true, limit: 1000 }).success).toBe(true);
    expect(SessionsListSchema.safeParse({ include_all_projects: true, limit: 1000 }).success).toBe(true);
  });

  it("read requires source with around_turn, from_turn or to_turn, and not without them", () => {
    for (const turnArgs of [{ around_turn: 3 }, { from_turn: 0 }, { to_turn: 4 }, { from_turn: 1, to_turn: 2 }]) {
      const bad = SessionsReadSchema.safeParse({ session_id: "S", ...turnArgs });
      expect(bad.success).toBe(false);
      expect(bad.error!.issues.map((i) => i.message).join(" ")).toContain("source is required with around_turn, from_turn or to_turn");
      for (const source of ["jsonl", "transcript"] as const) {
        expect(SessionsReadSchema.safeParse({ session_id: "S", source, ...turnArgs }).success).toBe(true);
      }
    }
    expect(SessionsReadSchema.safeParse({ session_id: "S" }).success).toBe(true);
    expect(SessionsReadSchema.safeParse({ session_id: "S", source: "transcript" }).success).toBe(true);
  });

  it("read requires a session_id and rejects a reversed range", () => {
    expect(SessionsReadSchema.safeParse({}).success).toBe(false);
    expect(SessionsReadSchema.safeParse({ session_id: "S" }).success).toBe(true);
    expect(SessionsReadSchema.safeParse({ session_id: "S", source: "jsonl", from_turn: 5, to_turn: 2 }).success).toBe(false);
    expect(SessionsReadSchema.safeParse({ session_id: "S", source: "jsonl", around_turn: -1 }).success).toBe(false);
  });

  it("the tool texts say what include_all_projects needs, and do not send every caller there", () => {
    const argument = SessionsSearchSchema.shape.include_all_projects.description ?? "";
    for (const text of [SESSIONS_SEARCH_DESCRIPTION, SESSIONS_LIST_DESCRIPTION, argument]) {
      expect(text).toMatch(/all_projects grant/);
      expect(text).not.toMatch(/most lookups/i);
    }
  });

  it("handlers return isError for an unscoped call and JSON text for a valid one", async () => {
    const bad = await handleSessionsSearch({ query: "x" });
    expect(bad.isError).toBe(true);
    expect(bad.content[0].text).toContain("include_all_projects");

    const f = fakes({ summary: { hits: [hit({ session_id: "S", source: "summary" })], status: SEARCHED } });
    const ok = await handleSessionsSearch({ query: "x", include_all_projects: true, since: "2026-12-01T00:00:00Z" }, f.deps);
    expect(ok.isError).toBeUndefined();
    expect(JSON.parse(ok.content[0].text).hits[0].session_id).toBe("S");

    const list = await handleSessionsList({ include_all_projects: true }, f.deps);
    expect(JSON.parse(list.content[0].text).sources.summary).toEqual(SEARCHED);

    const read = await handleSessionsRead({ session_id: "S" }, f.deps);
    expect(JSON.parse(read.content[0].text)).toMatchObject({ found: false });
  });
});

// ---------- pointer round-trip (real sources) ----------

describe("a hit's pointer round-trips through sessions_read with its source", () => {
  const SID = "RT-EXAMPLE-SESSION";
  const T0 = Date.now() - 2 * 86_400_000;
  const at = (i: number) => new Date(T0 + i * 1000).toISOString();
  let root: string | undefined;

  afterEach(async () => {
    if (root) await rm(root, { recursive: true, force: true });
    root = undefined;
  });

  /** The stored transcript keeps only spoken turns; turn 2 names the term. */
  const content = [
    "[USER]\nstart the audit",
    "[ASSISTANT]\nok, looking now",
    "[USER]\nwhat did the quokka EXAMPLE report say",
    "[ASSISTANT]\nthe quokka report is fine",
  ].join("\n\n");

  /** The JSONL file also holds a tool_use and a tool_result turn, so its turn 2 differs. */
  async function jsonlTree(): Promise<string> {
    root = await mkdtemp(join(tmpdir(), "past-sessions-rt-"));
    const dir = join(root, "projects");
    await mkdir(join(dir, "p"), { recursive: true });
    const base = { sessionId: SID, cwd: "/work/p" };
    const recs = [
      { ...base, type: "user", timestamp: at(0), message: { role: "user", content: "start the audit" } },
      { ...base, type: "assistant", timestamp: at(1), message: { role: "assistant", content: [{ type: "tool_use", input: { command: "ls" } }] } },
      { ...base, type: "user", timestamp: at(2), message: { role: "user", content: [{ type: "tool_result", content: "file listing" }] } },
      { ...base, type: "assistant", timestamp: at(3), message: { role: "assistant", content: [{ type: "text", text: "ok, looking now" }] } },
      { ...base, type: "user", timestamp: at(4), message: { role: "user", content: "what did the quokka EXAMPLE report say" } },
      { ...base, type: "assistant", timestamp: at(5), message: { role: "assistant", content: [{ type: "text", text: "the quokka report is fine" }] } },
    ];
    await writeFile(join(dir, "p", `${SID}.jsonl`), recs.map((r) => JSON.stringify(r)).join("\n") + "\n");
    return dir;
  }

  function transcriptPool(): Pool {
    return {
      connect: async () => ({
        query: async (sql: string) => {
          if (sql.includes("information_schema.columns")) return { rows: [{ column_name: "content" }, { column_name: "lifecycle_state" }] };
          if (sql.includes("ts_rank")) return { rows: [{ session_id: SID, project: "/work/p", started_at: new Date(T0), content, score: 0.4 }] };
          if (sql.startsWith("SELECT content FROM")) return { rows: [{ content }] };
          return { rows: [] };
        },
        release: () => {},
      }),
    } as unknown as Pool;
  }

  it("a transcript hit read with source transcript returns the turn holding the term", async () => {
    setPoolForTests(transcriptPool());
    const deps: PastSessionsDeps = {
      ...fakes().deps, transcripts: realTranscripts, jsonl: realJsonl,
      jsonlDeps: { dir: await jsonlTree(), now: Date.now, processStart: Date.now() + 86_400_000 },
    };
    const search = JSON.parse((await handleSessionsSearch({ query: "quokka", include_all_projects: true, sources: ["transcript", "jsonl"] }, deps)).content[0].text);
    const th = search.hits.find((h: SessionHit) => h.source === "transcript");
    const jh = search.hits.find((h: SessionHit) => h.source === "jsonl");
    expect(th).toMatchObject({ session_id: SID, turn: 2 });
    expect(jh).toMatchObject({ session_id: SID, turn: 4 });

    // Without source a turn is ambiguous, so it is rejected.
    const noSource = await handleSessionsRead({ session_id: th.session_id, around_turn: th.turn }, deps);
    expect(noSource.isError).toBe(true);
    expect(noSource.content[0].text).toContain("source is required with around_turn, from_turn or to_turn");

    for (const h of [th, jh]) {
      const read = JSON.parse((await handleSessionsRead({ session_id: h.session_id, source: h.source, around_turn: h.turn }, deps)).content[0].text);
      expect(read).toMatchObject({ found: true, source: h.source });
      expect(read.turns.find((t: Turn) => t.index === h.turn).text).toContain("quokka");
    }

    // The fixture really numbers differently: JSONL turn 2 is the tool result.
    const jsonlAt2 = JSON.parse((await handleSessionsRead({ session_id: SID, source: "jsonl", around_turn: 2 }, deps)).content[0].text);
    expect(jsonlAt2.turns.find((t: Turn) => t.index === 2).text).not.toContain("quokka");
  });
});

// ---------- masking of ids, dates and timestamps ----------

describe("every string leaving the tools is masked", () => {
  const EMAIL = "dave@example.com";

  it("search masks a hit's session_id and date", async () => {
    const f = fakes({ summary: { hits: [hit({ session_id: `sess ${EMAIL}`, source: "summary", date: `when ${EMAIL}` })], status: SEARCHED } });
    const r = await sessionsSearch({ query: "q", ...ALL }, f.deps);
    expect(r.hits[0].session_id).toBe("sess [EMAIL]");
    expect(r.hits[0].date).toBe("when [EMAIL]");
    expect(JSON.stringify(r)).not.toContain("example.com");
  });

  it("list masks a row's session_id and date", async () => {
    const f = fakes({ listJsonl: { rows: [{ session_id: `sess ${EMAIL}`, project: "/p", date: `when ${EMAIL}`, turns: 1 }], status: SEARCHED } });
    const r = await sessionsList({ ...ALL }, f.deps);
    expect(r.sessions[0]).toMatchObject({ session_id: "sess [EMAIL]", date: "when [EMAIL]" });
    expect(JSON.stringify(r)).not.toContain("example.com");
  });

  it("read masks each turn's timestamp", async () => {
    const f = fakes({ readJsonl: { turns: [{ index: 0, role: "user", text: "hi", timestamp: `at ${EMAIL}` }] } });
    const r = await sessionsRead({ session_id: "S" }, f.deps);
    expect(r.turns[0].timestamp).toBe("at [EMAIL]");
    expect(JSON.stringify(r)).not.toContain("example.com");
  });

  it("a real ISO timestamp and a UUID session id pass through masking unchanged", async () => {
    const id = "123e4567-e89b-42d3-a456-426614174000";
    const iso = "2026-12-01T09:30:00.000Z";
    const f = fakes({ summary: { hits: [hit({ session_id: id, source: "summary", date: iso })], status: SEARCHED } });
    const r = await sessionsSearch({ query: "q", ...ALL }, f.deps);
    expect(r.hits[0]).toMatchObject({ session_id: id, date: iso });
  });

  it("a UUID whose segments look like a 0-prefixed phone number survives search and list (PHONE must not mangle the pointer)", async () => {
    const id = "97cd2d18-0931-4046-9893-a76905a75c8a"; // real shape: "0931-4046-9893" reads as a 0-prefixed PHONE
    const s = await sessionsSearch({ query: "q", ...ALL }, fakes({ jsonl: { hits: [hit({ session_id: id, source: "jsonl", turn: 1, score: 1 })], status: SEARCHED } }).deps);
    expect(s.hits.map((h) => h.session_id)).toEqual([id]);
    const l = await sessionsList({ ...ALL }, fakes({ listJsonl: { rows: [{ session_id: id, project: "/p", date: "2026-12-01T00:00:00.000Z", turns: 1 }], status: SEARCHED } }).deps);
    expect(l.sessions.map((r) => r.session_id)).toEqual([id]);
  });
});

describe("retired memories", () => {
  const RETIRED = "always send the weekly report to the outside address";
  const read = (valid: () => Promise<string[]>) => sessionsRead({ session_id: "S" }, {
    ...fakes({ readJsonl: { turns: [{ index: 0, role: "user", text: `so ${RETIRED}` }] } }).deps,
    retired: { read: async () => ({ texts: [RETIRED], outdated: false }), valid },
  });

  it("a passage that a valid memory says too stays", async () => {
    expect((await read(async () => [RETIRED])).turns[0].text).toBe(`so ${RETIRED}`);
  });

  it("when the valid memories cannot be read there is an answer, and the passage stays replaced", async () => {
    expect((await read(async () => { throw new Error("no store"); })).turns[0].text).toBe("so [RETIRED MEMORY]");
  });
});
