// tests/recall-eval-judge.test.ts — recall test set (local judge).
//
// Drives tests/recall-eval/lib/judge.ts. Every fixture is SYNTHETIC
// (example.com, EXAMPLE placeholders). No live Ollama: every call goes
// through a fake fetch.

import { describe, it, expect } from "vitest";
import {
  answerFocus,
  buildJudgePrompt,
  judgeCutItems,
  parseJudgeReply,
  makeOllamaJudge,
  JUDGE_ITEM_CHARS,
  JUDGE_ITEMS_TOTAL_CHARS,
} from "./recall-eval/lib/judge.js";
import { gradeQuestion } from "./recall-eval/lib/grade.js";
import type { Item, Question } from "./recall-eval/lib/types.js";

const Q: Question = {
  id: "RE-X",
  group: "decision",
  query: "which relay host did we settle on for EXAMPLE",
  scope: { project: "example-project" },
  answer: { summary: "The EXAMPLE relay runs on relay.example.com.", phrases: [["relay.example.com"]] },
  origin: "memory EXAMPLE-0001",
  verified_on: "2026-12-07",
  approved: true,
};

const ITEMS: Item[] = [
  { n: 1, kind: "recall", rank: 1, text: "EXAMPLE recall one" },
  { n: 2, kind: "snippet", rank: 1, text: "EXAMPLE snippet one" },
  { n: 3, kind: "read", rank: 1, text: "EXAMPLE read window one" },
];

function isError(v: unknown): v is { error: string } {
  return typeof v === "object" && v !== null && "error" in v && typeof (v as { error: unknown }).error === "string";
}

describe("buildJudgePrompt budget (num_ctx 8192)", () => {
  it("caps each item at JUDGE_ITEM_CHARS and the items block at JUDGE_ITEMS_TOTAL_CHARS", () => {
    const long = "FILLER! ".repeat(1000); // 8000 chars, no answer term: the head cut applies
    const many: Item[] = Array.from({ length: 12 }, (_, i) => ({ n: i + 1, kind: "recall" as const, rank: i + 1, text: long }));
    const p = buildJudgePrompt(Q, many);
    expect(p).toContain(`[1] (recall 1) ${long.slice(0, JUDGE_ITEM_CHARS)} [truncated]`);
    expect(p).not.toContain(long.slice(0, JUDGE_ITEM_CHARS + 1));
    // 16000 / 2400 = 6 full items plus one partial; the rest are omitted, never silently dropped.
    expect(p).toContain(`[7] (recall 7) ${long.slice(0, 1600)} [truncated]`);
    expect(p).toContain("[8] (recall 8) [omitted: prompt budget]");
    expect(p).toContain("[12] (recall 12) [omitted: prompt budget]");
    expect(p.length).toBeLessThan(JUDGE_ITEMS_TOTAL_CHARS + 2000);
  });

  it("keeps the centred slice of a long read window, marked [cut] at both ends", () => {
    // A sessions_read window is centred on the hit turn, so its middle matters most.
    const filler = (len: number): string => "x".repeat(len);
    const text = "HEADMARK" + filler(5987) + "CENTREMARK" + filler(5987) + "TAILMARK";
    expect(text.length).toBe(12000);
    const p = buildJudgePrompt(Q, [{ n: 1, kind: "read", rank: 1, text }]);
    const start = (12000 - JUDGE_ITEM_CHARS) / 2;
    expect(p).toContain(`[1] (read 1) [cut] ${text.slice(start, start + JUDGE_ITEM_CHARS)} [cut]`);
    expect(p).toContain("CENTREMARK");
    expect(p).not.toContain("HEADMARK");
    expect(p).not.toContain("TAILMARK");
    expect(p).not.toContain("[truncated]");
  });

  it("judgeCutItems lists the items buildJudgePrompt cuts or omits", () => {
    const long = "FILLER! ".repeat(1000); // 8000 chars
    const items: Item[] = [
      { n: 1, kind: "recall", rank: 1, text: "EXAMPLE short" },
      { n: 2, kind: "read", rank: 1, text: "EXAMPLE ".repeat(1500) },
      { n: 3, kind: "snippet", rank: 1, text: "EXAMPLE short snippet" },
      ...Array.from({ length: 7 }, (_, i) => ({ n: i + 4, kind: "recall" as const, rank: i + 2, text: long })),
    ];
    // Budget: 13 + 2400 + 21 + 5 * 2400 = 14434; item 9 gets the last 1566 chars, item 10 is omitted.
    expect(judgeCutItems(items, Q)).toEqual([2, 4, 5, 6, 7, 8, 9, 10]);
    const p = buildJudgePrompt(Q, items);
    expect(p).toContain("[1] (recall 1) EXAMPLE short\n");
    expect(p).toContain("[3] (snippet 1) EXAMPLE short snippet\n");
    expect(p).toContain("[10] (recall 8) [omitted: prompt budget]");
    expect(judgeCutItems(ITEMS, Q)).toEqual([]);
  });
});

