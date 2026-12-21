// AMG P2 item 14: every path that sends memory text to an Ollama model checks the pin
// (src/model-pin.ts ollamaPinFor / checkOllamaPin), not only index.ts's own two calls.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { _resetOllamaPinsForTests, ollamaPinFor } from "../src/model-pin.js";
import { ollamaEmbedder } from "../src/memgraph-link-import.js";

const SRC = join(__dirname, "..", "src");
const PIN_A = "a".repeat(64);
const PIN_B = "b".repeat(64);
// polarity.ts has its own pinned model and digest check (spec section 6).
const OWN_CHECK = new Set(["polarity.ts"]);
const E = process.env;

describe("coverage: no Ollama model call without a pin check", () => {
  it("every src file that POSTs to /api/embeddings or /api/generate checks a pin first", () => {
    const offenders: string[] = [];
    for (const f of readdirSync(SRC).filter((n) => n.endsWith(".ts"))) {
      if (OWN_CHECK.has(f)) continue;
      const lines = readFileSync(join(SRC, f), "utf8").split("\n");
      lines.forEach((l, i) => {
        if (!/fetch\(`[^`]*\/api\/(embeddings|generate)`/.test(l)) return;
        const before = lines.slice(Math.max(0, i - 6), i).join("\n");
        if (!/checkOllamaPin\(|embedPin\.check\(\)|classifierPin\.check\(\)/.test(before)) offenders.push(`${f}:${i + 1}`);
      });
    }
    expect(offenders).toEqual([]);
  });
});

describe("ollamaPinFor", () => {
  const env = { EMBED_MODEL: "nomic-embed-text", EMBED_MODEL_DIGEST: PIN_A, CLAUDE_MEMORY_CLASSIFIER_MODEL: "llama3.2:3b", CLASSIFIER_MODEL_DIGEST: PIN_B } as NodeJS.ProcessEnv;
  beforeEach(() => _resetOllamaPinsForTests());
  afterEach(() => { vi.unstubAllGlobals(); _resetOllamaPinsForTests(); });

  it("maps EMBED_MODEL to EMBED_MODEL_DIGEST, the classifier model to CLASSIFIER_MODEL_DIGEST, others unpinned", () => {
    expect(ollamaPinFor("http://o:11434", "nomic-embed-text:latest", env).expected).toBe(`sha256:${PIN_A}`);
    expect(ollamaPinFor("http://o:11434", "llama3.2:3b", env).expected).toBe(`sha256:${PIN_B}`);
    expect(ollamaPinFor("http://o:11434", "whisper", env).pinned).toBe(false);
  });

  it("the Memgraph link importer's embedder refuses a mismatched model and sends it no text", async () => {
    const saved = { m: E.EMBED_MODEL, d: E.EMBED_MODEL_DIGEST };
    E.EMBED_MODEL = "nomic-embed-text";
    E.EMBED_MODEL_DIGEST = PIN_A;
    const calls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (u: unknown) => {
      calls.push(String(u));
      if (String(u).endsWith("/api/tags")) return new Response(JSON.stringify({ models: [{ name: "nomic-embed-text:latest", digest: PIN_B }] }), { status: 200 });
      return new Response(JSON.stringify({ embedding: [0.1, 0.2] }), { status: 200 });
    }));
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(ollamaEmbedder("http://o:11434", "nomic-embed-text")("some memory text")).rejects.toThrow(/does not match EMBED_MODEL_DIGEST \(mismatch\)/);
      expect(calls.some((c) => c.endsWith("/api/embeddings"))).toBe(false);
    } finally {
      spy.mockRestore();
      if (saved.m === undefined) delete E.EMBED_MODEL; else E.EMBED_MODEL = saved.m;
      if (saved.d === undefined) delete E.EMBED_MODEL_DIGEST; else E.EMBED_MODEL_DIGEST = saved.d;
    }
  });
});
