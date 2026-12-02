// The governance HTTP bridge (REQ-EVO-014) requires x-api-key == GOVERNANCE_API_KEY on
// every route. This drives the real exported handler over a real loopback socket
// (127.0.0.1, an OS-chosen port) and pins: no key, a wrong key and an empty key each get
// 401 on GET and POST without reaching any route; the right key reaches the route.
//
// GOVERNANCE_API_KEY is read once when src/index.ts loads, so the module is imported
// fresh after the variable is set. Qdrant and Ollama point at closed loopback ports.

import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { randomBytes } from "node:crypto";

type IndexModule = typeof import("../src/index.js");

const ENV_KEYS = ["GOVERNANCE_API_KEY", "QDRANT_URL", "OLLAMA_URL"] as const;
const KEY = `test-governance-${randomBytes(12).toString("hex")}`;

describe("governance HTTP bridge: x-api-key is required on every route (401)", () => {
  const saved: Record<string, string | undefined> = {};
  let server: Server;
  let base = "";
  let idx: IndexModule;

  beforeAll(async () => {
    for (const k of ENV_KEYS) saved[k] = process.env[k];
    process.env.GOVERNANCE_API_KEY = KEY;
    process.env.QDRANT_URL = "http://127.0.0.1:59999";
    process.env.OLLAMA_URL = "http://127.0.0.1:59997";
    vi.resetModules();
    idx = await import("../src/index.js");
    server = createServer((req, res) => { void idx.governanceRequestHandler(req, res); });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
    }
    vi.resetModules();
  });

  const get = (path: string, headers: Record<string, string> = {}) => fetch(`${base}${path}`, { headers });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

  const BAD: Array<[string, Record<string, string>]> = [
    ["no key", {}],
    ["a wrong key", { "x-api-key": "wrong" }],
    ["an empty key", { "x-api-key": "" }],
    ["the key with a trailing character", { "x-api-key": `${KEY}x` }],
    ["a key prefix", { "x-api-key": KEY.slice(0, -1) }],
    ["the key's length, last character changed", { "x-api-key": `${KEY.slice(0, -1)}${KEY.endsWith("0") ? "1" : "0"}` }],
    ["the key upper-cased", { "x-api-key": KEY.toUpperCase() }],
    ["the key twice", { "x-api-key": `${KEY}${KEY}` }],
    ["a much longer key", { "x-api-key": "k".repeat(4096) }],
    ["the key in another header", { authorization: `Bearer ${KEY}` }],
  ];

  it.each(BAD)("%s: GET /governance/health is 401 Unauthorized", async (_n, headers) => {
    const r = await get("/governance/health", headers);
    expect(r.status).toBe(401);
    expect(await r.json()).toEqual({ error: "Unauthorized" });
  });

  it.each(BAD)("%s: POST /tools/call and /governance/report are 401 before any tool runs", async (_n, headers) => {
    for (const [path, body] of [["/tools/call", { tool: "memory_recall", args: { query: "x" } }], ["/governance/report", { period_days: 1 }]] as const) {
      const r = await post(path, body, headers);
      expect(r.status, path).toBe(401);
      expect(await r.json()).toEqual({ error: "Unauthorized" });
    }
  });

  it.each(BAD)("%s: an unknown path is 401, not 404 (no route discovery)", async (_n, headers) => {
    expect((await get("/no-such-route", headers)).status).toBe(401);
  });

  it("the right key: GET /governance/health is 200 with the health body", async () => {
    const r = await get("/governance/health", { "x-api-key": KEY });
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ ok: true });
  });

  it("the right key reaches routing: an unknown path is 404 and an unsupported tool is 400", async () => {
    expect((await get("/no-such-route", { "x-api-key": KEY })).status).toBe(404);
    const r = await post("/tools/call", { tool: "no_such_tool", args: {} }, { "x-api-key": KEY });
    expect(r.status).toBe(400);
    expect(await r.json()).toEqual({ error: "Unsupported tool: no_such_tool" });
  });
});
