// src/past-sessions/retired.ts — passages of retired memories in past sessions.
//
// A session keeps what was said, the text of a memory that was retired since among it. A clear match is replaced
// before a snippet is cut or a turn is returned: the whole text of a retired memory, or a long part of it. Compared
// are letters and digits only, in lower case, so that other line breaks, quoting or punctuation make no difference.
// A shorter part, and a text said in other words, stay. So does a passage that a memory which is still valid contains.
import { maskText } from "./mask.js";

export const RETIRED_TAG = "[RETIRED MEMORY]";
/**
 * How many letters and digits in a row make a long part. 48 are about ten words, which two texts hardly share by
 * chance, while a common opening ("The user wants to deploy the application to", 36) is shorter. Two thirds of a
 * shorter text are most of what it says.
 */
export const LONG_PART = 48;
const SHARE = 2 / 3;
/** A text shorter than this is only replaced whole. */
export const MIN_RUN = 24;
/** Every run of MIN_RUN holds a whole block of this length that starts at a multiple of it. */
const BLOCK = 12;
/** A text shorter than this is replaced only where it is not part of a longer word. */
const SHORT = 8;

export type Hide = (text: string) => string;

/** A quote may be escaped more than once: every level doubles the backslashes before the letter. */
const ESCAPE = /\\+(?:u([0-9a-fA-F]{4})|[nrtbf])?/y;
const LETTER = /[\p{L}\p{N}]/u;
/** Scripts that put no space between words. Two of their characters count as a word. */
const UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;
const WORD = new RegExp(`${UNSPACED.source}{2}|[\\p{L}\\p{N}\\p{M}]+`, "gu");

interface Plain { s: string; from: number[]; to: number[] }
/** The letters and digits of a text in lower case, and where each one stands in it. */
function plain(text: string): Plain {
  let s = "";
  const from: number[] = [], to: number[] = [];
  for (let i = 0; i < text.length;) {
    let ch = String.fromCodePoint(text.codePointAt(i)!), len = ch.length;
    if (ch === "\\") {
      ESCAPE.lastIndex = i;
      const escaped = ESCAPE.exec(text)!;
      len = escaped[0].length;
      ch = escaped[1] ? String.fromCharCode(parseInt(escaped[1], 16)) : " ";
    }
    if (LETTER.test(ch)) for (const unit of ch.toLowerCase().split("")) { s += unit; from.push(i); to.push(i + len); }
    i += len;
  }
  return { s, from, to };
}

/** One word says too little to be recognised by, unless it is long and has a digit in it, as a code has. */
function clear(text: string): boolean {
  const words = text.match(WORD) ?? [];
  return words.length > 1 || (words.length === 1 && words[0].length >= SHORT && /\p{N}/u.test(words[0]));
}

/** Where `t` stands in a text, a short one only as whole words. */
function* places(t: string, { s, from, to }: Plain): Generator<number> {
  const inWord = (q: number) => q > 0 && q < s.length && to[q - 1] >= from[q] && !(UNSPACED.test(s[q - 1]) && UNSPACED.test(s[q]));
  for (let q = s.indexOf(t); q !== -1; q = s.indexOf(t, q + 1)) if (t.length >= SHORT || !(inWord(q) || inWord(q + t.length))) yield q;
}

/** The words that mask.ts puts in the place of what it masks. */
const MASKED = /email|apikey|secret|jwt|pemkey|connstr|bearer|phone|card/;
/** Those of the passages that one of these texts, of memories that are still valid, contains. */
export function stillValid(passages: Iterable<string>, valid: Iterable<string>): Set<string> {
  const open = new Set(passages), kept = new Set<string>();
  for (const text of valid) {
    if (open.size === 0) break;
    const forms = [text, ...([...open].some((p) => MASKED.test(p)) ? [maskText(text).text] : [])];
    for (const form of forms) {
      const read = plain(form);
      for (const p of open) if (!places(p, read).next().done) { open.delete(p); kept.add(p); }
    }
  }
  return kept;
}