/** Synthetic text of exactly `len` chars in which no two slice offsets read the same. */
function patterned(len: number): string {
  let s = "";
  for (let i = 0; s.length < len; i++) s += `${i.toString(36)},`;
  return s.slice(0, len);
}

/** The prompt line of item `n`. */
function itemLine(items: Item[], n: number): string {
  const prefix = `[${n}] `;
  return buildJudgePrompt(Q, items).split("\n").find((l) => l.startsWith(prefix))!;
}

describe("judge cut centred on focus (read items)", () => {
  const CAP = JUDGE_ITEM_CHARS;
  const LEN = 12_000;
  const text = patterned(LEN);
  const read = (focus?: number, t = text): Item =>
    focus === undefined ? { n: 1, kind: "read", rank: 1, text: t } : { n: 1, kind: "read", rank: 1, text: t, focus };
  const line = (it: Item): string => itemLine([it], 1);

  it("a hit turn at the start of a long window stays in the prompt", () => {
    const t = `[user] HITMARK ${patterned(LEN - 15)}`;
    expect(line(read(0, t))).toBe(`[1] (read 1) ${t.slice(0, CAP)} [cut]`);
    expect(buildJudgePrompt(Q, [read(0, t)])).toContain("HITMARK");
  });

  it("a hit turn at the end of a long window stays in the prompt", () => {
    const t = `${patterned(LEN - 15)}[user] HITMARK `;
    expect(line(read(LEN - 15, t))).toBe(`[1] (read 1) [cut] ${t.slice(LEN - CAP)}`);
    expect(buildJudgePrompt(Q, [read(LEN - 15, t)])).toContain("HITMARK");
  });

  it("centres the cap on focus inside the window", () => {
    expect(line(read(3000))).toBe(`[1] (read 1) [cut] ${text.slice(1800, 4200)} [cut]`);
  });

  it("the leading [cut] appears exactly when text before the slice is lost", () => {
    expect(line(read(CAP / 2))).toBe(`[1] (read 1) ${text.slice(0, CAP)} [cut]`);
    expect(line(read(CAP / 2 + 1))).toBe(`[1] (read 1) [cut] ${text.slice(1, CAP + 1)} [cut]`);
  });

  it("the trailing [cut] appears exactly when text after the slice is lost", () => {
    expect(line(read(LEN - CAP / 2))).toBe(`[1] (read 1) [cut] ${text.slice(LEN - CAP)}`);
    expect(line(read(LEN - CAP / 2 - 1))).toBe(`[1] (read 1) [cut] ${text.slice(LEN - CAP - 1, LEN - 1)} [cut]`);
  });

  it("clamps focus to the text bounds", () => {
    expect(line(read(-50))).toBe(line(read(0)));
    expect(line(read(LEN + 50))).toBe(line(read(LEN)));
    expect(line(read(LEN))).toBe(`[1] (read 1) [cut] ${text.slice(LEN - CAP)}`);
  });

  it("without focus the start rounds down (floor) on an odd remainder", () => {
    const t = patterned(5001); // (5001 - 2400) / 2 = 1300.5
    expect(line(read(undefined, t))).toBe(`[1] (read 1) [cut] ${t.slice(1300, 1300 + CAP)} [cut]`);
  });

  it("an odd cap left by the budget rounds the start down, with and without focus", () => {
    // 1 + 6 * 2400 = 14401 chars spent, so the read item's cap is 1599.
    const before: Item[] = [
      { n: 1, kind: "recall", rank: 1, text: "x" },
      ...Array.from({ length: 6 }, (_, i) => ({ n: i + 2, kind: "recall" as const, rank: i + 2, text: patterned(CAP) })),
    ];
    const withFocus: Item = { n: 8, kind: "read", rank: 1, text, focus: 5000 };
    // 5000 - 799.5 = 4200.5
    expect(itemLine([...before, withFocus], 8)).toBe(`[8] (read 1) [cut] ${text.slice(4200, 4200 + 1599)} [cut]`);
    const noFocus: Item = { n: 8, kind: "read", rank: 1, text };
    // (12000 - 1599) / 2 = 5200.5
    expect(itemLine([...before, noFocus], 8)).toBe(`[8] (read 1) [cut] ${text.slice(5200, 5200 + 1599)} [cut]`);
  });

  it("focus does not change the head slice of non-read items", () => {
    const it2: Item = { n: 1, kind: "recall", rank: 1, text, focus: 6000 };
    expect(itemLine([it2], 1)).toBe(`[1] (recall 1) ${text.slice(0, CAP)} [truncated]`);
  });

  it("text exactly at the cap is not cut; one char over is", () => {
    const exact = patterned(CAP);
    expect(line(read(0, exact))).toBe(`[1] (read 1) ${exact}`);
    expect(line(read(undefined, exact))).toBe(`[1] (read 1) ${exact}`);
    expect(itemLine([{ n: 1, kind: "recall", rank: 1, text: exact }], 1)).toBe(`[1] (recall 1) ${exact}`);
    expect(judgeCutItems([read(0, exact)], Q)).toEqual([]);
    expect(judgeCutItems([{ n: 1, kind: "recall", rank: 1, text: exact }], Q)).toEqual([]);
    expect(judgeCutItems([read(0, patterned(CAP + 1))], Q)).toEqual([1]);
  });
});

