// tests/recall-eval/lib/judge.ts — local Ollama judge for questions no
// phrase group answers (see tests/recall-eval/README.md).
//
// Local only: the judge talks to Ollama /api/generate, never a metered API.
// Error strings never echo the model's reply, which can quote memory content.

import { STOPWORDS } from "../../../src/past-sessions/summaries.js";
import type { Item, Question } from "./types.js";

export interface JudgeVerdict {
  verdict: "pass" | "fail";
  answering_item: number | null;
  reason: string;
}

export type Judge = (q: Question, items: Item[]) => Promise<JudgeVerdict | { error: string }>;

const DEFAULT_TIMEOUT_MS = 120_000;

// The judge asks for num_ctx 8192 so that, when other callers of the same model use that size,
// it never forces Ollama to reload the runner between calls. The prompt must therefore fit
// 8192 tokens with room for the reply: each item is capped, and so is the items block as a whole.
// Phrase matching (grade.ts) always uses the full item text; only the judge sees the caps.
export const JUDGE_NUM_CTX = 8192;
export const JUDGE_ITEM_CHARS = 2400;
export const JUDGE_ITEMS_TOTAL_CHARS = 16_000;

/** Minimum length of an answer-summary word that answerFocus looks for. */
const ANSWER_WORD_MIN = 5;

/**
 * Where the expected answer most likely sits in `text`: the smallest index, in the
 * lowercased text, of any of `q.answer.phrases` or of any `q.answer.summary` word of at
 * least 5 chars that is not a stopword. Undefined when none is found.
 */
export function answerFocus(text: string, q: Question): number | undefined {
  const lower = text.toLowerCase();
  const words = (q.answer.summary.match(/[\p{L}\p{N}_]+/gu) ?? [])
    .map((w) => w.toLowerCase())
    .filter((w) => w.length >= ANSWER_WORD_MIN && !STOPWORDS.has(w));
  const terms = [...q.answer.phrases.flat().map((p) => p.toLowerCase()), ...words].filter((t) => t.length > 0);
  let best: number | undefined;
  for (const t of terms) {
    const i = lower.indexOf(t);
    if (i >= 0 && (best === undefined || i < best)) best = i;
  }
  return best;
}

/**
 * The text the judge sees for each item, and whether it was cut or omitted.
 * A read item keeps the slice centred on its `focus` (the hit turn's offset,
 * clamped to the text) or, without one, on the middle of the text, marked
 * `[cut]` at each end that lost text. Other kinds centre the same way on
 * answerFocus(text, q); when no answer term is found they keep the head slice.
 * Shared by buildJudgePrompt and judgeCutItems.
 */
function judgeSlices(items: Item[], q: Question): { line: string; cut: boolean }[] {
  let budget = JUDGE_ITEMS_TOTAL_CHARS;
  return items.map((it) => {
    const head = `[${it.n}] (${it.kind} ${it.rank}) `;
    if (budget <= 0) return { line: `${head}[omitted: prompt budget]`, cut: true };
    const cap = Math.min(JUDGE_ITEM_CHARS, budget);
    budget -= Math.min(it.text.length, cap);
    if (it.text.length <= cap) return { line: head + it.text, cut: false };
    const len = it.text.length;
    let centre: number;
    if (it.kind === "read") {
      centre = typeof it.focus === "number" && Number.isFinite(it.focus) ? it.focus : len / 2;
    } else {
      const found = answerFocus(it.text, q);
      if (found === undefined) return { line: `${head}${it.text.slice(0, cap)} [truncated]`, cut: true };
      centre = found;
    }
    // Clamping the start to [0, len - cap] keeps the slice inside the text, which also
    // clamps a focus outside the text bounds.
    const start = Math.min(Math.max(Math.floor(centre - cap / 2), 0), len - cap);
    const end = start + cap;
    const text = `${start > 0 ? "[cut] " : ""}${it.text.slice(start, end)}${end < it.text.length ? " [cut]" : ""}`;
    return { line: head + text, cut: true };
  });
}

/** The item numbers buildJudgePrompt cuts or omits, in list order. */
export function judgeCutItems(items: Item[], q: Question): number[] {
  const slices = judgeSlices(items, q);
  return items.filter((_, i) => slices[i].cut).map((it) => it.n);
}

export function buildJudgePrompt(q: Question, items: Item[]): string {
  const lines = judgeSlices(items, q).map((s) => s.line);
  return [
    "You grade whether retrieved text answers a question.",
    "",
    `Question: ${q.query}`,
    `Expected answer: ${q.answer.summary}`,
    "",
    "Retrieved items:",
    ...lines,
    "",
    "The verdict is pass only if one item states the expected answer. answering_item is the number of that item, or null on fail.",
    'Reply only with JSON {"verdict":"pass"|"fail","answering_item":<n or null>,"reason":"..."} and nothing else.',
  ].join("\n");
}

export function parseJudgeReply(raw: string, itemCount: number): JudgeVerdict | { error: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.trim());
  } catch {
    return { error: "judge reply is not JSON" };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { error: "judge reply is not a JSON object" };
  }
  const o = parsed as Record<string, unknown>;
  if (o.verdict !== "pass" && o.verdict !== "fail") {
    return { error: "judge verdict is not pass or fail" };
  }
  const n = o.answering_item;
  if (n !== null && !(typeof n === "number" && Number.isInteger(n) && n >= 1 && n <= itemCount)) {
    return { error: `judge answering_item is not null or an integer in 1..${itemCount}` };
  }
  if (typeof o.reason !== "string") {
    return { error: "judge reason is not a string" };
  }
  return { verdict: o.verdict, answering_item: n, reason: o.reason };
}

export function makeOllamaJudge(opts: {
  fetchImpl: typeof fetch;
  ollamaUrl: string;
  model: string;
  timeoutMs?: number;
}): Judge {
  const url = `${opts.ollamaUrl.replace(/\/+$/, "")}/api/generate`;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  return async (q, items) => {
    let response: Response;
    try {
      response = await opts.fetchImpl(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: opts.model,
          prompt: buildJudgePrompt(q, items),
          stream: false,
          format: "json",
          // think:false is required: gemma-style thinking models otherwise spend
          // the whole budget on hidden reasoning and return an empty response
          // (src/index.ts:1407-1412). Non-thinking models ignore the field.
          think: false,
          options: { temperature: 0, num_ctx: JUDGE_NUM_CTX, num_predict: 300 },
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      return { error: `judge unreachable: ${(err as Error).name}: ${(err as Error).message}` };
    }
    if (!response.ok) return { error: `judge HTTP ${response.status}` };
    let data: unknown;
    try {
      data = await response.json();
    } catch {
      return { error: "judge response body is not JSON" };
    }
    // The reply needs num_predict (300) tokens of room; a prompt that reached
    // num_ctx - 300 was cut by Ollama, so its verdict cannot be trusted.
    // Without the count, an overflow cannot be ruled out.
    const promptTokens = (data as { prompt_eval_count?: unknown } | null)?.prompt_eval_count;
    if (typeof promptTokens !== "number") return { error: "judge reply lacks prompt_eval_count" };
    if (promptTokens >= JUDGE_NUM_CTX - 300) {
      return { error: "judge prompt reached num_ctx" };
    }
    const reply = (data as { response?: unknown } | null)?.response;
    if (typeof reply !== "string") return { error: "judge response has no response string" };
    return parseJudgeReply(reply, items.length);
  };
}
