// Past-session search — JSONL session-file source.
//
// Hermetic: every fixture tree is built in a fresh temp dir from SYNTHETIC records. No real
// session file is read, copied or printed. Pins: SESSIONS_JSONL_DIR resolution, an
// unreadable directory reported as `unavailable` with its path, turn extraction (string
// content, text blocks, tool_use.input, tool_result text; no thinking; api-request-blob,
// attachment and ai-title are not turns), session id from the first record's sessionId
// (never the filename), subagent files filed under their parent, age from the first
// record's timestamp (never mtime), the live session excluded by processStart,
// oversized and malformed lines, the time and file budgets,
// AND matching, masked snippets, the raw-text pre-filter (case-insensitive, across chunk
// edges, files over READ_FILE_MAX_BYTES still searched) and subagent files pre-filtered on
// their own, whether or not their session's main file passed it.

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtemp, mkdir, writeFile, rm, utimes, truncate, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  resolveJsonlDir, recordToTurnText, searchJsonl, readJsonlTurns, listJsonlSessions,
  prefilter, PREFILTER_CHUNK_BYTES,
  type JsonlDeps,
} from "../src/past-sessions/jsonl.js";
import { JSONL_RECORD_MAX_CHARS, JSONL_MAX_FILES, SNIPPET_CHARS, READ_FILE_MAX_BYTES } from "../src/past-sessions/types.js";

const NOW = Date.parse("2026-12-07T12:00:00.000Z");
const DAY = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString();
const ALL = { include_all_projects: true } as const;
const CWD = "/work/alpha-repo";

let root: string;
let dir: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "past-sessions-jsonl-"));
  dir = join(root, "projects");
  await mkdir(dir);
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const deps = (over: Partial<JsonlDeps> = {}): JsonlDeps => ({
  dir, now: () => NOW, processStart: NOW + 365 * DAY, budgetMs: 60_000, ...over,
});

// ---------- synthetic record builders (shapes match Claude Code JSONL keys) ----------

const meta = (sid: string, type = "last-prompt") => ({ type, sessionId: sid });
const user = (sid: string, ts: number | null, content: unknown, cwd = CWD) => ({
  type: "user", sessionId: sid, cwd, ...(ts === null ? {} : { timestamp: iso(ts) }),
  message: { role: "user", content },
});
const assistant = (sid: string, ts: number | null, content: unknown[], cwd = CWD) => ({
  type: "assistant", sessionId: sid, cwd, ...(ts === null ? {} : { timestamp: iso(ts) }),
  message: { role: "assistant", content },
});

/** Write records (objects, or raw strings for malformed lines) as one JSONL file. */
async function writeJsonl(rel: string, records: Array<object | string>): Promise<string> {
  const path = join(dir, rel);
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, records.map((r) => (typeof r === "string" ? r : JSON.stringify(r))).join("\n") + "\n");
  return path;
}

/** A normal session file: meta record, then user/assistant turns from day `daysAgo`. */
async function session(rel: string, sid: string, daysAgo: number, texts: string[], cwd = CWD): Promise<string> {
  const t0 = NOW - daysAgo * DAY;
  const recs: object[] = [meta(sid), meta(sid, "permission-mode")];
  texts.forEach((t, i) => {
    recs.push(i % 2 === 0 ? user(sid, t0 + i * 1000, t, cwd) : assistant(sid, t0 + i * 1000, [{ type: "text", text: t }], cwd));
  });
  return writeJsonl(rel, recs);
}

describe("resolveJsonlDir", () => {
  it("uses SESSIONS_JSONL_DIR when set, otherwise $HOME/.claude/projects", () => {
    expect(resolveJsonlDir({ SESSIONS_JSONL_DIR: "/x" }, "/h")).toBe("/x");
    expect(resolveJsonlDir({}, "/h")).toBe("/h/.claude/projects");
  });
});

describe("missing directory", () => {
  it("reports unavailable with the path in reason for search, list and read", async () => {
    const missing = join(root, "nope");
    const d = deps({ dir: missing });
    const s = await searchJsonl("anything", ALL, 10, d);
    expect(s.hits).toEqual([]);
    expect(s.status.status).toBe("unavailable");
    expect(s.status.reason).toContain(missing);
    const l = await listJsonlSessions(ALL, 10, d);
    expect(l.status.status).toBe("unavailable");
    expect(l.status.reason).toContain(missing);
    const r = await readJsonlTurns("S1", d);
    expect(r.turns).toBeNull();
    expect(r.reason).toContain(missing);
  });
});

