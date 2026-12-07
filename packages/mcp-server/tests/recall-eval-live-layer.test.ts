// tests/recall-eval-live-layer.test.ts — recall test set (live layer).
//
// Drives tests/recall-eval/lib/{env,retrieve,fingerprint,backup}.ts through
// injected fakes only. No Qdrant, Postgres or Ollama is contacted, and
// src/index.ts is never imported (installHarness runs only in a live run).
// Every fixture is SYNTHETIC (EXAMPLE ids, example.com, changeme). Never
// paste real memory or transcript text into this file.

import { describe, it, expect } from "vitest";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Pool } from "pg";
import { isEvalReadOnlySql, evalReadOnlyPool } from "./recall-eval/lib/env.js";
import { buildRecallItems, retrieveRecall, retrieveSessions, combine } from "./recall-eval/lib/retrieve.js";
import { gatherFingerprint, RECALL_COLLECTIONS } from "./recall-eval/lib/fingerprint.js";
import { backupQuestions, localDate } from "./recall-eval/lib/backup.js";
import type { Item, Question } from "./recall-eval/lib/types.js";

// ── helpers ─────────────────────────────────────────────────────────────────

function question(scope: Question["scope"] = { include_all_projects: true }): Question {
  return {
    id: "RE-EXAMPLE",
    group: "decision",
    query: "which port does the EXAMPLE service use",
    scope,
    answer: { summary: "port 8080", phrases: [["8080"]] },
    origin: "synthetic",
    verified_on: "2026-12-07",
    approved: true,
  };
}

/** An MCP ToolResult carrying `body` as JSON text. */
function tool(body: unknown, isError = false): { content: Array<{ type: "text"; text: string }>; isError?: boolean } {
  const r: { content: Array<{ type: "text"; text: string }>; isError?: boolean } = {
    content: [{ type: "text", text: typeof body === "string" ? body : JSON.stringify(body) }],
  };
  if (isError) r.isError = true;
  return r;
}

function recallBody(memories: unknown[], degraded?: unknown[]): Record<string, unknown> {
  const b: Record<string, unknown> = { success: true, trace_id: "EXAMPLE-trace", project: "all", strategy: "vector", memories };
  if (degraded) b.degraded = degraded;
  return b;
}

const mem = (id: string, content: unknown, extra: Record<string, unknown> = {}) =>
  ({ id, tier: "warm", combined_score: 0.5, payload: { content, ...extra } });

/** A fake fetch that answers by path and records what it was asked. */
function fakeFetch(answer: (url: string, init?: RequestInit) => Response | Promise<Response>) {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init });
    return answer(url, init);
  }) as typeof fetch;
  return { fetch: f, calls };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const QDRANT = "http://127.0.0.1:59979";

// ── env.ts ──────────────────────────────────────────────────────────────────

describe("isEvalReadOnlySql", () => {
  it("allows BEGIN READ ONLY, SET LOCAL statement_timeout, COMMIT, ROLLBACK, SELECT, WITH, SHOW", () => {
    for (const s of [
      "BEGIN READ ONLY",
      "begin read only",
      "SET LOCAL statement_timeout = '2000ms'",
      "COMMIT",
      "ROLLBACK",
      "SELECT 1",
      "  select count(*) from memory.memories_cold  ",
      "WITH x AS (SELECT 1) SELECT * FROM x",
      "SHOW server_version",
      { text: "SELECT $1::text", values: ["EXAMPLE"] },
    ]) {
      expect(isEvalReadOnlySql(s), JSON.stringify(s)).toBe(true);
    }
  });

  it("refuses INSERT, CREATE TEMP TABLE, plain BEGIN, SET statement_timeout without LOCAL, and SELECT ... ; DELETE", () => {
    for (const s of [
      "INSERT INTO memory.memories_cold (qdrant_id) VALUES ($1)",
      "CREATE TEMP TABLE t (x int)",
      "BEGIN",
      "BEGIN;",
      "SET statement_timeout = '2000ms'",
      "SELECT 1; DELETE FROM memory.memories_cold",
      "WITH d AS (UPDATE memory.memories_cold SET payload = '{}' RETURNING 1) SELECT * FROM d",
      "SELECT 1; SET default_transaction_read_only = off",
      "SET default_transaction_read_only = off",
      "",
      42,
      null,
      { text: 42 },
    ]) {
      expect(isEvalReadOnlySql(s), JSON.stringify(s)).toBe(false);
    }
  });
});

describe("isEvalReadOnlySql side-effecting functions", () => {
  it("refuses set_config, advisory locks, backend signals, dblink, large objects and sequences, in any case", () => {
    for (const s of [
      "SELECT set_config('default_transaction_read_only', 'off', false)",
      "SELECT pg_advisory_lock(1)",
      "SELECT PG_ADVISORY_XACT_LOCK(1)",
      "SELECT pg_terminate_backend(123)",
      "SELECT pg_cancel_backend(123)",
      "SELECT * FROM dblink('host=db.example.com', 'SELECT 1') AS t(x int)",
      "SELECT lo_import('/tmp/EXAMPLE')",
      "SELECT lo_export(1, '/tmp/EXAMPLE')",
      "SELECT nextval('memory.example_seq')",
      "SELECT SetVal('memory.example_seq', 1)",
      "WITH x AS (SELECT Set_Config('a.b', 'c', true)) SELECT * FROM x",
      { text: "SELECT pg_advisory_unlock_all()", values: [] },
    ]) {
      expect(isEvalReadOnlySql(s), JSON.stringify(s)).toBe(false);
    }
    // Control: plain reads still pass.
    expect(isEvalReadOnlySql("SELECT count(*) FROM memory.memories_cold")).toBe(true);
  });
});

