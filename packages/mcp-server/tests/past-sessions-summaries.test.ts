// Past-session search — summaries source (plan Task 3).
//
// Hermetic: a recording pool is injected through setPoolForTests; no live Postgres.
// Pins: full-text search on session_concepts.scr_tsv via websearch_to_tsquery, ranked by
// ts_rank, every value $N-bound, SELECT only inside the read-only transaction; snippets cut
// from the MASKED flattened scr text; 42P01 and connection failures reported as
// `unavailable`; empty / stopword / tsquery-punctuation queries never throw.

import { describe, it, expect, afterEach } from "vitest";
import type { Pool } from "pg";
import { setPoolForTests } from "../src/postgres-cold.js";
import {
  searchSummaries, listSummarySessions, queryTerms, termRegex, STOPWORDS,
} from "../src/past-sessions/summaries.js";
import { SNIPPET_CHARS, SEARCH_LIMIT_MAX, LIST_LIMIT_MAX } from "../src/past-sessions/types.js";

interface Call { sql: string; params: unknown[] | undefined }
interface Recorder { pool: Pool; calls: Call[]; connects: () => number }

const TX = new Set(["BEGIN READ ONLY", "SET LOCAL statement_timeout = '2000ms'", "COMMIT", "ROLLBACK"]);

/** A pool whose client records every statement; transaction control returns empty rows. */
function recordingPool(select: (sql: string, params: unknown[] | undefined) => unknown = () => ({ rows: [] })): Recorder {
  const calls: Call[] = [];
  let connects = 0;
  const client = {
    query: async (sql: string, params?: unknown[]) => {
      calls.push({ sql, params });
      if (TX.has(sql)) return { rows: [] };
      return select(sql, params);
    },
    release: () => {},
  };
  return {
    pool: { connect: async () => { connects += 1; return client; } } as unknown as Pool,
    calls, connects: () => connects,
  };
}

/** The statements sent through the work callback (everything but transaction control). */
const work = (r: Recorder) => r.calls.filter((c) => !TX.has(c.sql));

const ALL = { include_all_projects: true } as const;
const CREATED = new Date("2026-11-20T10:00:00.000Z");

afterEach(() => { setPoolForTests(null); });

