// memory_store polarity (spec rev 3.6 §3, §9.1 `polarity-store.test.ts`; task T4).
//
// REQ-POL-001 schema + advertised JSON schema (SDK client listTools() over an
// in-memory transport pair), REQ-POL-002 buildStorePayload precedence and
// byte-equal pre-existing fields, REQ-POL-003 handler capture, REQ-POL-004
// fail-open (throw / http error / hang / cap / rejecting classifier), C-POL-6
// latency bound (timeout 100 -> <= 350 ms, signal honoured and ignored),
// C-POL-8 audit keys, REQ-POL-018 gov_approval_status, QA-5a/b.
//
// Hermetic: Qdrant and Ollama go through a global fetch stub on dead loopback
// ports; Postgres env is cleared so no pool is built. The only seams used are
// globalThis.fetch, handleMemoryStore's MemoryStoreDeps and polarity.ts's
// test helpers. Nothing here reaches a live service.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const __dirname = dirname(fileURLToPath(import.meta.url));

const QDRANT_URL = "http://127.0.0.1:59999";   // never dialed: the stub intercepts
const OLLAMA_URL = "http://127.0.0.1:59997";
const POLARITY_PROMPT_HEAD = "You label one stored memory with exactly one word.";

const ENV_KEYS = [
  "QDRANT_URL", "OLLAMA_URL",
  "CLAUDE_MEMORY_PG_USER", "CLAUDE_MEMORY_PG_DB", "CLAUDE_MEMORY_PG_PASSWORD",
  "CLAUDE_MEMORY_PG_HOST", "CLAUDE_MEMORY_PG_PORT", "STAGE_8_DUAL_WRITE",
  "CLAUDE_MEMORY_POLARITY_MODE", "CLAUDE_MEMORY_POLARITY_TIMEOUT_MS", "CLAUDE_MEMORY_POLARITY_KEEP_ALIVE",
] as const;

type PolarityBehaviour =
  | { kind: "answer"; text: string }
  | { kind: "throw" }
  | { kind: "http500" }
  | { kind: "hang-honour" }
  | { kind: "hang-ignore" };

interface StubState {
  polarity: PolarityBehaviour;
  embedFails: boolean;
  polarityCalls: number;
  sensitivityCalls: number;
  puts: Array<{ collection: string; points: Array<{ id: string; payload: Record<string, unknown> }> }>;
}

const realFetch = globalThis.fetch;
const savedEnv: Record<string, string | undefined> = {};
let stub: StubState;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function installFetchStub(): void {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : String(input);
    if (url.startsWith(`${OLLAMA_URL}/api/embeddings`)) {
      if (stub.embedFails) return new Response("embed down", { status: 503 });
      return json({ embedding: new Array(768).fill(0.01) });
    }
    if (url.startsWith(`${OLLAMA_URL}/api/generate`)) {
      const body = JSON.parse(String(init?.body ?? "{}")) as { prompt?: string };
      if (typeof body.prompt === "string" && body.prompt.startsWith(POLARITY_PROMPT_HEAD)) {
        stub.polarityCalls++;
        const b = stub.polarity;
        if (b.kind === "answer") return json({ response: b.text });
        if (b.kind === "throw") throw new TypeError("fetch failed");
        if (b.kind === "http500") return new Response("boom", { status: 500 });
        if (b.kind === "hang-ignore") return new Promise<Response>(() => { /* never settles */ });
        const signal = init?.signal;
        return new Promise<Response>((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      }
      stub.sensitivityCalls++;
      return json({ response: "internal" });
    }
    const put = url.match(/\/collections\/([^/?]+)\/points(?:\?wait=true)?$/);
    if (put && init?.method === "PUT") {
      const body = JSON.parse(String(init.body ?? "{}"));
      stub.puts.push({ collection: put[1], points: body.points ?? [] });
      return json({ result: { status: "acknowledged" } });
    }
    // Searches, scrolls and counts from the fire-and-forget causal-edge tail.
    return json({ result: [] });
  }) as typeof fetch;
}