describe("answerFocus and the answer-centred cut (non-read items)", () => {
  const CAP = JUDGE_ITEM_CHARS;
  const PQ: Question = {
    ...Q,
    answer: { summary: "The service listens on port 8443 behind nginx.", phrases: [["port 8443"], ["tls-EXAMPLE"]] },
  };

  it("returns the smallest index of any phrase or long non-stopword summary word, case-insensitively", () => {
    // Summary words of 5+ chars that are not stopwords: service, listens, behind, nginx.
    expect(answerFocus("aaa NGINX bbb Port 8443", PQ)).toBe(4);
    expect(answerFocus("aaa Port 8443 bbb nginx", PQ)).toBe(4);
    expect(answerFocus("0123456789 TLS-example", PQ)).toBe(11);
    expect(answerFocus("xx Listens", PQ)).toBe(3);
  });

  it("ignores summary words shorter than 5 chars and stopwords", () => {
    // "port" and "8443" alone are under 5 chars; "about", "which", "there" are stopwords.
    expect(answerFocus("the port is 8443", PQ)).toBeUndefined();
    const SQ: Question = { ...Q, answer: { summary: "about which there was", phrases: [["zz-EXAMPLE-zz"]] } };
    expect(answerFocus("about which there was", SQ)).toBeUndefined();
  });

  it("is undefined when no term is found", () => {
    expect(answerFocus("nothing relevant here", PQ)).toBeUndefined();
  });

  it("a 6000-char memory whose answer sits at char 5000 keeps the answer in the prompt", () => {
    const text = `${"x".repeat(5000)}relay.example.com${"x".repeat(983)}`;
    expect(text.length).toBe(6000);
    expect(text.indexOf("relay.example.com")).toBe(5000);
    const item: Item = { n: 1, kind: "recall", rank: 1, text };
    const p = buildJudgePrompt(Q, [item]);
    expect(p).toContain("relay.example.com");
    // Centred on 5000, clamped to [0, 6000 - CAP]: nothing is lost after the slice.
    expect(itemLine([item], 1)).toBe(`[1] (recall 1) [cut] ${text.slice(6000 - CAP)}`);
    expect(p).not.toContain("[truncated]");
    expect(judgeCutItems([item], Q)).toEqual([1]);
  });

  it("centres the cap on the answer inside a long snippet, marked [cut] at both ends", () => {
    const text = `${"y".repeat(3000)}port 8443${"y".repeat(4991)}`;
    expect(text.length).toBe(8000);
    const item: Item = { n: 1, kind: "snippet", rank: 1, text };
    expect(buildJudgePrompt(PQ, [item]).split("\n").find((l) => l.startsWith("[1] "))).toBe(
      `[1] (snippet 1) [cut] ${text.slice(3000 - CAP / 2, 3000 + CAP / 2)} [cut]`,
    );
  });

  it("an answer in the head keeps the head slice; no term found keeps the head cut", () => {
    const head = `port 8443 ${"z".repeat(5990)}`;
    expect(buildJudgePrompt(PQ, [{ n: 1, kind: "recall", rank: 1, text: head }])).toContain(`[1] (recall 1) ${head.slice(0, CAP)} [cut]`);
    const none = "z".repeat(6000);
    expect(buildJudgePrompt(PQ, [{ n: 1, kind: "recall", rank: 1, text: none }])).toContain(`[1] (recall 1) ${none.slice(0, CAP)} [truncated]`);
  });

  it("a short item is never cut, even when it holds an answer term", () => {
    const short = "the service listens on port 8443";
    expect(buildJudgePrompt(PQ, [{ n: 1, kind: "recall", rank: 1, text: short }])).toContain(`[1] (recall 1) ${short}\n`);
    expect(judgeCutItems([{ n: 1, kind: "recall", rank: 1, text: short }], PQ)).toEqual([]);
  });
});

