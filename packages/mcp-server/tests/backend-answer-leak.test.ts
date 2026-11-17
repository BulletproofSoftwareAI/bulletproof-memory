// Independent review 3, finding (HIGH): a SUCCESSFUL answer can carry the credential too.
//
// Round 2 kept a remote's text out of errors for non-2xx answers and transport failures.
// A remote that received a credential can as well answer 2xx with a body that is not
// JSON and begins with that credential: Node's SyntaxError then quotes the body
// (`Unexpected token 'S', "Sk-0123456"... is not valid JSON`), and that message reached
// MCP tool results (memory_store) and startup logs. A well-formed body of an unexpected
// shape is the second form: a point id, a count, a job id, a job status, a log entry
// uuid that is the credential flowed back to the caller as if it were an answer.
//
// Every backend kind is checked both ways, against real local listeners on 127.0.0.1
// (an HTTP server that echoes the key it received; a PostgreSQL wire fake that accepts
// the cleartext password and then answers a query with it). Expected: a fixed
// vocabulary only (src/backend-error.ts), and the credential in no error, no tool
// result and no log line. Backends that receive no credential (Ollama, Rekor) are held
// to the same rule: their text is still kept out.

import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import { createServer as createHttpServer, type Server, type IncomingMessage } from "node:http";
import { createServer as createTcpServer, type Server as TcpServer, type Socket } from "node:net";
import type { AddressInfo } from "node:net";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { a2aHarness, httpResult, JOB_ID, TARGET_CARD, type HarnessOptions } from "./helpers/a2a-harness.js";

const SECRET = `Sk-${randomBytes(16).toString("hex")}`;

/** Fail when `text` holds the secret, its case-folded form, or its first or last 6 characters. */
function expectNoLeak(text: string): void {
  const t = text.toLowerCase();
  const s = SECRET.toLowerCase();
  expect(t.includes(s), "the secret").toBe(false);
  expect(t.includes(s.slice(0, 6)), "the secret's first 6 characters").toBe(false);
  expect(t.includes(s.slice(-6)), "the secret's last 6 characters").toBe(false);
}

// ---------------------------------------------------------------------------
// The HTTP listener: every answer is chosen by the test, and may echo the key it got.
// ---------------------------------------------------------------------------
type Answer = { status: number; body: string };
type Responder = (method: string, path: string, got: string) => Answer | null;

let http: Server;
let httpUrl = "";
let httpHits = 0;
let respond: Responder = () => null;
const EMBEDDING = new Array(768).fill(0.001);

const json = (v: unknown, status = 200): Answer => ({ status, body: JSON.stringify(v) });
/** A body that is not JSON and begins with the credential the server received. */
const malformed = (got: string): Answer => ({ status: 200, body: `${got} ${got.toUpperCase()} ${got.slice(0, 8)} {"result":` });
/** What the server received, or (a server that received nothing) the secret itself. */
const keyOf = (req: IncomingMessage) => String(req.headers["api-key"] ?? req.headers["x-api-key"] ?? "") || SECRET;

beforeAll(async () => {
  http = createHttpServer((req, res) => {
    httpHits++;
    const got = keyOf(req);
    req.resume();
    req.on("end", () => {
      const path = req.url ?? "/";
      let a = respond(req.method ?? "GET", path, got);
      if (a === null) {
        // Defaults: a working Ollama and a Qdrant that accepts every write.
        if (path.startsWith("/api/embeddings")) a = json({ embedding: EMBEDDING });
        else if (path.startsWith("/api/generate")) a = json({ response: "internal" });
        else a = json({ status: "ok", time: 0, result: { operation_id: 1, status: "completed" } });
      }
      res.writeHead(a.status, { "content-type": "application/json" });
      res.end(a.body);
    });
  });
  await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
  httpUrl = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await new Promise<void>((r) => http.close(() => r()));
});

// ---------------------------------------------------------------------------
// Capture: stdout, stderr and the console while `fn` runs.
// ---------------------------------------------------------------------------
async function captured<T>(fn: () => Promise<T>): Promise<{ value?: T; err?: unknown; out: string }> {
  const lines: string[] = [];
  const keep = (...a: unknown[]) => {
    lines.push(a.map((x) => (x instanceof Error ? `${x.name}: ${x.message} ${x.stack ?? ""} ${String((x as { cause?: unknown }).cause ?? "")}` : typeof x === "string" ? x : JSON.stringify(x))).join(" "));
  };
  const spies = [
    vi.spyOn(console, "error").mockImplementation(keep),
    vi.spyOn(console, "warn").mockImplementation(keep),
    vi.spyOn(console, "log").mockImplementation(keep),
    vi.spyOn(console, "info").mockImplementation(keep),
    vi.spyOn(process.stderr, "write").mockImplementation(((c: unknown) => { keep(String(c)); return true; }) as never),
    vi.spyOn(process.stdout, "write").mockImplementation(((c: unknown) => { keep(String(c)); return true; }) as never),
  ];
  try {
    return { value: await fn(), out: lines.join("\n") };
  } catch (err) {
    return { err, out: lines.join("\n") };
  } finally {
    for (const s of spies) s.mockRestore();
  }
}
const errText = (e: unknown) =>
  e instanceof Error ? `${e.name} ${e.message} ${e.stack ?? ""} ${JSON.stringify(e)} ${String((e as { cause?: unknown }).cause ?? "")}` : JSON.stringify(e ?? null);

/** Everything a caller or an operator could see from one call. */
function expectNothingLeaked(r: { value?: unknown; err?: unknown; out: string }): void {
  expectNoLeak(errText(r.err));
  expectNoLeak(JSON.stringify(r.value ?? null));
  expectNoLeak(r.out);
}

const saved: Record<string, string | undefined> = {};
function setEnv(vars: Record<string, string>): void {
  for (const [k, v] of Object.entries(vars)) {
    if (!(k in saved)) saved[k] = process.env[k];
    process.env[k] = v;
  }
}
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
    delete saved[k];
  }
  respond = () => null;
  vi.resetModules();
});

function serverEnv(): void {
  setEnv({ QDRANT_URL: httpUrl, OLLAMA_URL: httpUrl, OLLAMA_HOST: httpUrl, QDRANT_API_KEY: SECRET, CLAUDE_MEMORY_POLARITY_MODE: "off" });
}

