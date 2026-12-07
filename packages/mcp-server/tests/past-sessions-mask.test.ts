// tests/past-sessions-mask.test.ts — past-session search, spec §3 G3 (masking).
//
// Drives src/past-sessions/mask.ts over the shared fixture corpus
// tests/fixtures/past-sessions-mask-corpus.json. The same corpus is fed to
// scripts/lifecycle/redact.py v1.1.0 by tests/lifecycle/test_mask_parity.py, so
// the TypeScript port and the Python original cannot drift apart silently.
//
// Every corpus value is SYNTHETIC (example.com addresses, EXAMPLE/changeme
// placeholders). Never paste real transcript text into the corpus.
//
// Mutation proof (plan Task 1 Step 6): deleting any one pattern from mask.ts
// must fail this file. Some cases exist only for that purpose — e.g.
// "sk-ant-AKIA…-bob@example.com" is the only way to observe the sk-ant- pattern,
// because the generic sk- fallback matches every sk-ant- key on the same span;
// without sk-ant- the AKIA pattern fires first and leaves the e-mail exposed.

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { maskText, type MaskCategory } from "../src/past-sessions/mask.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const FIXTURE = join(__dirname, "fixtures", "past-sessions-mask-corpus.json");

// `masked` is the exact expected maskText output. Comparing whole strings is
// what catches a pattern that masks only PART of a secret (e.g. a CONNSTR tail
// shortened so the host survives): re-masking such output finds nothing, and
// the category set is unchanged. redact.py's output carries salted digests, so
// the Python parity test compares categories only.
interface Case { input: string; categories: MaskCategory[]; masked: string }
const CASES: Case[] = JSON.parse(readFileSync(FIXTURE, "utf8"));

const ALL_CATEGORIES: MaskCategory[] = [
  "EMAIL", "PHONE", "APIKEY", "SECRET", "JWT", "PEMKEY", "CONNSTR", "BEARER", "CARD",
];

const sorted = (xs: readonly string[]) => [...xs].sort();

describe("past-sessions mask corpus", () => {
  it("has at least one positive case per category and at least one negative case", () => {
    const seen = new Set(CASES.flatMap((c) => c.categories));
    for (const cat of ALL_CATEGORIES) expect(seen.has(cat), cat).toBe(true);
    expect(CASES.some((c) => c.categories.length === 0)).toBe(true);
  });

  it("gives every case an exact expected masked output", () => {
    CASES.forEach((c, i) => expect(typeof c.masked, `case #${i}`).toBe("string"));
  });
});

describe("maskText over the shared corpus", () => {
  CASES.forEach((c, i) => {
    const label = `case #${i} [${c.categories.join(",") || "negative"}]`;

    it(`${label}: category set matches`, () => {
      expect(sorted(maskText(c.input).categories)).toEqual(sorted(c.categories));
    });

    it(`${label}: masked text carries the [CATEGORY] tag and no salted placeholder`, () => {
      const out = maskText(c.input).text;
      for (const cat of c.categories) expect(out).toContain(`[${cat}]`);
      expect(out).not.toMatch(/\[REDACTED:/);
    });

    it(`${label}: masked text equals the expected output exactly`, () => {
      expect(maskText(c.input).text).toBe(c.masked);
    });

    it(`${label}: no pattern of the case's categories still matches the masked text`, () => {
      const again = maskText(maskText(c.input).text).categories;
      for (const cat of c.categories) expect(again).not.toContain(cat);
    });

    if (c.categories.length === 0) {
      it(`${label}: negative case is returned unchanged`, () => {
        expect(maskText(c.input).text).toBe(c.input);
      });
    }
  });
});

describe("maskText edge cases", () => {
  it("returns the empty string with no categories", () => {
    expect(maskText("")).toEqual({ text: "", categories: [] });
  });

  it("reports each category once even when it matches several times", () => {
    const r = maskText("alice@example.com and bob@example.com");
    expect(r.categories).toEqual(["EMAIL"]);
    expect(r.text).toBe("[EMAIL] and [EMAIL]");
  });
});