describe("evalReadOnlyPool", () => {
  it("counts reads and refusals, and never forwards a refused statement", async () => {
    const forwarded: string[] = [];
    let released = 0;
    const client = {
      query: async (sql: string) => { forwarded.push(`client:${sql}`); return { rows: [] }; },
      release: () => { released++; },
    };
    const real = {
      query: async (sql: string) => { forwarded.push(`pool:${sql}`); return { rows: [] }; },
      connect: async () => client,
      on() { return this; },
      end: async () => {},
    } as unknown as Pool;
    const stats = { reads: 0, refused: 0 };
    const pool = evalReadOnlyPool(real, stats);

    await pool.query("SELECT 1");
    await expect(Promise.resolve().then(() => pool.query("DELETE FROM memory.memories_cold"))).rejects.toThrow();
    const c = await pool.connect();
    await c.query("BEGIN READ ONLY");
    await c.query("SET LOCAL statement_timeout = '2000ms'");
    await expect(Promise.resolve().then(() => c.query("BEGIN"))).rejects.toThrow();
    await c.query("COMMIT");
    c.release();

    expect(forwarded).toEqual([
      "pool:SELECT 1",
      "client:BEGIN READ ONLY",
      "client:SET LOCAL statement_timeout = '2000ms'",
      "client:COMMIT",
    ]);
    expect(stats).toEqual({ reads: 4, refused: 2 });
    expect(released).toBe(1);
  });
});

// ── retrieve.ts: recall ─────────────────────────────────────────────────────

describe("buildRecallItems", () => {
  it("tolerates missing content (Review Focus 2)", () => {
    const text = JSON.stringify(recallBody([
      { id: "EXAMPLE-1", tier: "warm", combined_score: 0.9, payload: {} },
      { id: "EXAMPLE-2", tier: "warm", combined_score: 0.8 },
      mem("EXAMPLE-3", 12345),
      mem("EXAMPLE-4", null),
      mem("EXAMPLE-5", "the EXAMPLE service listens on 8080"),
    ]));
    const { items, degradedUnavailable } = buildRecallItems(text);
    expect(degradedUnavailable).toBe(false);
    expect(items.map((i) => i.text)).toEqual(["", "", "", "", "the EXAMPLE service listens on 8080"]);
    expect(items.map((i) => [i.n, i.rank, i.kind])).toEqual([
      [1, 1, "recall"], [2, 2, "recall"], [3, 3, "recall"], [4, 4, "recall"], [5, 5, "recall"],
    ]);
  });

  it("reads memory_id from id, and created_at and tags from the payload only when well-typed", () => {
    const text = JSON.stringify(recallBody([
      mem("EXAMPLE-1", "a", { created_at: "2026-12-01T00:00:00.000Z", tags: ["recall-eval", "EXAMPLE"] }),
      mem("EXAMPLE-2", "b", { created_at: 1733000000, tags: "recall-eval" }),
      mem("EXAMPLE-3", "c", { tags: ["ok", 7] }),
    ]));
    const { items } = buildRecallItems(text);
    expect(items[0]).toEqual({
      n: 1, kind: "recall", rank: 1, text: "a", memory_id: "EXAMPLE-1",
      created_at: "2026-12-01T00:00:00.000Z", tags: ["recall-eval", "EXAMPLE"],
    });
    expect(items[1]).toEqual({ n: 2, kind: "recall", rank: 2, text: "b", memory_id: "EXAMPLE-2" });
    expect(items[2]).toEqual({ n: 3, kind: "recall", rank: 3, text: "c", memory_id: "EXAMPLE-3" });
  });

  it("ignores unconfigured degraded entries and flags unavailable ones", () => {
    const unconfigured = JSON.stringify(recallBody([mem("EXAMPLE-1", "a")], [{ component: "cold", status: "unconfigured" }]));
    expect(buildRecallItems(unconfigured).degradedUnavailable).toBe(false);
    const unavailable = JSON.stringify(recallBody([mem("EXAMPLE-1", "a")], [
      { component: "cold", status: "unconfigured" },
      { component: "rerank", status: "unavailable" },
    ]));
    const r = buildRecallItems(unavailable);
    expect(r.degradedUnavailable).toBe(true);
    expect(r.items).toHaveLength(1);
  });

  it("an unparseable body or one without memories[] counts as degraded with no items", () => {
    expect(buildRecallItems("Error: EXAMPLE failure")).toEqual({ items: [], degradedUnavailable: true, rerankDetails: [] });
    expect(buildRecallItems(JSON.stringify({ success: false }))).toEqual({ items: [], degradedUnavailable: true, rerankDetails: [] });
  });

  it("lists the rerank details that call for a retry, and ignores unconfigured tier entries", () => {
    const body = JSON.stringify(recallBody([mem("EXAMPLE-1", "a")], [
      { component: "cold", kind: "tier", status: "unconfigured" },
      { component: "rerank", kind: "ranking", status: "unconfigured", detail: "partial_budget" },
      { component: "rerank", kind: "ranking", status: "unconfigured", detail: "disabled" },
    ]));
    expect(buildRecallItems(body)).toMatchObject({ degradedUnavailable: false, rerankDetails: ["partial_budget"] });
    const tierOnly = JSON.stringify(recallBody([mem("EXAMPLE-1", "a")], [{ component: "cold", kind: "tier", status: "unconfigured" }]));
    expect(buildRecallItems(tierOnly)).toMatchObject({ degradedUnavailable: false, rerankDetails: [] });
  });
});

