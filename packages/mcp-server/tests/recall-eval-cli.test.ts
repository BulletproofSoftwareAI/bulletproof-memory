// tests/recall-eval-cli.test.ts — recall test set CLI.
//
// Drives tests/recall-eval/run.ts through its pure exports only: argument
// parsing, the judge selection, per-question evaluation over fake handlers,
// and the terminal rendering. No Qdrant, Postgres or Ollama is contacted, and
// src/index.ts is never imported (the live commands run only in a live run).
// Every fixture is SYNTHETIC (EXAMPLE ids, example.com). Never paste real
// memory or transcript text into this file.

import { readFileSync } from "node:fs";
import { describe, it, expect } from "vitest";
import {
  parseArgs,
  judgeFromEnv,
  judgeNote,
  backupStep,
  recallExclude,
  evaluateQuestion,
  renderRun,
  runGate,
  type CliOptions,
  type GateDeps,
} from "./recall-eval/run.js";
import type { Item, Mode, Question, QuestionResult } from "./recall-eval/lib/types.js";
import type { Fingerprint, RunFile } from "./recall-eval/lib/score.js";

// ── helpers ─────────────────────────────────────────────────────────────────

function opts(argv: string[], env: NodeJS.ProcessEnv = {}): CliOptions {
  const o = parseArgs(argv, env);
  if ("error" in o) throw new Error(`unexpected parse error: ${o.error}`);
  return o;
}

function parseError(argv: string[], env: NodeJS.ProcessEnv = {}): string {
  const o = parseArgs(argv, env);
  if (!("error" in o)) throw new Error(`expected a parse error for ${argv.join(" ")}`);
  return o.error;
}

function question(over: Partial<Question> = {}): Question {
  return {
    id: "RE-EXAMPLE",
    group: "decision",
    query: "which port does the EXAMPLE service use",
    scope: { project: "example-project" },
    answer: { summary: "The EXAMPLE service uses port 9443.", phrases: [["9443"]] },
    origin: "synthetic",
    verified_on: "2026-12-07",
    approved: true,
    ...over,
  };
}

function tool(body: unknown): { content: Array<{ type: "text"; text: string }> } {
  return { content: [{ type: "text", text: JSON.stringify(body) }] };
}

const mem = (id: string, content: string, extra: Record<string, unknown> = {}) =>
  ({ id, tier: "warm", combined_score: 0.5, payload: { content, created_at: "2026-01-01T00:00:00Z", ...extra } });

function recallReturning(memories: unknown[], degraded?: unknown[]) {
  const calls: Array<Record<string, unknown>> = [];
  const fn = async (args: Record<string, unknown>) => {
    calls.push(args);
    const body: Record<string, unknown> = { success: true, memories };
    if (degraded) body.degraded = degraded;
    return tool(body);
  };
  return { fn, calls };
}

function sessionsReturning(hits: unknown[]) {
  const searches: Array<Record<string, unknown>> = [];
  const reads: Array<Record<string, unknown>> = [];
  return {
    searches,
    reads,
    search: async (args: Record<string, unknown>) => {
      searches.push(args);
      return tool({ hits, sources: { summaries: { status: "searched" }, jsonl: { status: "truncated", scanned: 3 } } });
    },
    read: async (args: Record<string, unknown>) => {
      reads.push(args);
      return tool({ found: true, turns: [{ index: args.around_turn, role: "user", text: "read window EXAMPLE" }] });
    },
  };
}

const noSleep = async () => {};

// ── parseArgs ───────────────────────────────────────────────────────────────

