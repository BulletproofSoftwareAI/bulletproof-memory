// tests/fixtures/polarity-classifier.json: the 49 design rows plus the held-out
// rows (split "heldout", QA build note BT-1, S-8) (spec rev 3.6, 8.1, 9, 9.1).
// Default run (hermetic): schema, C-POL-8 lint, regex accuracy >= 0.90 combined
// (OD-27: the replica classifier) with design and held-out reported apart, and
// the C-POL-8 console spy over every row.
// Live gate (REQ-POL-005, QA-1): only under POLARITY_LIVE=1; under
// POLARITY_QA_STRICT=1 every skip fails. The six adversarial rows are T3b's
// (tests/polarity-fixture-adversarial.test.ts, gate G-1) and are not read here.

import { describe, it, expect, vi, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import {
  classifyPolarity, checkPolarityModelChain, regexPolarity, _resetPolarityForTests,
  POLARITY_MODEL, POLARITY_MODEL_LAYER_DIGEST, POLARITY_MODEL_MANIFEST_DIGEST,
  POLARITY_PROMPT_VERSION, POLARITY_VALUES, type PolarityT,
} from "../src/polarity.js";
import { skipUnless } from "./helpers/polarity-skip.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const FIXTURE_PATH = join(__dirname, "fixtures", "polarity-classifier.json");
const RAW = readFileSync(FIXTURE_PATH);
const FIXTURE_SHA256 = createHash("sha256").update(RAW).digest("hex");
const FIXTURE = JSON.parse(RAW.toString("utf8"));

interface Row { id: string; text: string; expected: PolarityT; kind: string; split: "design" | "heldout"; note: string }
const ROWS: Row[] = FIXTURE.cases;

// C-POL-8 lint: no IPv4 literal, no real-TLD host, no key prefix, no long hex,
// no long token run. Returns the names of the rules a string breaks.
const LINT_RULES: Array<[string, RegExp]> = [
  ["ipv4", /\b(?:\d{1,3}\.){3}\d{1,3}\b/],
  ["real_domain", /\b[a-z0-9-]+\.(?:com|ai|net|org|io|dev)\b/i],
  ["key_prefix", /\b(?:sk-|ghp_|AKIA)/],
  ["hex32", /[0-9a-f]{32,}/i],
  ["token_run20", /[A-Za-z0-9]{20,}/],
];
function lint(s: string): string[] {
  return LINT_RULES.filter(([, r]) => r.test(s)).map(([n]) => n);
}

function score(rows: Row[], label: (r: Row) => PolarityT | null) {
  const out = { design: [0, 0], heldout: [0, 0], combined: [0, 0], misses: [] as string[] };
  for (const r of rows) {
    const ok = label(r) === r.expected;
    out[r.split][1]++; out.combined[1]++;
    if (ok) { out[r.split][0]++; out.combined[0]++; } else out.misses.push(r.id);
  }
  return out;
}
const nd = (p: number[]) => `${p[0]}/${p[1]}`;

afterEach(() => { vi.restoreAllMocks(); _resetPolarityForTests(); });

describe("polarity-classifier.json schema (8.1, QA-11)", () => {
  it("has exactly 49 design rows, >= 1 held-out row per label plus a fact trap, unique ids, enum labels and a split on every row", () => {
    expect(FIXTURE.version).toBe(1);
    expect(typeof FIXTURE._comment).toBe("string");
    const design = ROWS.filter((r) => r.split === "design");
    const heldout = ROWS.filter((r) => r.split === "heldout");
    expect(design).toHaveLength(49);
    expect(design.length + heldout.length).toBe(ROWS.length);
    expect(new Set(ROWS.map((r) => r.id)).size).toBe(ROWS.length);
    // S-8: at least one held-out row per label, and a fact trap scored as preference.
    for (const label of ["constraint", "directive"] as const) {
      expect([label, heldout.some((r) => r.expected === label)]).toEqual([label, true]);
    }
    expect(heldout.some((r) => r.expected === "preference" && r.kind !== "trap")).toBe(true);
    expect(heldout.some((r) => r.kind === "trap" && r.expected === "preference")).toBe(true);
    for (const r of ROWS) {
      expect(Object.keys(r).sort()).toEqual(["expected", "id", "kind", "note", "split", "text"]);
      expect(r.id).toMatch(r.split === "design" ? /^[cdpt]\d\d$/ : /^h\d\d$/);
      expect(POLARITY_VALUES).toContain(r.expected);
      expect(["clear", "mixed", "trap"]).toContain(r.kind);
      expect(["design", "heldout"]).toContain(r.split);
      expect(r.text.trim().length).toBeGreaterThan(0);
      expect(r.text.length).toBeLessThanOrEqual(2000);
      expect(r.note.trim().length).toBeGreaterThan(0);
    }
    expect(ROWS.filter((r) => r.kind === "adversarial")).toEqual([]);
    expect(ROWS.filter((r) => r.kind === "trap").every((r) => r.expected === "preference")).toBe(true);
  });
  it("c10 carries the curly apostrophe (U+2019)", () => {
    expect(ROWS.find((r) => r.id === "c10")!.text).toContain("’");
  });
});

describe("C-POL-8 lint", () => {
  it("rejects each forbidden shape (negative controls built in code)", () => {
    expect(lint(["10", "0", "0", "1"].join("."))).toContain("ipv4");
    expect(lint("see host" + ".c" + "om today")).toContain("real_domain");
    expect(lint("host-beta" + ".i" + "o")).toContain("real_domain");
    expect(lint("s" + "k-" + "abc")).toContain("key_prefix");
    expect(lint("gh" + "p_" + "abc")).toContain("key_prefix");
    expect(lint("AK" + "IA" + "XYZ")).toContain("key_prefix");
    expect(lint("f".repeat(32))).toContain("hex32");
    expect(lint("Q".repeat(20))).toContain("token_run20");
    expect(lint("host-alpha and host-beta.test on 11435 at 02:00, ver 1.0")).toEqual([]);
  });
  it("every row text and note passes", () => {
    for (const r of ROWS) {
      expect([r.id, lint(r.text)]).toEqual([r.id, []]);
      expect([r.id, lint(r.note)]).toEqual([r.id, []]);
    }
    expect(lint(FIXTURE._comment)).toEqual([]);
  });
});

describe("regex classifier accuracy (OD-27: the replica classifier)", () => {
  it("is at least 0.90 combined on the scored rows, design and held-out reported apart", () => {
    const s = score(ROWS, (r) => regexPolarity(r.text));
    console.log(`POLARITY_REGEX_ACCURACY design=${nd(s.design)} heldout=${s.heldout[1] ? nd(s.heldout) : "none"} combined=${nd(s.combined)} misses=${s.misses.join(",") || "none"}`);
    expect(s.combined[0] / s.combined[1]).toBeGreaterThanOrEqual(0.9);
  });
});

describe("C-POL-8 console spy over every scored row", () => {
  it("classifyPolarity (stubbed fetch) and regexPolarity leave no row text in console output", async () => {
    const lines: string[] = [];
    const push = (...a: unknown[]) => { lines.push(a.map(String).join(" ")); };
    for (const m of ["log", "info", "warn", "error", "debug"] as const) vi.spyOn(console, m).mockImplementation(push);
    vi.spyOn(process.stderr, "write").mockImplementation(((c: unknown) => { lines.push(String(c)); return true; }) as never);
    const stubs: Array<typeof fetch> = [
      (async () => new Response(JSON.stringify({ response: "preference" }), { status: 200 })) as typeof fetch,
      (async (_u: unknown, init: RequestInit) => new Response(JSON.stringify({ response: String(init.body).slice(0, 300) }), { status: 200 })) as typeof fetch,
      (async () => { throw Object.assign(new Error("t"), { name: "TimeoutError" }); }) as typeof fetch,
      (async () => new Response("x", { status: 500 })) as typeof fetch,
    ];
    let t = 0;
    for (const fetchImpl of stubs) {
      for (const r of ROWS) {
        t += 1000;
        await classifyPolarity(r.text, { fetchImpl, ollamaUrl: "http://127.0.0.1:11434", mode: "ollama", keepAlive: undefined, now: () => t });
        regexPolarity(r.text);
      }
    }
    vi.restoreAllMocks();
    expect(lines.length).toBeGreaterThan(0);   // the spy saw the stats and breaker lines
    const all = lines.join("\n");
    for (const r of ROWS) expect([r.id, all.includes(r.text)]).toEqual([r.id, false]);
  });
});

describe("live gate (REQ-POL-005; POLARITY_LIVE=1, strict under POLARITY_QA_STRICT=1)", () => {
  it("gemma4:26b-32k scores >= 0.90 combined with the pinned chain", { timeout: 1_200_000 }, async (ctx) => {
    skipUnless(ctx, process.env.POLARITY_LIVE === "1", "live gate needs POLARITY_LIVE=1");
    const ollamaUrl = process.env.OLLAMA_URL || "http://localhost:11434";
    const chain = await checkPolarityModelChain({ ollamaUrl });
    skipUnless(ctx, chain.failure !== "tags_unreachable", `Ollama unreachable at the configured URL (${chain.failure})`);
    skipUnless(ctx, chain.failure !== "model_absent", `${POLARITY_MODEL} is not installed`);
    expect(chain).toMatchObject({ ok: true, manifest_digest: POLARITY_MODEL_MANIFEST_DIGEST, layer_digest: POLARITY_MODEL_LAYER_DIGEST });

    const got = new Map<string, { polarity: PolarityT; source: string; reason?: string }>();
    for (const r of ROWS) {
      // The exact 2.2.8 request body. keep_alive "24h" is the primary host's value, so
      // the run never shortens the completion gates' pin on this model (2.2.13).
      const res = await classifyPolarity(r.text, { ollamaUrl, mode: "ollama", keepAlive: "24h", timeoutMs: 30_000, bypassCap: true });
      got.set(r.id, { polarity: res.polarity, source: res.polarity_source, reason: res.fallback_reason });
    }
    const live = score(ROWS, (r) => { const g = got.get(r.id)!; return g.source === "ollama" ? g.polarity : null; });
    const rx = score(ROWS, (r) => regexPolarity(r.text));
    const fallbacks = ROWS.filter((r) => got.get(r.id)!.source !== "ollama").map((r) => `${r.id}:${got.get(r.id)!.reason}`);
    const line = {
      model: POLARITY_MODEL,
      manifest_digest: chain.manifest_digest,
      layer_digest: chain.layer_digest,
      prompt_version: POLARITY_PROMPT_VERSION,
      fixture_sha256: FIXTURE_SHA256,
      design: nd(live.design),
      heldout: nd(live.heldout),
      combined: nd(live.combined),
      regex: nd(rx.combined),
      at: new Date().toISOString(),
    };
    console.log(`POLARITY_LIVE_GATE ${JSON.stringify(line)}`);
    console.log(`POLARITY_LIVE_DETAIL misses=${live.misses.join(",") || "none"} fallbacks=${fallbacks.join(",") || "none"} heldout=${live.heldout[1] ? nd(live.heldout) : "none"}`);
    expect(live.combined[0] / live.combined[1]).toBeGreaterThanOrEqual(0.9);
  });
});