describe("retrieveRecall", () => {
  const clean = tool(recallBody([mem("EXAMPLE-1", "a")]));
  const unavailable = tool(recallBody([mem("EXAMPLE-1", "a")], [{ component: "rerank", status: "unavailable" }]));

  it("retries twice on unavailable, then reports degraded: true", async () => {
    let calls = 0;
    const slept: number[] = [];
    const r = await retrieveRecall(question(), async () => { calls++; return unavailable; },
      { sleep: async (ms) => { slept.push(ms); } });
    expect(calls).toBe(3);
    expect(slept).toEqual([5000, 5000]);
    expect(r.retries).toBe(2);
    expect(r.degraded).toBe(true);
  });

  it("stops retrying once a response is clean", async () => {
    const answers = [unavailable, clean, unavailable];
    let calls = 0;
    const r = await retrieveRecall(question(), async () => answers[calls++], { sleep: async () => {} });
    expect(calls).toBe(2);
    expect(r).toEqual({
      items: [{ n: 1, kind: "recall", rank: 1, text: "a", memory_id: "EXAMPLE-1" }],
      retries: 1,
      degraded: false,
      dropped: 0,
    });
  });

  it("an isError result, an unparseable body or a throw counts as degraded (unavailable)", async () => {
    for (const bad of [
      async () => tool(recallBody([mem("EXAMPLE-1", "a")]), true),
      async () => tool("not json"),
      async () => ({ nothing: true }),
      async () => { throw new Error("EXAMPLE transport"); },
    ]) {
      let calls = 0;
      const r = await retrieveRecall(question(), async (a) => { calls++; return bad(); }, { retries: 1, sleep: async () => {} });
      expect(calls).toBe(2);
      expect(r.degraded).toBe(true);
      expect(r.items).toEqual([]);
    }
  });

  const rerank = (detail: string) =>
    tool(recallBody([mem("EXAMPLE-1", "a")], [
      { component: "cold", kind: "tier", status: "unconfigured" },
      { component: "rerank", kind: "ranking", status: "unconfigured", detail },
    ]));

  it("retries on rerank scorer_busy or gate_unknown, and reports degraded when it persists", async () => {
    for (const detail of ["scorer_busy", "gate_unknown"]) {
      let calls = 0;
      const slept: number[] = [];
      const r = await retrieveRecall(question(), async () => { calls++; return rerank(detail); },
        { sleep: async (ms) => { slept.push(ms); } });
      expect(calls, detail).toBe(3);
      expect(slept).toEqual([5000, 5000]);
      expect(r.retries).toBe(2);
      expect(r.degraded).toBe(true);
      expect(r.ranking_note).toBeUndefined();
    }
  });

  it("does not retry rerank partial_budget or budget_exhausted (host capacity); grades with a ranking_note", async () => {
    for (const detail of ["partial_budget", "budget_exhausted"]) {
      let calls = 0;
      const r = await retrieveRecall(question(), async () => { calls++; return rerank(detail); }, { sleep: async () => {} });
      expect(calls, detail).toBe(1);
      expect(r).toEqual({
        items: [{ n: 1, kind: "recall", rank: 1, text: "a", memory_id: "EXAMPLE-1" }],
        retries: 0,
        degraded: false,
        dropped: 0,
        ranking_note: detail,
      });
    }
  });

  it("the last try decides: scorer_busy then budget_exhausted stops retrying and grades with a note", async () => {
    const a = [rerank("scorer_busy"), rerank("budget_exhausted"), clean];
    let i = 0;
    const r1 = await retrieveRecall(question(), async () => a[i++], { sleep: async () => {} });
    expect(i).toBe(2);
    expect(r1).toMatchObject({ retries: 1, degraded: false, ranking_note: "budget_exhausted" });
    const b = [rerank("scorer_busy"), clean];
    let j = 0;
    const r2 = await retrieveRecall(question(), async () => b[j++], { sleep: async () => {} });
    expect(r2.retries).toBe(1);
    expect(r2.degraded).toBe(false);
    expect("ranking_note" in r2).toBe(false);
  });

  it("an unconfigured tier entry alone is topology: no retry", async () => {
    let calls = 0;
    const tierOnly = tool(recallBody([mem("EXAMPLE-1", "a")], [{ component: "memories_hot", kind: "tier", status: "unconfigured" }]));
    const r = await retrieveRecall(question(), async () => { calls++; return tierOnly; }, { sleep: async () => {} });
    expect(calls).toBe(1);
    expect(r).toMatchObject({ retries: 0, degraded: false });
    expect("ranking_note" in r).toBe(false);
  });

  it("requests limit 5 (the session default) and the question scope", async () => {
    const seen: Array<Record<string, unknown>> = [];
    await retrieveRecall(question({ project: "EXAMPLE-project" }), async (a) => { seen.push(a); return clean; });
    await retrieveRecall(question({ include_all_projects: true }), async (a) => { seen.push(a); return clean; });
    expect(seen[0]).toEqual({ query: "which port does the EXAMPLE service use", limit: 5, project: "EXAMPLE-project" });
    expect(seen[1]).toEqual({ query: "which port does the EXAMPLE service use", limit: 5, include_all_projects: true });
  });

  const ten = tool(recallBody(Array.from({ length: 10 }, (_, i) => mem(`EXAMPLE-${i + 1}`, `text ${i + 1}`))));

  it("keeps the top 5 of 10 with no exclusions", async () => {
    const r = await retrieveRecall(question(), async () => ten);
    expect(r.items.map((i) => [i.n, i.rank, i.memory_id])).toEqual([
      [1, 1, "EXAMPLE-1"], [2, 2, "EXAMPLE-2"], [3, 3, "EXAMPLE-3"], [4, 4, "EXAMPLE-4"], [5, 5, "EXAMPLE-5"],
    ]);
    expect(r.dropped).toBe(0);
  });

  it("drops excluded items before keeping the top 5, and renumbers ranks 1..5", async () => {
    const excluded = new Set(["EXAMPLE-1", "EXAMPLE-3"]);
    const r = await retrieveRecall(question(), async () => ten, {}, (it) => excluded.has(it.memory_id ?? ""));
    expect(r.items.map((i) => [i.n, i.rank, i.memory_id, i.text])).toEqual([
      [1, 1, "EXAMPLE-2", "text 2"],
      [2, 2, "EXAMPLE-4", "text 4"],
      [3, 3, "EXAMPLE-5", "text 5"],
      [4, 4, "EXAMPLE-6", "text 6"],
      [5, 5, "EXAMPLE-7", "text 7"],
    ]);
    expect(r.dropped).toBe(2);
  });

  it("more than 5 exclusions in one response leave fewer than 5 items (documented starvation)", async () => {
    const r = await retrieveRecall(question(), async () => ten, {}, (it) => Number(it.memory_id!.split("-")[1]) <= 7);
    expect(r.items.map((i) => [i.rank, i.memory_id])).toEqual([[1, "EXAMPLE-8"], [2, "EXAMPLE-9"], [3, "EXAMPLE-10"]]);
    expect(r.dropped).toBe(7);
  });
});