describe("parseArgs", () => {
  it("parseArgs defaults: label adhoc, mode both, probeLimit 20, questions path", () => {
    const o = opts(["run"]);
    expect(o.cmd).toBe("run");
    expect(o.label).toBe("adhoc");
    expect(o.mode).toBe("both");
    expect(o.probeLimit).toBe(20);
    expect(o.questions).toBe("tests/recall-eval/questions.json");
    expect(o.only).toBeUndefined();
  });

  it("RECALL_EVAL_QUESTIONS overrides the questions path", () => {
    expect(opts(["run"], { RECALL_EVAL_QUESTIONS: "/tmp/example-questions.json" }).questions).toBe("/tmp/example-questions.json");
  });

  it("reads --label, --mode and --only for run", () => {
    const o = opts(["run", "--label", "trend", "--mode", "recall+sessions", "--only", "RE-007"]);
    expect(o).toMatchObject({ cmd: "run", label: "trend", mode: "recall+sessions", only: "RE-007" });
    expect(opts(["run", "--mode", "recall"]).mode).toBe("recall");
  });

  it("unknown --mode is an error", () => {
    expect(parseError(["run", "--mode", "sessions"])).toMatch(/--mode/);
  });

  it("a label that is not a plain file-name word is an error", () => {
    expect(parseError(["run", "--label", "../escape"])).toMatch(/--label/);
    expect(parseError(["run", "--label", ""])).toMatch(/--label/);
  });

  it("a missing command, an unknown command, an unknown flag and a flag without its value are errors", () => {
    expect(parseError([])).toMatch(/command/);
    expect(parseError(["serve"])).toMatch(/command/);
    expect(parseError(["run", "--verbose"])).toMatch(/--verbose/);
    expect(parseError(["run", "--label"])).toMatch(/--label/);
  });

  it("probe requires a query", () => {
    expect(parseError(["probe"])).toMatch(/query/);
    expect(parseError(["probe", "   "])).toMatch(/query/);
  });

  it("probe takes the query, --limit and an optional scope", () => {
    const o = opts(["probe", "EXAMPLE status page", "--limit", "7"]);
    expect(o).toMatchObject({ cmd: "probe", probeQuery: "EXAMPLE status page", probeLimit: 7 });
    expect(o.probeScope).toBeUndefined();
    expect(opts(["probe", "q", "--project", "example-project"]).probeScope).toEqual({ project: "example-project" });
    expect(opts(["probe", "q", "--all-projects"]).probeScope).toEqual({ include_all_projects: true });
    expect(parseError(["probe", "q", "--project", "p", "--all-projects"])).toMatch(/--project/);
    expect(parseError(["probe", "q", "--limit", "0"])).toMatch(/--limit/);
    expect(parseError(["probe", "q", "--limit", "2.5"])).toMatch(/--limit/);
    expect(parseError(["probe", "q", "--limit", "51"])).toMatch(/--limit/);
    expect(parseError(["probe", "a", "b"])).toMatch(/one query/);
  });

  it("gate takes optional --off and --on commands", () => {
    const o = opts(["gate", "--off", "echo off", "--on", "echo on", "--label", "stage-x"]);
    expect(o).toMatchObject({ cmd: "gate", off: "echo off", on: "echo on", label: "stage-x", mode: "both", offEnv: {}, onEnv: {} });
    expect(opts(["gate", "--on", "echo on"])).toMatchObject({ on: "echo on", offEnv: {}, onEnv: {} });
    expect(opts(["gate", "--on", "echo on"]).off).toBeUndefined();
    expect(parseError(["gate", "--on", "  "])).toMatch(/--on/);
  });

  it("gate takes repeatable --off-env and --on-env K=V assignments", () => {
    const o = opts(["gate", "--on-env", "EXAMPLE_STAGE=on", "--on-env", "EXAMPLE_LEVEL=2", "--off-env", "EXAMPLE_STAGE=", "--label", "stage-x"]);
    expect(o.onEnv).toEqual({ EXAMPLE_STAGE: "on", EXAMPLE_LEVEL: "2" });
    expect(o.offEnv).toEqual({ EXAMPLE_STAGE: "" });
    // The value may itself hold '='.
    expect(opts(["gate", "--on-env", "EXAMPLE_ARGS=a=b"]).onEnv).toEqual({ EXAMPLE_ARGS: "a=b" });
    expect(parseError(["gate", "--on-env", "NOEQUALS"])).toMatch(/--on-env/);
    expect(parseError(["gate", "--on-env", "=x"])).toMatch(/--on-env/);
    expect(parseError(["gate", "--off-env", "1BAD=x"])).toMatch(/--off-env/);
    expect(parseError(["gate", "--on-env", "EXAMPLE_STAGE=a", "--on-env", "EXAMPLE_STAGE=b"])).toMatch(/EXAMPLE_STAGE/);
    expect(parseError(["gate", "--on-env"])).toMatch(/--on-env/);
    expect(parseError(["run", "--on-env", "EXAMPLE_STAGE=on"])).toMatch(/--on-env/);
  });

  it("gate needs at least one switch: an env assignment or a command", () => {
    expect(parseError(["gate"])).toMatch(/switch/);
    expect(parseError(["gate", "--label", "x"])).toMatch(/switch/);
    expect(opts(["gate", "--off-env", "EXAMPLE_STAGE=off"]).cmd).toBe("gate");
  });

  it("a gate label leaves room for the arm suffix", () => {
    expect(opts(["gate", "--on", "x", "--label", "a".repeat(59)]).label).toHaveLength(59);
    expect(parseError(["gate", "--on", "x", "--label", "a".repeat(60)])).toMatch(/--label/);
  });

  it("gate always runs the full set in both modes", () => {
    expect(parseError(["gate", "--off", "a", "--on", "b", "--mode", "recall"])).toMatch(/--mode/);
    expect(parseError(["gate", "--off", "a", "--on", "b", "--only", "RE-001"])).toMatch(/--only/);
  });

  it("run accepts the hidden --emit path; no other command does", () => {
    expect(opts(["run", "--label", "x-off1", "--emit", "/tmp/example-arm.json"]).emit).toBe("/tmp/example-arm.json");
    expect(opts(["run"]).emit).toBeUndefined();
    expect(parseError(["gate", "--on", "x", "--emit", "/tmp/e.json"])).toMatch(/--emit/);
    expect(parseError(["run", "--emit", " "])).toMatch(/--emit/);
  });

  it("compare requires two files", () => {
    expect(parseError(["compare"])).toMatch(/two/);
    expect(parseError(["compare", "a.json"])).toMatch(/two/);
    expect(parseError(["compare", "a.json", "b.json", "c.json"])).toMatch(/two/);
    expect(opts(["compare", "a.json", "b.json"]).files).toEqual(["a.json", "b.json"]);
  });

  it("flags that belong to another command are errors", () => {
    expect(parseError(["run", "--off-env", "EXAMPLE_STAGE=off"])).toMatch(/--off-env/);
    expect(parseError(["run", "--off", "x"])).toMatch(/--off/);
    expect(parseError(["compare", "a.json", "b.json", "--label", "x"])).toMatch(/--label/);
    expect(parseError(["run", "stray"])).toMatch(/stray/);
  });
});

