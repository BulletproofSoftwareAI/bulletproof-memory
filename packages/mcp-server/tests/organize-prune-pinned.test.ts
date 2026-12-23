// memory_organize operation=prune deleted claude_memories points by age and
// supersession with no `pinned` check, so `dry_run: false` deleted pinned
// memories (pin_memory: "Pinned memories persist in their tier until unpinned").
//
// Hermetic: the registered tool runs through an SDK client over an in-memory
// transport; Qdrant and Ollama sit behind a global fetch stub on dead loopback
// ports, and every CLAUDE_MEMORY_PG_* variable is cleared.
import { deletedIds } from "./helpers/deleted-ids.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const QDRANT_URL = "http://127.0.0.1:59969"; // never dialed: the stub intercepts
const OLLAMA_URL = "http://127.0.0.1:59967";
const ENV_KEYS = [
  "QDRANT_URL", "OLLAMA_URL",
  "CLAUDE_MEMORY_PG_USER", "CLAUDE_MEMORY_PG_DB", "CLAUDE_MEMORY_PG_PASSWORD",
  "CLAUDE_MEMORY_PG_HOST", "CLAUDE_MEMORY_PG_PORT",
  "STAGE_8_DUAL_WRITE", "STAGE_11_DUAL_WRITE", "STAGE_13_DUAL_WRITE",
] as const;

const OLD = new Date(Date.now() - 400 * 86_400_000).toISOString();
type Point = { id: string; payload: Record<string, unknown> };

let scrolled: Record<string, Point[]>;
let deletes: Array<{ collection: string; ids: unknown }>;
const realFetch = globalThis.fetch;
const savedEnv: Record<string, string | undefined> = {};

function installFetchStub(): void {
  const json = (body: unknown): Response =>
    new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : String(input);
    let body: any = null;
    try { body = init?.body ? JSON.parse(String(init.body)) : null; } catch { body = null; }
    const path = url.replace(/^https?:\/\/[^/]+/, "").split("?")[0];
    if (url.startsWith(`${OLLAMA_URL}/`)) return json({ embedding: new Array(768).fill(0.01) });
    const coll = path.match(/^\/collections\/([^/]+)\/points\/(scroll|delete)$/);
    if (coll) {
      const c = decodeURIComponent(coll[1]);
      if (coll[2] === "scroll") return json({ result: { points: scrolled[c] ?? [] } });
      deletes.push({ collection: c, ids: deletedIds(body) });
      return json({ result: {} });
    }
    const one = path.match(/^\/collections\/([^/]+)\/points$/);
    if (one && Array.isArray(body?.ids)) { // the points it has, less those that were deleted
      const c = decodeURIComponent(one[1]), gone = deletes.filter((d) => d.collection === c).flatMap((d) => d.ids as string[]);
      return json({ result: (scrolled[c] ?? []).filter((p) => body.ids.includes(p.id) && !gone.includes(p.id)) });
    }
    return json({ result: [] });
  }) as typeof fetch;
}

async function callTool(name: string, args: Record<string, unknown>): Promise<{ text: string; isError?: boolean }> {
  vi.resetModules();
  const idx = await import("../src/index.js");
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await idx._connectServerForTests(serverT);
  const client = new Client({ name: "organize-prune-pinned-test", version: "0.0.0" });
  await client.connect(clientT);
  try {
    const res: any = await client.callTool({ name, arguments: args });
    return { text: res.content?.[0]?.text ?? "", isError: res.isError };
  } finally {
    await client.close();
  }
}

// Qdrant point ids are UUIDs (or unsigned integers), and the server refuses an answer
// carrying anything else (src/backend-error.ts): each fixture name stands for one UUID.
const NAMES = ["pinned-old", "plain-old", "unpinned-old"];
const ID = (name: string): string => `00000000-0000-4000-8000-${String(NAMES.indexOf(name) + 1).padStart(12, "0")}`;

beforeEach(() => {
  for (const k of ENV_KEYS) { savedEnv[k] = process.env[k]; delete process.env[k]; }
  process.env.QDRANT_URL = QDRANT_URL;
  process.env.OLLAMA_URL = OLLAMA_URL;
  deletes = [];
  scrolled = {
    claude_memories: [
      { id: ID("pinned-old"), payload: { content: "keep me", created_at: OLD, pinned: true, pinned_at: OLD } },
      { id: ID("plain-old"), payload: { content: "drop me", created_at: OLD } },
      { id: ID("unpinned-old"), payload: { content: "was pinned once", created_at: OLD, pinned: false } },
    ],
  };
  installFetchStub();
});
afterEach(() => {
  globalThis.fetch = realFetch;
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k];
  }
});

describe("memory_organize prune leaves pinned memories alone", () => {
  it("dry_run: false deletes the unpinned candidates only", async () => {
    const res = await callTool("memory_organize", { operation: "prune", criteria: { older_than_days: 30 }, dry_run: false });
    expect(res.isError, res.text).toBeFalsy();
    const ids = deletes.filter((d) => d.collection === "claude_memories").flatMap((d) => d.ids as string[]);
    expect(ids).toEqual(["plain-old", "unpinned-old"].map(ID));
    expect(JSON.parse(res.text).deleted).toBe(2);
  });

  it("the dry run does not list a pinned memory", async () => {
    const res = await callTool("memory_organize", { operation: "prune", criteria: { older_than_days: 30 } });
    expect(res.isError, res.text).toBeFalsy();
    const out = JSON.parse(res.text);
    expect(out.would_delete).toBe(2);
    expect(out.candidates.map((c: { id: string }) => c.id)).toEqual(["plain-old", "unpinned-old"].map(ID));
    expect(deletes).toEqual([]);
  });
});