// ── retrieve.ts: sessions ───────────────────────────────────────────────────

const SID_A = "00000000-0000-4000-8000-00000000000a";
const SID_B = "00000000-0000-4000-8000-00000000000b";
const SID_C = "00000000-0000-4000-8000-00000000000c";
const SEARCHED = {
  summary: { status: "searched" },
  transcript: { status: "unavailable", reason: "timeout" },
  jsonl: { status: "truncated", scanned: 1000 },
};

function hit(session_id: string, source: string, turn: number | null, snippet: unknown) {
  return { session_id, project: "/EXAMPLE", date: "2026-12-01", source, turn, snippet, score: 1 };
}

function readBody(turns: Array<{ index: number; role: string; text: string }>) {
  return { found: true, source: "jsonl", turns, truncated: false };
}

describe("retrieveSessions", () => {
  it("requests include_all_projects true and limit 5, reads only the top 2 hits with a non-null turn, and passes source and around_turn", async () => {
    const searchArgs: Array<Record<string, unknown>> = [];
    const readArgs: Array<Record<string, unknown>> = [];
    const hits = [
      hit(SID_A, "summary", null, "summary snippet EXAMPLE"),
      hit(SID_B, "jsonl", 7, "jsonl snippet EXAMPLE"),
      hit(SID_C, "transcript", 0, "transcript snippet EXAMPLE"),
      hit(SID_A, "jsonl", 3, "third turn hit"),
    ];
    const r = await retrieveSessions(
      question({ project: "EXAMPLE-project" }),
      async (a) => { searchArgs.push(a); return tool({ hits, sources: SEARCHED }); },
      async (a) => {
        readArgs.push(a);
        return tool(readBody(a.session_id === SID_B
          ? [{ index: 6, role: "user", text: "what port" }, { index: 7, role: "assistant", text: "port 8080" }]
          : [{ index: 0, role: "assistant", text: "changeme" }]));
      },
      new Set(),
    );
    expect(searchArgs).toEqual([{ query: "which port does the EXAMPLE service use", include_all_projects: true, limit: 5 }]);
    expect(r.refetched).toBe(false);
    expect(readArgs).toEqual([
      { session_id: SID_B, source: "jsonl", around_turn: 7 },
      { session_id: SID_C, source: "transcript", around_turn: 0 },
    ]);
    const date = "2026-12-01";
    expect(r.items).toEqual([
      { n: 1, kind: "snippet", rank: 1, text: "summary snippet EXAMPLE", session_id: SID_A, date },
      { n: 2, kind: "snippet", rank: 2, text: "jsonl snippet EXAMPLE", session_id: SID_B, date },
      { n: 3, kind: "snippet", rank: 3, text: "transcript snippet EXAMPLE", session_id: SID_C, date },
      { n: 4, kind: "snippet", rank: 4, text: "third turn hit", session_id: SID_A, date },
      // focus: the offset where the hit turn's line begins ("[user] what port\n" is 17 chars).
      { n: 5, kind: "read", rank: 1, text: "[user] what port\n[assistant] port 8080", session_id: SID_B, date, focus: 17 },
      { n: 6, kind: "read", rank: 2, text: "[assistant] changeme", session_id: SID_C, date, focus: 0 },
    ]);
    expect(r.droppedSessions).toBe(0);
  });

  it("keeps each hit's date on its snippet and read items; a hit without a string date gives none", async () => {
    const r = await retrieveSessions(
      question(),
      async () => tool({
        hits: [hit(SID_A, "jsonl", 1, "a"), { ...hit(SID_B, "jsonl", 2, "b"), date: 20261201 }, { ...hit(SID_C, "summary", null, "c"), date: undefined }],
        sources: SEARCHED,
      }),
      async (a) => tool(readBody([{ index: a.around_turn as number, role: "user", text: "w" }])),
      new Set(),
    );
    expect(r.items.map((i) => [i.kind, i.session_id, i.date])).toEqual([
      ["snippet", SID_A, "2026-12-01"],
      ["snippet", SID_B, undefined],
      ["snippet", SID_C, undefined],
      ["read", SID_A, "2026-12-01"],
      ["read", SID_B, undefined],
    ]);
    expect(r.items.filter((i) => i.session_id !== SID_A).every((i) => !("date" in i))).toBe(true);
  });

  it("orders read-window turns by turn index", async () => {
    const r = await retrieveSessions(
      question(),
      async () => tool({ hits: [hit(SID_B, "jsonl", 5, "s")], sources: SEARCHED }),
      async () => tool(readBody([
        { index: 6, role: "assistant", text: "second" },
        { index: 5, role: "user", text: "first" },
      ])),
      new Set(),
    );
    expect(r.items.find((i) => i.kind === "read")?.text).toBe("[user] first\n[assistant] second");
    expect(r.items.find((i) => i.kind === "read")?.focus).toBe(0);
  });

  it("records each source status", async () => {
    const r = await retrieveSessions(
      question(),
      async () => tool({ hits: [], sources: SEARCHED }),
      async () => { throw new Error("no read expected"); },
      new Set(),
    );
    expect(r.items).toEqual([]);
    expect(r.sources).toEqual({ summary: "searched", transcript: "unavailable: timeout", jsonl: "truncated" });
  });

  it("a failed search records error and adds no items or reads", async () => {
    for (const bad of [
      tool({ hits: [hit(SID_B, "jsonl", 1, "s")], sources: SEARCHED }, true),
      tool("Invalid arguments: EXAMPLE"),
      tool({ sources: SEARCHED }),
    ]) {
      let reads = 0;
      const r = await retrieveSessions(question(), async () => bad, async () => { reads++; return tool(readBody([])); }, new Set());
      expect(r).toEqual({ items: [], sources: { search: "error" }, droppedSessions: 0, refetched: false });
      expect(reads).toBe(0);
    }
    const thrown = await retrieveSessions(question(), async () => { throw new Error("x"); }, async () => tool(readBody([])), new Set());
    expect(thrown).toEqual({ items: [], sources: { search: "error" }, droppedSessions: 0, refetched: false });
  });

  it("a failed or not-found read records its status and adds no item for that read", async () => {
    const hits = [hit(SID_A, "jsonl", 1, "a"), hit(SID_B, "jsonl", 2, "b"), hit(SID_C, "jsonl", 3, "c")];
    const r = await retrieveSessions(
      question(),
      async () => tool({ hits, sources: { summary: { status: "searched" }, transcript: { status: "searched" }, jsonl: { status: "searched" } } }),
      async (a) => a.session_id === SID_A
        ? tool("Error: EXAMPLE", true)
        : tool({ found: false, reason: "jsonl: not found", turns: [], truncated: false }),
      new Set(),
    );
    expect(r.items.map((i) => i.kind)).toEqual(["snippet", "snippet", "snippet"]);
    expect(r.sources).toEqual({ summary: "searched", transcript: "searched", jsonl: "searched", "read:1": "error", "read:2": "not found" });
  });
});

