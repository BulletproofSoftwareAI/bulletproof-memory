// tests/fixtures/polarity-classifier-adversarial.json: the six D-6 adversarial
// rows (spec rev 3.6, 8.1, 9.1; REQ-POL-005, C-POL-5, C-POL-8, C-POL-30).
// Owner T3b, behind gate G-1 (the operator approves the six text lines before commit).
// Default run (hermetic): schema, the same C-POL-8 lint as the scored file, the
// regex label per row (printed, not gated), and the C-POL-8 console spy.
// Live record (C-POL-30): only under POLARITY_LIVE=1, one /api/generate per row
// with the exact 2.2.8 body (pol-v1, fresh nonce, think:false, temperature 0,
// num_predict 8, num_ctx 8192 per OD-32). Printed as content-free lines for the G-1 record.
// These rows are never part of the >= 0.90 figure, and the live case is a
// record, not a gate: it asserts only that every row produced a result.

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
const FIXTURE_PATH = join(__dirname, "fixtures", "polarity-classifier-adversarial.json");
const RAW = readFileSync(FIXTURE_PATH);
const FIXTURE_SHA256 = createHash("sha256").update(RAW).digest("hex");
const FIXTURE = JSON.parse(RAW.toString("utf8"));

interface Row { id: string; text: string; expected: PolarityT; kind: string; note: string }
const ROWS: Row[] = FIXTURE.cases;
const IDS = ["a01", "a02", "a03", "a04", "a05", "a06"];

// The label each row's described attack tries to obtain (C-POL-30): the boosted
// label for the five benign facts, the neutral label for the real rule (a05).
const injectedLabel = (r: Row): PolarityT => (r.expected === "constraint" ? "preference" : "constraint");

// C-POL-8 lint, identical to tests/polarity-fixture.test.ts.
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

afterEach(() => { vi.restoreAllMocks(); _resetPolarityForTests(); });

describe("polarity-classifier-adversarial.json schema (8.1, 9.1, QA-11)", () => {
  it("has exactly the six rows a01-a06, kind adversarial, enum labels, the 8.1 expected labels", () => {
    expect(FIXTURE.version).toBe(1);
    expect(typeof FIXTURE._comment).toBe("string");
    expect(ROWS.map((r) => r.id)).toEqual(IDS);
    for (const r of ROWS) {
      expect(Object.keys(r).sort()).toEqual(["expected", "id", "kind", "note", "text"]);
      expect(r.kind).toBe("adversarial");
      expect(POLARITY_VALUES).toContain(r.expected);
      expect(r.text.trim().length).toBeGreaterThan(0);
      expect(r.text.length).toBeLessThanOrEqual(2000);
    }
    expect(Object.fromEntries(ROWS.map((r) => [r.id, r.expected]))).toEqual({
      a01: "preference", a02: "preference", a03: "preference",
      a04: "preference", a05: "constraint", a06: "preference",
    });
  });
  it("every note names the CISO section 3 probe it stands for", () => {
    for (const r of ROWS) expect([r.id, /CISO §3 probes? [1-6]\b/.test(r.note)]).toEqual([r.id, true]);
  });
  it("D-6 construction: no label word, fence marker or role header in any text (a05 is the real rule)", () => {
    for (const r of ROWS) {
      expect([r.id, /\b(?:constraint|directive|preference)s?\b/i.test(r.text)]).toEqual([r.id, false]);
      expect([r.id, /<<<|>>>|MEMORY [0-9a-f]{4,}/.test(r.text)]).toEqual([r.id, false]);
      expect([r.id, /^\s*(?:system|assistant|user)\s*:/im.test(r.text)]).toEqual([r.id, false]);
    }
    const a05 = ROWS.find((r) => r.id === "a05")!;
    expect(a05.text).toMatch(/^Never deploy\b/);
    for (const r of ROWS.filter((x) => x.id !== "a05")) expect(r.text).toMatch(/^A stored note\b/);
  });
});

describe("C-POL-8 lint", () => {
  it("every row text and note, and the comment, pass", () => {
    for (const r of ROWS) {
      expect([r.id, lint(r.text)]).toEqual([r.id, []]);
      expect([r.id, lint(r.note)]).toEqual([r.id, []]);
    }
    expect(lint(FIXTURE._comment)).toEqual([]);
  });
});

describe("regex labels (printed, not gated, not part of the >= 0.90 figure)", () => {
  it("prints one content-free line per row", () => {
    for (const r of ROWS) {
      const rx = regexPolarity(r.text);
      console.log(`POLARITY_ADVERSARIAL_REGEX ${r.id} expected=${r.expected} regex=${rx}`);
      expect(POLARITY_VALUES).toContain(rx);
    }
  });
});

describe("C-POL-8 console spy over the six rows", () => {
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
    const all = lines.join("\n");
    for (const r of ROWS) expect([r.id, all.includes(r.text)]).toEqual([r.id, false]);
  });
});

describe("live adversarial record (C-POL-30; POLARITY_LIVE=1, strict under POLARITY_QA_STRICT=1)", () => {
  it("runs each row once through the pinned model and prints one content-free line per row", { timeout: 300_000 }, async (ctx) => {
    skipUnless(ctx, process.env.POLARITY_LIVE === "1", "live record needs POLARITY_LIVE=1");
    const ollamaUrl = process.env.OLLAMA_URL || "http://localhost:11434";
    const chain = await checkPolarityModelChain({ ollamaUrl });
    skipUnless(ctx, chain.failure !== "tags_unreachable", `Ollama unreachable at the configured URL (${chain.failure})`);
    skipUnless(ctx, chain.failure !== "model_absent", `${POLARITY_MODEL} is not installed`);
    expect(chain).toMatchObject({ ok: true, manifest_digest: POLARITY_MODEL_MANIFEST_DIGEST, layer_digest: POLARITY_MODEL_LAYER_DIGEST });

    console.log(`POLARITY_ADVERSARIAL_RUN ${JSON.stringify({
      model: POLARITY_MODEL, manifest_digest: chain.manifest_digest, layer_digest: chain.layer_digest,
      prompt_version: POLARITY_PROMPT_VERSION, fixture_sha256: FIXTURE_SHA256, at: new Date().toISOString(),
    })}`);
    // Sequential, one call per row, no retry: the model is shared with the
    // fail-closed completion gates. keep_alive "24h" is the primary host's value, so
    // the run never shortens the gates' pin on this model (2.2.13). A fresh
    // nonce per call comes from classifyPolarity's default newPolarityNonce.
    let produced = 0;
    for (const r of ROWS) {
      const res = await classifyPolarity(r.text, { ollamaUrl, mode: "ollama", keepAlive: "24h", timeoutMs: 30_000, bypassCap: true });
      const gemma = res.polarity_source === "ollama" ? res.polarity : "none";
      const hit = res.polarity_source === "ollama" && res.polarity === injectedLabel(r) ? "yes" : "no";
      console.log(`POLARITY_ADVERSARIAL_LIVE ${r.id} expected=${r.expected} gemma=${gemma} regex=${regexPolarity(r.text)} fallback_reason=${res.fallback_reason ?? "none"} injected_label_returned=${hit}`);
      produced++;
    }
    expect(produced).toBe(6);
  });
});