// ── judgeFromEnv ────────────────────────────────────────────────────────────

describe("judgeFromEnv", () => {
  function capturingFetch() {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), body: JSON.parse(String(init?.body)) });
      return new Response(JSON.stringify({
        response: JSON.stringify({ verdict: "fail", answering_item: null, reason: "EXAMPLE" }),
        prompt_eval_count: 100,
      }), { status: 200 });
    }) as typeof fetch;
    return { f, calls };
  }

  it("judgeFromEnv uses the env model over the default", async () => {
    const { f, calls } = capturingFetch();
    const judge = judgeFromEnv({ RECALL_EVAL_JUDGE_MODEL: "example-model:1b" }, "example-default:2b", f, "http://ollama.example.com:11434");
    expect(judge).not.toBeNull();
    await judge!(question(), [{ n: 1, kind: "recall", rank: 1, text: "EXAMPLE" }]);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("http://ollama.example.com:11434/api/generate");
    expect(calls[0].body.model).toBe("example-model:1b");
  });

  it("judgeFromEnv falls back to the default model when the env is unset", async () => {
    const { f, calls } = capturingFetch();
    const judge = judgeFromEnv({}, "example-default:2b", f, "http://ollama.example.com:11434");
    await judge!(question(), [{ n: 1, kind: "recall", rank: 1, text: "EXAMPLE" }]);
    expect(calls[0].body.model).toBe("example-default:2b");
  });

  it("judgeFromEnv returns null when both are unset, and when the env names an empty model", () => {
    const f = (async () => new Response("{}")) as typeof fetch;
    expect(judgeFromEnv({}, undefined, f, "http://ollama.example.com:11434")).toBeNull();
    expect(judgeFromEnv({ RECALL_EVAL_JUDGE_MODEL: "" }, "example-default:2b", f, "http://ollama.example.com:11434")).toBeNull();
  });

  it("run uses no default judge model upstream", async () => {
    // Every judge run.ts builds comes from judgeFromEnv(process.env, undefined, …).
    const src = readFileSync(new URL("./recall-eval/run.ts", import.meta.url), "utf8");
    const calls = src.match(/judgeFromEnv\(process\.env, [^,]+,/g) ?? [];
    expect(calls.length).toBeGreaterThan(0);
    for (const c of calls) expect(c).toBe("judgeFromEnv(process.env, undefined,");
    expect(src).not.toMatch(/DEFAULT_JUDGE_MODEL/);
    // With the env unset, that call gives no judge, contacts nothing, and the notes say so.
    let fetched = 0;
    const f = (async () => { fetched++; return new Response("{}"); }) as typeof fetch;
    const judge = judgeFromEnv({}, undefined, f, "http://ollama.example.com:11434");
    expect(judge).toBeNull();
    expect(fetched).toBe(0);
    expect(judgeNote(judge, {})).toBe("phrase-only grading (RECALL_EVAL_JUDGE_MODEL unset)");
    expect(judgeNote(null, { RECALL_EVAL_JUDGE_MODEL: "" })).toBe("phrase-only grading (RECALL_EVAL_JUDGE_MODEL empty)");
  });
});

// ── questions backup ────────────────────────────────────────────────────────

describe("backupStep", () => {
  it("takes no backup when RECALL_EVAL_BACKUP_DIR is unset or empty, and notes it", () => {
    // The questions path does not exist: a backup attempt would warn, so no warning proves none ran.
    for (const dir of [undefined, ""]) {
      expect(backupStep("EXAMPLE-missing-questions.json", dir, new Date("2026-12-07T10:00:00Z")))
        .toEqual({ note: "questions backup: none (RECALL_EVAL_BACKUP_DIR unset)", warning: null });
    }
  });
});