/**
 * A function that replaces the passages a text shares with these. Give it text that is already masked. Passages in
 * `keep` stay; `found` gets every one that was replaced (letters and digits only, as stillValid takes them).
 */
export function hideRetired(retired: Iterable<string>, { keep, found }: { keep?: ReadonlySet<string>; found?: Set<string> } = {}): Hide {
  const texts = [...new Set([...retired].flatMap((t) => [t, maskText(t).text]).filter(clear).map((t) => plain(t).s))];
  if (texts.length === 0) return (text) => text;
  const short = texts.filter((t) => t.length < MIN_RUN);
  const blocks = new Map<string, Array<[text: number, at: number]>>();
  texts.forEach((t, n) => {
    if (t.length < MIN_RUN) return;
    for (let at = 0; at + BLOCK <= t.length; at += BLOCK) {
      const block = t.slice(at, at + BLOCK), here = blocks.get(block);
      if (here) here.push([n, at]); else blocks.set(block, [[n, at]]);
    }
  });
  const enough = (t: string) => Math.min(LONG_PART, Math.max(MIN_RUN, Math.ceil(t.length * SHARE)));

  return (text) => {
    const read = plain(text), { s, from, to } = read;
    const runs: Array<[start: number, end: number]> = [];
    const add = (start: number, end: number) => {
      const passage = s.slice(start, end);
      if (keep?.has(passage)) return;
      found?.add(passage);
      runs.push([start, end]);
    };
    const checked = new Map<string, number>(); // how far this alignment of a text was compared
    for (let q = 0; q + BLOCK <= s.length && blocks.size > 0; q++) {
      for (const [n, at] of blocks.get(s.slice(q, q + BLOCK)) ?? []) {
        const line = `${n}:${q - at}`, t = texts[n];
        if ((checked.get(line) ?? 0) > q) continue;
        let start = 0, end = BLOCK;
        while (q + end < s.length && at + end < t.length && s[q + end] === t[at + end]) end++;
        while (q - start > 0 && at - start > 0 && s[q - start - 1] === t[at - start - 1]) start++;
        checked.set(line, q + end);
        if (start + end >= enough(t)) add(q - start, q + end);
      }
    }
    for (const t of short) for (const q of places(t, read)) add(q, q + t.length);
    if (runs.length === 0) return text;
    runs.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
    let out = "", done = 0, i = 0;
    while (i < runs.length) {
      const start = runs[i][0];
      let end = runs[i][1];
      for (i++; i < runs.length && runs[i][0] <= end; i++) end = Math.max(end, runs[i][1]);
      out += text.slice(done, from[start]) + RETIRED_TAG;
      done = to[end - 1];
    }
    return out + text.slice(done);
  };
}

/**
 * The texts of the retired memories, kept for the time when a store does not answer. The parts are the stores; each
 * throws when it cannot be read. While one does, everything known since the last complete read counts, whichever store
 * it was in: a memory may have moved since. So a retirement that was undone may hide its text for a while longer, and
 * none that this process has seen is forgotten.
 */
export class RetiredList {
  private known = new Set<string>();
  private complete = false;
  private turn = 0;
  private newest = 0;
  constructor(private readonly parts: () => Array<() => Promise<string[]>>, private readonly failed: (err: unknown) => void) {}

  /** This server is about to retire memories with these texts. */
  note(texts: Iterable<string>): void {
    for (const t of texts) this.known.add(t);
    this.newest = ++this.turn;
  }

  /** Throws only when no complete read has succeeded since the start. */
  async read(): Promise<{ texts: string[]; outdated: boolean }> {
    const turn = ++this.turn, now: string[] = [];
    let error: unknown, outdated = false;
    for (const part of this.parts()) {
      try { now.push(...await part()); } catch (err) { this.failed(err); error ??= err; outdated = true; }
    }
    // A read that began before something newer was learned adds to the list and does not replace it.
    if (!outdated && turn > this.newest) this.known = new Set();
    for (const t of now) this.known.add(t);
    this.newest = Math.max(this.newest, turn);
    this.complete ||= !outdated;
    if (!this.complete) throw error;
    return { texts: [...this.known], outdated };
  }
}