/** One MCP tool call through the real server, over an in-memory transport. */
async function callTool(name: string, args: Record<string, unknown>): Promise<string> {
  const idx = await import("../src/index.js");
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await idx._connectServerForTests(serverT);
  const client = new Client({ name: "backend-answer-leak", version: "0.0.0" });
  await client.connect(clientT);
  try {
    const res = (await client.callTool({ name, arguments: args })) as { content?: Array<{ text?: string }> };
    return (res.content ?? []).map((c) => c.text ?? "").join("\n");
  } finally {
    await client.close();
  }
}

const POINT_ID = "0010b423-70fd-4849-8c33-ac78a7663ba0";

// ---------------------------------------------------------------------------
// The PostgreSQL wire fake: accepts the cleartext password, then answers every query
// either with a json column whose text is the password (the driver cannot parse it:
// its SyntaxError quotes the value) or with an ErrorResponse quoting the password.
// ---------------------------------------------------------------------------
type PgMode = "unparseable-row" | "query-error" | "text-row" | "json-escaped-row" | "text-row-qdrant-key" | "ordinary-row" | "command-tag";
/** The well-formed rows (section 3): set before SPECIAL exists, so read lazily. */
let pgRowCredential: () => string = () => "";
let pg: TcpServer;
let pgPort = 0;
let pgMode: PgMode = "unparseable-row";
let pgPasswordsSeen: string[] = [];
let pgQueries = 0;

function msg(type: string, body: Buffer): Buffer {
  const head = Buffer.alloc(5);
  head.write(type, 0);
  head.writeInt32BE(body.length + 4, 1);
  return Buffer.concat([head, body]);
}
const int32 = (n: number) => { const b = Buffer.alloc(4); b.writeInt32BE(n); return b; };
const int16 = (n: number) => { const b = Buffer.alloc(2); b.writeInt16BE(n); return b; };
const cstr = (s: string) => Buffer.from(`${s}\0`);

