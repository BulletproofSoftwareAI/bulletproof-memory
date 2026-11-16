// Final-review round 2, findings 1 and 2: a store or gateway that received a credential
// can send it back in its error text (a Qdrant 500 body, a gateway error body, a
// PostgreSQL ErrorResponse after a cleartext-password request). None of that text may
// reach a thrown error, a returned result, stdout or stderr: only a fixed vocabulary (the
// operation, the transport, an HTTP status, a SQLSTATE or an errno code).
//
// Real local listeners on 127.0.0.1 only:
//   - an HTTP server that answers 500 with the api-key / X-API-Key it received, upper-cased
//     and truncated copies too;
//   - a minimal PostgreSQL wire fake: it answers the StartupMessage with
//     AuthenticationCleartextPassword, reads the PasswordMessage, and replies with an
//     ErrorResponse (SQLSTATE 28P01) whose message carries the password it was sent.
// The secret is checked as written, case-folded, and by its first 6 characters.

import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import { createServer as createHttpServer, type Server } from "node:http";
import { createServer as createTcpServer, type Server as TcpServer, type Socket } from "node:net";
import type { AddressInfo } from "node:net";
import { randomBytes } from "node:crypto";

const SECRET = `Sk-${randomBytes(16).toString("hex")}`;

/** Fail when `text` holds the secret, its case-folded form, or its first 6 characters. */
export function expectNoLeak(text: string, secret: string = SECRET): void {
  const t = text.toLowerCase();
  const s = secret.toLowerCase();
  expect(t.includes(s), "the secret").toBe(false);
  expect(t.includes(s.slice(0, 6)), "the secret's first 6 characters").toBe(false);
  expect(t.includes(s.slice(-6)), "the secret's last 6 characters").toBe(false);
}

// ---------------------------------------------------------------------------
// Listeners
// ---------------------------------------------------------------------------
let http: Server;
let httpUrl = "";
let httpHits = 0;
const EMBEDDING = new Array(768).fill(0.001);

let pg: TcpServer;
let pgPort = 0;
let pgPasswordsSeen: string[] = [];

function pgErrorResponse(message: string): Buffer {
  const fields = Buffer.concat([
    Buffer.from("SFATAL\0VFATAL\0C28P01\0"),
    Buffer.from(`M${message}\0`),
    Buffer.from(`Dthe password received was ${message}\0`),
    Buffer.from("\0"),
  ]);
  const head = Buffer.alloc(5);
  head.write("E", 0);
  head.writeInt32BE(fields.length + 4, 1);
  return Buffer.concat([head, fields]);
}

function servePg(sock: Socket): void {
  let buf = Buffer.alloc(0);
  let started = false;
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
        const auth = Buffer.alloc(9);
        auth.write("R", 0);
        auth.writeInt32BE(8, 1);
        auth.writeInt32BE(3, 5); // AuthenticationCleartextPassword
        sock.write(auth);
        continue;
      }
      if (buf.length < 5) return;
      const len = buf.readInt32BE(1);
      if (buf.length < len + 1) return;
      const type = String.fromCharCode(buf[0]);
      const body = buf.subarray(5, len + 1);
      buf = buf.subarray(len + 1);
      if (type === "p") {
        const password = body.toString("utf8").replace(/\0$/, "");
        pgPasswordsSeen.push(password);
        sock.end(pgErrorResponse(`password authentication failed: got ${password} / ${password.toUpperCase()} / ${password.slice(0, 8)}`));
        return;
      }
    }
  });
  sock.on("error", () => {});
}

beforeAll(async () => {
  http = createHttpServer((req, res) => {
    httpHits++;
    const got = String(req.headers["api-key"] ?? req.headers["x-api-key"] ?? "");
    req.resume();
    if (req.url?.startsWith("/api/embeddings")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ embedding: EMBEDDING }));
      return;
    }
    res.writeHead(500, { "content-type": "application/json" });
    res.end(JSON.stringify({ status: { error: `bad key ${got} ${got.toUpperCase()} ${got.slice(0, 8)}` }, detail: `key=${got}` }));
  });
  await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
  httpUrl = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;

  pg = createTcpServer(servePg);
  await new Promise<void>((r) => pg.listen(0, "127.0.0.1", r));
  pgPort = (pg.address() as AddressInfo).port;
});
afterAll(async () => {
  await new Promise<void>((r) => http.close(() => r()));
  await new Promise<void>((r) => pg.close(() => r()));
});