describe("recordToTurnText", () => {
  it("keeps user string content and assistant text blocks", () => {
    expect(recordToTurnText(user("S1", NOW, "hello there"))).toMatchObject({
      role: "user", text: "hello there", sessionId: "S1", cwd: CWD, timestamp: iso(NOW),
    });
    expect(recordToTurnText(assistant("S1", NOW, [{ type: "text", text: "one" }, { type: "text", text: "two" }])))
      .toMatchObject({ role: "assistant", text: "one\ntwo" });
  });

  it("keeps tool_use.input as compact JSON and tool_result text", () => {
    const a = recordToTurnText(assistant("S1", NOW, [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "ls -la", n: 2 } }]));
    expect(a?.text).toBe('{"command":"ls -la","n":2}');
    const u1 = recordToTurnText(user("S1", NOW, [{ type: "tool_result", tool_use_id: "t1", content: "result as string" }]));
    expect(u1?.text).toBe("result as string");
    const u2 = recordToTurnText(user("S1", NOW, [
      { type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: "result as block" }] },
    ]));
    expect(u2?.text).toBe("result as block");
  });

  it("drops thinking blocks", () => {
    const r = recordToTurnText(assistant("S1", NOW, [
      { type: "thinking", thinking: "private reasoning", signature: "sig" },
      { type: "text", text: "visible answer" },
    ]));
    expect(r?.text).toBe("visible answer");
    expect(r?.text).not.toContain("private reasoning");
  });

  it("returns null for api-request-blob, attachment and ai-title", () => {
    expect(recordToTurnText({ type: "api-request-blob", sessionId: "S1", message: { role: "user", content: [{ type: "text", text: "hook context" }] } })).toBeNull();
    expect(recordToTurnText({ type: "attachment", sessionId: "S1", attachment: { content: "x" } })).toBeNull();
    expect(recordToTurnText({ type: "ai-title", sessionId: "S1", aiTitle: "a title" })).toBeNull();
    expect(recordToTurnText(null)).toBeNull();
    expect(recordToTurnText("not a record")).toBeNull();
  });

  it("cuts the text to JSONL_RECORD_MAX_CHARS", () => {
    const r = recordToTurnText(user("S1", NOW, "z".repeat(JSONL_RECORD_MAX_CHARS * 3)));
    expect(r?.text.length).toBe(JSONL_RECORD_MAX_CHARS);
  });
});

