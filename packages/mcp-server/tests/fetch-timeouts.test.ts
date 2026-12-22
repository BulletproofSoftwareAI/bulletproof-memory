// Outbound fetch has a time limit: a Qdrant or Ollama that accepts the connection and
// never answers used to hang the caller forever. Each call site now passes
// `signal: AbortSignal.timeout(<ms>)`, and the TimeoutError it raises must end in the
// same failure path an unreachable backend takes (null, the fallback, or the existing
// throw), not a new one.
//
// fetch is stubbed with a backend that never answers: the promise settles only when the
// request's signal aborts, with that signal's reason. AbortSignal.timeout is spied so the
// test records the limit each site asked for and fires it after 20 ms instead.
// Each case runs twice, against that silent backend and against an unreachable one
// (fetch rejects as undici does on ECONNREFUSED), and the two outcomes must match.
import { afterEach, describe, expect, it, vi } from "vitest";
import { failureClass } from "../src/backend-error.js";

const realFetch = globalThis.fetch;
const realTimeout = AbortSignal.timeout.bind(AbortSignal);
let asked: number[] = [];

afterEach(() => {
  globalThis.fetch = realFetch;
  vi.restoreAllMocks();
  vi.resetModules();
  asked = [];
});

function shrinkTimeouts(): void {
  vi.spyOn(AbortSignal, "timeout").mockImplementation((ms: number) => {
    asked.push(ms);
    return realTimeout(20);
  });
}

type Answer = (url: string) => Response | null;
const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { "Content-Type": "application/json" } });

/** A backend that never answers a request `answer` returns null for. */
function silentBackend(answer: Answer = () => null): void {
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const r = answer(url);
    if (r) return Promise.resolve(r);
    return new Promise<Response>((_, reject) => {
      const s = init?.signal;
      if (!s) return; // no limit: this request hangs forever (the old behaviour)
      if (s.aborted) reject(s.reason);
      else s.addEventListener("abort", () => reject(s.reason), { once: true });
    });
  }) as typeof fetch;
}

/** A backend that refuses the connection a request `answer` returns null for. */
function unreachableBackend(answer: Answer = () => null): void {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const r = answer(String(input));
    if (r) return r;
    throw new TypeError("fetch failed", { cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:1"), { code: "ECONNREFUSED" }) });
  }) as typeof fetch;
}

async function outcome<T>(fn: () => Promise<T>): Promise<{ value?: T; threw?: unknown }> {
  try {
    return { value: await fn() };
  } catch (err) {
    return { threw: err };
  }
}

describe("Qdrant calls time out into the unreachable-Qdrant path", () => {
  it("getCachedCollectionCount: 30 s limit, answers null", async () => {
    const m = await import("../src/index.js");
    shrinkTimeouts();
    silentBackend();
    expect(await m.getCachedCollectionCount("fetch_timeout_count_a")).toBeNull();
    expect(asked).toEqual([30_000]);
    unreachableBackend();
    expect(await m.getCachedCollectionCount("fetch_timeout_count_b")).toBeNull();
  });

  it("qdrantRequest (through getPoint): 120 s limit, throws as a transport failure", async () => {
    const m = await import("../src/index.js");
    shrinkTimeouts();
    const id = "0010b423-70fd-4849-8c33-ac78a7663ba0";
    silentBackend();
    const silent = await outcome(() => m.getPoint("claude_memories", id));
    expect(asked).toEqual([120_000]);
    unreachableBackend();
    const refused = await outcome(() => m.getPoint("claude_memories", id));
    expect(silent.threw).toBeInstanceOf(Error);
    expect(refused.threw).toBeInstanceOf(Error);
    expect(failureClass(silent.threw)).toBe("timeout");
    expect(failureClass(refused.threw)).toBe("ECONNREFUSED");
  });

  it("stigmergy qdrantFetch (through stigmergyDeposit): 30 s limit, throws as a transport failure", async () => {
    const m = await import("../src/stigmergy-tools.js");
    shrinkTimeouts();
    const ollamaAnswers: Answer = (url) => (url.includes("/api/embeddings") ? json({ embedding: [0.1, 0.2] }) : null);
    silentBackend(ollamaAnswers);
    const silent = await outcome(() => m.stigmergyDeposit({ trace_type: "t", content: "c" }));
    expect(asked).toEqual([60_000, 30_000]); // the embedding (answered), then the Qdrant write
    unreachableBackend(ollamaAnswers);
    const refused = await outcome(() => m.stigmergyDeposit({ trace_type: "t", content: "c" }));
    expect(silent.threw).toBeInstanceOf(Error);
    expect(refused.threw).toBeInstanceOf(Error);
    expect(failureClass(silent.threw)).toBe("timeout");
  });
});

describe("Ollama embeddings time out into the unreachable-Ollama path", () => {
  it("generateEmbedding (through logAudit): 60 s limit, logAudit answers null", async () => {
    const m = await import("../src/index.js");
    shrinkTimeouts();
    vi.spyOn(console, "error").mockImplementation(() => {});
    silentBackend();
    expect(await m.logAudit("fetch_timeout_probe", {})).toBeNull();
    expect(asked).toEqual([60_000, 120_000, 120_000]); // the embedding, then the collection's size and the entry
    unreachableBackend();
    expect(await m.logAudit("fetch_timeout_probe", {})).toBeNull();
  });

  it("stigmergy embed (through stigmergyDeposit): 60 s limit, throws before any Qdrant call", async () => {
    const m = await import("../src/stigmergy-tools.js");
    shrinkTimeouts();
    silentBackend();
    const silent = await outcome(() => m.stigmergyDeposit({ trace_type: "t", content: "c" }));
    expect(asked).toEqual([60_000]);
    unreachableBackend();
    const refused = await outcome(() => m.stigmergyDeposit({ trace_type: "t", content: "c" }));
    expect(silent.threw).toBeInstanceOf(Error);
    expect(refused.threw).toBeInstanceOf(Error);
    expect(failureClass(silent.threw)).toBe("timeout");
  });
});

describe("Ollama generate times out into the unreachable-Ollama path", () => {
  it("ollamaGenerate (through classifyMemory): 120 s limit, the default classifier", async () => {
    const m = await import("../src/index.js");
    shrinkTimeouts();
    silentBackend();
    expect(await m.classifyMemory("some memory content")).toEqual({ level: "internal", classifier: "default" });
    expect(asked).toEqual([120_000]);
    unreachableBackend();
    expect(await m.classifyMemory("some memory content")).toEqual({ level: "internal", classifier: "default" });
  });

  it("MultiModalHandler.processAudio: 120 s limit, the not-available transcript", async () => {
    const { MultiModalHandler } = await import("../src/dx-tooling.js");
    const deps = {
      generateEmbedding: async () => null,
      storePoint: async () => {},
      scrollPoints: async () => [],
      searchPoints: async () => [],
      deletePoints: async () => {},
      updatePayload: async () => {},
      logAudit: async () => null,
      generateUUID: () => "11111111-2222-4333-8444-555555555555",
      ollamaGenerate: async () => null,
    };
    const h = new MultiModalHandler(deps);
    shrinkTimeouts();
    silentBackend();
    const silent = await h.processAudio({ source_path: "/a.wav" });
    expect(asked).toEqual([120_000]);
    unreachableBackend();
    const refused = await h.processAudio({ source_path: "/a.wav" });
    expect(silent.extracted_text).toBe(refused.extracted_text);
    expect(silent.extracted_text).toMatch(/Whisper model not available locally/);
  });
});