// Everything written to stdout/stderr/console while `fn` runs.
async function captured<T>(fn: () => Promise<T>): Promise<{ value?: T; err?: unknown; out: string }> {
  const lines: string[] = [];
  const keep = (...a: unknown[]) => { lines.push(a.map((x) => (x instanceof Error ? `${x.name}: ${x.message} ${String((x as { cause?: unknown }).cause ?? "")}` : typeof x === "string" ? x : JSON.stringify(x))).join(" ")); };
  const spies = [
    vi.spyOn(console, "error").mockImplementation(keep),
    vi.spyOn(console, "warn").mockImplementation(keep),
    vi.spyOn(console, "log").mockImplementation(keep),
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
const errText = (e: unknown) => (e instanceof Error ? `${e.name} ${e.message} ${JSON.stringify(e)} ${String((e as { cause?: unknown }).cause ?? "")}` : JSON.stringify(e ?? null));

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
  vi.resetModules();
});

describe("the leak check itself", () => {
  it("catches the exact, case-folded and truncated forms", () => {
    for (const leaked of [SECRET, SECRET.toUpperCase(), SECRET.slice(0, 6), `x${SECRET.slice(-7)}`]) {
      expect(() => expectNoLeak(`error: ${leaked}`)).toThrow();
    }
    expectNoLeak("Qdrant error: 500 (PUT /collections/pheromone_trails/points)");
  });
});

// ---------------------------------------------------------------------------
// HTTP: Qdrant (stigmergy tools, the server's qdrantRequest) and the A2A gateway
// ---------------------------------------------------------------------------
describe("an HTTP backend that echoes the received key in its error body", () => {
  it("stigmergy_deposit / _sense / _decay: the thrown error and the logs hold no key text", async () => {
    setEnv({ QDRANT_URL: httpUrl, OLLAMA_HOST: httpUrl, QDRANT_API_KEY: SECRET });
    const m = await import("../src/stigmergy-tools.js");
    for (const call of [
      () => m.stigmergyDeposit({ trace_type: "t", content: "c" }),
      () => m.stigmergySense({ query: "q" } as never),
      () => m.stigmergyDecay({ decay_rate: 0.5 }),
    ]) {
      const before = httpHits;
      const r = await captured(call);
      expect(httpHits).toBeGreaterThan(before); // the backend was really asked
      expect(r.err).toBeInstanceOf(Error);
      expectNoLeak(errText(r.err));
      expectNoLeak(r.out);
      expect((r.err as Error).message).toMatch(/Qdrant error: 500/);
    }
  });

  it("the server's Qdrant helper (getPoint): status only, still 'Qdrant error: <status> '", async () => {
    setEnv({ QDRANT_URL: httpUrl, QDRANT_API_KEY: SECRET });
    const m = await import("../src/index.js");
    const r = await captured(() => m.getPoint("claude_memories", "0010b423-70fd-4849-8c33-ac78a7663ba0"));
    expect(r.err).toBeInstanceOf(Error);
    expect((r.err as Error).message).toMatch(/^Qdrant error: 500 /);
    expectNoLeak(errText(r.err));
    expectNoLeak(r.out);
  });

  it("the A2A gateway transport: an error answer's body is discarded", async () => {
    const { createGatewayRequest } = await import("../src/advanced-memory.js");
    const req = createGatewayRequest({ baseUrl: httpUrl, apiKey: SECRET });
    const r = await captured(() => req("POST", "/a2a/agents/x/invoke", { prompt: "p" }));
    expect(r.value?.status).toBe(500);
    expect(r.value?.ok).toBe(false);
    expectNoLeak(JSON.stringify(r.value));
    expectNoLeak(r.out);
  });

  it("the A2A gateway transport: a transport failure is a fixed class, not the error text", async () => {
    const { createGatewayRequest } = await import("../src/advanced-memory.js");
    const fetchImpl = (async () => {
      throw Object.assign(new TypeError(`fetch failed for ${SECRET}`), { cause: Object.assign(new Error(`connect ${SECRET}`), { code: "ECONNREFUSED" }) });
    }) as unknown as typeof fetch;
    const req = createGatewayRequest({ baseUrl: httpUrl, apiKey: SECRET, fetchImpl });
    const r = await req("GET", "/.well-known/agent.json");
    expect(r.status).toBe(0);
    expect(r.transportError).toMatch(/ECONNREFUSED/);
    expectNoLeak(JSON.stringify(r));
  });
});