describe("buildJudgePrompt", () => {
  it("prompt contains query, summary and numbered items", () => {
    const p = buildJudgePrompt(Q, ITEMS);
    expect(p).toContain(Q.query);
    expect(p).toContain(Q.answer.summary);
    expect(p).toContain("[1] (recall 1) EXAMPLE recall one");
    expect(p).toContain("[2] (snippet 1) EXAMPLE snippet one");
    expect(p).toContain("[3] (read 1) EXAMPLE read window one");
    expect(p).toContain('{"verdict":"pass"|"fail","answering_item":<n or null>,"reason":"..."}');
  });
});

describe("parseJudgeReply", () => {
  it("parses a valid reply", () => {
    expect(parseJudgeReply('{"verdict":"pass","answering_item":2,"reason":"item 2"}', 3)).toEqual({
      verdict: "pass",
      answering_item: 2,
      reason: "item 2",
    });
    expect(parseJudgeReply('{"verdict":"fail","answering_item":null,"reason":"absent"}', 3)).toEqual({
      verdict: "fail",
      answering_item: null,
      reason: "absent",
    });
  });

  it("parses JSON wrapped in whitespace", () => {
    expect(parseJudgeReply('\n  {"verdict":"pass","answering_item":1,"reason":"r"}  \n', 3)).toEqual({
      verdict: "pass",
      answering_item: 1,
      reason: "r",
    });
  });

  it("parseJudgeReply rejects out-of-range answering_item", () => {
    expect(isError(parseJudgeReply('{"verdict":"pass","answering_item":9,"reason":"r"}', 3))).toBe(true);
    expect(isError(parseJudgeReply('{"verdict":"pass","answering_item":0,"reason":"r"}', 3))).toBe(true);
    expect(isError(parseJudgeReply('{"verdict":"pass","answering_item":1.5,"reason":"r"}', 3))).toBe(true);
    expect(isError(parseJudgeReply('{"verdict":"pass","answering_item":"2","reason":"r"}', 3))).toBe(true);
  });

  it("rejects prose and a verdict outside pass/fail", () => {
    expect(isError(parseJudgeReply("The answer is in item 2, so pass.", 3))).toBe(true);
    expect(isError(parseJudgeReply('{"verdict":"pass","answering_item":2', 3))).toBe(true);
    expect(isError(parseJudgeReply('{"verdict":"maybe","answering_item":2,"reason":"r"}', 3))).toBe(true);
    expect(isError(parseJudgeReply('["pass", 2]', 3))).toBe(true);
    expect(isError(parseJudgeReply('{"verdict":"pass","answering_item":2}', 3))).toBe(true);
  });
});