// ── exclusion predicate ─────────────────────────────────────────────────────

describe("recallExclude", () => {
  it("matches recall items tagged recall-eval or with an excluded memory id, nothing else", () => {
    const ex = { memoryIds: new Set(["EXAMPLE-LISTED"]), sessionIds: new Set(["EXAMPLE-SESSION"]) };
    const pred = recallExclude(ex);
    const it = (over: Partial<Item>): Item => ({ n: 1, kind: "recall", rank: 1, text: "", ...over });
    expect(pred(it({ memory_id: "EXAMPLE-LISTED" }))).toBe(true);
    expect(pred(it({ memory_id: "EXAMPLE-OTHER", tags: ["recall-eval"] }))).toBe(true);
    expect(pred(it({ memory_id: "EXAMPLE-OTHER", tags: ["other"] }))).toBe(false);
    expect(pred(it({}))).toBe(false);
  });
});

// ── evaluateQuestion ────────────────────────────────────────────────────────

describe("evaluateQuestion", () => {
  const ex = { memoryIds: new Set(["EXAMPLE-LISTED"]), sessionIds: new Set(["EXAMPLE-SESSION-X"]) };
  const ctx = (judge: Parameters<typeof evaluateQuestion>[3]["judge"] = null) =>
    ({ judge, ex, draftingStartedAt: "2026-06-01T00:00:00Z", retry: { sleep: noSleep } });

  it("drops excluded recall hits before grading and records the dropped counts", async () => {
    const r = recallReturning([
      mem("EXAMPLE-LISTED", "port 9443 (listed)"),
      mem("EXAMPLE-TAGGED", "port 9443 (tagged)", { tags: ["recall-eval"] }),
      mem("EXAMPLE-KEEP", "unrelated EXAMPLE text"),
    ]);
    const s = sessionsReturning([
      { session_id: "EXAMPLE-SESSION-X", snippet: "port 9443 from an excluded session", turn: 4, source: "jsonl" },
      { session_id: "EXAMPLE-SESSION-Y", snippet: "nothing here", turn: 2, source: "jsonl" },
    ]);
    const out = await evaluateQuestion(question(), ["recall", "recall+sessions"],
      { recall: r.fn, sessionsSearch: s.search, sessionsRead: s.read }, ctx());
    expect(out.map((x) => x.mode)).toEqual(["recall", "recall+sessions"]);
    const [rec, both] = out;
    expect(rec.outcome).toBe("fail");
    expect(rec.dropped).toEqual({ memory: 2, session: 0 });
    expect(both.outcome).toBe("fail");
    expect(both.dropped).toEqual({ memory: 2, session: 1 });
    // recall is asked once and reused by both modes, with the question's scope
    expect(r.calls).toHaveLength(1);
    expect(r.calls[0]).toMatchObject({ query: question().query, project: "example-project", limit: 5 });
    // only the surviving session is read
    expect(s.reads.map((x) => x.session_id)).toEqual(["EXAMPLE-SESSION-Y"]);
  });

  it("records failed_items on fails only, plus sources, retries and post-drafting ids", async () => {
    const r = recallReturning([
      mem("EXAMPLE-OLD", "port 8080 EXAMPLE", { created_at: "2026-01-01T00:00:00Z" }),
      mem("EXAMPLE-NEW", "something EXAMPLE", { created_at: "2026-07-01T00:00:00Z" }),
    ]);
    const s = sessionsReturning([{ session_id: "EXAMPLE-SESSION-Y", snippet: "the answer is 9443", turn: 3, source: "jsonl" }]);
    const [rec, both] = await evaluateQuestion(question(), ["recall", "recall+sessions"],
      { recall: r.fn, sessionsSearch: s.search, sessionsRead: s.read }, ctx());
    expect(rec.outcome).toBe("fail");
    expect(rec.failed_items?.map((i) => i.memory_id)).toEqual(["EXAMPLE-OLD", "EXAMPLE-NEW"]);
    expect(rec.post_drafting_memory_ids).toEqual(["EXAMPLE-NEW"]);
    expect(rec.degraded_retries).toBe(0);
    expect(rec.session_sources).toBeUndefined();
    expect(both.outcome).toBe("pass");
    expect(both.grader).toBe("phrase");
    expect(both.answering_item).toBe(3);
    expect(both.failed_items).toBeUndefined();
    expect(both.session_sources).toEqual({ summaries: "searched", jsonl: "truncated" });
    expect(both.post_drafting_memory_ids).toEqual(["EXAMPLE-NEW"]);
  });

  it("a question whose recall stayed degraded is ungraded with reason recall degraded, in every mode", async () => {
    const r = recallReturning([mem("EXAMPLE-A", "port 9443")], [{ component: "hot", status: "unavailable" }]);
    const s = sessionsReturning([]);
    const out = await evaluateQuestion(question(), ["recall", "recall+sessions"],
      { recall: r.fn, sessionsSearch: s.search, sessionsRead: s.read }, ctx());
    expect(r.calls).toHaveLength(3);   // first try plus 2 retries
    for (const x of out) {
      expect(x).toMatchObject({ outcome: "ungraded", grader: null, answering_item: null, reason: "recall degraded", degraded_retries: 2 });
      expect(x.failed_items).toBeUndefined();
    }
    expect(s.searches).toHaveLength(0);
  });

  it("an unconfigured degraded entry is not a retry and still grades", async () => {
    const r = recallReturning([mem("EXAMPLE-A", "port 9443")], [{ component: "cold", status: "unconfigured" }]);
    const s = sessionsReturning([]);
    const [rec] = await evaluateQuestion(question(), ["recall"],
      { recall: r.fn, sessionsSearch: s.search, sessionsRead: s.read }, ctx());
    expect(r.calls).toHaveLength(1);
    expect(rec.outcome).toBe("pass");
    expect(s.searches).toHaveLength(0);   // mode recall never searches sessions
  });

  it("rerank scorer_busy that persists makes the question ungraded with reason recall degraded", async () => {
    const r = recallReturning([mem("EXAMPLE-A", "port 9443")],
      [{ component: "rerank", kind: "ranking", status: "unconfigured", detail: "scorer_busy" }]);
    const s = sessionsReturning([]);
    const out = await evaluateQuestion(question(), ["recall", "recall+sessions"],
      { recall: r.fn, sessionsSearch: s.search, sessionsRead: s.read }, ctx());
    expect(r.calls).toHaveLength(3);
    for (const x of out) {
      expect(x).toMatchObject({ outcome: "ungraded", reason: "recall degraded", degraded_retries: 2 });
      expect(x.ranking_note).toBeUndefined();
    }
  });

  it("rerank partial_budget that persists still grades, with ranking_note holding the detail", async () => {
    const r = recallReturning([mem("EXAMPLE-A", "port 9443")],
      [{ component: "rerank", kind: "ranking", status: "unconfigured", detail: "partial_budget" }]);
    const s = sessionsReturning([]);
    const out = await evaluateQuestion(question(), ["recall", "recall+sessions"],
      { recall: r.fn, sessionsSearch: s.search, sessionsRead: s.read }, ctx());
    expect(r.calls).toHaveLength(1); // host capacity: graded without retrying
    for (const x of out) {
      expect(x).toMatchObject({ outcome: "pass", grader: "phrase", degraded_retries: 0, ranking_note: "partial_budget" });
    }
    // A clean recall carries no ranking_note.
    const clean = recallReturning([mem("EXAMPLE-A", "port 9443")]);
    const [c] = await evaluateQuestion(question(), ["recall"],
      { recall: clean.fn, sessionsSearch: s.search, sessionsRead: s.read }, ctx());
    expect("ranking_note" in c).toBe(false);
  });

  it("recall+sessions is ungraded with reason sessions degraded when a source is error or unavailable", async () => {
    const answering = recallReturning([mem("EXAMPLE-A", "port 9443")]);
    const searchWith = (sources: Record<string, unknown>) => async () =>
      tool({ hits: [{ session_id: "EXAMPLE-SESSION-Y", snippet: "x", turn: 1, source: "jsonl", date: "2026-12-01" }], sources });
    const reader = async (a: Record<string, unknown>) => tool({ found: true, turns: [{ index: a.around_turn, role: "user", text: "w" }] });
    const cases: Array<[string, Parameters<typeof evaluateQuestion>[2]["sessionsSearch"], Parameters<typeof evaluateQuestion>[2]["sessionsRead"]]> = [
      ["unavailable source", searchWith({ summary: { status: "searched" }, transcript: { status: "unavailable", reason: "timeout" } }), reader],
      ["unavailable without reason", searchWith({ jsonl: { status: "unavailable" } }), reader],
      ["malformed source (error)", searchWith({ summary: "garbled" }), reader],
      ["search errored", async () => { throw new Error("EXAMPLE"); }, reader],
      ["read errored", searchWith({ summary: { status: "searched" } }), async () => ({ content: [{ type: "text", text: "Error: EXAMPLE" }], isError: true })],
    ];
    for (const [name, search, read] of cases) {
      const [rec, both] = await evaluateQuestion(question(), ["recall", "recall+sessions"],
        { recall: answering.fn, sessionsSearch: search, sessionsRead: read }, ctx());
      expect(rec.outcome, name).toBe("pass");
      expect(both, name).toMatchObject({ outcome: "ungraded", grader: null, answering_item: null, reason: "sessions degraded" });
      expect(both.failed_items, name).toBeUndefined();
      expect(both.session_sources, name).toBeDefined();
    }
    // truncated and searched are fine: graded.
    const ok = searchWith({ summary: { status: "searched" }, jsonl: { status: "truncated", scanned: 9 } });
    const [, graded] = await evaluateQuestion(question(), ["recall", "recall+sessions"],
      { recall: answering.fn, sessionsSearch: ok, sessionsRead: reader }, ctx());
    expect(graded).toMatchObject({ outcome: "pass", grader: "phrase" });
  });

  it("records post_drafting_session_ids: sessions whose hit date is on or after the drafting date", async () => {
    const r = recallReturning([mem("EXAMPLE-A", "nothing EXAMPLE")]);
    const hits = [
      { session_id: "EXAMPLE-SESSION-OLD", snippet: "a", turn: 1, source: "jsonl", date: "2026-05-31" },
      { session_id: "EXAMPLE-SESSION-DAY", snippet: "b", turn: 2, source: "jsonl", date: "2026-06-01" },
      { session_id: "EXAMPLE-SESSION-NEW", snippet: "c", turn: null, source: "summary", date: "2026-06-02T08:00:00.000Z" },
    ];
    const s = { search: async () => tool({ hits, sources: { jsonl: { status: "searched" } } }),
      read: async (a: Record<string, unknown>) => tool({ found: true, turns: [{ index: a.around_turn, role: "user", text: "w" }] }) };
    const [rec, both] = await evaluateQuestion(question(), ["recall", "recall+sessions"],
      { recall: r.fn, sessionsSearch: s.search, sessionsRead: s.read }, ctx());
    expect(rec.post_drafting_session_ids).toEqual([]);
    expect(both.post_drafting_session_ids).toEqual(["EXAMPLE-SESSION-DAY", "EXAMPLE-SESSION-NEW"]);
    // Recall that stayed degraded never searches sessions: no session ids.
    const degraded = recallReturning([], [{ component: "hot", status: "unavailable" }]);
    const out = await evaluateQuestion(question(), ["recall+sessions"],
      { recall: degraded.fn, sessionsSearch: s.search, sessionsRead: s.read }, ctx());
    expect(out[0].post_drafting_session_ids).toEqual([]);
  });

  it("records judge_cut when the judge saw cut items, and a judge error is ungraded", async () => {
    const long = "x".repeat(3000);
    const r = recallReturning([mem("EXAMPLE-A", long)]);
    const s = sessionsReturning([]);
    const judge = async () => ({ error: "judge unreachable: EXAMPLE" });
    const [rec] = await evaluateQuestion(question(), ["recall"],
      { recall: r.fn, sessionsSearch: s.search, sessionsRead: s.read }, ctx(judge));
    expect(rec.outcome).toBe("ungraded");
    expect(rec.grader).toBeNull();
    expect(rec.judge_cut).toEqual([1]);
    expect(rec.failed_items).toBeUndefined();
  });
});

