// The bridge of one server with a key per person, on the fake store of two-people.ts.
import { afterEach, beforeEach } from "vitest";
import { randomBytes } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PROJECT, cleanEnvironment, createStore, restoreEnvironment, serve, type Server, type Store } from "./two-people.js";

type Json = Record<string, any>;
export const MAIN = "claude_memories";
export const DASHBOARD = ["read", "write", "verify", "forget"];
export interface Reply { status: number; text: string; json: any }
export interface PersonBridge {
  store: Store;
  server: Server;
  /** Start the server: with `team`, on an access policy with these principals. */
  start: (team: boolean, env?: Record<string, string>) => Promise<void>;
  /** One request with the key of `as`: a principal, "operator" or "nobody"; any other value is the key itself. */
  ask: (as: string, path: string, body?: unknown) => Promise<Reply>;
}

export const owned = (owner: string, visibility: string, more: Json = {}): Json =>
  ({ content: `text of ${owner}, ${visibility}`, type: "context", project: PROJECT, created_at: "2026-01-02T03:04:05.000Z", owner, owner_assurance: "verified", visibility, ...more });

/** Call at the top of a test file: every test gets a fresh store and stops its server. */
export function personBridge(principals: Record<string, Json>): PersonBridge {
  const realFetch = globalThis.fetch;
  const ids = Object.keys(principals);
  const keys: Record<string, string> = Object.fromEntries(["operator", "nobody", ...ids].map((id) => [id, randomBytes(24).toString("hex")]));
  const envOf = (id: string): string => `PERSON_TEST_${id.replaceAll("-", "_").toUpperCase()}`;
  let http: HttpServer, base = "";
  const bridge = {
    async start(team: boolean, env: Record<string, string> = {}) {
      const settings: Record<string, string> = { GOVERNANCE_API_KEY: keys.operator, ...env };
      if (team) {
        const file = join(mkdtempSync(join(tmpdir(), "person-policy-")), "policy.json");
        writeFileSync(file, JSON.stringify({ version: 1, name: "team", principals: Object.fromEntries(ids.map((id) => [id, { ...principals[id], key_env: envOf(id) }])) }), { mode: 0o600 });
        for (const id of ids) process.env[envOf(id)] = keys[id];
        settings.BPM_ACCESS_POLICY = file;
      }
      bridge.server = await serve(settings);
      http = createServer((req, res) => { void bridge.server.idx.governanceRequestHandler(req, res); });
      await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
      base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
    },
    async ask(as: string, path: string, body?: unknown) {
      const r = await realFetch(`${base}${path}`, {
        method: body === undefined ? "GET" : "POST", headers: { "content-type": "application/json", "x-api-key": keys[as] ?? as }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const text = await r.text();
      return { status: r.status, text, json: JSON.parse(text) };
    },
  } as PersonBridge;
  beforeEach(() => { cleanEnvironment(); process.env.GOVERNANCE_HTTP_PORT = "0"; bridge.store = createStore(); bridge.store.install(); });
  afterEach(async () => {
    await new Promise<void>((r) => http.close(() => r()));
    await bridge.server.close();
    bridge.store.restore();
    for (const id of ids) delete process.env[envOf(id)];
    delete process.env.GOVERNANCE_HTTP_PORT;
    restoreEnvironment();
  });
  return bridge;
}