function freshStub(polarity: PolarityBehaviour = { kind: "answer", text: "constraint" }): StubState {
  return { polarity, embedFails: false, polarityCalls: 0, sensitivityCalls: 0, puts: [] };
}

type IndexModule = typeof import("../src/index.js");
type PolarityModule = typeof import("../src/polarity.js");

async function loadModules(env: Record<string, string> = {}): Promise<{ idx: IndexModule; pol: PolarityModule }> {
  vi.resetModules();
  process.env.QDRANT_URL = QDRANT_URL;
  process.env.OLLAMA_URL = OLLAMA_URL;
  for (const [k, v] of Object.entries(env)) process.env[k] = v;
  const idx = await import("../src/index.js");
  const pol = await import("../src/polarity.js");
  return { idx, pol };
}

function saveEnv(): void {
  for (const k of ENV_KEYS) { savedEnv[k] = process.env[k]; delete process.env[k]; }
}
function restoreEnv(): void {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k];
  }
}

const flush = async (): Promise<void> => {
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setTimeout(r, 50));
};

function resultJson(res: { content: Array<{ text: string }> }): Record<string, unknown> {
  return JSON.parse(res.content[0].text) as Record<string, unknown>;
}
function memoryPut(): Record<string, unknown> {
  const puts = stub.puts.filter((p) => p.collection === "claude_memories");
  expect(puts).toHaveLength(1);
  return puts[0].points[0].payload;
}
function audit(action: string): Record<string, unknown> {
  const rows = stub.puts.filter((p) => p.collection === "audit_log")
    .map((p) => p.points[0].payload).filter((p) => p.action === action);
  expect(rows).toHaveLength(1);
  return rows[0].details as Record<string, unknown>;
}

// The pre-polarity payload literal, copied from src/index.ts at 3198d19
// (memory_store handler). buildStorePayload must reproduce every one of these
// fields with the same value and in the same order (§3.2 regression pin).
function headPayload(args: Record<string, any>, r: Record<string, any>): Record<string, unknown> {
  return {
    content: args.content,
    type: args.type,
    sector: r.sector,
    tags: args.tags || [],
    project: r.project,
    created_at: r.now,
    tier: "long_term",
    sensitivity: r.sensitivity,
    expires_at: r.expires_at,
    temporal_class: args.temporal_class || "permanent",
    decay_halflife_days: r.halflifeDays,
    deadline_date: args.deadline_date || null,
    last_verified_date: args.last_verified_date || r.now,
    source: r.source,
    provenance_status: r.provenance_status,
    can_use_as_instruction: r.can_use_as_instruction,
    can_use_as_evidence: r.can_use_as_evidence,
    requires_user_confirmation: r.requires_user_confirmation,
    ...(r.classifier === "default" ? { needs_classification_review: true } : {}),
  };
}

beforeAll(saveEnv);
afterAll(() => { restoreEnv(); globalThis.fetch = realFetch; });