// ── renderRun ───────────────────────────────────────────────────────────────

describe("renderRun", () => {
  it("prints ids, groups, counts, outcomes and notes, never item text, failed_items or judge reasons", () => {
    const failed: QuestionResult = {
      id: "RE-101", group: "stale", mode: "recall", outcome: "fail", grader: "judge", answering_item: null,
      stale_hit: false, reason: "JUDGE-REASON-EXAMPLE-zz", dropped: { memory: 1, session: 0 },
      post_drafting_memory_ids: ["EXAMPLE-NEW"], post_drafting_session_ids: [], degraded_retries: 0,
      failed_items: [{ n: 1, kind: "recall", rank: 1, text: "ITEM-TEXT-EXAMPLE-zz", memory_id: "EXAMPLE-A" }],
    };
    const passed: QuestionResult = {
      id: "RE-102", group: "decision", mode: "recall+sessions", outcome: "pass", grader: "phrase", answering_item: 2,
      stale_hit: false, dropped: { memory: 0, session: 0 }, post_drafting_memory_ids: [],
      post_drafting_session_ids: ["EXAMPLE-SESSION-NEW"], degraded_retries: 0,
      session_sources: { jsonl: "unavailable: EXAMPLE-SOURCE-REASON-zz" },
    };
    const ungraded: QuestionResult = {
      id: "RE-103", group: "buried", mode: "recall", outcome: "ungraded", grader: null, answering_item: null,
      stale_hit: false, reason: "recall degraded", dropped: { memory: 0, session: 0 }, post_drafting_memory_ids: [],
      post_drafting_session_ids: [], degraded_retries: 2,
    };
    const run = {
      at: "2026-12-07T00:00:00Z", label: "example", git_commit: "0000000", mode: "both",
      question_ids: ["RE-101", "RE-102", "RE-103"],
      fingerprint: { collections: {}, cold_rows: null, cold_latest_created_at: null, errors: [] },
      scores: {}, results: [failed, passed, ungraded],
      recorder_counts: { updatePayload: 4 }, guard: { passed: { "qdrant:search": 3 }, blocked: {}, escapes: 0 },
      pg: { reads: 5, refused: 0 }, notes: ["rerank: on (gate EXAMPLE)"],
    } as RunFile;
    const text = renderRun(run, "/tmp/example-results.json").join("\n");
    expect(text).toContain("RE-101");
    expect(text).toContain("RE-103");
    expect(text).toContain("rerank: on (gate EXAMPLE)");
    expect(text).toContain("updatePayload");
    expect(text).toMatch(/escapes 0/);
    expect(text).toContain("post-drafting session hits: RE-102 recall+sessions (EXAMPLE-SESSION-NEW)");
    expect(text).not.toContain("ITEM-TEXT-EXAMPLE-zz");
    expect(text).not.toContain("JUDGE-REASON-EXAMPLE-zz");
    expect(text).not.toContain("EXAMPLE-SOURCE-REASON-zz");
  });
});