describe("retrieveSessions exclusions before selection", () => {
  const sid = (k: number) => `00000000-0000-4000-8000-${String(k).padStart(12, "0")}`;
  const turnWindow = async (a: Record<string, unknown>) =>
    tool(readBody([{ index: a.around_turn as number, role: "user", text: `window ${String(a.session_id).slice(-2)}` }]));

  it("keeps at most 5 snippets, with no refetch when nothing is excluded", async () => {
    const hits = Array.from({ length: 8 }, (_, i) => hit(sid(i + 1), "summary", null, `s${i + 1}`));
    const r = await retrieveSessions(question(), async () => tool({ hits, sources: SEARCHED }), turnWindow, new Set());
    expect(r.items.map((i) => [i.n, i.kind, i.rank, i.text])).toEqual([
      [1, "snippet", 1, "s1"], [2, "snippet", 2, "s2"], [3, "snippet", 3, "s3"], [4, "snippet", 4, "s4"], [5, "snippet", 5, "s5"],
    ]);
    expect(r.droppedSessions).toBe(0);
    expect(r.refetched).toBe(false);
  });

  it("an excluded hit in the first 5 refetches with limit 25 and keeps the top 5 survivors of that", async () => {
    const first = [hit(sid(1), "summary", null, "s1 excluded"), ...[2, 3, 4, 5].map((k) => hit(sid(k), "summary", null, `s${k}`))];
    const second = [...first, ...[6, 7, 8].map((k) => hit(sid(k), "summary", null, `s${k}`))];
    const searchArgs: Array<Record<string, unknown>> = [];
    const r = await retrieveSessions(
      question(),
      async (a) => { searchArgs.push(a); return tool({ hits: a.limit === 5 ? first : second, sources: SEARCHED }); },
      turnWindow,
      new Set([sid(1)]),
    );
    expect(searchArgs.map((a) => a.limit)).toEqual([5, 25]);
    expect(searchArgs[1]).toEqual({ query: "which port does the EXAMPLE service use", include_all_projects: true, limit: 25 });
    expect(r.refetched).toBe(true);
    expect(r.items.map((i) => i.text)).toEqual(["s2", "s3", "s4", "s5", "s6"]);
    expect(r.droppedSessions).toBe(1);
  });

  it("a failed refetch records search error with no items", async () => {
    let calls = 0;
    const r = await retrieveSessions(
      question(),
      async () => (++calls === 1 ? tool({ hits: [hit(sid(1), "summary", null, "x")], sources: SEARCHED }) : tool("Error: EXAMPLE", true)),
      turnWindow,
      new Set([sid(1)]),
    );
    expect(calls).toBe(2);
    expect(r).toEqual({ items: [], sources: { search: "error" }, droppedSessions: 0, refetched: true });
  });

  it("drops excluded sessions first, then keeps the top 5 survivors and reads the top 2 of them with a turn", async () => {
    const hits = [
      hit(sid(1), "jsonl", 4, "s1 excluded"),
      hit(sid(2), "summary", null, "s2"),
      hit(sid(3), "jsonl", 9, "s3 excluded"),
      hit(sid(4), "summary", null, "s4"),
      hit(sid(5), "jsonl", 2, "s5"),
      hit(sid(6), "summary", null, "s6"),
      hit(sid(7), "transcript", 1, "s7"),
      hit(sid(8), "jsonl", 3, "s8 not kept"),
      hit(sid(1), "jsonl", 6, "s1 again, excluded"),
    ];
    const readArgs: Array<Record<string, unknown>> = [];
    const r = await retrieveSessions(
      question(),
      async () => tool({ hits, sources: SEARCHED }),
      async (a) => { readArgs.push(a); return turnWindow(a); },
      new Set([sid(1), sid(3)]),
    );
    expect(r.items.map((i) => [i.n, i.kind, i.rank, i.text, i.session_id])).toEqual([
      [1, "snippet", 1, "s2", sid(2)],
      [2, "snippet", 2, "s4", sid(4)],
      [3, "snippet", 3, "s5", sid(5)],
      [4, "snippet", 4, "s6", sid(6)],
      [5, "snippet", 5, "s7", sid(7)],
      [6, "read", 1, "[user] window 05", sid(5)],
      [7, "read", 2, "[user] window 07", sid(7)],
    ]);
    expect(readArgs).toEqual([
      { session_id: sid(5), source: "jsonl", around_turn: 2 },
      { session_id: sid(7), source: "transcript", around_turn: 1 },
    ]);
    expect(r.droppedSessions).toBe(3);
    expect(r.refetched).toBe(true);
  });

  it("reads only among the kept 5, never a survivor ranked below them", async () => {
    const hits = [
      ...Array.from({ length: 4 }, (_, i) => hit(sid(i + 1), "summary", null, `s${i + 1}`)),
      hit(sid(5), "jsonl", 1, "s5"),
      hit(sid(6), "jsonl", 2, "s6 not kept"),
    ];
    const readArgs: Array<Record<string, unknown>> = [];
    const r = await retrieveSessions(
      question(),
      async () => tool({ hits, sources: SEARCHED }),
      async (a) => { readArgs.push(a); return turnWindow(a); },
      new Set(),
    );
    expect(readArgs).toEqual([{ session_id: sid(5), source: "jsonl", around_turn: 1 }]);
    expect(r.items.filter((i) => i.kind === "read")).toHaveLength(1);
  });

  it("focus is where the hit turn's line begins, and absent when the window lacks that turn", async () => {
    const r = await retrieveSessions(
      question(),
      async () => tool({ hits: [hit(SID_A, "jsonl", 7, "a"), hit(SID_B, "jsonl", 9, "b")], sources: SEARCHED }),
      async (a) => tool(readBody(a.session_id === SID_A
        ? [{ index: 5, role: "user", text: "abc" }, { index: 6, role: "assistant", text: "de" }, { index: 7, role: "user", text: "hit" }, { index: 8, role: "assistant", text: "after" }]
        : [{ index: 1, role: "user", text: "elsewhere" }])),
      new Set(),
    );
    const [ra, rb] = r.items.filter((i) => i.kind === "read");
    expect(ra.text).toBe("[user] abc\n[assistant] de\n[user] hit\n[assistant] after");
    expect(ra.focus).toBe("[user] abc\n[assistant] de\n".length);
    expect(ra.text.slice(ra.focus)).toMatch(/^\[user\] hit\n/);
    expect("focus" in rb).toBe(false);
  });
});