describe("searchJsonl", () => {
  it("takes the session id from the first record's sessionId, not the filename", async () => {
    await session("-work-alpha-repo/other.jsonl", "S1", 2, ["what about the quokka migration", "the quokka plan is ready"]);
    const { hits, status } = await searchJsonl("quokka", ALL, 10, deps());
    expect(status.status).toBe("searched");
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({ session_id: "S1", project: CWD, source: "jsonl", date: iso(NOW - 2 * DAY) });
    expect(hits[0].subagent).toBeUndefined();
  });

  it("files a subagent transcript under its parent session with subagent: true", async () => {
    // The main file's name is not the session id; the subagent folder is named by it.
    await session("-work-alpha-repo/main-file.jsonl", "S1", 1, ["send a subagent to the wombat cache"]);
    await writeJsonl("-work-alpha-repo/S1/subagents/agent-x.jsonl", [
      user("S1", NOW - DAY + 2000, "subagent looked at the wombat cache"),
      assistant("S1", NOW - DAY + 3000, [{ type: "text", text: "wombat cache is cold" }]),
    ]);
    const { hits } = await searchJsonl("wombat", ALL, 10, deps());
    const sub = hits.filter((h) => h.subagent === true);
    expect(sub).toHaveLength(1);
    expect(sub[0]).toMatchObject({ session_id: "S1", subagent: true, source: "jsonl", turn: null });
  });

  it("finds a term that occurs only in a subagent file, when the main file fails the pre-filter", async () => {
    await session("-work-alpha-repo/S2.jsonl", "S2", 1, ["nothing relevant in the main file"]);
    await writeJsonl("-work-alpha-repo/S2/subagents/agent-a.jsonl", [user("S2", NOW - DAY + 2000, "only the subagent saw the wombat")]);
    const { hits, status } = await searchJsonl("wombat", ALL, 10, deps());
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({ session_id: "S2", subagent: true, source: "jsonl", turn: null });
    expect(status).toEqual({ status: "searched", scanned: 2 });
  });

  it("still searches a file over READ_FILE_MAX_BYTES (threshold overridden to 1 KB)", async () => {
    vi.resetModules();
    vi.doMock("../src/past-sessions/types.js", async (importOriginal) => ({
      ...(await importOriginal<typeof import("../src/past-sessions/types.js")>()),
      READ_FILE_MAX_BYTES: 1024,
    }));
    try {
      const small = await import("../src/past-sessions/jsonl.js");
      const filler = Array.from({ length: 40 }, (_, i) => `filler line ${i} with nothing to find`);
      const path = await session("p/big.jsonl", "BIG", 1, [...filler, "the bandicoot report"]);
      const { size } = await stat(path);
      expect(size).toBeGreaterThan(1024);
      // The override is live: sessions_read refuses the same file as too large.
      expect(await small.readJsonlTurns("BIG", deps())).toEqual({ turns: null, reason: "file too large" });
      const { hits, status } = await small.searchJsonl("bandicoot", ALL, 10, deps());
      expect(hits.map((h) => h.session_id)).toEqual(["BIG"]);
      expect(status).toEqual({ status: "searched", scanned: 1 });
    } finally {
      vi.doUnmock("../src/past-sessions/types.js");
      vi.resetModules();
    }
  });

  it("skips a file whose first record is older than 14 days, even with a fresh mtime", async () => {
    const p = await session("-work-alpha-repo/old.jsonl", "OLD", 30, ["the platypus incident"]);
    await utimes(p, new Date(NOW), new Date(NOW));
    expect((await searchJsonl("platypus", ALL, 10, deps())).hits).toEqual([]);
    // An explicit since reaches it.
    const wide = await searchJsonl("platypus", { ...ALL, since: new Date(NOW - 60 * DAY) }, 10, deps());
    expect(wide.hits.map((h) => h.session_id)).toEqual(["OLD"]);
  });

  it("honours until against the file's first timestamp", async () => {
    await session("p/a.jsonl", "A", 1, ["narwhal"]);
    await session("p/b.jsonl", "B", 5, ["narwhal"]);
    const { hits } = await searchJsonl("narwhal", { ...ALL, until: new Date(NOW - 3 * DAY) }, 10, deps());
    expect(hits.map((h) => h.session_id)).toEqual(["B"]);
  });

  it("never returns records at or after processStart", async () => {
    const start = NOW - 60_000;
    // A resumed file: an older turn, then the live session asking its own question.
    await writeJsonl("p/live.jsonl", [
      meta("LIVE"),
      user("LIVE", start - 3_600_000, "earlier we discussed the axolotl budget"),
      user("LIVE", start, "find the session about the capybara rollout"),
      assistant("LIVE", null, [{ type: "text", text: "searching for capybara rollout now" }]),
      assistant("LIVE", start + 5000, [{ type: "text", text: "capybara rollout again" }]),
    ]);
    // A brand-new live file: everything is at or after processStart.
    await session("p/new.jsonl", "NEW", 0, ["capybara rollout"]);
    const d = deps({ processStart: start });
    expect((await searchJsonl("capybara rollout", ALL, 10, d)).hits).toEqual([]);
    const earlier = await searchJsonl("axolotl", ALL, 10, d);
    expect(earlier.hits.map((h) => h.session_id)).toEqual(["LIVE"]);
  });

  it("cuts a 5 MB single-line record to JSONL_RECORD_MAX_CHARS before matching, in under 1 s", async () => {
    const big = 5 * 1024 * 1024;
    // The term sits just past the cut: it must not match.
    await writeJsonl("p/beyond.jsonl", [user("BEYOND", NOW - DAY, "q".repeat(JSONL_RECORD_MAX_CHARS) + " gharial " + "q".repeat(big))]);
    // The term sits inside the cut: it matches, and the snippet stays bounded.
    await writeJsonl("p/within.jsonl", [user("WITHIN", NOW - DAY, "gharial " + "q ".repeat(big / 2))]);
    const t0 = performance.now();
    const { hits, status } = await searchJsonl("gharial", ALL, 10, deps());
    const elapsed = performance.now() - t0;
    expect(status.status).toBe("searched");
    expect(hits.map((h) => h.session_id)).toEqual(["WITHIN"]);
    expect(hits[0].snippet.length).toBeLessThanOrEqual(SNIPPET_CHARS);
    expect(elapsed).toBeLessThan(1000);
  });

  it("skips a malformed (truncated) last line and keeps earlier hits", async () => {
    await writeJsonl("p/partial.jsonl", [
      meta("PART"),
      user("PART", NOW - DAY, "the tapir report is done"),
      '{"type":"assistant","sessionId":"PART","message":{"content":[{"type":"text","text":"tapir trunc',
    ]);
    const { hits, status } = await searchJsonl("tapir", ALL, 10, deps());
    expect(status.status).toBe("searched");
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({ session_id: "PART", turn: 0 });
  });

  it("reports truncated with scanned when the time budget is 0", async () => {
    await session("p/a.jsonl", "A", 1, ["ocelot"]);
    const { status } = await searchJsonl("ocelot", ALL, 10, deps({ budgetMs: 0 }));
    expect(status.status).toBe("truncated");
    expect(typeof status.scanned).toBe("number");
  });

  it("reports truncated with scanned when there are more files than JSONL_MAX_FILES", async () => {
    for (let i = 0; i <= JSONL_MAX_FILES; i += 1) {
      await writeJsonl(`p/f${i}.jsonl`, [user(`F${i}`, NOW - DAY + i, "ocelot")]);
    }
    const { status, hits } = await searchJsonl("ocelot", ALL, 25, deps());
    expect(status.status).toBe("truncated");
    expect(status.scanned).toBe(JSONL_MAX_FILES);
    expect(hits.length).toBe(25);
  });

  it("matches every query term (AND), case-insensitively", async () => {
    await session("p/both.jsonl", "BOTH", 1, ["ALPHA rollout", "the Beta gate"]);
    await session("p/one.jsonl", "ONE", 1, ["alpha only here"]);
    const { hits } = await searchJsonl("alpha beta", ALL, 10, deps());
    expect(hits.map((h) => h.session_id)).toEqual(["BOTH"]);
  });

  it("points at the turn naming the most distinct terms and masks the snippet", async () => {
    await session("p/m.jsonl", "M", 1, [
      "alpha mentioned alone",
      "alpha and beta together, mail alice@example.com",
      "beta alone",
    ]);
    const { hits } = await searchJsonl("alpha beta", ALL, 10, deps());
    expect(hits).toHaveLength(1);
    expect(hits[0].turn).toBe(1);
    expect(hits[0].snippet).toContain("[EMAIL]");
    expect(hits[0].snippet).not.toContain("alice@example.com");
    const read = await readJsonlTurns("M", deps());
    expect(read.turns?.[1].text).toContain("alpha and beta together");
    expect(read.turns?.[1].text).not.toContain("alice@example.com");
  });

  it("ranks by term occurrences, then by recency", async () => {
    await session("p/few.jsonl", "FEW", 1, ["dingo"]);
    await session("p/many.jsonl", "MANY", 3, ["dingo dingo dingo"]);
    await session("p/older.jsonl", "OLDER", 2, ["dingo"]);
    const { hits } = await searchJsonl("dingo", ALL, 10, deps());
    expect(hits.map((h) => h.session_id)).toEqual(["MANY", "FEW", "OLDER"]);
  });

  it("never matches api-request-blob hook context", async () => {
    await writeJsonl("p/blob.jsonl", [
      meta("BLOB"),
      user("BLOB", NOW - DAY, "an ordinary turn"),
      { type: "api-request-blob", sessionId: "BLOB", timestamp: iso(NOW - DAY + 10), message: { role: "user", content: [{ type: "text", text: "injected meerkat context" }] } },
    ]);
    expect((await searchJsonl("meerkat", ALL, 10, deps())).hits).toEqual([]);
  });

  it("filters by project as a prefix of cwd", async () => {
    await session("a/1.jsonl", "IN", 1, ["lemur"], "/work/alpha-repo/sub");
    await session("b/2.jsonl", "OUT", 1, ["lemur"], "/work/beta-repo");
    const { hits } = await searchJsonl("lemur", { project: "/work/alpha-repo" }, 10, deps());
    expect(hits.map((h) => h.session_id)).toEqual(["IN"]);
  });

  it("skips and counts a file with no readable sessionId", async () => {
    await writeJsonl("p/anon.jsonl", [{ type: "user", timestamp: iso(NOW - DAY), message: { content: "koala" } }]);
    await session("p/ok.jsonl", "OK", 1, ["koala"]);
    const { hits, status } = await searchJsonl("koala", ALL, 10, deps());
    expect(hits.map((h) => h.session_id)).toEqual(["OK"]);
    expect(status.reason).toContain("1 file");
  });

  it("requires a scope", async () => {
    const { status } = await searchJsonl("x", {}, 10, deps());
    expect(status.status).toBe("unavailable");
  });

  for (const q of ["", "the", "a & | !", "'"]) {
    it(`returns zero hits, searched, for the query ${JSON.stringify(q)}`, async () => {
      await session("p/a.jsonl", "A", 1, ["the a & | ! ' text"]);
      const { hits, status } = await searchJsonl(q, ALL, 10, deps());
      expect(hits).toEqual([]);
      expect(status.status).toBe("searched");
    });
  }
});

