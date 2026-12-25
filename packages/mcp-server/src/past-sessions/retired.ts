// src/past-sessions/retired.ts — passages of retired memories in past sessions.
//
// A session keeps what was said, the text of a memory that was retired since among it. A clear match is replaced
// before a snippet is cut or a turn is returned: the whole text of a retired memory, or a long part of it, both in
// whole words. Compared are letters and digits only, in lower case, so that other line breaks, quoting or punctuation
// make no difference. A shorter part, and a text said in other words, stay. So does a passage that a memory which is
// still valid contains.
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
/** A text of one word is replaced only when it has at least this many characters and a digit. */
const CODE = 8;

export type Hide = (text: string) => string;

/** A quote may be escaped more than once: every level doubles the backslashes before the letter. */
const ESCAPE = /\\+(?:u([0-9a-fA-F]{4})|[nrtbf])?/y;
const LETTER = /[\p{L}\p{N}]/u;
/** What can follow a letter and belong to it: an accent, or the rest of a Korean syllable. */
const JOINED = /[\p{M}\u1160-\u11ff]/u;
/** Scripts that put no space between words, so that a match in them cannot be checked for whole words. */
const UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;
/** Finds the words in these scripts by a dictionary. It splits some longer words, so a text needs UNSPACED_TEXT letters too. */
const SEGMENTS = new Intl.Segmenter("und", { granularity: "word" });
const UNSPACED_TEXT = 5;

interface Plain { text: string; s: string; from: number[]; to: number[] }
/** The letters and digits of a text in lower case, an accent in one character with its letter, and where each one stands in it. */
function plain(text: string): Plain {
  let s = "";
  const from: number[] = [], to: number[] = [];
  /** The character at `i`, unescaped, and where the next one begins. */
  const at = (i: number): [ch: string, next: number] => {
    const ch = String.fromCodePoint(text.codePointAt(i)!);
    if (ch !== "\\") return [ch, i + ch.length];
    ESCAPE.lastIndex = i;
    const escaped = ESCAPE.exec(text)!;
    return [escaped[1] ? String.fromCharCode(parseInt(escaped[1], 16)) : " ", i + escaped[0].length];
  };
  for (let i = 0; i < text.length;) {
    let [ch, end] = at(i);
    if (LETTER.test(ch)) {
      while (end < text.length && (text.charCodeAt(end) > 127 || text[end] === "\\")) {
        const [more, next] = at(end);
        if (!JOINED.test(more)) break;
        ch += more; end = next;
      }
      for (const c of ch.normalize("NFC").toLowerCase()) if (LETTER.test(c)) for (const unit of c.split("")) { s += unit; from.push(i); to.push(end); }
    }
    i = end;
  }
  return { text, s, from, to };
}

const DIGIT = /\p{Nd}/u;
/** Whether a word goes on at `q`: the letters before and after it stand together, or it is inside a number as 22.3, 1,000 or 10:30. */
const inWord = ({ text, s, from, to }: Plain, q: number): boolean => q > 0 && q < s.length && (to[q - 1] >= from[q]
  ? !UNSPACED.test(s[q - 1]) && !UNSPACED.test(s[q])
  : from[q] - to[q - 1] === 1 && ".,:".includes(text[to[q - 1]]) && DIGIT.test(s[q - 1]) && DIGIT.test(s[q]));

/** One word says too little to be recognised by, unless it is long and has a digit in it, as a code has. */
function clear({ s, from, to }: Plain): boolean {
  for (let q = 1; q < s.length; q++) if (to[q - 1] < from[q]) return true;
  if (s.length >= CODE && /\p{N}/u.test(s)) return true;
  return s.length >= UNSPACED_TEXT && UNSPACED.test(s) && [...SEGMENTS.segment(s)].length > 1;
}

/** Where `t` stands in a text in whole words. */
function* places(t: string, read: Plain): Generator<number> {
  if (t === "") return;
  for (let q = read.s.indexOf(t); q !== -1; q = read.s.indexOf(t, q + 1)) if (!inWord(read, q) && !inWord(read, q + t.length)) yield q;
}

/** `q`, or the end of the word that it cuts, in the direction of `step`. A cut in a very long word stays: that much of it is clear. */
function wordEdge(read: Plain, q: number, step: 1 | -1): number {
  for (let n = 0; n < MIN_RUN; n++) if (!inWord(read, q + n * step)) return q + n * step;
  return q;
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

let prepared = new Map<string, string[]>();
/** What these texts are recognised by, as they are and masked. It depends on nothing but the text, so that of the last call is used again. */
function recognisable(retired: Iterable<string>): string[] {
  const now = new Map<string, string[]>();
  for (const t of retired) now.set(t, prepared.get(t) ?? [t, maskText(t).text].map(plain).filter(clear).map((p) => p.s));
  prepared = now;
  return [...new Set([...now.values()].flat())];
}

/**
 * A function that replaces the passages a text shares with these. Give it text that is already masked. Passages in
 * `keep` stay; `found` gets every one that was replaced (letters and digits only, as stillValid takes them).
 */
export function hideRetired(retired: Iterable<string>, { keep, found }: { keep?: ReadonlySet<string>; found?: Set<string> } = {}): Hide {
  const texts = recognisable(retired);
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
        const first = wordEdge(read, q - start, 1), last = wordEdge(read, q + end, -1);
        if (last - first >= enough(t)) add(first, last);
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
 * none that this process has seen is forgotten. `key` says which entries are the same: the one read last counts.
 */
export class RetiredList<T = string> {
  private known = new Map<string, T>();
  private complete = false;
  private turn = 0;
  private newest = 0;
  private readonly running = new Set<T[]>();
  constructor(
    private readonly parts: () => Array<() => Promise<T[]>>, private readonly failed: (err: unknown) => void,
    private readonly key: (entry: T) => string = String,
  ) {}

  private learn(entries: Iterable<T>): void { for (const t of entries) this.known.set(this.key(t), t); }

  /**
   * This server is about to retire memories with these texts. Until the returned function is called, when the retire
   * has ended, no read drops them: it may have been made before the write.
   */
  note(texts: Iterable<T>): () => void {
    const batch = [...texts];
    this.learn(batch);
    this.running.add(batch);
    this.newest = ++this.turn;
    return () => { if (this.running.delete(batch)) this.newest = ++this.turn; };
  }

  /** Throws only when no complete read has succeeded since the start. */
  async read(): Promise<{ texts: T[]; outdated: boolean }> {
    const turn = ++this.turn, now: T[] = [];
    let error: unknown, outdated = false;
    for (const part of this.parts()) {
      try { now.push(...await part()); } catch (err) { this.failed(err); error ??= err; outdated = true; }
    }
    // A read that began before something newer was learned adds to the list and does not replace it.
    if (!outdated && turn > this.newest) { this.known = new Map(); this.learn([...this.running].flat()); }
    this.learn(now);
    this.newest = Math.max(this.newest, turn);
    this.complete ||= !outdated;
    if (!this.complete) throw error;
    return { texts: [...this.known.values()], outdated };
  }
}