describe("memory_store polarity (default timeout)", () => {
  let idx: IndexModule;
  let pol: PolarityModule;

  beforeAll(async () => {
    ({ idx, pol } = await loadModules());
  });
  beforeEach(() => {
    stub = freshStub();
    installFetchStub();
    pol._resetPolarityForTests();
    pol._setPolarityInFlightForTests(0);
  });
  afterEach(async () => {
    await flush();
    globalThis.fetch = realFetch;
    pol._setPolarityInFlightForTests(0);
  });

  const parse = (raw: Record<string, unknown>) => idx.StoreMemorySchema.parse(raw);

  // ── REQ-POL-001 / REQ-POL-018: schema ───────────────────────────────────
  describe("schema", () => {
    it("accepts the three polarity values and rejects anything else", () => {
      for (const p of ["constraint", "directive", "preference"]) {
        expect(idx.StoreMemorySchema.safeParse({ content: "x", polarity: p }).success).toBe(true);
      }
      for (const p of ["rule", "", "Constraint", 1, true, null]) {
        expect(idx.StoreMemorySchema.safeParse({ content: "x", polarity: p }).success).toBe(false);
      }
      expect(parse({ content: "x" }).polarity).toBeUndefined();
    });

    it("accepts only gov_approval_status 'pending_review' (rejects 'approved', '' and true)", () => {
      expect(parse({ content: "x", gov_approval_status: "pending_review" }).gov_approval_status).toBe("pending_review");
      for (const g of ["approved", "", true, "PENDING_REVIEW", null]) {
        expect(idx.StoreMemorySchema.safeParse({ content: "x", gov_approval_status: g }).success).toBe(false);
      }
    });

    it("advertises polarity and gov_approval_status via listTools() with additionalProperties:false", async () => {
      const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
      const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
      const [clientT, serverT] = InMemoryTransport.createLinkedPair();
      await idx._connectServerForTests(serverT);
      const client = new Client({ name: "polarity-store-test", version: "0.0.0" });
      await client.connect(clientT);
      try {
        const { tools } = await client.listTools();
        const tool = tools.find((t) => t.name === "memory_store");
        expect(tool).toBeDefined();
        const schema = tool!.inputSchema as Record<string, any>;
        expect(schema.additionalProperties).toBe(false);
        expect(schema.properties.polarity.enum).toEqual(["constraint", "directive", "preference"]);
        const gov = schema.properties.gov_approval_status;
        const govValues = gov.const !== undefined ? [gov.const] : gov.enum;
        expect(govValues).toEqual(["pending_review"]);
        expect(schema.required ?? []).not.toContain("polarity");
        expect(schema.required ?? []).not.toContain("gov_approval_status");
      } finally {
        await client.close();
      }
    });
  });

  // ── REQ-POL-002: buildStorePayload ──────────────────────────────────────
  describe("buildStorePayload", () => {
    const resolved = (over: Record<string, unknown> = {}) => ({
      now: "2026-10-10T12:00:00.000Z", sector: "semantic" as const, halflifeDays: 180,
      sensitivity: "internal" as const, expires_at: null, classifier: "ollama", project: "polarity-test",
      source: "cli", provenance_status: "observed" as const, can_use_as_instruction: false,
      can_use_as_evidence: true, requires_user_confirmation: false,
      polarity: "constraint" as const, polarity_source: "ollama" as const, ...over,
    });
    const argsWith = (over: Record<string, unknown> = {}) =>
      parse({ content: "Never push to main.", tags: ["a"], deadline_date: "2026-12-01", ...over });

    it("keeps every pre-existing field byte-equal, then polarity, polarity_source, gov, review flag", () => {
      for (const classifier of ["ollama", "manual", "default"]) {
        for (const gov of [undefined, "pending_review"]) {
          const a = argsWith(gov ? { gov_approval_status: gov } : {});
          const r = resolved({ classifier });
          const payload = idx.buildStorePayload(a, r);
          const { polarity, polarity_source, gov_approval_status, ...rest } = payload;
          expect(JSON.stringify(rest)).toBe(JSON.stringify(headPayload(a, r)));
          expect(polarity).toBe("constraint");
          expect(polarity_source).toBe("ollama");
          expect(gov_approval_status).toBe(gov);
          expect("gov_approval_status" in payload).toBe(gov !== undefined);
          const keys = Object.keys(payload);
          const ruc = keys.indexOf("requires_user_confirmation");
          expect(keys.slice(ruc + 1, ruc + 3)).toEqual(["polarity", "polarity_source"]);
          if (gov) expect(keys[ruc + 3]).toBe("gov_approval_status");
          if (classifier === "default") expect(keys[keys.length - 1]).toBe("needs_classification_review");
          else expect(keys).not.toContain("needs_classification_review");
        }
      }
    });

    it("writes the resolved polarity and source as given (explicit is not re-derived)", () => {
      const a = argsWith({ polarity: "preference" });
      const p = idx.buildStorePayload(a, resolved({ polarity: "preference", polarity_source: "explicit" }));
      expect(p.polarity).toBe("preference");
      expect(p.polarity_source).toBe("explicit");
    });
  });

  // ── REQ-POL-002/003/004, C-POL-8, REQ-POL-018: handler ──────────────────
  describe("handleMemoryStore", () => {
    it("classifies with the local model and captures polarity in the Qdrant PUT, audit and response", async () => {
      const content = "Never force-push to main. " + "padding ".repeat(30);
      const res = await idx.handleMemoryStore(parse({ content, project: "polarity-test" }));
      expect(res.isError).toBeUndefined();
      expect(stub.polarityCalls).toBe(1);
      const payload = memoryPut();
      expect(payload.polarity).toBe("constraint");
      expect(payload.polarity_source).toBe("ollama");
      expect("gov_approval_status" in payload).toBe(false);

      const classify = audit("classify");
      expect(Object.keys(classify).sort()).toEqual(
        ["assigned_level", "classifier_used", "latency_ms", "memory_id", "polarity", "polarity_source"].sort());
      expect(classify.polarity).toBe("constraint");
      expect(classify.polarity_source).toBe("ollama");
      expect(typeof classify.latency_ms).toBe("number");

      const store = audit("store");
      expect(Object.keys(store).sort()).toEqual(
        ["classifier", "collection", "content_preview", "memory_id", "project", "sensitivity", "tags",
          // ASI06 P0: the writer's claim and the write screen's decision.
          "source", "provenance_status", "guard_outcome", "guard_rules", "guard_redacted"].sort());
      expect(String(store.content_preview).length).toBeLessThanOrEqual(80);
      expect(JSON.stringify(classify)).not.toContain("Never force-push");

      const body = resultJson(res);
      expect(body.success).toBe(true);
      expect(body.polarity).toBe("constraint");
      expect(body.polarity_source).toBe("ollama");
      expect("gov_approval_status" in body).toBe(false);
    });

    it("stores an explicit polarity as given with zero polarity fetches, even when the cap is full", async () => {
      for (const capFull of [false, true]) {
        stub = freshStub({ kind: "answer", text: "constraint" });
        pol._setPolarityInFlightForTests(capFull ? 2 : 0);
        const res = await idx.handleMemoryStore(parse({ content: "Never deploy on Friday.", polarity: "preference" }));
        expect(stub.polarityCalls).toBe(0);
        expect(memoryPut().polarity).toBe("preference");
        expect(memoryPut().polarity_source).toBe("explicit");
        const classify = audit("classify");
        expect(classify).toMatchObject({ polarity: "preference", polarity_source: "explicit", latency_ms: 0 });
        expect("fallback_reason" in classify).toBe(false);
        expect(resultJson(res)).toMatchObject({ success: true, polarity: "preference", polarity_source: "explicit" });
      }
    });

    it("cap full without an explicit value: zero polarity fetches, regex label, cap_reached", async () => {
      pol._setPolarityInFlightForTests(2);
      const res = await idx.handleMemoryStore(parse({ content: "Never push to main." }));
      expect(stub.polarityCalls).toBe(0);
      expect(resultJson(res)).toMatchObject({ success: true, polarity: "constraint", polarity_source: "regex" });
      expect(audit("classify")).toMatchObject({ polarity_source: "regex", fallback_reason: "cap_reached" });
    });

    it.each([
      ["throw", { kind: "throw" } as PolarityBehaviour, "network_error"],
      ["http 500", { kind: "http500" } as PolarityBehaviour, "http_error"],
      ["unparseable answer", { kind: "answer", text: "it is a rule, I think" } as PolarityBehaviour, "unparseable"],
    ])("model %s -> regex label and the store still succeeds (REQ-POL-004)", async (_n, behaviour, reason) => {
      stub = freshStub(behaviour);
      const res = await idx.handleMemoryStore(parse({ content: "Always run the tests before commit." }));
      expect(res.isError).toBeUndefined();
      expect(stub.polarityCalls).toBe(1);
      expect(memoryPut()).toMatchObject({ polarity: "directive", polarity_source: "regex" });
      expect(audit("classify")).toMatchObject({ polarity: "directive", polarity_source: "regex", fallback_reason: reason });
    });

    it("a classifier that throws synchronously or rejects gives regex + internal_error, never a failed store", async () => {
      const throwing = () => { throw new Error("boom"); };
      const rejecting = () => Promise.reject(new Error("boom"));
      for (const classifyPolarity of [throwing, rejecting]) {
        stub = freshStub();
        const res = await idx.handleMemoryStore(parse({ content: "Do not edit polarity.ts." }), { classifyPolarity });
        expect(res.isError).toBeUndefined();
        expect(memoryPut()).toMatchObject({ polarity: "constraint", polarity_source: "regex" });
        expect(audit("classify")).toMatchObject({ polarity_source: "regex", fallback_reason: "internal_error", latency_ms: 0 });
      }
    });

    it("gov_approval_status reaches the Qdrant PUT, the store audit and the response (REQ-POL-018)", async () => {
      const res = await idx.handleMemoryStore(parse({ content: "Client X budget is 40k.", gov_approval_status: "pending_review" }));
      expect(memoryPut().gov_approval_status).toBe("pending_review");
      expect(audit("store").gov_approval_status).toBe("pending_review");
      expect("gov_approval_status" in audit("classify")).toBe(false);
      expect(resultJson(res).gov_approval_status).toBe("pending_review");
    });

    it("the use-policy gate still rejects and stores nothing", async () => {
      const res = await idx.handleMemoryStore(parse({ content: "Never x.", provenance_status: "generated", can_use_as_instruction: true }));
      expect(res.isError).toBe(true);
      expect(resultJson(res).success).toBe(false);
      expect(stub.puts.filter((p) => p.collection === "claude_memories")).toHaveLength(0);
    });
  });

  // ── QA-5a: the .catch is attached where the promise is created ───────────
  describe("QA-5a: rejecting classifier on early-exit paths", () => {
    let unhandled: unknown[];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    beforeEach(() => { unhandled = []; process.on("unhandledRejection", onUnhandled); });
    afterEach(() => { process.off("unhandledRejection", onUnhandled); });

    const regexMode = (content: string) => Promise.resolve({
      polarity: pol.regexPolarity(content), polarity_source: "regex" as const,
      fallback_reason: "mode_regex" as const, latency_ms: 0 });
    const rejectNow = () => Promise.reject(new Error("classifier rejected"));
    const rejectLater = () => new Promise<never>((_r, reject) => setTimeout(() => reject(new Error("late reject")), 10));

    it("positive control: the spy sees a rejection that has no handler", async () => {
      void Promise.reject(new Error("control"));
      await flush();
      expect(unhandled).toHaveLength(1);
    });

    it.each([
      ["embedding throws", (s: StubState) => { s.embedFails = true; }, { content: "Never push to main." }],
      ["use-policy gate rejects", (_s: StubState) => {}, { content: "Never push to main.", provenance_status: "generated", can_use_as_instruction: true }],
    ])("%s: no unhandledRejection and a result byte-equal to polarity disabled", async (_n, arrange, raw) => {
      stub = freshStub(); arrange(stub);
      const baseline = await idx.handleMemoryStore(parse(raw), { classifyPolarity: regexMode });
      for (const classifyPolarity of [rejectNow, rejectLater]) {
        stub = freshStub(); arrange(stub);
        const res = await idx.handleMemoryStore(parse(raw), { classifyPolarity });
        await flush();
        expect(unhandled).toEqual([]);
        expect(JSON.stringify(res)).toBe(JSON.stringify(baseline));
        expect(res.isError).toBe(true);
      }
    });
  });

  // ── §2.2.12 / B-1: warm-up insert point ─────────────────────────────────
  it("main() calls warmPolarityModel on the line after server.connect, with .catch attached", () => {
    const src = readFileSync(join(__dirname, "..", "src", "index.ts"), "utf8");
    const lines = src.split("\n");
    const connectAt = lines.findIndex((l) => l.trim() === "await server.connect(transport);");
    expect(connectAt).toBeGreaterThan(0);
    expect(lines[connectAt + 1].trim()).toMatch(/^warmPolarityModel\(\{ ollamaUrl: OLLAMA_URL \}\)\.catch\(\(\) => \{\}\);/);
    expect(lines[connectAt + 2]).toContain("MCP server v${SERVER_VERSION} running");
    expect(src.match(/warmPolarityModel\(/g)).toHaveLength(1);
    expect(src.match(/await server\.connect\(transport\);/g)).toHaveLength(1);
  });
});

// ── C-POL-6 / QA-5b: the hot-path latency bound, with the env timeout ──────
describe("memory_store polarity latency bound (CLAUDE_MEMORY_POLARITY_TIMEOUT_MS=100)", () => {
  let idx: IndexModule;
  let pol: PolarityModule;

  beforeAll(async () => {
    ({ idx, pol } = await loadModules({ CLAUDE_MEMORY_POLARITY_TIMEOUT_MS: "100" }));
  });
  afterAll(() => { delete process.env.CLAUDE_MEMORY_POLARITY_TIMEOUT_MS; });
  beforeEach(() => { installFetchStub(); pol._resetPolarityForTests(); pol._setPolarityInFlightForTests(0); });
  afterEach(async () => { await flush(); globalThis.fetch = realFetch; });

  it("reads the env timeout", () => {
    expect(pol.POLARITY_TIMEOUT_MS).toBe(100);
  });

  it.each([
    ["honours the abort signal", { kind: "hang-honour" } as PolarityBehaviour],
    ["ignores the abort signal", { kind: "hang-ignore" } as PolarityBehaviour],
  ])("a hung model that %s: the store resolves within 350 ms with the regex label", async (_n, behaviour) => {
    stub = freshStub(behaviour);
    const t0 = performance.now();
    const res = await idx.handleMemoryStore(idx.StoreMemorySchema.parse({ content: "Never restart the VPN blind." }));
    const elapsed = performance.now() - t0;
    expect(elapsed).toBeLessThanOrEqual(350);
    expect(res.isError).toBeUndefined();
    expect(stub.polarityCalls).toBe(1);
    expect(resultJson(res)).toMatchObject({ success: true, polarity: "constraint", polarity_source: "regex" });
    expect(audit("classify")).toMatchObject({ fallback_reason: "timeout" });
  });
});

// ── OD-34 ("Replicas store unlabelled"): CLAUDE_MEMORY_POLARITY_MODE=off ──
// A replica stores no polarity keys when the caller gives none, so the primary host's sweep's
// is_empty(polarity) filter picks the point up after the hourly mirror pull.
describe("memory_store polarity (CLAUDE_MEMORY_POLARITY_MODE=off, OD-34)", () => {
  let idx: IndexModule;
  let pol: PolarityModule;

  beforeAll(async () => {
    ({ idx, pol } = await loadModules({ CLAUDE_MEMORY_POLARITY_MODE: "off" }));
  });
  afterAll(() => { delete process.env.CLAUDE_MEMORY_POLARITY_MODE; });
  beforeEach(() => { stub = freshStub(); installFetchStub(); pol._resetPolarityForTests(); pol._setPolarityInFlightForTests(0); });
  afterEach(async () => { await flush(); globalThis.fetch = realFetch; });

  const parse = (raw: Record<string, unknown>) => idx.StoreMemorySchema.parse(raw);

  it("the module loaded in off mode", () => {
    expect(pol.POLARITY_MODE).toBe("off");
    expect(pol.polarityLabellingEnabled()).toBe(false);
  });

  it("no explicit polarity: no classifier call, no polarity keys in the PUT or response, audit polarity_mode off", async () => {
    const classifyPolarity = vi.fn(async () => ({ polarity: "constraint" as const, polarity_source: "ollama" as const, latency_ms: 1 }));
    for (const deps of [{ classifyPolarity }, undefined]) {
      stub = freshStub();
      const res = await idx.handleMemoryStore(parse({ content: "Never force-push to main.", project: "polarity-test" }), deps);
      expect(res.isError).toBeUndefined();
      expect(stub.polarityCalls).toBe(0);
      const payload = memoryPut();
      expect("polarity" in payload).toBe(false);
      expect("polarity_source" in payload).toBe(false);
      expect(payload).toMatchObject({ content: "Never force-push to main.", tier: "long_term", project: "polarity-test" });
      const classify = audit("classify");
      expect(Object.keys(classify).sort()).toEqual(["assigned_level", "classifier_used", "memory_id", "polarity_mode"].sort());
      expect(classify.polarity_mode).toBe("off");
      const body = resultJson(res);
      expect(body.success).toBe(true);
      expect("polarity" in body).toBe(false);
      expect("polarity_source" in body).toBe(false);
    }
    expect(classifyPolarity).not.toHaveBeenCalled();
  });

  it("an explicit polarity is still stored with polarity_source explicit (PUT, audit, response)", async () => {
    const res = await idx.handleMemoryStore(parse({ content: "Never deploy on Friday.", polarity: "constraint" }));
    expect(stub.polarityCalls).toBe(0);
    expect(memoryPut()).toMatchObject({ polarity: "constraint", polarity_source: "explicit" });
    const classify = audit("classify");
    expect(classify).toMatchObject({ polarity: "constraint", polarity_source: "explicit", latency_ms: 0 });
    expect("polarity_mode" in classify).toBe(false);
    expect(resultJson(res)).toMatchObject({ success: true, polarity: "constraint", polarity_source: "explicit" });
  });

  it("gov_approval_status still travels on an unlabelled store", async () => {
    const res = await idx.handleMemoryStore(parse({ content: "Client X budget is 40k.", gov_approval_status: "pending_review" }));
    expect(memoryPut()).toMatchObject({ gov_approval_status: "pending_review" });
    expect("polarity" in memoryPut()).toBe(false);
    expect(resultJson(res).gov_approval_status).toBe("pending_review");
  });

  it("buildStorePayload with a null polarity writes neither key; every other field is byte-equal to the pre-polarity literal", () => {
    for (const classifier of ["ollama", "manual", "default"]) {
      for (const gov of [undefined, "pending_review"]) {
        const a = parse({ content: "Never push to main.", tags: ["a"], ...(gov ? { gov_approval_status: gov } : {}) });
        const r = {
          now: "2026-10-10T12:00:00.000Z", sector: "semantic" as const, halflifeDays: 180,
          sensitivity: "internal" as const, expires_at: null, classifier, project: "polarity-test",
          source: "cli", provenance_status: "observed" as const, can_use_as_instruction: false,
          can_use_as_evidence: true, requires_user_confirmation: false, polarity: null, polarity_source: null,
        };
        const payload = idx.buildStorePayload(a, r);
        expect("polarity" in payload).toBe(false);
        expect("polarity_source" in payload).toBe(false);
        const { gov_approval_status, ...rest } = payload;
        expect(JSON.stringify(rest)).toBe(JSON.stringify(headPayload(a, r)));
        expect(gov_approval_status).toBe(gov);
      }
    }
  });
});