describe("searchSummaries", () => {
  it("maps a row to a summary hit with turn null and the date from created_at", async () => {
    const rec = recordingPool(() => ({
      rows: [{ session_id: "S1", project: "claude-memory-mcp", created_at: CREATED, score: 0.42,
        scr: { title: "COLD tier decision", notes: ["moved to postgres"] } }],
    }));
    setPoolForTests(rec.pool);
    const out = await searchSummaries("cold tier", ALL, 10);
    expect(out.status).toEqual({ status: "searched" });
    expect(out.hits).toHaveLength(1);
    const h = out.hits[0];
    expect(h).toMatchObject({ session_id: "S1", project: "claude-memory-mcp", date: CREATED.toISOString(),
      source: "summary", turn: null, score: 0.42 });
    expect(h.snippet).toContain("COLD tier decision");
  });

  it("uses scr_tsv @@ websearch_to_tsquery ranked by ts_rank, SELECT only, query bound as $1", async () => {
    const rec = recordingPool();
    setPoolForTests(rec.pool);
    await searchSummaries("cold tier", ALL, 10);
    expect(rec.calls[0].sql).toBe("BEGIN READ ONLY");
    expect(rec.calls[1].sql).toBe("SET LOCAL statement_timeout = '2000ms'");
    expect(rec.calls[rec.calls.length - 1].sql).toBe("COMMIT");
    const w = work(rec);
    expect(w).toHaveLength(1);
    expect(w[0].sql).toMatch(/^\s*SELECT\b/i);
    expect(w[0].sql).toContain("scr_tsv @@ websearch_to_tsquery('english', $1)");
    expect(w[0].sql).toMatch(/ts_rank\(scr_tsv, websearch_to_tsquery\('english', \$1\)\)/);
    expect(w[0].sql).toContain("memory.session_concepts");
    expect(w[0].params?.[0]).toBe("cold tier");
  });

  it("binds the project as $N and matches it exactly, never interpolated", async () => {
    const rec = recordingPool();
    setPoolForTests(rec.pool);
    const project = "proj'; DROP TABLE x; --";
    await searchSummaries("cold", { project }, 10);
    const w = work(rec)[0];
    expect(w.sql).not.toContain(project);
    const n = w.params!.indexOf(project) + 1;
    expect(n).toBeGreaterThan(1);
    expect(w.sql).toContain(`project = $${n}`);
  });

  it("omits the project filter with include_all_projects", async () => {
    const rec = recordingPool();
    setPoolForTests(rec.pool);
    await searchSummaries("cold", { project: "p", include_all_projects: true }, 10);
    expect(work(rec)[0].sql).not.toMatch(/project = \$/);
  });

  it("binds since and until and clamps the limit to SEARCH_LIMIT_MAX", async () => {
    const rec = recordingPool();
    setPoolForTests(rec.pool);
    const since = new Date("2026-10-01T00:00:00Z");
    const until = new Date("2026-11-01T00:00:00Z");
    await searchSummaries("cold", { include_all_projects: true, since, until }, 1000);
    const w = work(rec)[0];
    expect(w.sql).toContain(`created_at >= $${w.params!.indexOf(since) + 1}`);
    expect(w.sql).toContain(`created_at <= $${w.params!.indexOf(until) + 1}`);
    expect(w.params![w.params!.length - 1]).toBe(SEARCH_LIMIT_MAX);
    expect(w.sql).toMatch(/LIMIT \$\d+\s*$/);
  });

  it("builds the snippet from the masked scr text: a synthetic email becomes [EMAIL]", async () => {
    const rec = recordingPool(() => ({
      rows: [{ session_id: "S1", project: "p", created_at: CREATED, score: 1,
        scr: { people: { contact: "alice@example.com" }, summary: "cold tier moved" } }],
    }));
    setPoolForTests(rec.pool);
    const out = await searchSummaries("contact", ALL, 10);
    expect(out.hits[0].snippet).toContain("[EMAIL]");
    expect(out.hits[0].snippet).not.toContain("alice@example.com");
    expect(out.hits[0].snippet).not.toContain("example.com");
  });

  it("masks the project name too", async () => {
    const rec = recordingPool(() => ({
      rows: [{ session_id: "S1", project: "bob@example.com", created_at: CREATED, score: 1, scr: { a: "cold" } }],
    }));
    setPoolForTests(rec.pool);
    const out = await searchSummaries("cold", ALL, 10);
    expect(out.hits[0].project).toBe("[EMAIL]");
  });

  it("windows the snippet around the first query term (case-insensitive), at most SNIPPET_CHARS", async () => {
    const filler = "lorem ipsum ".repeat(100);
    const rec = recordingPool(() => ({
      rows: [{ session_id: "S1", project: "p", created_at: CREATED, score: 1,
        scr: { body: `${filler}The ZQXWV marker sits here. ${filler}` } }],
    }));
    setPoolForTests(rec.pool);
    const out = await searchSummaries("zqxwv", ALL, 10);
    expect(out.hits[0].snippet.length).toBeLessThanOrEqual(SNIPPET_CHARS);
    expect(out.hits[0].snippet).toContain("ZQXWV marker");
  });

  it("starts the snippet at the beginning when no term occurs literally", async () => {
    const body = "alpha beta gamma ".repeat(40);
    const rec = recordingPool(() => ({
      rows: [{ session_id: "S1", project: "p", created_at: CREATED, score: 1, scr: { body } }],
    }));
    setPoolForTests(rec.pool);
    const out = await searchSummaries("zeta", ALL, 10);
    expect(out.hits[0].snippet).toBe(body.slice(0, SNIPPET_CHARS));
  });

  it("masks before cutting: a secret straddling the snippet edge leaves no fragment", async () => {
    // The key starts 10 chars before where an unmasked cut would end.
    const key = "sk-ant-" + "EXAMPLEexampleEXAMPLEexample0123";
    const lead = "cold ".padEnd(SNIPPET_CHARS - 11, "x") + " ";
    const rec = recordingPool(() => ({
      rows: [{ session_id: "S1", project: "p", created_at: CREATED, score: 1, scr: { body: lead + key + " tail" } }],
    }));
    setPoolForTests(rec.pool);
    const out = await searchSummaries("cold", ALL, 10);
    for (let i = 0; i + 8 <= key.length; i++) expect(out.hits[0].snippet).not.toContain(key.slice(i, i + 8));
  });

  it("reports a missing table (42P01) as unavailable: table missing", async () => {
    const rec = recordingPool(() => {
      throw Object.assign(new Error('relation "memory.session_concepts" does not exist'), { code: "42P01" });
    });
    setPoolForTests(rec.pool);
    const out = await searchSummaries("cold", ALL, 10);
    expect(out).toEqual({ hits: [], status: { status: "unavailable", reason: "table missing" } });
    expect(rec.calls[rec.calls.length - 1].sql).toBe("ROLLBACK");
  });

  it("reports connection refused as unavailable with the classified reason", async () => {
    const pool = { connect: async () => { throw Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:5438"), { code: "ECONNREFUSED" }); } };
    setPoolForTests(pool as unknown as Pool);
    const out = await searchSummaries("cold", ALL, 10);
    expect(out).toEqual({ hits: [], status: { status: "unavailable", reason: "connection_refused" } });
  });

  it("an unclassified failure never leaks the raw message", async () => {
    const rec = recordingPool(() => { throw new Error('password authentication failed for user "secretuser"'); });
    setPoolForTests(rec.pool);
    const out = await searchSummaries("cold", ALL, 10);
    expect(out.status).toEqual({ status: "unavailable", reason: "upstream_error" });
    expect(JSON.stringify(out)).not.toContain("secretuser");
  });

  it("without project or include_all_projects runs no SQL and reports unavailable", async () => {
    const rec = recordingPool();
    setPoolForTests(rec.pool);
    const out = await searchSummaries("cold", {}, 10);
    expect(out.hits).toEqual([]);
    expect(out.status.status).toBe("unavailable");
    expect(rec.connects()).toBe(0);
  });

  it("searches only the open record per session and skips rejected summaries", async () => {
    const rec = recordingPool();
    setPoolForTests(rec.pool);
    await searchSummaries("cold", ALL, 10);
    const w = work(rec)[0];
    expect(w.sql).toContain("valid_until IS NULL");
    expect(w.sql).toContain("review_state <> 'rejected'");
  });

  describe("Review Focus 1: empty, stopword-only and punctuation queries", () => {
    it.each([[""], ["   "]])("query %j returns zero hits, searched, and runs no SQL", async (q) => {
      const rec = recordingPool();
      setPoolForTests(rec.pool);
      const out = await searchSummaries(q, ALL, 10);
      expect(out).toEqual({ hits: [], status: { status: "searched" } });
      expect(rec.connects()).toBe(0);
      expect(rec.calls).toEqual([]);
    });

    it.each([["the"], ["a & | !"], ["'"]])("query %j returns zero hits with searched and does not throw", async (q) => {
      const rec = recordingPool();
      setPoolForTests(rec.pool);
      const out = await searchSummaries(q, ALL, 10);
      expect(out).toEqual({ hits: [], status: { status: "searched" } });
      const w = work(rec);
      expect(w).toHaveLength(1);
      expect(w[0].params?.[0]).toBe(q);
    });
  });
});

describe("listSummarySessions", () => {
  it("lists newest first with masked project, SELECT only, limit clamped to LIST_LIMIT_MAX", async () => {
    const rec = recordingPool(() => ({
      rows: [{ session_id: "S2", project: "carol@example.com", created_at: CREATED }],
    }));
    setPoolForTests(rec.pool);
    const out = await listSummarySessions({ include_all_projects: true }, 5000);
    expect(out.status).toEqual({ status: "searched" });
    expect(out.rows).toEqual([{ session_id: "S2", project: "[EMAIL]", date: CREATED.toISOString() }]);
    const w = work(rec)[0];
    expect(w.sql).toMatch(/^\s*SELECT\b/i);
    expect(w.sql).toContain("memory.session_concepts");
    expect(w.sql).toMatch(/ORDER BY created_at DESC/);
    expect(w.params![w.params!.length - 1]).toBe(LIST_LIMIT_MAX);
  });

  it("binds the project filter", async () => {
    const rec = recordingPool();
    setPoolForTests(rec.pool);
    await listSummarySessions({ project: "claude-memory-mcp" }, 10);
    const w = work(rec)[0];
    expect(w.sql).toContain(`project = $${w.params!.indexOf("claude-memory-mcp") + 1}`);
  });

  it("lists only the open record per session and skips rejected summaries", async () => {
    const rec = recordingPool();
    setPoolForTests(rec.pool);
    await listSummarySessions(ALL, 10);
    const w = work(rec)[0];
    expect(w.sql).toContain("valid_until IS NULL");
    expect(w.sql).toContain("review_state <> 'rejected'");
  });

  it("without project or include_all_projects runs no SQL and reports unavailable", async () => {
    const rec = recordingPool();
    setPoolForTests(rec.pool);
    const out = await listSummarySessions({}, 10);
    expect(out.rows).toEqual([]);
    expect(out.status.status).toBe("unavailable");
    expect(rec.connects()).toBe(0);
    expect(rec.calls).toEqual([]);
  });

  it("reports a missing table as unavailable", async () => {
    const rec = recordingPool(() => { throw Object.assign(new Error("relation does not exist"), { code: "42P01" }); });
    setPoolForTests(rec.pool);
    const out = await listSummarySessions(ALL, 10);
    expect(out).toEqual({ rows: [], status: { status: "unavailable", reason: "table missing" } });
  });
});

describe("queryTerms and termRegex", () => {
  it("drops stopwords and terms shorter than 2 characters", () => {
    expect(queryTerms("what is the COLD tier")).toEqual(["COLD", "tier"]);
    expect(queryTerms("a b tier")).toEqual(["tier"]);
    expect(STOPWORDS.has("the")).toBe(true);
  });

  it("falls back to the original terms when every term is a stopword or too short", () => {
    expect(queryTerms("the")).toEqual(["the"]);
    expect(queryTerms("a & | !")).toEqual(["a"]);
    expect(queryTerms("")).toEqual([]);
  });

  it("matches case-insensitively on Unicode word boundaries, exact word only", () => {
    const re = termRegex(["tier"])!;
    expect(re.test("the COLD Tier")).toBe(true);
    expect(re.test("tiered storage")).toBe(false);
    expect(re.test("multitier")).toBe(false);
    expect(re.test("étier")).toBe(false);
    expect(termRegex([])).toBeNull();
  });

  it("escapes regex-special characters in terms", () => {
    const re = termRegex(["a.b", "c++", "(x"])!;
    expect(re.test("axb")).toBe(false);
    expect(re.test("see a.b here")).toBe(true);
    expect(re.test("c++ code")).toBe(true);
    expect(re.test("call (x now")).toBe(true);
  });
});
