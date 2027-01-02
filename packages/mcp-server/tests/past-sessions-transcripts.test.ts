// Past-session search — transcripts source.
//
// Hermetic: a recording pool is injected through setPoolForTests; no live Postgres.
// Pins: content_tsv full-text search that skips archived / content-less rows, a project
// prefix filter whose LIKE metacharacters are escaped in the BOUND value, turn splitting on
// [USER]/[ASSISTANT] lines, snippets cut from the masked turn, read of an archived or absent
// row returning {turns: null}, empty / stopword / punctuation queries never throwing, and
// lifecycle_state detection: read once per process from information_schema, inside the
// read-only transaction, with the archived filter left out when the column is absent.

import { describe, it, expect, afterEach } from "vitest";
import type { Pool } from "pg";
import { setPoolForTests } from "../src/postgres-cold.js";
import {
  splitTranscriptTurns, searchTranscripts, readTranscriptTurns, listTranscriptSessions, resetSchemaCacheForTests,
} from "../src/past-sessions/transcripts.js";
import { SNIPPET_CHARS, SEARCH_LIMIT_MAX, LIST_LIMIT_MAX } from "../src/past-sessions/types.js";

interface Call { sql: string; params: unknown[] | undefined }
interface Recorder { pool: Pool; calls: Call[]; connects: () => number }

const TX = new Set(["BEGIN READ ONLY", "SET LOCAL statement_timeout = '2000ms'", "COMMIT", "ROLLBACK"]);

/** The full-schema column set (lifecycle_state present). */
const FULL_COLUMNS = ["session_id", "project", "content", "content_tsv", "lifecycle_state", "recorded_at", "created_at"];

const isSchemaQuery = (sql: string) => sql.includes("information_schema.columns");

/**
 * A pool whose client records every statement; transaction control returns empty rows and
 * the information_schema column query returns `columns` (default: the full schema).
 */
function recordingPool(
  select: (sql: string, params: unknown[] | undefined) => unknown = () => ({ rows: [] }),
  columns: string[] = FULL_COLUMNS
): Recorder {
  const calls: Call[] = [];
  let connects = 0;
  const client = {
    query: async (sql: string, params?: unknown[]) => {
      calls.push({ sql, params });
      if (TX.has(sql)) return { rows: [] };
      if (isSchemaQuery(sql)) return { rows: columns.map((column_name) => ({ column_name })) };
      return select(sql, params);
    },
    release: () => {},
  };
  return {
    pool: { connect: async () => { connects += 1; return client; } } as unknown as Pool,
    calls, connects: () => connects,
  };
}

const work = (r: Recorder) => r.calls.filter((c) => !TX.has(c.sql) && !isSchemaQuery(c.sql));

const ALL = { include_all_projects: true } as const;
const STARTED = new Date("2026-12-01T09:30:00.000Z");

/** The stored transcript shape: "[ROLE]\n<text>" blocks joined by "\n\n". */
const transcript = (...blocks: Array<[string, string]>) =>
  blocks.map(([role, text]) => `[${role}]\n${text}`).join("\n\n");

afterEach(() => { setPoolForTests(null); resetSchemaCacheForTests(); });

describe("splitTranscriptTurns", () => {
  it("splits 3 alternating blocks into indexes 0, 1, 2 with the right roles", () => {
    const turns = splitTranscriptTurns(transcript(["USER", "first question"], ["ASSISTANT", "an answer\nover two lines"], ["USER", "follow-up"]));
    expect(turns).toEqual([
      { index: 0, role: "user", text: "first question" },
      { index: 1, role: "assistant", text: "an answer\nover two lines" },
      { index: 2, role: "user", text: "follow-up" },
    ]);
  });

  it("keeps the elision marker inside the turn that holds it", () => {
    const content = "[USER]\nstart of a long turn" +
      "\n\n[... 1,234 characters elided from the middle of this session ...]\n\n" +
      "end of that turn\n\n[ASSISTANT]\nreply";
    const turns = splitTranscriptTurns(content);
    expect(turns).toHaveLength(2);
    expect(turns[0].role).toBe("user");
    expect(turns[0].text).toContain("[... 1,234 characters elided from the middle of this session ...]");
    expect(turns[0].text).toContain("end of that turn");
    expect(turns[1]).toEqual({ index: 1, role: "assistant", text: "reply" });
  });

  it("only treats a line that STARTS with the marker as a turn boundary", () => {
    const turns = splitTranscriptTurns("[USER]\nquote: [ASSISTANT] said hi\n[USERNAME] is not a marker");
    expect(turns).toHaveLength(1);
    expect(turns[0].text).toBe("quote: [ASSISTANT] said hi\n[USERNAME] is not a marker");
  });

  it("returns no turns for empty content", () => {
    expect(splitTranscriptTurns("")).toEqual([]);
  });
});