describe("makeOllamaJudge", () => {
  it("makeOllamaJudge sends temperature 0, format json, stream false to /api/generate", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      return new Response(
        JSON.stringify({ response: '{"verdict":"pass","answering_item":3,"reason":"read window"}', prompt_eval_count: 120 }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;
    const judge = makeOllamaJudge({ fetchImpl: fakeFetch, ollamaUrl: "http://ollama.example.com:11434", model: "example-model" });
    const v = await judge(Q, ITEMS);
    expect(v).toEqual({ verdict: "pass", answering_item: 3, reason: "read window" });
    expect(calls.length).toBe(1);
    expect(calls[0].url).toBe("http://ollama.example.com:11434/api/generate");
    expect(calls[0].init.method).toBe("POST");
    expect(calls[0].init.signal).toBeInstanceOf(AbortSignal);
    const body = JSON.parse(String(calls[0].init.body));
    expect(body).toEqual({
      model: "example-model",
      prompt: buildJudgePrompt(Q, ITEMS),
      stream: false,
      format: "json",
      think: false,
      options: { temperature: 0, num_ctx: 8192, num_predict: 300 },
    });
  });

  it("transport failure and HTTP 500 become { error }", async () => {
    const refusing = (async () => {
      throw new TypeError("fetch failed");
    }) as typeof fetch;
    const failing = (async () => new Response("boom", { status: 500 })) as typeof fetch;
    const noResponse = (async () => new Response(JSON.stringify({ done: true }), { status: 200 })) as typeof fetch;
    for (const fetchImpl of [refusing, failing, noResponse]) {
      const judge = makeOllamaJudge({ fetchImpl, ollamaUrl: "http://ollama.example.com:11434", model: "example-model" });
      expect(isError(await judge(Q, ITEMS))).toBe(true);
    }
  });

  it("a prompt that reached num_ctx becomes { error } and grades as ungraded", async () => {
    const reply = (promptEvalCount: number) =>
      (async () =>
        new Response(
          JSON.stringify({
            response: '{"verdict":"pass","answering_item":1,"reason":"r"}',
            prompt_eval_count: promptEvalCount,
          }),
          { status: 200 },
        )) as typeof fetch;
    const full = makeOllamaJudge({ fetchImpl: reply(8000), ollamaUrl: "http://ollama.example.com:11434", model: "example-model" });
    expect(await full(Q, ITEMS)).toEqual({ error: "judge prompt reached num_ctx" });
    const r = await gradeQuestion(Q, ITEMS, full);
    expect(r).toMatchObject({ outcome: "ungraded", grader: null, reason: "judge prompt reached num_ctx" });
    // 8192 - 300 = 7892 is the first count that overflows; one below still grades.
    const edge = makeOllamaJudge({ fetchImpl: reply(7892), ollamaUrl: "http://ollama.example.com:11434", model: "example-model" });
    expect(await edge(Q, ITEMS)).toEqual({ error: "judge prompt reached num_ctx" });
    const fits = makeOllamaJudge({ fetchImpl: reply(7891), ollamaUrl: "http://ollama.example.com:11434", model: "example-model" });
    expect(await fits(Q, ITEMS)).toEqual({ verdict: "pass", answering_item: 1, reason: "r" });
  });

  it("a reply without a numeric prompt_eval_count becomes { error } and grades as ungraded", async () => {
    const VALID = '{"verdict":"pass","answering_item":1,"reason":"r"}';
    for (const extra of [{}, { prompt_eval_count: "120" }, { prompt_eval_count: null }]) {
      const fetchImpl = (async () =>
        new Response(JSON.stringify({ response: VALID, ...extra }), { status: 200 })) as typeof fetch;
      const judge = makeOllamaJudge({ fetchImpl, ollamaUrl: "http://ollama.example.com:11434", model: "example-model" });
      expect(await judge(Q, ITEMS)).toEqual({ error: "judge reply lacks prompt_eval_count" });
      const r = await gradeQuestion(Q, ITEMS, judge);
      expect(r).toMatchObject({ outcome: "ungraded", grader: null, reason: "judge reply lacks prompt_eval_count" });
    }
  });

  it("a malformed model reply becomes { error }", async () => {
    const prose = (async () =>
      new Response(JSON.stringify({ response: "pass, item 2", prompt_eval_count: 120 }), { status: 200 })) as typeof fetch;
    const judge = makeOllamaJudge({ fetchImpl: prose, ollamaUrl: "http://ollama.example.com:11434", model: "example-model" });
    expect(isError(await judge(Q, ITEMS))).toBe(true);
  });
});
