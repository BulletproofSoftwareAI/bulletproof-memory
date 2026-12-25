// src/past-sessions/retired.ts — passages of retired memories in past sessions.
//
// A session keeps what was said, the text of a memory that was retired since among it. Such a passage is replaced
// before a snippet is cut or a turn is returned. Compared are letters and digits only, in lower case, so that other
// line breaks, quoting or punctuation make no difference. A shared run of MIN_RUN characters is replaced, and a
// shorter retired text where it stands whole. A text said in other words is not recognised.
import { maskText } from "./mask.js";

export const RETIRED_TAG = "[RETIRED MEMORY]";
/** Shortest shared run that is replaced, in letters and digits. */
export const MIN_RUN = 24;
/** Every run of MIN_RUN holds a whole block of this length that starts at a multiple of it. */
const BLOCK = 12;
/** A retired text shorter than this is replaced only where it is not part of a longer word. */
const SHORT = 8;

export type Hide = (text: string) => string;

const ESCAPE = /^\\(?:u([0-9a-fA-F]{4})|[nrtbf"\\/])/;
const LETTER = /[\p{L}\p{N}]/u;

/** The letters and digits of a text in lower case, and where each one stands in it. */
function plain(text: string): { s: string; from: number[]; to: number[] } {
  let s = "";
  const from: number[] = [], to: number[] = [];
  for (let i = 0; i < text.length;) {
    let ch = String.fromCodePoint(text.codePointAt(i)!), len = ch.length;
    const escaped = ch === "\\" ? ESCAPE.exec(text.slice(i, i + 6)) : null;
    if (escaped) { len = escaped[0].length; ch = escaped[1] ? String.fromCharCode(parseInt(escaped[1], 16)) : " "; }
    if (LETTER.test(ch)) for (const unit of ch.toLowerCase().split("")) { s += unit; from.push(i); to.push(i + len); }
    i += len;
  }
  return { s, from, to };
}

/** A function that replaces the passages a text shares with these. Give it text that is already masked. */
export function hideRetired(retired: Iterable<string>): Hide {
  const texts = [...new Set([...retired].flatMap((t) => [t, maskText(t).text]).map((t) => plain(t).s))].filter((t) => t !== "");
  if (texts.length === 0) return (text) => text;
  const short = texts.filter((t) => t.length < MIN_RUN);
  const blocks = new Map<string, Array<[text: number, at: number]>>();
  texts.forEach((t, n) => {
    if (t.length < MIN_RUN) return;
    for (let at = 0; at + BLOCK <= t.length; at += BLOCK) {
      const block = t.slice(at, at + BLOCK), places = blocks.get(block);
      if (places) places.push([n, at]); else blocks.set(block, [[n, at]]);
    }
  });

  return (text) => {
    const { s, from, to } = plain(text);
    const runs: Array<[start: number, end: number]> = [];
    const checked = new Map<string, number>(); // how far this alignment of a text was compared
    for (let q = 0; q + BLOCK <= s.length && blocks.size > 0; q++) {
      for (const [n, at] of blocks.get(s.slice(q, q + BLOCK)) ?? []) {
        const line = `${n}:${q - at}`, t = texts[n];
        if ((checked.get(line) ?? 0) > q) continue;
        let start = 0, end = BLOCK;
        while (q + end < s.length && at + end < t.length && s[q + end] === t[at + end]) end++;
        while (q - start > 0 && at - start > 0 && s[q - start - 1] === t[at - start - 1]) start++;
        checked.set(line, q + end);
        if (start + end >= MIN_RUN) runs.push([q - start, q + end]);
      }
    }
    const letter = (i: number) => i >= 0 && i < text.length && LETTER.test(text[i]);
    for (const t of short) {
      for (let q = s.indexOf(t); q !== -1; q = s.indexOf(t, q + 1)) {
        if (t.length < SHORT && (letter(from[q] - 1) || letter(to[q + t.length - 1]))) continue;
        runs.push([q, q + t.length]);
      }
    }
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