describe("readJsonlTurns", () => {
  it("returns masked turns of the main session file, numbered like search", async () => {
    await writeJsonl("p/whatever.jsonl", [
      meta("R1"),
      user("R1", NOW - DAY, "first, from bob@example.org"),
      { type: "attachment", sessionId: "R1", timestamp: iso(NOW - DAY + 1) },
      assistant("R1", NOW - DAY + 2, [{ type: "thinking", thinking: "hidden" }, { type: "text", text: "second" }]),
      "not json at all",
      user("R1", NOW - DAY + 3, "third"),
    ]);
    await writeJsonl("p/R1/subagents/agent-q.jsonl", [user("R1", NOW - DAY + 5, "subagent turn")]);
    const { turns } = await readJsonlTurns("R1", deps());
    expect(turns).toEqual([
      { index: 0, role: "user", text: "first, from [EMAIL]", timestamp: iso(NOW - DAY) },
      { index: 1, role: "assistant", text: "second", timestamp: iso(NOW - DAY + 2) },
      { index: 2, role: "user", text: "third", timestamp: iso(NOW - DAY + 3) },
    ]);
  });

  it("returns null with a reason when no file holds the session", async () => {
    await session("p/a.jsonl", "A", 1, ["x"]);
    const r = await readJsonlTurns("GONE", deps());
    expect(r.turns).toBeNull();
    expect(r.reason).toBeTruthy();
  });

  it("skips a session file larger than READ_FILE_MAX_BYTES with reason 'file too large'", async () => {
    expect(READ_FILE_MAX_BYTES).toBe(50 * 1024 * 1024);
    const path = await writeJsonl("p/big.jsonl", [user("BIG", NOW - DAY, "a turn that is never read")]);
    // Sparse extension: the size on stat exceeds the cap without writing 50 MB to disk.
    await truncate(path, READ_FILE_MAX_BYTES + 1);
    const started = Date.now();
    const r = await readJsonlTurns("BIG", deps());
    expect(r).toEqual({ turns: null, reason: "file too large" });
    expect(Date.now() - started).toBeLessThan(1000);
  });
});

