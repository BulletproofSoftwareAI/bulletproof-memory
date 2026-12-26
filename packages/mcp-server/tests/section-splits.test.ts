// Which part of a text made of several belongs to which memory. The dashboard has the same cases (test_section_splits.py).
import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { CLUSTER_SUMMARY_FORMAT, MERGED_FORMAT, SUMMARY_FORMAT, buildSectioned, mergedSources, planDerived, sectionSplits } from "../src/erasure.js";

type Text = string | Array<string | [string, number]>;
interface Case { name: string; format: string; parts?: Array<string | [string, number]>; content?: Text; ids?: number; digests?: "none" | string[]; drop?: number[]; kept?: false }
const CASES = (JSON.parse(readFileSync(new URL("./fixtures/sections.json", import.meta.url), "utf8")) as { cases: Case[] }).cases;
const FORMATS = [SUMMARY_FORMAT, CLUSTER_SUMMARY_FORMAT, MERGED_FORMAT];
const said = (x: string | [string, number]): string => (typeof x === "string" ? x : x[0].repeat(x[1]));
const sha = (text: string): string => `sha256:${createHash("sha256").update(text).digest("hex")}`;
const idOf = (i: number): string => `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`;
const madeOf = (format: typeof MERGED_FORMAT, parts: string[], more: Record<string, unknown> = {}): Record<string, unknown> =>
  ({ content: buildSectioned(format, parts), [format.flag]: true, [format.field]: parts.map((_, i) => idOf(i)), section_sha256: parts.map(sha), ...more });

describe("a part is taken out of a text made of several", () => {
  it.each(CASES.map((c) => [c.name, c] as const))("%s", (_name, c) => {
    const format = FORMATS.find((f) => f.flag === c.format)!, parts = (c.parts ?? []).map(said);
    const ids = Array.from({ length: c.ids ?? parts.length }, (_, i) => idOf(i));
    const payload = madeOf(format, parts, { [format.field]: ids, section_sha256: c.digests === "none" ? undefined : (c.digests ?? parts).map(sha), ...(Array.isArray(c.content) ? { content: c.content.map(said).join("") } : {}) });
    for (const i of c.drop ?? parts.keys()) {
      const plan = planDerived(payload, ids[i]!, new Set(), null);
      if (c.kept === false) { expect(plan).toMatchObject({ kind: "delete", inseparable: true }); continue; }
      const stay = parts.filter((_, k) => k !== i);
      expect(plan).toMatchObject({ kind: "rewrite", content: buildSectioned(format, stay), removed: [{ id: ids[i], content: parts[i] }] });
      expect((plan as { payload: Record<string, unknown> }).payload[format.field]).toEqual(ids.filter((_, k) => k !== i));
    }
  });

  // Every kind of text from pieces that look like what stands between the parts.
  it.each(FORMATS.map((f) => [f.flag, f] as const))("%s: 400 texts from pieces of separators and markers", (_flag, format) => {
    const PIECES = ["", "a", "\n", "\n\n", "---", "\n\n---\n\n", "[2] ", "[3] ", "2. ", "3. ", "\n\n---\n\n[2] ", "\n\n2. ", "\n\n3. "];
    let state = 7;
    const rnd = (n: number): number => { state = (state * 1103515245 + 12345) % 2147483648; return Math.floor((state / 2147483648) * n); };
    for (let run = 0; run < 400; run++) {
      const parts = Array.from({ length: 2 + rnd(5) }, () => Array.from({ length: rnd(6) }, () => PIECES[rnd(PIECES.length)]).join("")), i = rnd(parts.length);
      const plan = planDerived(madeOf(format, parts), idOf(i), new Set(), null);
      expect(plan, JSON.stringify([parts, i])).toMatchObject({ kind: "rewrite", content: buildSectioned(format, parts.filter((_, k) => k !== i)), removed: [{ id: idOf(i), content: parts[i], sure: true }] });
    }
  });

  it("1100 sources without digests: a part goes where the text reads in one way only", () => {
    const parts = Array.from({ length: 1100 }, (_, i) => `note ${i}`);
    expect(planDerived(madeOf(MERGED_FORMAT, parts, { section_sha256: undefined }), idOf(1), new Set(), null)).toMatchObject({ kind: "rewrite", content: parts.filter((_, i) => i !== 1).join("\n\n---\n\n") });
    expect(planDerived(madeOf(MERGED_FORMAT, ["a\n\n---\n\nb", ...parts], { [MERGED_FORMAT.field]: parts.map((_, i) => idOf(i)), section_sha256: undefined }), idOf(1), new Set(), null)).toMatchObject({ kind: "delete", inseparable: true });
  });
  it.each([[8000], [20000]])("%i sources without digests", (n) => {
    const parts = Array.from({ length: n }, (_, i) => `note ${i}`), body = parts.join("\n\n---\n\n");
    expect(sectionSplits(MERGED_FORMAT, body, n)).toEqual([parts]);
    expect(sectionSplits(MERGED_FORMAT, `a\n\n---\n\n${body}`, n)?.length ?? null).toBe(null);
  });
  it("the largest memories, full of separator lines: a merge takes over each part, and a delete takes out one", () => {
    const line = "\n\n---\n\n";
    for (const n of [2, 10, 50]) {
      const parts = Array.from({ length: n }, () => line.repeat(Math.floor(20_000 / line.length)));
      const payload = madeOf(MERGED_FORMAT, parts);
      expect(mergedSources([{ id: idOf(99), payload }]).map((x) => x.payload?.content)).toEqual(parts);
      expect(planDerived(payload, idOf(1), new Set(), null)).toMatchObject({ content: parts.slice(1).join(line) });
    }
  });
});
