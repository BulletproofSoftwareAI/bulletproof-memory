// Two people on one fake store: a server per person, each over its own MCP connection.
//
// The fake store is qdrant-erasure-stub.ts, plus the requests it leaves out (a count, a read
// of one point) and the filter of a search, all of which the real store has.
import { vi } from "vitest";
import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createQdrantStub, OLLAMA_URL, QDRANT_URL, type QdrantStub } from "./qdrant-erasure-stub.js";

type Json = Record<string, any>;
export const PROJECT = "alpha";
export const uuid = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

const CLEARED = [
  "BPM_PERSON", "BPM_TEAM", "BPM_UNOWNED_OWNER", "BPM_SHARED_ONLY", "BPM_TEAM_SERVER_URL", "BPM_TEAM_SERVER_KEY", "BPM_ACCESS_POLICY", "BPM_PRINCIPAL", "BPM_AUTHZ",
  "BPM_MEMORY_WRITE_RATE_PER_MIN", "GOVERNANCE_API_KEY", "BPM_WORKFLOW_KEY", "WEBHOOK_API_KEY", "QDRANT_API_KEY", "RERANK_ENABLED",
  "CLAUDE_MEMORY_PG_USER", "CLAUDE_MEMORY_PG_DB", "CLAUDE_MEMORY_PG_PASSWORD", "CLAUDE_MEMORY_PG_HOST", "CLAUDE_MEMORY_PG_PORT",
  "STAGE_8_DUAL_WRITE", "STAGE_11_DUAL_WRITE", "STAGE_13_DUAL_WRITE",
];
const SET: Record<string, string> = { BPM_ACCESS_DEFAULT: "admin", QDRANT_URL, OLLAMA_URL, OLLAMA_HOST: OLLAMA_URL, CLAUDE_PROJECT: PROJECT, REKOR_ENABLED: "off", BPM_MEMORY_WRITE_RATE_PER_MIN: "100000" };
const TOUCHED = [...CLEARED, ...Object.keys(SET), "HOME", "PROOF_STATE_DIR"];

export interface Answer { text: string; isError: boolean; json: any }
export interface Tool { name: string; inputSchema: any }
export interface Server {
  idx: typeof import("../../src/index.js");
  call: (tool: string, args: Json) => Promise<Answer>;
  tools: () => Promise<Tool[]>;
  close: () => Promise<void>;
}

export interface Store extends QdrantStub {
  /** Every record of every collection, to compare. */
  dump: () => Record<string, Record<string, Json>>;
  /** Collections a request was made to. */
  asked: Set<string>;
  /** Clear the store, its search hits included. */
  empty: () => void;
}