// ---------------------------------------------------------------------------
// PostgreSQL over the wire: the password comes back in an ErrorResponse
// ---------------------------------------------------------------------------
describe("a PostgreSQL server that reflects the cleartext password in its ErrorResponse", () => {
  function pgEnv(): void {
    pgPasswordsSeen = [];
    setEnv({
      CLAUDE_MEMORY_PG_HOST: "127.0.0.1",
      CLAUDE_MEMORY_PG_PORT: String(pgPort),
      CLAUDE_MEMORY_PG_USER: "memory",
      CLAUDE_MEMORY_PG_DB: "memory",
      CLAUDE_MEMORY_PG_PASSWORD: SECRET,
    });
  }

  it("the wire fake really receives the password and reflects it (control)", async () => {
    pgEnv();
    const { Client } = await import("pg");
    const c = new Client({ host: "127.0.0.1", port: pgPort, user: "memory", database: "memory", password: SECRET });
    const err = await c.connect().catch((e: unknown) => e);
    expect(pgPasswordsSeen).toContain(SECRET);
    expect(String((err as Error).message)).toContain(SECRET); // what the driver hands us, raw
    await c.end().catch(() => {});
  });

  it("COLD tier (postgres-cold): search, touch, get, delete, mirror and the polarity scan", async () => {
    pgEnv();
    const m = await import("../src/postgres-cold.js");
    m.setPoolForTests(null);
    const id = "0010b423-70fd-4849-8c33-ac78a7663ba0";
    for (const call of [
      () => m.searchColdPostgresOutcome("leak probe", {}),
      () => m.touchColdAccess(id),
      () => m.getColdRow(id),
      () => m.deleteColdRow(id),
      () => m.mirrorMemoryCold(id, { content: "c" } as never),
      () => m.scanColdPolarity(null, 10),
    ]) {
      const r = await captured(call);
      expectNoLeak(errText(r.err));
      expectNoLeak(JSON.stringify(r.value ?? null));
      expectNoLeak(r.out);
    }
    expect(pgPasswordsSeen).toContain(SECRET);
    await m.__closePoolForTests();
  });

  it("Postgres mirror: the stderr line and mirrorStats.lastError", async () => {
    pgEnv();
    setEnv({ STAGE_8_DUAL_WRITE: "true" });
    const m = await import("../src/postgres-mirror.js");
    m.setPoolForTests(null);
    m.__resetStatsForTests();
    const r = await captured(() => m.mirrorAuditLog("0010b423-70fd-4849-8c33-ac78a7663ba0", { action: "a" }));
    expectNoLeak(errText(r.err));
    expectNoLeak(r.out);
    expect(m.mirrorStats.failures).toBeGreaterThan(0);
    expectNoLeak(String(m.mirrorStats.lastError));
    expect(pgPasswordsSeen).toContain(SECRET);
    await m.__closePoolForTests();
  });

  it("recall traces: write, feedback (its returned error) and the strip", async () => {
    pgEnv();
    const m = await import("../src/recall-trace.js");
    m.setPoolForTests(null);
    const trace_id = "0010b423-70fd-4849-8c33-ac78a7663ba0";
    for (const call of [
      () => m.writeRecallTrace({ trace_id, query: "q", project: null, strategy: null, results: [] }),
      () => m.recordTraceFeedback({ trace_id, used_memory_ids: ["x"] } as never),
      () => m.stripRecallTraceQueries(() => true, (t: string) => t),
    ]) {
      const r = await captured(call as () => Promise<unknown>);
      expectNoLeak(errText(r.err));
      expectNoLeak(JSON.stringify(r.value ?? null));
      expectNoLeak(r.out);
    }
    expect(pgPasswordsSeen).toContain(SECRET);
    await m.__closePoolForTests();
  });
});

describe("the shared helper", () => {
  it("rawErrorMessage (the operator's stderr text) carries a code, never the message", async () => {
    const { rawErrorMessage } = await import("../src/degradation-detail.js");
    const text = rawErrorMessage(Object.assign(new Error(`password authentication failed: ${SECRET}`), { code: "28P01" }));
    expectNoLeak(text);
    expect(text).toContain("SQLSTATE 28P01");
  });
});