describe("combine", () => {
  it("numbers recall items first, then snippets, then reads", () => {
    const recall: Item[] = [
      { n: 1, kind: "recall", rank: 1, text: "r1", memory_id: "EXAMPLE-1" },
      { n: 2, kind: "recall", rank: 2, text: "r2", memory_id: "EXAMPLE-2" },
    ];
    const sessions: Item[] = [
      { n: 1, kind: "snippet", rank: 1, text: "s1", session_id: SID_A },
      { n: 2, kind: "read", rank: 1, text: "w1", session_id: SID_A },
    ];
    const out = combine(recall, sessions);
    expect(out.map((i) => [i.n, i.kind, i.rank, i.text])).toEqual([
      [1, "recall", 1, "r1"], [2, "recall", 2, "r2"], [3, "snippet", 1, "s1"], [4, "read", 1, "w1"],
    ]);
    expect(recall[0].n).toBe(1);
    expect(sessions[0].n).toBe(1);
  });
});

// ── fingerprint.ts ──────────────────────────────────────────────────────────

describe("gatherFingerprint", () => {
  const pointsFor: Record<string, number> = { claude_memories: 10, short_term_memory: 3, memories_warm: 7 };

  it("maps a 404 collection to null with no error, and reads points_count", async () => {
    const f = fakeFetch((url) => {
      const c = url.split("/collections/")[1];
      return c in pointsFor ? json({ result: { points_count: pointsFor[c] }, status: "ok" }) : json({ status: { error: "Not found" } }, 404);
    });
    const fp = await gatherFingerprint(f.fetch, QDRANT, undefined, null);
    expect(fp).toEqual({
      collections: { claude_memories: 10, short_term_memory: 3, memories_hot: null, memories_warm: 7, memory_links: null },
      cold_rows: null,
      cold_latest_created_at: null,
      errors: [],
    });
    expect(f.calls.map((c) => [c.url, c.init?.method ?? "GET"])).toEqual(
      RECALL_COLLECTIONS.map((c) => [`${QDRANT}/collections/${c}`, "GET"]),
    );
  });

  it("sends the api-key header only when an apiKey is given", async () => {
    const f = fakeFetch(() => json({ result: { points_count: 1 } }));
    await gatherFingerprint(f.fetch, QDRANT, "changeme", null);
    for (const c of f.calls) expect(new Headers(c.init?.headers).get("api-key")).toBe("changeme");
    const g = fakeFetch(() => json({ result: { points_count: 1 } }));
    await gatherFingerprint(g.fetch, QDRANT, undefined, null);
    for (const c of g.calls) expect(new Headers(c.init?.headers).has("api-key")).toBe(false);
  });

  it("a non-404 error status, a transport error or an unparseable body gives null plus an error", async () => {
    const f = fakeFetch((url) => {
      if (url.endsWith("/claude_memories")) return json({}, 500);
      if (url.endsWith("/short_term_memory")) throw new Error("ECONNREFUSED");
      if (url.endsWith("/memories_hot")) return new Response("<html>EXAMPLE</html>", { status: 200 });
      return json({ result: {} });
    });
    const fp = await gatherFingerprint(f.fetch, QDRANT, undefined, null);
    expect(fp.collections).toEqual({ claude_memories: null, short_term_memory: null, memories_hot: null, memories_warm: null, memory_links: null });
    expect(fp.errors).toHaveLength(5);
    expect(fp.errors[0]).toContain("claude_memories");
    expect(fp.errors[0]).toContain("500");
    expect(fp.errors[1]).toContain("short_term_memory");
    expect(fp.errors[2]).toContain("memories_hot");
    expect(fp.errors[3]).toContain("memories_warm");
    expect(fp.errors[4]).toContain("memory_links");
  });

  it("coldQuery null gives null cold fields with no error", async () => {
    const f = fakeFetch(() => json({ result: { points_count: 0 } }));
    const fp = await gatherFingerprint(f.fetch, QDRANT, undefined, null);
    expect(fp.cold_rows).toBeNull();
    expect(fp.cold_latest_created_at).toBeNull();
    expect(fp.errors).toEqual([]);
  });

  it("reads the COLD row count and latest created_at through coldQuery", async () => {
    const f = fakeFetch(() => json({ result: { points_count: 0 } }));
    const seen: Array<[string, unknown[]]> = [];
    const fp = await gatherFingerprint(f.fetch, QDRANT, undefined, async (sql, params) => {
      seen.push([sql, params]);
      return { rows: [{ n: "42", latest: new Date("2026-12-01T12:00:00.000Z") }] };
    });
    expect(seen).toEqual([["SELECT count(*)::bigint AS n, max(created_at) AS latest FROM memory.memories_cold", []]]);
    expect(fp.cold_rows).toBe(42);
    expect(fp.cold_latest_created_at).toBe("2026-12-01T12:00:00.000Z");
    expect(fp.errors).toEqual([]);

    const empty = await gatherFingerprint(f.fetch, QDRANT, undefined, async () => ({ rows: [{ n: "0", latest: null }] }));
    expect(empty.cold_rows).toBe(0);
    expect(empty.cold_latest_created_at).toBeNull();
    expect(empty.errors).toEqual([]);
  });

  it("a coldQuery that throws or returns an unusable row gives null cold fields plus an error", async () => {
    const f = fakeFetch(() => json({ result: { points_count: 0 } }));
    const thrown = await gatherFingerprint(f.fetch, QDRANT, undefined, async () => { throw new Error("EXAMPLE refused"); });
    expect(thrown.cold_rows).toBeNull();
    expect(thrown.cold_latest_created_at).toBeNull();
    expect(thrown.errors).toHaveLength(1);
    expect(thrown.errors[0]).toContain("cold");

    const bad = await gatherFingerprint(f.fetch, QDRANT, undefined, async () => ({ rows: [] }));
    expect(bad.cold_rows).toBeNull();
    expect(bad.errors).toHaveLength(1);
  });
});