export function createStore(): Store {
  const stub = createQdrantStub();
  const asked = new Set<string>();
  const known = new Set<string>();
  /** What a test put its records into itself. */
  const filled = new Set<string>(), { col } = stub;
  const { install: installStub } = stub;
  const install = (): void => {
    installStub();
    const inner = globalThis.fetch;
    const ask = (path: string, body: unknown): Promise<Response> => inner(`${QDRANT_URL}${path}`, { method: "POST", body: JSON.stringify(body) });
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input), method = init?.method ?? "GET";
      const path = url.startsWith(QDRANT_URL) ? url.slice(QDRANT_URL.length).split("?")[0] : "";
      if (path === "/collections") return new Response(JSON.stringify({ result: { collections: [...new Set([...known, ...[...filled].filter((c) => col(c).size > 0)])].map((name) => ({ name })) }, status: "ok" }), { status: 200 });
      const m = /^\/collections\/([^/]+)(?:\/points(?:\/(.+))?)?$/.exec(path);
      if (!m) return inner(input, init);
      const collection = m[1], op = m[2] ?? "";
      asked.add(collection); known.add(collection);
      const body = init?.body ? JSON.parse(String(init.body)) as Json : {};
      if (op === "count" || op === "search") {
        const page = await ask(`/collections/${collection}/points/scroll`, { filter: body.filter, limit: 100_000 });
        if (!page.ok) return page;
        const ids = ((await page.json()) as Json).result.points.map((p: Json) => p.id) as string[];
        if (op === "count") return new Response(JSON.stringify({ result: { count: ids.length } }), { status: 200 });
        const all = stub.searchHits[collection] ?? [];
        stub.searchHits[collection] = all.filter((id) => ids.includes(id));
        try { return await inner(input, init); } finally { stub.searchHits[collection] = all; }
      }
      if (method === "GET" && op !== "") {
        const answer = await ask(`/collections/${collection}/points`, { ids: [op], with_payload: true });
        if (!answer.ok) return answer;
        const point = ((await answer.json()) as Json).result[0];
        return new Response(JSON.stringify(point ? { result: point } : { status: { error: "Not found" } }), { status: point ? 200 : 404 });
      }
      return inner(input, init);
    }) as typeof fetch;
  };
  return Object.assign(stub, {
    asked, install,
    col: (c: string) => { filled.add(c); return col(c); },
    dump: () => Object.fromEntries([...known].map((c) => [c, Object.fromEntries([...stub.col(c)].map(([id, p]) => [id, structuredClone(p)]))])),
    empty: () => { for (const c of known) { stub.col(c).clear(); delete stub.searchHits[c]; } },
  }) as Store;
}

/** Put a record into the store and let every search of its collection find it. */
export function put(store: Store, collection: string, id: string, payload: Json): void {
  store.col(collection).set(id, { content_sha256: createHash("sha256").update(String(payload.content ?? "")).digest("hex"), ...payload });
  store.asked.add(collection);
  (store.searchHits[collection] ??= []).push(id);
}

const saved: Record<string, string | undefined> = {};
export function cleanEnvironment(): void {
  for (const k of TOUCHED) { saved[k] = process.env[k]; delete process.env[k]; }
  Object.assign(process.env, SET);
  process.env.HOME = mkdtempSync(join(tmpdir(), "two-people-"));
}
export function restoreEnvironment(): void {
  for (const k of TOUCHED) if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
}

/** The person at the app, asked by the server (MCP elicitation). */
export type Person = (question: { message: string; requestedSchema?: unknown }) => Promise<Json>;

/** A server with its own module graph, started with these settings. Without a `person`, its app cannot show a question. */
export async function serve(env: Record<string, string>, person?: Person): Promise<Server> {
  vi.resetModules();
  process.env.PROOF_STATE_DIR = mkdtempSync(join(tmpdir(), "two-people-proof-")); // a server signs with its own state
  const before = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
  let transport: unknown;
  vi.doMock("@modelcontextprotocol/sdk/server/stdio.js", () => ({ StdioServerTransport: class { constructor() { return transport as object; } } }));
  vi.doMock("../../src/stdio-lifetime.js", () => ({ exitWhenClientDisconnects: () => {} }));
  const idx = await import("../../src/index.js");
  for (const [k, v] of Object.entries(before)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  // The start of production, engines included, on this transport instead of stdin and stdout.
  transport = serverT;
  await idx.start();
  const client = new Client({ name: "two-people", version: "0.0.0" }, person ? { capabilities: { elicitation: {} } } : {});
  if (person) client.setRequestHandler((await import("@modelcontextprotocol/sdk/types.js")).ElicitRequestSchema, (r) => person(r.params as Parameters<Person>[0]) as never);
  await client.connect(clientT);
  return {
    idx,
    call: async (tool, args) => {
      const res: any = await client.callTool({ name: tool, arguments: args }).catch((err: unknown) => ({ isError: true, content: [{ type: "text", text: String(err) }] }));
      const text = (res.content ?? []).map((c: Json) => c.text ?? "").join("\n");
      let json: any; try { json = JSON.parse(text); } catch { json = undefined; }
      return { text, isError: res.isError === true, json };
    },
    tools: async () => (await client.listTools()).tools as Tool[],
    close: () => client.close(),
  };
}