describe("listJsonlSessions", () => {
  it("lists main session files newest first with turn counts, in window and scope", async () => {
    await session("p/a.jsonl", "A", 1, ["one", "two", "three"]);
    await session("p/b.jsonl", "B", 3, ["one"]);
    await session("p/old.jsonl", "OLD", 30, ["one"]);
    await writeJsonl("p/A/subagents/agent-z.jsonl", [user("A", NOW - DAY + 9, "sub")]);
    const { rows, status } = await listJsonlSessions(ALL, 10, deps());
    expect(status.status).toBe("searched");
    expect(rows).toEqual([
      { session_id: "A", project: CWD, date: iso(NOW - DAY), turns: 3 },
      { session_id: "B", project: CWD, date: iso(NOW - 3 * DAY), turns: 1 },
    ]);
    expect((await listJsonlSessions(ALL, 1, deps())).rows.map((r) => r.session_id)).toEqual(["A"]);
  });
});

describe("prefilter", () => {
  const re = (t: string) => new RegExp(t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "iu");
  const overlap = (terms: string[]) => 2 * Math.max(...terms.map((t) => t.length)) + 1;

  it("passes only when every term occurs, case-insensitively, as a plain substring", async () => {
    const path = join(dir, "f.jsonl");
    await writeFile(path, '{"text":"The QUOKKA migration","more":"preWOMBATpost"}\n');
    expect(await prefilter(path, [re("quokka"), re("wombat")], overlap(["quokka", "wombat"]))).toBe("pass");
    expect(await prefilter(path, [re("quokka"), re("platypus")], overlap(["quokka", "platypus"]))).toBe("fail");
  });

  it("finds a term that straddles a chunk edge, including a split multi-byte character", async () => {
    const term = "caf\u00e9quokka";
    // The term starts 4 bytes before the edge, so the edge splits the 2-byte \u00c9.
    const lead = "x".repeat(PREFILTER_CHUNK_BYTES - 4);
    const path = join(dir, "edge.jsonl");
    await writeFile(path, lead + "CAF\u00c9QUOKKA" + "y".repeat(100));
    expect(Buffer.byteLength(lead + "CAF")).toBe(PREFILTER_CHUNK_BYTES - 1);
    expect(await prefilter(path, [re(term)], overlap([term]))).toBe("pass");
    expect(await prefilter(path, [re("absentterm")], overlap(["absentterm"]))).toBe("fail");
  });

  it("reports a missing file as unreadable", async () => {
    expect(await prefilter(join(dir, "missing.jsonl"), [re("quokka")], 13)).toBe("unreadable");
  });
});