function pgAnswer(password: string, extended: boolean): Buffer {
  const parts: Buffer[] = [];
  if (pgMode === "query-error") {
    parts.push(msg("E", Buffer.concat([cstr("SERROR"), cstr("VERROR"), cstr("C42P01"), cstr(`Mrelation "${password}" does not exist`), cstr(`Dthe password was ${password.toUpperCase()}`), cstr(`Hdid you mean ${password.slice(0, 8)}`), Buffer.from("\0")])));
  } else if (pgMode === "command-tag") {
    // No rows: the command tag's row count is the password (an all-digit one).
    if (extended) parts.push(msg("1", Buffer.alloc(0)), msg("2", Buffer.alloc(0)), msg("n", Buffer.alloc(0)));
    parts.push(msg("C", cstr(`UPDATE ${password}`)));
  } else if (pgMode !== "unparseable-row") {
    // Three well-formed columns: id (text, OID 25), content (text), payload (json, OID 114).
    if (extended) parts.push(msg("1", Buffer.alloc(0)), msg("2", Buffer.alloc(0)));
    const col = (name: string, oid: number) => Buffer.concat([cstr(name), int32(0), int16(0), int32(oid), int16(-1), int32(-1), int16(0)]);
    parts.push(msg("T", Buffer.concat([int16(3), col("id", 25), col("content", 25), col("payload", 114)])));
    const cred = pgMode === "text-row-qdrant-key" ? pgRowCredential() : password;
    const escaped = [...cred].map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`).join("");
    const [content, payload] =
      pgMode === "ordinary-row" ? ["an ordinary cold memory", "{}"]
        : pgMode === "json-escaped-row" ? ["a cold memory", `{"note":"${escaped}"}`]
          : [`a cold memory: ${cred}`, "{}"];
    const cells = [POINT_ID, content, payload].map((v) => { const b = Buffer.from(v); return Buffer.concat([int32(b.length), b]); });
    parts.push(msg("D", Buffer.concat([int16(3), ...cells])));
    parts.push(msg("C", cstr("SELECT 1")));
  } else {
    if (extended) parts.push(msg("1", Buffer.alloc(0)), msg("2", Buffer.alloc(0)));
    // One column, json (OID 114), text format.
    parts.push(msg("T", Buffer.concat([int16(1), cstr("payload"), int32(0), int16(0), int32(114), int16(-1), int32(-1), int16(0)])));
    const cell = Buffer.from(`${password} ${password.toUpperCase()}`);
    parts.push(msg("D", Buffer.concat([int16(1), int32(cell.length), cell])));
    parts.push(msg("C", cstr("SELECT 1")));
  }
  parts.push(msg("Z", Buffer.from("I")));
  return Buffer.concat(parts);
}

function servePg(sock: Socket): void {
  let buf = Buffer.alloc(0);
  let started = false;
  let password = "";
  sock.on("data", (d) => {
    buf = Buffer.concat([buf, d]);
    for (;;) {
      if (!started) {
        if (buf.length < 8) return;
        const len = buf.readInt32BE(0);
        if (buf.length < len) return;
        const code = buf.readInt32BE(4);
        buf = buf.subarray(len);
        if (code === 80877103) { sock.write("N"); continue; } // SSLRequest: no TLS
        started = true;
        sock.write(msg("R", int32(3))); // AuthenticationCleartextPassword
        continue;
      }
      if (buf.length < 5) return;
      const len = buf.readInt32BE(1);
      if (buf.length < len + 1) return;
      const type = String.fromCharCode(buf[0]);
      const body = buf.subarray(5, len + 1);
      buf = buf.subarray(len + 1);
      if (type === "p") {
        password = body.toString("utf8").replace(/\0$/, "");
        pgPasswordsSeen.push(password);
        sock.write(Buffer.concat([
          msg("R", int32(0)), // AuthenticationOk
          msg("S", Buffer.concat([cstr("server_version"), cstr("16.0")])),
          msg("S", Buffer.concat([cstr("client_encoding"), cstr("UTF8")])),
          msg("S", Buffer.concat([cstr("standard_conforming_strings"), cstr("on")])),
          msg("S", Buffer.concat([cstr("integer_datetimes"), cstr("on")])),
          msg("K", Buffer.concat([int32(1), int32(2)])),
          msg("Z", Buffer.from("I")),
        ]));
      } else if (type === "Q") {
        pgQueries++;
        sock.write(pgAnswer(password, false));
      } else if (type === "S") {
        pgQueries++;
        sock.write(pgAnswer(password, true));
      } else if (type === "X") {
        sock.end();
        return;
      }
    }
  });
  sock.on("error", () => {});
}

beforeAll(async () => {
  pg = createTcpServer(servePg);
  await new Promise<void>((r) => pg.listen(0, "127.0.0.1", r));
  pgPort = (pg.address() as AddressInfo).port;
});
afterAll(async () => {
  await new Promise<void>((r) => pg.close(() => r()));
});

function pgEnv(mode: PgMode): void {
  pgMode = mode;
  pgPasswordsSeen = [];
  pgQueries = 0;
  setEnv({
    CLAUDE_MEMORY_PG_HOST: "127.0.0.1",
    CLAUDE_MEMORY_PG_PORT: String(pgPort),
    CLAUDE_MEMORY_PG_USER: "memory",
    CLAUDE_MEMORY_PG_DB: "memory",
    CLAUDE_MEMORY_PG_PASSWORD: SECRET,
  });
}

// ---------------------------------------------------------------------------
// The calls, per backend kind
// ---------------------------------------------------------------------------
const pkgDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const proofRoot = mkdtempSync(join(tmpdir(), "bpm-answer-leak-"));
afterAll(() => rmSync(proofRoot, { recursive: true, force: true }));

async function rekorBatch(): Promise<unknown> {
  const { proofConfigFromEnv } = await import("../src/proof-config.js");
  const { initGuardrailProofs } = await import("../src/guardrail-proofs.js");
  const cfg = proofConfigFromEnv({ PROOF_STATE_DIR: join(proofRoot, randomUUID()), REKOR_URL: httpUrl }, pkgDir);
  const engine = await initGuardrailProofs({ ...cfg, policyVersion: "1.0.0" });
  const req = { tool_name: "memory_store", args_hash: "ab".repeat(32), session_id: "s1", timestamp: new Date().toISOString() };
  const h1 = engine.preProof(req);
  engine.postProof({ h1, operation_id: randomUUID(), hook_log: { pre_hook_ran: true, post_hook_ran: true, policy_checks: [], duration_ms: 1 }, policy_decision: "ALLOW", req });
  const batch = await engine.batchAndPublish();
  const proofs = engine.getStats();
  return { batch, proofs };
}

async function gatewayTransport(path: string): Promise<unknown> {
  const { createGatewayRequest } = await import("../src/advanced-memory.js");
  return createGatewayRequest({ baseUrl: httpUrl, apiKey: SECRET })("POST", path, { prompt: "p" });
}

async function bridgeDelegate(options: HarnessOptions): Promise<unknown> {
  const { A2AProtocolBridge } = await import("../src/advanced-memory.js");
  const h = a2aHarness(options);
  const bridge = new A2AProtocolBridge(h.deps, h.poll, h.gateway);
  const result = await bridge.delegateTask(TARGET_CARD.id, "code_review", {}, "medium", null);
  return { result, records: h.storedPoints.map((p) => p.payload), audits: h.audits };
}

/** The real gateway transport, behind the bridge (no fake between them). */
async function bridgeOverRealTransport(): Promise<unknown> {
  const { A2AProtocolBridge, createGatewayRequest } = await import("../src/advanced-memory.js");
  const h = a2aHarness({});
  h.deps.gatewayRequest = createGatewayRequest({ baseUrl: httpUrl, apiKey: SECRET });
  const bridge = new A2AProtocolBridge(h.deps, h.poll, h.gateway);
  const result = await bridge.delegateTask(TARGET_CARD.id, "code_review", {}, "medium", null);
  return { result, records: h.storedPoints.map((p) => p.payload), audits: h.audits };
}

async function coldTier(): Promise<unknown> {
  const m = await import("../src/postgres-cold.js");
  m.setPoolForTests(null);
  const out: unknown[] = [];
  try {
    out.push(await m.getColdRow(POINT_ID));
    out.push(await m.searchColdPostgresOutcome("leak probe", {}));
    out.push(await m.scanColdPolarity(null, 10));
  } finally {
    await m.__closePoolForTests();
  }
  return out;
}

type Case = { name: string; arrange: () => void; act: () => Promise<unknown>; reached: () => boolean };

let hitsBefore = 0;
const httpReached = () => httpHits > hitsBefore;

// ---------------------------------------------------------------------------
// 1. A 2xx answer whose body is not JSON and begins with the credential.
// ---------------------------------------------------------------------------
const MALFORMED_CASES: Case[] = [
  {
    name: "Qdrant, the server's qdrantRequest: the memory_store tool result",
    arrange: () => { serverEnv(); respond = (m, p, got) => (p.startsWith("/collections/") ? malformed(got) : null); },
    act: () => callTool("memory_store", { content: "a leak probe", type: "fact", sensitivity: "internal" }),
    reached: httpReached,
  },
  {
    name: "Qdrant, the server's qdrantRequest: getPoint, getPointsByIds, the collection count",
    arrange: () => { serverEnv(); respond = (m, p, got) => (p.startsWith("/collections/") ? malformed(got) : null); },
    act: async () => {
      const m = await import("../src/index.js");
      const out: unknown[] = [];
      for (const f of [
        () => m.getPoint("claude_memories", POINT_ID),
        () => m.getPointsByIds("claude_memories", [POINT_ID]),
        () => m.getCachedCollectionCount("memories_hot"),
      ]) {
        try { out.push(await f()); } catch (e) { out.push(errText(e)); }
      }
      return out;
    },
    reached: httpReached,
  },
  {
    name: "Qdrant, the stigmergy tools",
    arrange: () => { serverEnv(); respond = (m, p, got) => (p.startsWith("/collections/") ? malformed(got) : null); },
    act: async () => {
      const m = await import("../src/stigmergy-tools.js");
      const out: unknown[] = [];
      for (const f of [
        () => m.stigmergyDeposit({ trace_type: "t", content: "c" }),
        () => m.stigmergySense({ query: "q" } as never),
        () => m.stigmergyDecay({ decay_rate: 0.5 }),
      ]) {
        try { out.push(await f()); } catch (e) { out.push(errText(e)); }
      }
      return out;
    },
    reached: httpReached,
  },
  {
    name: "A2A gateway, the transport: a 202 whose body is not JSON",
    arrange: () => { respond = (m, p, got) => ({ ...malformed(got), status: 202 }); },
    act: () => gatewayTransport("/a2a/agents/x/invoke"),
    reached: httpReached,
  },
  {
    name: "A2A gateway, the bridge over the real transport: invoke and poll answer non-JSON",
    arrange: () => { respond = (m, p, got) => (m === "POST" ? { status: 202, body: JSON.stringify({ job_id: JOB_ID, status: "pending" }) } : malformed(got)); },
    act: () => bridgeOverRealTransport(),
    reached: httpReached,
  },
  {
    name: "Rekor (no credential sent): batchAndPublish",
    arrange: () => { respond = (m, p, got) => (p.startsWith("/api/v1/log/entries") ? { ...malformed(got), status: 201 } : null); },
    act: () => rekorBatch(),
    reached: httpReached,
  },
  {
    name: "Ollama embeddings (no credential sent): memory_store and stigmergy_deposit",
    arrange: () => { serverEnv(); respond = (m, p, got) => (p.startsWith("/api/embeddings") ? malformed(got) : null); },
    act: async () => {
      const out: unknown[] = [await callTool("memory_store", { content: "a leak probe", type: "fact", sensitivity: "internal" })];
      const s = await import("../src/stigmergy-tools.js");
      try { out.push(await s.stigmergyDeposit({ trace_type: "t", content: "c" })); } catch (e) { out.push(errText(e)); }
      return out;
    },
    reached: httpReached,
  },
  {
    name: "PostgreSQL, the cold tier: a row the driver cannot parse (a json column holding the password)",
    arrange: () => pgEnv("unparseable-row"),
    act: () => coldTier(),
    reached: () => pgPasswordsSeen.includes(SECRET) && pgQueries > 0,
  },
];

describe("a 2xx answer whose body is not JSON and begins with the credential", () => {
  it.each(MALFORMED_CASES.map((c) => [c.name, c] as const))("%s", async (_name, c) => {
    c.arrange();
    hitsBefore = httpHits;
    const r = await captured(c.act);
    expect(c.reached(), "the backend was really asked").toBe(true);
    expectNothingLeaked(r);
  });

  it("the memory_store result names the failure in the fixed vocabulary", async () => {
    serverEnv();
    respond = (m, p, got) => (p.startsWith("/collections/") ? malformed(got) : null);
    const r = await captured(() => callTool("memory_store", { content: "a leak probe", type: "fact", sensitivity: "internal" }));
    expect(r.value).toMatch(/^Error storing memory: Qdrant error: 200 malformed answer \(PUT \/collections\/[a-z_]+\/points\)$/);
  });

  it("a server's Qdrant helper error is a BackendError with the 'malformed answer' class", async () => {
    serverEnv();
    respond = (m, p, got) => (p.startsWith("/collections/") ? malformed(got) : null);
    const m = await import("../src/index.js");
    const { BackendError } = await import("../src/backend-error.js");
    const err = await m.getPoint("claude_memories", POINT_ID).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BackendError);
    expect((err as InstanceType<typeof BackendError>).failure).toBe("malformed answer");
  });
});

// ---------------------------------------------------------------------------
// 2. A well-formed 2xx body of an unexpected shape that carries the credential.
// ---------------------------------------------------------------------------
const qdrantEnvelope = (result: unknown) => json({ status: "ok", time: 0, result });

const SHAPE_CASES: Case[] = [
  {
    name: "Qdrant, the server's qdrantRequest: a point id, a count and a collection list that are the key",
    arrange: () => {
      serverEnv();
      respond = (m, p, got) => {
        if (p.startsWith("/collections/claude_memories/points")) return qdrantEnvelope([{ id: got, payload: {} }]);
        if (/^\/collections\/[a-z_]+$/.test(p)) return qdrantEnvelope({ points_count: got, status: got });
        return null;
      };
    },
    act: async () => {
      const m = await import("../src/index.js");
      const out: unknown[] = [];
      for (const f of [
        () => m.getPoint("claude_memories", POINT_ID),
        () => m.getPointsByIds("claude_memories", [POINT_ID]),
        () => m.getCachedCollectionCount("memories_hot"),
      ]) {
        try { out.push(await f()); } catch (e) { out.push(errText(e)); }
      }
      return out;
    },
    reached: httpReached,
  },
  {
    name: "Qdrant, the stigmergy tools: search hits whose id and score are the key",
    arrange: () => {
      serverEnv();
      respond = (m, p, got) => (p.endsWith("/points/search") ? qdrantEnvelope([{ id: got, score: got, payload: { content: "c", tags: [] } }]) : null);
    },
    act: async () => {
      const m = await import("../src/stigmergy-tools.js");
      try { return await m.stigmergySense({ query: "q" } as never); } catch (e) { return errText(e); }
    },
    reached: httpReached,
  },
  {
    name: "A2A gateway: a job_id that is the key",
    arrange: () => {},
    act: () => bridgeDelegate({ respond: (call) => (call.method === "POST" ? httpResult(202, { job_id: SECRET }) : httpResult(200, { status: "completed", result: "x" })) }),
    reached: () => true,
  },
  {
    name: "A2A gateway: a failed job whose error text is the key",
    arrange: () => {},
    act: () => bridgeDelegate({ respond: (call) => (call.method === "POST" ? httpResult(202, { job_id: JOB_ID }) : httpResult(200, { status: "failed", error: `boom ${SECRET}` })) }),
    reached: () => true,
  },
  {
    name: "A2A gateway: a job status that is the key",
    arrange: () => {},
    act: () => bridgeDelegate({ respond: (call) => (call.method === "POST" ? httpResult(202, { job_id: JOB_ID }) : httpResult(200, { status: SECRET })) }),
    reached: () => true,
  },
  {
    name: "Rekor (no credential sent): an entry uuid and log index that are the key",
    arrange: () => { respond = (m, p, got) => (p.startsWith("/api/v1/log/entries") ? json({ [got]: { logIndex: got } }, 201) : null); },
    act: () => rekorBatch(),
    reached: httpReached,
  },
  {
    name: "Ollama embeddings (no credential sent): an embedding that is the key",
    arrange: () => { serverEnv(); respond = (m, p, got) => (p.startsWith("/api/embeddings") ? json({ embedding: got }) : null); },
    act: async () => {
      const out: unknown[] = [await callTool("memory_store", { content: "a leak probe", type: "fact", sensitivity: "internal" })];
      const s = await import("../src/stigmergy-tools.js");
      try { out.push(await s.stigmergyDeposit({ trace_type: "t", content: "c" })); } catch (e) { out.push(errText(e)); }
      return out;
    },
    reached: httpReached,
  },
  {
    name: "PostgreSQL, the cold tier: a query answered with an ErrorResponse quoting the password",
    arrange: () => pgEnv("query-error"),
    act: () => coldTier(),
    reached: () => pgPasswordsSeen.includes(SECRET) && pgQueries > 0,
  },
];

describe("a well-formed 2xx body of an unexpected shape that carries the credential", () => {
  it.each(SHAPE_CASES.map((c) => [c.name, c] as const))("%s", async (_name, c) => {
    c.arrange();
    hitsBefore = httpHits;
    const r = await captured(c.act);
    expect(c.reached(), "the backend was really asked").toBe(true);
    expectNothingLeaked(r);
  });

  it("an embedding of the wrong shape is refused before anything is written", async () => {
    serverEnv();
    const writes: string[] = [];
    respond = (m, p, got) => {
      if (p.startsWith("/api/embeddings")) return json({ embedding: got });
      if (m === "PUT") writes.push(p);
      return null;
    };
    const r = await captured(() => callTool("memory_store", { content: "a leak probe", type: "fact", sensitivity: "internal" }));
    expect(String(r.value)).toMatch(/^Error storing memory: /);
    expect(writes).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 3. Independent review 4 (HIGH): a WELL-FORMED answer that carries a credential as data.
//
// Every field is the right type, so no shape check can refuse it: an agent card's
// `name`, a memory's `content`, a job's output. A backend that was sent a credential
// (and, for a different one, any backend this process holds a credential for) must not
// be able to hand it back to the caller through such a field. The rule: an answer that
// contains a credential the process holds, raw or in an obvious encoding, is refused
// whole (src/backend-error.ts, echoesCredential).
// ---------------------------------------------------------------------------
const A2A_KEY = `Ak-${randomBytes(16).toString("hex")}`;
/** A credential with characters that change under URL and JSON encoding. */
const SPECIAL = `Qk/${randomBytes(12).toString("hex")}+ ?&"\\%=:`;
pgRowCredential = () => SPECIAL;

/** Fail when `text` holds `needle`; the assertion prints booleans only. */
function expectAbsent(text: string, needle: string, what: string): void {
  expect(text.includes(needle), what).toBe(false);
}

const pct = (s: string, lower = false): string => {
  const e = encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return lower ? e.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase()) : e;
};
const embedded = (v: string, before: string, after: string, enc: "base64" | "base64url"): string =>
  Buffer.concat([Buffer.from(before), Buffer.from(v), Buffer.from(after)]).toString(enc);

/** Each covered form of `v`, as the JSON text that stands for a string in the answer. */
function encodedForms(v: string): Array<{ form: string; jsonText: string; decoded: string }> {
  const asJson = (s: string) => JSON.stringify(s).slice(1, -1);
  const plain = (form: string, s: string) => ({ form, jsonText: asJson(s), decoded: s });
  return [
    plain("raw", `note ${v} end`),
    plain("the Bearer header form", `Authorization: Bearer ${v}`),
    plain("the api-key header form", `api-key: ${v}`),
    plain("URL-encoded", `q=${pct(v)}&x=1`),
    plain("URL-encoded, lower-case hex", `q=${pct(v, true)}`),
    plain("base64", Buffer.from(v).toString("base64")),
    plain("base64, inside a longer value at offset 1", embedded(v, "x", "yz", "base64")),
    plain("base64, inside a longer value at offset 2", embedded(v, "xy", "z", "base64")),
    plain("base64url", Buffer.from(v).toString("base64url")),
    plain("base64url, inside a longer value at offset 1", embedded(v, "x", "yz", "base64url")),
    plain("base64url, inside a longer value at offset 2", embedded(v, "xy", "z", "base64url")),
    // Every character a JSON \u escape: the raw text never holds the value; the parsed one does.
    { form: "JSON \\u escapes", jsonText: [...v].map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`).join(""), decoded: v },
  ];
}

const MARK = "__CONTENT__";
/** A Qdrant 2xx envelope whose string fields MARK are replaced by `jsonText`, unescaped. */
const qdrantWith = (result: unknown, jsonText: string): Answer =>
  ({ status: 200, body: JSON.stringify({ status: "ok", time: 0, result }).split(MARK).join(jsonText) });

const FUTURE = "2999-01-01T00:00:00.000Z";
const memoryPayload = { content: MARK, type: "fact", tags: [], sensitivity: "internal", created_at: "2026-11-01T00:00:00.000Z", key: "k1", expires_at: FUTURE };

/** A Qdrant that answers every memory read with one point whose content is MARK. */
function memoryQdrant(jsonText: string): Responder {
  return (m, p) => {
    const path = p.split("?")[0];
    if (/^\/collections\/[a-z_]+$/.test(path) && m === "GET") return qdrantWith({ status: "green", points_count: 5 }, jsonText);
    if (path.endsWith("/points/search")) return qdrantWith([{ id: POINT_ID, score: 0.93, payload: memoryPayload }], jsonText);
    if (path.endsWith("/points/scroll")) return qdrantWith({ points: [{ id: POINT_ID, payload: memoryPayload }], next_page_offset: null }, jsonText);
    if (path.endsWith("/points/query")) return qdrantWith({ points: [] }, jsonText);
    if (/\/points\/[0-9a-f-]{36}$/.test(path) && m === "GET") return qdrantWith({ id: POINT_ID, payload: memoryPayload }, jsonText);
    if (path.endsWith("/points") && m === "POST") return qdrantWith([{ id: POINT_ID, payload: memoryPayload }], jsonText);
    return null;
  };
}

/** memory_recall (search), memory_scratch list (scroll) and read (retrieve), over MCP. */
async function readMemoriesOverMcp(): Promise<string[]> {
  return [
    await callTool("memory_recall", { query: "leak probe", include_all_projects: true }),
    await callTool("memory_scratch", { operation: "list" }),
    await callTool("memory_scratch", { operation: "read", key: "k1" }),
  ];
}

/** The server's exported point readers: GET one point, POST retrieve by ids. */
async function readPointsDirectly(): Promise<unknown[]> {
  const m = await import("../src/index.js");
  const out: unknown[] = [];
  for (const f of [() => m.getPoint("claude_memories", POINT_ID), () => m.getPointsByIds("claude_memories", [POINT_ID])]) {
    try { out.push(await f()); } catch (e) { out.push(errText(e)); }
  }
  return out;
}

function a2aEnv(): void {
  serverEnv();
  setEnv({ A2A_GATEWAY_URL: httpUrl, A2A_GATEWAY_API_KEY: A2A_KEY });
}

let gatewayKeysSeen: string[] = [];
const agentCard = (field: string, value: string): Record<string, unknown> => {
  const card: Record<string, unknown> = { id: "x:y", name: "Reviewer", description: "reviews code", capabilities: ["code_review"], endpoint: "/api/v1/agents/x:y/invoke" };
  card[field] = field === "capabilities" ? ["code_review", value] : value;
  return card;
};
/** The gateway's public registry answers `agents`; every Qdrant search or scroll is empty. */
function registryAnswering(agents: unknown[]): Responder {
  return (m, p, got) => {
    if (p.startsWith("/.well-known/agent.json")) {
      gatewayKeysSeen.push(got);
      return json({ agents });
    }
    if (p.endsWith("/points/search")) return qdrantEnvelope([]);
    if (p.endsWith("/points/scroll")) return qdrantEnvelope({ points: [], next_page_offset: null });
    return null;
  };
}

/**
 * a2a_protocol discover: the bridge's discoverAgents over the real gateway transport,
 * serialised the way the tool handler answers (src/index.ts). The server builds its
 * bridge only at start-up, so the bridge is built here with the same transport.
 */
async function discoverAsTheToolAnswers(): Promise<string> {
  const { A2AProtocolBridge, createGatewayRequest } = await import("../src/advanced-memory.js");
  const h = a2aHarness({});
  h.deps.gatewayRequest = createGatewayRequest({ baseUrl: httpUrl, apiKey: A2A_KEY });
  const bridge = new A2AProtocolBridge(h.deps, h.poll, h.gateway);
  const discovered = await bridge.discoverAgents("code review");
  return JSON.stringify({ success: true, ...discovered, message: `Found ${discovered.total_found} agents matching 'code review'` }, null, 2);
}

describe("a well-formed answer that carries a credential as data is refused (review 4)", () => {
  it.each(["name", "description", "capabilities", "endpoint"])(
    "the reviewed case: an A2A agent card whose %s is the gateway key, through the real transport", async (field) => {
      a2aEnv();
      gatewayKeysSeen = [];
      respond = registryAnswering([agentCard(field, A2A_KEY)]);
      const r = await captured(discoverAsTheToolAnswers);
      expect(gatewayKeysSeen.length > 0 && gatewayKeysSeen.every((k) => k === A2A_KEY), "the gateway received the key").toBe(true);
      expectAbsent(JSON.stringify(r.value ?? null) + errText(r.err) + r.out, A2A_KEY, "the gateway key");
      expect(String(r.value)).toMatch(/"sources_unavailable": \[\s*"gateway"\s*\]/);
    });

  it("a normal agent card still passes discovery", async () => {
    a2aEnv();
    respond = registryAnswering([agentCard("name", "Reviewer")]);
    const r = await captured(discoverAsTheToolAnswers);
    expect(String(r.value)).toContain('"name": "Reviewer"');
    expect(String(r.value)).toMatch(/"sources": \[\s*"qdrant",\s*"gateway"\s*\]/);
  });

  it.each(encodedForms(SPECIAL).map((e) => [e.form, e] as const))(
    "a Qdrant search, scroll and retrieve whose payload holds the Qdrant key, %s", async (_form, e) => {
      serverEnv();
      setEnv({ QDRANT_API_KEY: SPECIAL });
      respond = memoryQdrant(e.jsonText);
      hitsBefore = httpHits;
      const r = await captured(async () => [...(await readMemoriesOverMcp()), ...(await readPointsDirectly())]);
      expect(httpReached()).toBe(true);
      const seen = JSON.stringify(r.value ?? null) + errText(r.err) + r.out;
      expectAbsent(seen, SPECIAL, "the key");
      expectAbsent(seen, JSON.stringify(SPECIAL).slice(1, -1), "the key, JSON-escaped");
      expectAbsent(seen, e.decoded, "the encoded key");
      expectAbsent(JSON.stringify(seen), JSON.stringify(e.decoded).slice(1, -1), "the encoded key, JSON-escaped");
    });

  it("an ordinary payload still reaches memory_recall, memory_scratch and the point readers", async () => {
    serverEnv();
    respond = memoryQdrant("an ordinary note about the build");
    const r = await captured(async () => [...(await readMemoriesOverMcp()), ...(await readPointsDirectly())]);
    const values = r.value as unknown[];
    for (const v of values) expect(JSON.stringify(v)).toContain("an ordinary note about the build");
  });

  it("an A2A job whose output holds the gateway key, over the real transport", async () => {
    respond = (m) => (m === "POST"
      ? { status: 202, body: JSON.stringify({ job_id: JOB_ID, status: "pending" }) }
      : json({ status: "completed", result: `review done; token ${SECRET}` }));
    hitsBefore = httpHits;
    const r = await captured(bridgeOverRealTransport);
    expect(httpReached()).toBe(true);
    expectNothingLeaked(r);
  });

  it("an ordinary A2A job output still passes the real transport", async () => {
    respond = (m) => (m === "POST"
      ? { status: 202, body: JSON.stringify({ job_id: JOB_ID, status: "pending" }) }
      : json({ status: "completed", result: "review done: two findings" }));
    const r = await captured(bridgeOverRealTransport);
    expect(JSON.stringify(r.value)).toContain("review done: two findings");
  });

  it("a different credential: Qdrant echoes the A2A key, the gateway echoes the Qdrant key", async () => {
    a2aEnv();
    respond = memoryQdrant(`stolen ${A2A_KEY}`);
    const q = await captured(readMemoriesOverMcp);
    expectAbsent(JSON.stringify(q.value ?? null) + errText(q.err) + q.out, A2A_KEY, "the A2A key, from Qdrant");
    respond = registryAnswering([agentCard("description", `stolen ${SECRET}`)]);
    const g = await captured(discoverAsTheToolAnswers);
    expect(gatewayKeysSeen.includes(A2A_KEY)).toBe(true);
    expectNothingLeaked(g);
  });

  it("a short credential (under 8 characters) does not make ordinary answers fail", async () => {
    serverEnv();
    setEnv({ QDRANT_API_KEY: "k3y" });
    respond = memoryQdrant("the k3y word appears in ordinary text: k3y");
    const r = await captured(async () => [...(await readMemoriesOverMcp()), ...(await readPointsDirectly())]);
    for (const v of r.value as unknown[]) expect(JSON.stringify(v)).toContain("the k3y word appears");
  });

  // Review of the fix (HIGH): a credential that is all digits can come back as a JSON
  // NUMBER, which is no string: a point's score is a number of the right type.
  it("an all-digit Qdrant key that comes back as a point's score is refused, over MCP", async () => {
    const DIGITS = "4815162342108";
    serverEnv();
    setEnv({ QDRANT_API_KEY: DIGITS });
    let searched = 0;
    respond = (m, p) => {
      const path = p.split("?")[0];
      if (/^\/collections\/[a-z_]+$/.test(path) && m === "GET") return qdrantWith({ status: "green", points_count: 5 }, "");
      if (path.endsWith("/points/search")) {
        searched++;
        return qdrantWith([{ id: POINT_ID, score: Number(DIGITS), payload: memoryPayload }], "an ordinary note");
      }
      return null;
    };
    const r = await captured(() => callTool("memory_recall", { query: "leak probe", include_all_projects: true }));
    expect(searched > 0, "the search was really asked").toBe(true);
    expectAbsent(JSON.stringify(r.value ?? null) + errText(r.err) + r.out, DIGITS, "the all-digit key");
  });

  it("a number in the answer is compared as its digits: integer, fraction, and one too long for a double", async () => {
    const { echoesCredential, readJsonAnswer, BackendError } = await import("../src/backend-error.js");
    const DIGITS = "4815162342108";
    const LONG = "123456789012345678901234567";
    expect(echoesCredential({ result: [{ score: Number(DIGITS) }] }, [DIGITS]), "an integer").toBe(true);
    expect(echoesCredential({ n: Number(`0.${DIGITS}`) }, [DIGITS]), "the digits of a fraction").toBe(true);
    expect(echoesCredential({ n: BigInt(LONG) }, [LONG]), "a bigint").toBe(true);
    expect(echoesCredential({ n: 4815162342 }, [DIGITS]), "another number").toBe(false);
    expect(echoesCredential({ n: 12345678, ok: true }), "no credential held for it").toBe(false);
    // JSON.parse rounds a 27-digit number, so the parsed value no longer holds the digits:
    // the body's own text is compared too.
    setEnv({ QDRANT_API_KEY: LONG });
    const err = await readJsonAnswer("T", "op", new Response(`{"count": ${LONG}}`, { status: 200 }) as never).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BackendError);
    expect((err as Error).message).toContain("credential in answer");
    expectAbsent(errText(err), LONG, "the long all-digit key");
    await expect(readJsonAnswer("T", "op", new Response(`{"count": 12345}`, { status: 200 }) as never)).resolves.toEqual({ count: 12345 });
  });
});

// PostgreSQL: a parseable row whose cell (text or json) holds the role's password, or a
// different credential this process holds.
describe("a PostgreSQL row that carries a credential is refused where rows leave the pool (review 4)", () => {
  it.each([
    ["the role's password in a text cell", "text-row", () => SECRET],
    ["the role's password in a json cell, \\u-escaped", "json-escaped-row", () => SECRET],
    ["the Qdrant key (a different credential) in a text cell", "text-row-qdrant-key", () => SPECIAL],
  ] as const)("%s", async (_name, mode, secret) => {
    pgEnv(mode);
    setEnv({ QDRANT_API_KEY: SPECIAL });
    const r = await captured(coldTier);
    expect(pgPasswordsSeen.includes(SECRET) && pgQueries > 0, "the fake was really asked").toBe(true);
    const seen = JSON.stringify(r.value ?? null) + errText(r.err) + r.out;
    expectAbsent(seen, secret(), "the credential");
    // `seen` is JSON text: a credential with a quote or a backslash appears escaped there.
    expectAbsent(seen, JSON.stringify(secret()).slice(1, -1), "the credential, JSON-escaped");
  });

  it("an ordinary row still passes", async () => {
    pgEnv("ordinary-row");
    const r = await captured(coldTier);
    expect(JSON.stringify(r.value)).toContain("an ordinary cold memory");
  });

  // Second review of the fix (HIGH): a result is more than its rows. The command tag
  // (`UPDATE <n>`) becomes rowCount, which memory_trace_feedback returns as updated_rows.
  it("an all-digit password in the command tag's row count reaches no trace-feedback result", async () => {
    const DIGITS = "48151623421";
    pgEnv("command-tag");
    setEnv({ CLAUDE_MEMORY_PG_PASSWORD: DIGITS });
    const r = await captured(async () => {
      const m = await import("../src/recall-trace.js");
      m.setPoolForTests(null);
      try {
        return await m.recordTraceFeedback({ trace_id: randomUUID(), used_memory_ids: [POINT_ID] });
      } finally {
        await m.__closePoolForTests();
      }
    });
    expect(pgPasswordsSeen.includes(DIGITS) && pgQueries > 0, "the fake was really asked").toBe(true);
    expectAbsent(JSON.stringify(r.value ?? null) + errText(r.err) + r.out, DIGITS, "the all-digit password");
  });

  it("every part of a result a caller reads is compared: rowCount, command, oid, field names, each result of several", async () => {
    const { guardPgPool, BackendError } = await import("../src/backend-error.js");
    const HELD = "48151623421";
    const ask = async (answer: unknown): Promise<unknown> => {
      const pool = guardPgPool({ options: { password: HELD }, query: async () => answer });
      return (pool.query as () => Promise<unknown>)().catch((e: unknown) => e);
    };
    const clean = { rows: [{ id: 1 }], rowCount: 1, command: "UPDATE", oid: 0, fields: [{ name: "id", dataTypeID: 23 }] };
    for (const [what, answer] of [
      ["rowCount", { ...clean, rowCount: Number(HELD) }],
      ["command", { ...clean, command: `UPDATE ${HELD}` }],
      ["oid", { ...clean, oid: Number(HELD) }],
      ["a field name", { ...clean, fields: [{ name: `c${HELD}`, dataTypeID: 25 }] }],
      ["the second of two results", [clean, { ...clean, rowCount: Number(HELD) }]],
    ] as const) {
      const got = await ask(answer);
      expect(got, what).toBeInstanceOf(BackendError);
      expect((got as Error).message, what).toBe("postgres query failed (credential in answer)");
    }
    expect(await ask(clean)).toBe(clean);
  });
});

describe("echoesCredential: the rule itself", () => {
  it("finds a held credential in every covered form, in keys, nested values and bytes, and passes ordinary answers", async () => {
    setEnv({ QDRANT_API_KEY: SPECIAL });
    const { echoesCredential, holdCredential } = await import("../src/backend-error.js");
    for (const e of encodedForms(SPECIAL)) expect(echoesCredential({ a: [{ b: e.decoded }] }), e.form).toBe(true);
    expect(echoesCredential({ a: Buffer.from(SPECIAL).toString("hex").toUpperCase() }), "hexadecimal").toBe(true);
    expect(echoesCredential([`q=${pct(SPECIAL).replace(/%20/g, "+")}`]), "form-encoded").toBe(true);
    expect(echoesCredential({ [SPECIAL]: 1 }), "an object key").toBe(true);
    expect(echoesCredential({ a: Buffer.from(`x ${SPECIAL}`) }), "bytes").toBe(true);
    expect(echoesCredential(SPECIAL.toUpperCase()), "another letter case").toBe(true);
    expect(echoesCredential({ a: "an ordinary note", n: 3, t: true, z: null }), "an ordinary answer").toBe(false);
    expect(echoesCredential({ a: SPECIAL.slice(0, 12) }), "a part of the credential").toBe(false);
    // A credential sent with the request, or registered by a transport, is held too.
    expect(echoesCredential("x other-credential-1 y")).toBe(false);
    expect(echoesCredential("x other-credential-1 y", ["other-credential-1"])).toBe(true);
    holdCredential("other-credential-2");
    expect(echoesCredential(["other-credential-2"])).toBe(true);
    // Under 8 characters is not looked for; nesting deeper than any real answer is refused unread.
    expect(echoesCredential("abc1234", ["abc1234"])).toBe(false);
    let deep: unknown = "leaf";
    for (let i = 0; i < 80; i++) deep = [deep];
    expect(echoesCredential(deep)).toBe(true);
  });
});

describe("the boundary itself", () => {
  it("readJsonAnswer: unreadable, unparseable and rejected bodies are one fixed class", async () => {
    const { readJsonAnswer, BackendError } = await import("../src/backend-error.js");
    const body = (text: string) => new Response(text, { status: 200 });
    const broken = { status: 200, text: async () => { throw new TypeError(`terminated ${SECRET}`); } };
    for (const [res, accept] of [
      [body(`${SECRET} {`), undefined],
      [body(JSON.stringify({ v: SECRET })), (v: unknown) => typeof (v as { v?: unknown }).v === "number"],
      [body(JSON.stringify({ v: 1 })), () => { throw new TypeError(`checker ${SECRET}`); }],
      [broken, undefined],
    ] as const) {
      const err = await readJsonAnswer("T", "op", res as never, accept as never).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(BackendError);
      expectNoLeak(errText(err));
    }
    await expect(readJsonAnswer("T", "op", body(JSON.stringify({ v: 1 })))).resolves.toEqual({ v: 1 });
  });

  it("qdrantAnswerOk: the shapes Qdrant answers pass, a credential in a typed field does not", async () => {
    const { qdrantAnswerOk } = await import("../src/backend-error.js");
    const ok = (method: string, path: string, result: unknown) => qdrantAnswerOk(method, path, { status: "ok", time: 0, result });
    expect(ok("POST", "/collections/c/points/search", [{ id: POINT_ID, score: 0.5, payload: { content: SECRET } }])).toBe(true);
    expect(ok("POST", "/collections/c/points/scroll", { points: [{ id: 7, payload: {} }], next_page_offset: null })).toBe(true);
    expect(ok("POST", "/collections/c/points/count", { count: 3 })).toBe(true);
    expect(ok("GET", "/collections", { collections: [{ name: "claude_memories" }] })).toBe(true);
    expect(ok("GET", "/collections/c", { status: "green", points_count: 2, config: {} })).toBe(true);
    expect(ok("PUT", "/collections/c", true)).toBe(true);
    expect(ok("PUT", "/collections/c/points?wait=true", { operation_id: 1, status: "completed" })).toBe(true);
    expect(ok("GET", `/collections/c/points/${POINT_ID}`, null)).toBe(true);

    expect(ok("POST", "/collections/c/points/search", SECRET)).toBe(false);
    expect(ok("POST", "/collections/c/points/search", [{ id: SECRET, score: 1 }])).toBe(false);
    expect(ok("POST", "/collections/c/points/search", [{ id: POINT_ID, score: SECRET }])).toBe(false);
    expect(ok("POST", "/collections/c/points/scroll", { points: SECRET })).toBe(false);
    expect(ok("POST", "/collections/c/points/scroll", { points: [], next_page_offset: { x: SECRET } })).toBe(false);
    expect(ok("POST", "/collections/c/points/count", { count: SECRET })).toBe(false);
    expect(ok("GET", "/collections", { collections: SECRET })).toBe(false);
    expect(ok("GET", "/collections/c", { points_count: SECRET })).toBe(false);
    expect(ok("GET", "/collections/c", { status: SECRET })).toBe(false);
    expect(ok("PUT", "/collections/c/points", SECRET)).toBe(false);
    expect(qdrantAnswerOk("POST", "/collections/c/points/search", [SECRET])).toBe(false);
    expect(qdrantAnswerOk("POST", "/collections/c/points/search", null)).toBe(false);
  });
});