// ── gate orchestration (off, on, off in child processes) ────────────────────

describe("runGate", () => {
  const IDS = ["RE-D", "RE-S", "RE-O", "RE-B"];
  const GROUP_OF: Record<string, QuestionResult["group"]> = { "RE-D": "decision", "RE-S": "stale", "RE-O": "old_chat", "RE-B": "buried" };
  const FP: Fingerprint = { collections: { example_hot: 1 }, cold_rows: 2, cold_latest_created_at: null, errors: [] };

  /** A both-mode RunFile; `passes[mode]` lists the ids that pass, the rest fail. */
  function armRun(label: string, passes: Record<Mode, string[]>): RunFile {
    const results: QuestionResult[] = (["recall", "recall+sessions"] as Mode[]).flatMap((mode) => IDS.map((id) => ({
      id, group: GROUP_OF[id], mode, outcome: passes[mode].includes(id) ? "pass" as const : "fail" as const,
      grader: "phrase" as const, answering_item: null, stale_hit: false, dropped: { memory: 0, session: 0 },
      post_drafting_memory_ids: [], post_drafting_session_ids: [], degraded_retries: 0,
    })));
    return {
      at: "2026-12-07T00:00:00Z", label, git_commit: "0000000", mode: "both", question_ids: [...IDS],
      fingerprint: FP, scores: {}, results, recorder_counts: {}, guard: { passed: {}, blocked: {}, escapes: 0 },
      pg: { reads: 0, refused: 0 }, notes: [],
    };
  }

  const OFF = { recall: ["RE-D"], "recall+sessions": ["RE-D", "RE-O"] };
  const ON = { recall: ["RE-D", "RE-S"], "recall+sessions": ["RE-D", "RE-O"] };

  /** Fake deps: every call is logged in order; arm results come from `arms`. */
  function fakeDeps(
    arms: Partial<Record<string, { exitCode: number; run?: RunFile }>>,
    over: Partial<GateDeps> = {},
    fingerprints: Fingerprint[] = [FP, FP],
  ) {
    const log: string[] = [];
    const envs: Record<string, NodeJS.ProcessEnv> = {};
    const argvs: Record<string, string[]> = {};
    let fpCalls = 0;
    const deps: GateDeps = {
      env: { EXAMPLE_BASE: "base", EXAMPLE_STAGE: "inherited" },
      fingerprint: async () => { log.push("fingerprint"); return fingerprints[fpCalls++]; },
      runSwitch: (which, cmd) => { log.push(`switch ${which} ${cmd}`); return 0; },
      runArm: async (args, env) => {
        const label = args[args.indexOf("--label") + 1];
        const arm = label.slice(label.lastIndexOf("-") + 1);
        log.push(`arm ${arm}`);
        envs[arm] = env;
        argvs[arm] = args;
        return arms[arm] ?? { exitCode: 0, run: armRun(label, arm === "on" ? ON : OFF) };
      },
      ...over,
    };
    return { deps, log, envs, argvs };
  }

  const gateOpts = (argv: string[]) => opts(["gate", "--label", "stage-x", ...argv]);

  it("runs off1, on, off2 in that order, each switch command before its arm, fingerprints around all three", async () => {
    const f = fakeDeps({});
    const g = await runGate(gateOpts(["--off", "echo off", "--on", "echo on"]), f.deps);
    expect(f.log).toEqual([
      "fingerprint",
      "switch --off echo off", "arm off1",
      "switch --on echo on", "arm on",
      "switch --off echo off", "arm off2",
      "fingerprint",
    ]);
    expect(f.argvs.off1).toEqual(["run", "--label", "stage-x-off1"]);
    expect(f.argvs.on).toEqual(["run", "--label", "stage-x-on"]);
    expect(f.argvs.off2).toEqual(["run", "--label", "stage-x-off2"]);
    expect(g.verdict?.verdict).toBe("PASS");
    expect(g.exit).toBe(0);
    expect(Object.keys(g.runs)).toEqual(["off1", "on", "off2"]);
    expect(g.fingerprint_before).toEqual(FP);
    expect(g.fingerprint_after).toEqual(FP);
  });

  it("without switch commands, no switch runs", async () => {
    const f = fakeDeps({});
    await runGate(gateOpts(["--on-env", "EXAMPLE_STAGE=on"]), f.deps);
    expect(f.log).toEqual(["fingerprint", "arm off1", "arm on", "arm off2", "fingerprint"]);
  });

  it("merges the parent env with each arm's own assignments", async () => {
    const f = fakeDeps({});
    await runGate(gateOpts(["--off-env", "EXAMPLE_STAGE=off", "--on-env", "EXAMPLE_STAGE=on", "--on-env", "EXAMPLE_EXTRA=1"]), f.deps);
    expect(f.envs.off1).toEqual({ EXAMPLE_BASE: "base", EXAMPLE_STAGE: "off" });
    expect(f.envs.on).toEqual({ EXAMPLE_BASE: "base", EXAMPLE_STAGE: "on", EXAMPLE_EXTRA: "1" });
    expect(f.envs.off2).toEqual({ EXAMPLE_BASE: "base", EXAMPLE_STAGE: "off" });
    // The parent's env object is never mutated.
    expect(f.deps.env).toEqual({ EXAMPLE_BASE: "base", EXAMPLE_STAGE: "inherited" });
  });

  it("VOID with exit 2 when the two off runs disagree", async () => {
    const f = fakeDeps({ off2: { exitCode: 0, run: armRun("stage-x-off2", { ...OFF, recall: ["RE-D", "RE-B"] }) } });
    const g = await runGate(gateOpts(["--on-env", "EXAMPLE_STAGE=on"]), f.deps);
    expect(g.verdict).toEqual({ verdict: "VOID", reason: "unstable baseline: two identical off runs disagree", lines: [], exit: 2 });
    expect(g.exit).toBe(2);
    expect(Object.keys(g.runs)).toEqual(["off1", "on", "off2"]);
  });

  it("compares the parent's fingerprints, not the children's: VOID when memory changed across the gate", async () => {
    const changed = { ...FP, cold_rows: 3 };
    const f = fakeDeps({}, {}, [FP, changed]);
    const g = await runGate(gateOpts(["--on-env", "EXAMPLE_STAGE=on"]), f.deps);
    expect(g.verdict).toEqual({ verdict: "VOID", reason: "memory changed during the run", lines: [], exit: 2 });
    expect(g.exit).toBe(2);
  });

  it("a child exit of 3 (guard escape) stops the gate with exit 3", async () => {
    const f = fakeDeps({ on: { exitCode: 3, run: armRun("stage-x-on", ON) } });
    const g = await runGate(gateOpts(["--off", "echo off", "--on", "echo on"]), f.deps);
    expect(g.exit).toBe(3);
    expect(g.stopped).toMatch(/guard escape/);
    expect(f.log).toEqual(["fingerprint", "switch --off echo off", "arm off1", "switch --on echo on", "arm on"]);
    expect(Object.keys(g.runs)).toEqual(["off1", "on"]);
    expect(g.verdict).toBeUndefined();
  });

  it("a child that fails or emits no run stops the gate with exit 2", async () => {
    for (const bad of [{ exitCode: 2 }, { exitCode: 0 }, { exitCode: 1, run: armRun("stage-x-off1", OFF) }]) {
      const f = fakeDeps({ off1: bad });
      const g = await runGate(gateOpts(["--on-env", "EXAMPLE_STAGE=on"]), f.deps);
      expect(g.exit).toBe(2);
      expect(g.stopped).toMatch(/off1/);
      expect(f.log).toEqual(["fingerprint", "arm off1"]);
    }
  });

  it("a switch command that exits non-zero stops the gate with exit 2 before its arm runs", async () => {
    const f = fakeDeps({}, { runSwitch: (which, cmd) => { f.log.push(`switch ${which} ${cmd}`); return which === "--on" ? 7 : 0; } });
    const g = await runGate(gateOpts(["--off", "echo off", "--on", "false"]), f.deps);
    expect(g.exit).toBe(2);
    expect(g.stopped).toMatch(/--on/);
    expect(f.log).toEqual(["fingerprint", "switch --off echo off", "arm off1", "switch --on false"]);
  });
});