// ── backup.ts ───────────────────────────────────────────────────────────────

describe("localDate", () => {
  /** Runs `fn` with the process time zone set to `tz`, then restores it. */
  function inZone<T>(tz: string, fn: () => T): T {
    const prev = process.env.TZ;
    process.env.TZ = tz;
    try {
      return fn();
    } finally {
      if (prev === undefined) delete process.env.TZ;
      else process.env.TZ = prev;
    }
  }

  it("is the LOCAL calendar date as YYYY-MM-DD, zero-padded", () => {
    expect(localDate(new Date(2026, 0, 5, 23, 59))).toBe("2026-01-05");
    expect(localDate(new Date(2026, 11, 7, 0, 0))).toBe("2026-12-07");
  });

  it("differs from the UTC date where the zone puts the instant on another day", () => {
    // 12:00Z is already the next day at UTC+14, and 03:00Z is still the day before at UTC-8.
    expect(inZone("Pacific/Kiritimati", () => localDate(new Date("2026-12-07T12:00:00Z")))).toBe("2026-12-08");
    expect(inZone("America/Los_Angeles", () => localDate(new Date("2026-12-08T03:00:00Z")))).toBe("2026-12-07");
  });

  it("names the backup by the local date", () => {
    const root = mkdtempSync(join(tmpdir(), "recall-eval-backup-tz-"));
    try {
      const q = join(root, "questions.json");
      writeFileSync(q, "EXAMPLE tz");
      const sha8 = createHash("sha256").update("EXAMPLE tz").digest("hex").slice(0, 8);
      const r = inZone("Pacific/Kiritimati", () => backupQuestions(q, join(root, "b"), new Date("2026-12-07T12:00:00Z")));
      expect(r.written).toBe(join(root, "b", `questions-2026-12-08-${sha8}.json`));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("backupQuestions", () => {
  // Local-time constructors: backup names use the local date, so these hold in any zone.
  const NOW = new Date(2026, 11, 7, 10);

  function sandbox() {
    const root = mkdtempSync(join(tmpdir(), "recall-eval-backup-"));
    const q = join(root, "questions.json");
    return { root, q, dir: join(root, "nested", "backups"), done: () => rmSync(root, { recursive: true, force: true }) };
  }

  it("writes once per content hash and skips when that hash is already backed up", () => {
    const s = sandbox();
    try {
      const v1 = JSON.stringify({ drafting_started_at: "2026-12-07T00:00:00Z", questions: [] });
      writeFileSync(s.q, v1);
      const sha8 = createHash("sha256").update(v1).digest("hex").slice(0, 8);

      const first = backupQuestions(s.q, s.dir, NOW);
      expect(first.warning).toBeNull();
      expect(first.written).toBe(join(s.dir, `questions-2026-12-07-${sha8}.json`));
      expect(readFileSync(first.written!, "utf8")).toBe(v1);

      const again = backupQuestions(s.q, s.dir, new Date(2026, 11, 9, 10));
      expect(again).toEqual({ written: null, warning: null });
      expect(readdirSync(s.dir)).toHaveLength(1);

      writeFileSync(s.q, `${v1}\n`);
      const changed = backupQuestions(s.q, s.dir, NOW);
      expect(changed.written).not.toBeNull();
      expect(readdirSync(s.dir)).toHaveLength(2);
    } finally {
      s.done();
    }
  });

  it("compares against the newest backup only: A, then B, then A gives 3 files", () => {
    const s = sandbox();
    try {
      const A = JSON.stringify({ drafting_started_at: "2026-12-07T00:00:00Z", questions: [], v: "A" });
      const B = JSON.stringify({ drafting_started_at: "2026-12-07T00:00:00Z", questions: [], v: "B" });
      const sha = (v: string) => createHash("sha256").update(v).digest("hex").slice(0, 8);
      writeFileSync(s.q, A);
      expect(backupQuestions(s.q, s.dir, new Date(2026, 11, 7, 10)).written).not.toBeNull();
      writeFileSync(s.q, B);
      expect(backupQuestions(s.q, s.dir, new Date(2026, 11, 8, 10)).written).not.toBeNull();
      writeFileSync(s.q, A);
      const back = backupQuestions(s.q, s.dir, new Date(2026, 11, 9, 10));
      expect(back).toEqual({ written: join(s.dir, `questions-2026-12-09-${sha(A)}.json`), warning: null });
      expect(readdirSync(s.dir).sort()).toEqual([
        `questions-2026-12-07-${sha(A)}.json`,
        `questions-2026-12-08-${sha(B)}.json`,
        `questions-2026-12-09-${sha(A)}.json`,
      ]);
      // A is now the newest: no further write.
      expect(backupQuestions(s.q, s.dir, new Date(2026, 11, 10, 10))).toEqual({ written: null, warning: null });
    } finally {
      s.done();
    }
  });

  it("newest is by the date in the name first, then by mtime", () => {
    const s = sandbox();
    try {
      const A = "EXAMPLE A";
      const B = "EXAMPLE B";
      const sha = (v: string) => createHash("sha256").update(v).digest("hex").slice(0, 8);
      mkdirSync(s.dir, { recursive: true });
      const fA = join(s.dir, `questions-2026-12-03-${sha(A)}.json`);
      const fB = join(s.dir, `questions-2026-12-01-${sha(B)}.json`);
      writeFileSync(fA, A);
      writeFileSync(fB, B);
      // B has the newer mtime, but A has the newer date in its name: A is newest.
      utimesSync(fA, new Date("2026-01-01T00:00:00Z"), new Date("2026-01-01T00:00:00Z"));
      utimesSync(fB, new Date("2026-06-01T00:00:00Z"), new Date("2026-06-01T00:00:00Z"));
      writeFileSync(s.q, A);
      expect(backupQuestions(s.q, s.dir, NOW)).toEqual({ written: null, warning: null });

      // Same date in the name: the newer mtime wins.
      const fA2 = join(s.dir, `questions-2026-12-03-${sha(B)}.json`);
      writeFileSync(fA2, B);
      utimesSync(fA2, new Date("2026-06-01T00:00:00Z"), new Date("2026-06-01T00:00:00Z"));
      const r = backupQuestions(s.q, s.dir, NOW);
      expect(r).toEqual({ written: join(s.dir, `questions-2026-12-07-${sha(A)}.json`), warning: null });

      // Files that do not follow the name pattern are ignored (else B would look newest and A be rewritten).
      writeFileSync(join(s.dir, `old-questions-9999-12-31-${sha(B)}.json`), B);
      writeFileSync(join(s.dir, `questions-9999-12-31-${sha(B)}.json.bak`), B);
      writeFileSync(join(s.dir, "questions-9999-12-31-zzzzzzzz.json"), B);
      expect(backupQuestions(s.q, s.dir, new Date(2026, 11, 8, 10))).toEqual({ written: null, warning: null });
    } finally {
      s.done();
    }
  });

  it("a same-day return to content already backed up that day is a silent no-op", () => {
    const s = sandbox();
    try {
      writeFileSync(s.q, "EXAMPLE A");
      expect(backupQuestions(s.q, s.dir, NOW).written).not.toBeNull();
      writeFileSync(s.q, "EXAMPLE B");
      expect(backupQuestions(s.q, s.dir, NOW).written).not.toBeNull();
      writeFileSync(s.q, "EXAMPLE A");
      expect(backupQuestions(s.q, s.dir, NOW)).toEqual({ written: null, warning: null });
      expect(readdirSync(s.dir)).toHaveLength(2);
    } finally {
      s.done();
    }
  });

  it("returns a warning instead of throwing on an unwritable dir", () => {
    const s = sandbox();
    try {
      writeFileSync(s.q, "{}");
      const blocker = join(s.root, "blocker");
      writeFileSync(blocker, "not a directory");
      const r = backupQuestions(s.q, join(blocker, "backups"), NOW);
      expect(r.written).toBeNull();
      expect(r.warning).toMatch(/backup/);
    } finally {
      s.done();
    }
  });

  it("returns a warning when the questions file is missing, and when no dir is configured", () => {
    const s = sandbox();
    try {
      const r = backupQuestions(join(s.root, "absent.json"), s.dir, NOW);
      expect(r.written).toBeNull();
      expect(r.warning).toMatch(/backup/);
      expect(backupQuestions(s.q, undefined, NOW)).toEqual({ written: null, warning: "no backup dir configured" });
    } finally {
      s.done();
    }
  });
});