describe("searchTranscripts", () => {
  it("uses content_tsv @@ websearch_to_tsquery, skips archived and content-less rows, SELECT only", async () => {
    const rec = recordingPool();
    setPoolForTests(rec.pool);
    const out = await searchTranscripts("bitter lesson", ALL, 10);
    expect(out).toEqual({ hits: [], status: { status: "searched" } });
    expect(rec.calls[0].sql).toBe("BEGIN READ ONLY");
    expect(rec.calls[1].sql).toBe("SET LOCAL statement_timeout = '2000ms'");
    expect(rec.calls[rec.calls.length - 1].sql).toBe("COMMIT");
    const w = work(rec);
    expect(w).toHaveLength(1);
    expect(w[0].sql).toMatch(/^\s*SELECT\b/i);
    expect(w[0].sql).toContain("memory.session_transcripts");
    expect(w[0].sql).toContain("content_tsv @@ websearch_to_tsquery('english', $1)");
    expect(w[0].sql).toContain("content IS NOT NULL");
    expect(w[0].sql).toContain("lifecycle_state <> 'archived'");
    expect(w[0].sql).toMatch(/ts_rank\(content_tsv, websearch_to_tsquery\('english', \$1\)\)/);
    expect(w[0].params?.[0]).toBe("bitter lesson");
  });

  it("filters project as a bound LIKE prefix with %, _ and \\ escaped", async () => {
    const rec = recordingPool();
    setPoolForTests(rec.pool);
    const project = "/Users/example/my_proj%50\\x";
    await searchTranscripts("cold", { project }, 10);
    const w = work(rec)[0];
    const escaped = "/Users/example/my\\_proj\\%50\\\\x";
    const n = w.params!.indexOf(escaped) + 1;
    expect(n).toBeGreaterThan(1);
    expect(w.sql).toContain(`project LIKE $${n} || '%' ESCAPE '\\'`);
    expect(w.sql).not.toContain("my_proj");
  });

  it("with exact_project the project is compared whole, not as a prefix", async () => {
    const rec = recordingPool();
    setPoolForTests(rec.pool);
    await searchTranscripts("cold", { project: "/work/a_b", exact_project: true }, 10);
    const w = work(rec)[0];
    expect(w.sql).toContain(`project = $${w.params!.indexOf("/work/a_b") + 1}`);
    expect(w.sql).not.toContain("project LIKE");
  });

  it("omits the project filter with include_all_projects", async () => {
    const rec = recordingPool();
    setPoolForTests(rec.pool);
    await searchTranscripts("cold", { project: "/p", include_all_projects: true }, 10);
    expect(work(rec)[0].sql).not.toContain("LIKE");
  });

  it("binds since/until and clamps the limit to SEARCH_LIMIT_MAX", async () => {
    const rec = recordingPool();
    setPoolForTests(rec.pool);
    const since = new Date("2026-11-01T00:00:00Z");
    const until = new Date("2026-12-01T00:00:00Z");
    await searchTranscripts("cold", { include_all_projects: true, since, until }, 1000);
    const w = work(rec)[0];
    expect(w.sql).toContain(`>= $${w.params!.indexOf(since) + 1}`);
    expect(w.sql).toContain(`<= $${w.params!.indexOf(until) + 1}`);
    expect(w.params![w.params!.length - 1]).toBe(SEARCH_LIMIT_MAX);
  });

  it("a hit's turn is the index of the first turn containing a query term; snippet from that turn", async () => {
    const content = transcript(["USER", "hello there"], ["ASSISTANT", "nothing yet"], ["USER", "Tell me about the Bitter Lesson essay"], ["ASSISTANT", "bitter again"]);
    const rec = recordingPool(() => ({
      rows: [{ session_id: "S9", project: "/Users/example", started_at: STARTED, score: 0.3, content }],
    }));
    setPoolForTests(rec.pool);
    const out = await searchTranscripts("bitter lesson", ALL, 10);
    expect(out.hits).toHaveLength(1);
    expect(out.hits[0]).toMatchObject({ session_id: "S9", project: "/Users/example", date: STARTED.toISOString(),
      source: "transcript", turn: 2, score: 0.3 });
    expect(out.hits[0].snippet).toContain("Bitter Lesson essay");
    expect(out.hits[0].snippet).not.toContain("hello there");
  });

  it("masks the turn before cutting: email -> [EMAIL], no fragment of a straddling key", async () => {
    const key = "sk-ant-" + "EXAMPLEexampleEXAMPLEexample0123";
    const lead = "cold ".padEnd(SNIPPET_CHARS - 11, "y") + " ";
    const content = transcript(["USER", `cold reach dave@example.com`], ["ASSISTANT", "ok"]);
    const content2 = transcript(["USER", lead + key + " tail"]);
    const rec = recordingPool(() => ({
      rows: [
        { session_id: "S1", project: "/p", started_at: STARTED, score: 2, content },
        { session_id: "S2", project: "/p", started_at: STARTED, score: 1, content: content2 },
      ],
    }));
    setPoolForTests(rec.pool);
    const out = await searchTranscripts("cold", ALL, 10);
    expect(out.hits[0].snippet).toContain("[EMAIL]");
    expect(out.hits[0].snippet).not.toContain("example.com");
    expect(out.hits[1].snippet.length).toBeLessThanOrEqual(SNIPPET_CHARS);
    for (let i = 0; i + 8 <= key.length; i++) expect(out.hits[1].snippet).not.toContain(key.slice(i, i + 8));
  });

  it("masks the project path", async () => {
    const rec = recordingPool(() => ({
      rows: [{ session_id: "S1", project: "/srv/erin@example.com/app", started_at: STARTED, score: 1, content: "[USER]\ncold" }],
    }));
    setPoolForTests(rec.pool);
    const out = await searchTranscripts("cold", ALL, 10);
    expect(out.hits[0].project).toBe("/srv/[EMAIL]/app");
  });

  describe("turn pointer: the turn with the most distinct query terms", () => {
    const turnFor = async (query: string, content: string) => {
      const rec = recordingPool(() => ({
        rows: [{ session_id: "S1", project: "/p", started_at: STARTED, score: 1, content }],
      }));
      setPoolForTests(rec.pool);
      return (await searchTranscripts(query, ALL, 10)).hits[0];
    };
    const content = transcript(
      ["USER", "what is the plan for today"],
      ["ASSISTANT", "the cold start is slow"],
      ["USER", "explain the COLD tier design"],
      ["ASSISTANT", "tier only"],
    );

    it("stopwords do not pull the pointer: 'what is the COLD tier' picks the same turn as 'COLD tier'", async () => {
      expect((await turnFor("COLD tier", content)).turn).toBe(2);
      expect((await turnFor("what is the COLD tier", content)).turn).toBe(2);
      expect((await turnFor("what is the COLD tier", content)).snippet).toContain("COLD tier design");
    });

    it("matches whole words only: 'tiered' does not match the term 'tier'", async () => {
      const hit = await turnFor("tier", transcript(["USER", "tiered storage"], ["ASSISTANT", "one tier here"]));
      expect(hit.turn).toBe(1);
    });

    it("a tie goes to the earliest turn", async () => {
      expect((await turnFor("cold tier", transcript(["USER", "cold"], ["ASSISTANT", "tier"]))).turn).toBe(0);
    });

    it("a stopword-only query still points at the turn that holds it", async () => {
      expect((await turnFor("the", transcript(["USER", "nothing"], ["ASSISTANT", "on the shelf"]))).turn).toBe(1);
    });
  });

  it("turn is null when no turn contains a term literally (stemmed match)", async () => {
    const rec = recordingPool(() => ({
      rows: [{ session_id: "S1", project: "/p", started_at: STARTED, score: 1, content: transcript(["USER", "running fast"]) }],
    }));
    setPoolForTests(rec.pool);
    const out = await searchTranscripts("runs", ALL, 10);
    expect(out.hits[0].turn).toBeNull();
    expect(out.hits[0].snippet).toContain("running fast");
  });

  it("reports a missing table (42P01) as unavailable: table missing", async () => {
    const rec = recordingPool(() => {
      throw Object.assign(new Error('relation "memory.session_transcripts" does not exist'), { code: "42P01" });
    });
    setPoolForTests(rec.pool);
    const out = await searchTranscripts("cold", ALL, 10);
    expect(out).toEqual({ hits: [], status: { status: "unavailable", reason: "table missing" } });
    expect(rec.calls[rec.calls.length - 1].sql).toBe("ROLLBACK");
  });

  it("reports connection refused as unavailable with the classified reason", async () => {
    const pool = { connect: async () => { throw Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:5432"), { code: "ECONNREFUSED" }); } };
    setPoolForTests(pool as unknown as Pool);
    const out = await searchTranscripts("cold", ALL, 10);
    expect(out).toEqual({ hits: [], status: { status: "unavailable", reason: "connection_refused" } });
  });

  it("without project or include_all_projects runs no SQL and reports unavailable", async () => {
    const rec = recordingPool();
    setPoolForTests(rec.pool);
    const out = await searchTranscripts("cold", {}, 10);
    expect(out.status.status).toBe("unavailable");
    expect(rec.connects()).toBe(0);
  });

  describe("empty, stopword-only and punctuation queries", () => {
    it.each([[""], ["   "]])("query %j returns zero hits, searched, and runs no SQL", async (q) => {
      const rec = recordingPool();
      setPoolForTests(rec.pool);
      const out = await searchTranscripts(q, ALL, 10);
      expect(out).toEqual({ hits: [], status: { status: "searched" } });
      expect(rec.connects()).toBe(0);
      expect(rec.calls).toEqual([]);
    });

    it.each([["the"], ["a & | !"], ["'"]])("query %j returns zero hits with searched and does not throw", async (q) => {
      const rec = recordingPool();
      setPoolForTests(rec.pool);
      const out = await searchTranscripts(q, ALL, 10);
      expect(out).toEqual({ hits: [], status: { status: "searched" } });
      const w = work(rec);
      expect(w).toHaveLength(1);
      expect(w[0].params?.[0]).toBe(q);
    });
  });
});

describe("readTranscriptTurns", () => {
  it("returns {turns: null, reason: 'archived or absent'} when no live row exists", async () => {
    const rec = recordingPool(() => ({ rows: [] }));
    setPoolForTests(rec.pool);
    const out = await readTranscriptTurns("S-gone");
    expect(out).toEqual({ turns: null, reason: "archived or absent" });
    const w = work(rec)[0];
    expect(w.sql).toMatch(/^\s*SELECT\b/i);
    expect(w.sql).toContain("session_id = $1");
    expect(w.sql).toContain("content IS NOT NULL");
    expect(w.sql).toContain("lifecycle_state <> 'archived'");
    expect(w.params).toEqual(["S-gone"]);
  });

  it("returns the split turns, masked", async () => {
    const rec = recordingPool(() => ({
      rows: [{ content: transcript(["USER", "mail frank@example.com"], ["ASSISTANT", "noted"]) }],
    }));
    setPoolForTests(rec.pool);
    const out = await readTranscriptTurns("S1");
    expect(out.turns).toEqual([
      { index: 0, role: "user", text: "mail [EMAIL]" },
      { index: 1, role: "assistant", text: "noted" },
    ]);
  });

  it("a failure returns turns null with a classified reason and does not throw", async () => {
    const rec = recordingPool(() => { throw Object.assign(new Error("relation does not exist"), { code: "42P01" }); });
    setPoolForTests(rec.pool);
    expect(await readTranscriptTurns("S1")).toEqual({ turns: null, reason: "table missing" });
  });
});

describe("listTranscriptSessions", () => {
  it("lists live sessions newest first with a turn count, masked project, limit clamped", async () => {
    const rec = recordingPool(() => ({
      rows: [{ session_id: "S3", project: "/Users/example/Code", started_at: STARTED, turns: "4" }],
    }));
    setPoolForTests(rec.pool);
    const out = await listTranscriptSessions({ include_all_projects: true }, 5000);
    expect(out.status).toEqual({ status: "searched" });
    expect(out.rows).toEqual([{ session_id: "S3", project: "/Users/example/Code", date: STARTED.toISOString(), turns: 4 }]);
    const w = work(rec)[0];
    expect(w.sql).toMatch(/^\s*SELECT\b/i);
    expect(w.sql).toContain("content IS NOT NULL");
    expect(w.sql).toContain("lifecycle_state <> 'archived'");
    expect(w.sql).toContain("ORDER BY started_at DESC");
    expect(w.params![w.params!.length - 1]).toBe(LIST_LIMIT_MAX);
  });

  it("binds the escaped project prefix", async () => {
    const rec = recordingPool();
    setPoolForTests(rec.pool);
    await listTranscriptSessions({ project: "/a_b" }, 10);
    const w = work(rec)[0];
    expect(w.sql).toContain(`project LIKE $${w.params!.indexOf("/a\\_b") + 1} || '%' ESCAPE '\\'`);
  });

  it("without project or include_all_projects runs no SQL and reports unavailable", async () => {
    const rec = recordingPool();
    setPoolForTests(rec.pool);
    const out = await listTranscriptSessions({}, 10);
    expect(out.rows).toEqual([]);
    expect(out.status.status).toBe("unavailable");
    expect(rec.connects()).toBe(0);
    expect(rec.calls).toEqual([]);
  });

  it("reports a missing table as unavailable", async () => {
    const rec = recordingPool(() => { throw Object.assign(new Error("relation does not exist"), { code: "42P01" }); });
    setPoolForTests(rec.pool);
    expect(await listTranscriptSessions(ALL, 10)).toEqual({ rows: [], status: { status: "unavailable", reason: "table missing" } });
  });
});

describe("lifecycle_state detection", () => {
  const NO_LIFECYCLE = FULL_COLUMNS.filter((c) => c !== "lifecycle_state");
  const schemaCalls = (r: Recorder) => r.calls.filter((c) => isSchemaQuery(c.sql));

  it("reads the columns once, inside the read-only transaction, with bound names", async () => {
    const rec = recordingPool();
    setPoolForTests(rec.pool);
    await searchTranscripts("cold", ALL, 10);
    await listTranscriptSessions(ALL, 10);
    await readTranscriptTurns("S1");
    const schema = schemaCalls(rec);
    expect(schema).toHaveLength(1);
    expect(schema[0].sql).toMatch(/^\s*SELECT\b/i);
    expect(schema[0].params).toEqual(["memory", "session_transcripts"]);
    // First call: BEGIN READ ONLY, SET LOCAL, the column query, then the search.
    expect(rec.calls.slice(0, 3).map((c) => c.sql)).toEqual(["BEGIN READ ONLY", "SET LOCAL statement_timeout = '2000ms'", schema[0].sql]);
  });

  it("full schema: search, list and read skip archived rows", async () => {
    const rec = recordingPool();
    setPoolForTests(rec.pool);
    await searchTranscripts("cold", ALL, 10);
    await listTranscriptSessions(ALL, 10);
    await readTranscriptTurns("S1");
    const w = work(rec);
    expect(w).toHaveLength(3);
    for (const c of w) {
      expect(c.sql).toContain("content IS NOT NULL");
      expect(c.sql).toContain("lifecycle_state <> 'archived'");
    }
  });

  it("no lifecycle_state column: search, list and read omit that filter and keep content IS NOT NULL", async () => {
    const rec = recordingPool((sql) => (sql.includes("ts_rank")
      ? { rows: [{ session_id: "S1", project: "/work/p", started_at: STARTED, content: transcript(["USER", "the cold tier"]), score: 0.5 }] }
      : { rows: [] }), NO_LIFECYCLE);
    setPoolForTests(rec.pool);
    const search = await searchTranscripts("cold", ALL, 10);
    expect(search.status).toEqual({ status: "searched" });
    expect(search.hits.map((h) => h.session_id)).toEqual(["S1"]);
    await listTranscriptSessions(ALL, 10);
    expect(await readTranscriptTurns("S1")).toEqual({ turns: null, reason: "archived or absent" });
    const w = work(rec);
    expect(w).toHaveLength(3);
    for (const c of w) {
      expect(c.sql).toContain("content IS NOT NULL");
      expect(c.sql).not.toContain("lifecycle_state");
    }
    expect(schemaCalls(rec)).toHaveLength(1);
  });

  it("a missing table caches nothing: the query reports table missing, and the next call detects again", async () => {
    const rec = recordingPool(() => { throw Object.assign(new Error("relation does not exist"), { code: "42P01" }); }, []);
    setPoolForTests(rec.pool);
    expect(await searchTranscripts("cold", ALL, 10)).toEqual({ hits: [], status: { status: "unavailable", reason: "table missing" } });
    await searchTranscripts("cold", ALL, 10);
    expect(schemaCalls(rec)).toHaveLength(2);
  });
});
