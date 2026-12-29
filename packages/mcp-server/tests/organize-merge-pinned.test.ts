// memory_organize operation=cluster action=merge stored one merged memory and
// deleted every cluster candidate with no `pinned` check, so a merge deleted
// pinned memories (pin_memory: "Pinned memories persist in their tier until
// unpinned"). The rule: merge never merges or deletes a
// pinned memory, the same as compaction, prune and decay.
//
// Hermetic: the registered tool runs through an SDK client over an in-memory
// transport; Qdrant and Ollama sit behind a global fetch stub on dead loopback
// ports, and every CLAUDE_MEMORY_PG_* variable is cleared.
import { deletedIds as idsIn } from "./helpers/deleted-ids.js";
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
type Point = { id: string; score: number; payload: Record<string, unknown> };

let searched: Record<string, Point[]>;
let stores: Array<{ collection: string; points: Array<{ id: string; payload: Record<string, unknown> }> }>;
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
    const coll = path.match(/^\/collections\/([^/]+)\/points\/(search|delete)$/);
    if (coll) {
      const c = decodeURIComponent(coll[1]);
      if (coll[2] === "search") return json({ result: searched[c] ?? [] });
      deletes.push({ collection: c, ids: idsIn(body) });
      return json({ result: {} });
    }
    const put = path.match(/^\/collections\/([^/]+)\/points$/);
    if (put && (init?.method ?? "GET") === "PUT") {
      stores.push({ collection: decodeURIComponent(put[1]), points: body?.points ?? [] });
      return json({ result: {} });
    }
    // A point stored in this test can be read back, as in Qdrant.
    if (put && body?.ids) {
      const c = decodeURIComponent(put[1]);
      const gone = deletes.filter((d) => d.collection === c).flatMap((d) => d.ids as string[]);
      const points = [...(searched[c] ?? []), ...stores.filter((s) => s.collection === c).flatMap((s) => s.points)];
      return json({ result: points.filter((p) => body.ids.includes(p.id) && !gone.includes(p.id)).map(({ id, payload }) => ({ id, payload })) });
    }
    // A payload change by condition: applied to what is stored here, and answered as Qdrant 1.20 does.
    const set = path.match(/^\/collections\/([^/]+)\/points\/payload$/);
    if (set) {
      const ids = (body.filter?.must ?? []).flatMap((c: any) => c.has_id ?? []);
      for (const p of stores.filter((s) => s.collection === decodeURIComponent(set[1])).flatMap((s) => s.points)) {
        if (ids.includes(p.id)) p.payload = Object.fromEntries(Object.entries({ ...p.payload, ...body.payload }).filter(([, v]) => v !== null));
      }
      return json({ result: { operation_id: 1, status: "completed" }, status: "ok", time: 0.001 });
    }
    if (path.endsWith("/points/scroll")) { // by id: as a read of the points
      const ids = body?.filter?.must?.[0]?.has_id;
      const found = ids ? (await (await fetch(url.replace("/scroll", ""), { method: "POST", body: JSON.stringify({ ids }) })).json()).result : [];
      return json({ result: { points: found, next_page_offset: null } });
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
  const client = new Client({ name: "organize-merge-pinned-test", version: "0.0.0" });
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
const NAMES = ["plain-a", "pinned-b", "unpinned-c", "pinned-a", "pinned-c"];
const ID = (name: string): string => `00000000-0000-4000-8000-${String(NAMES.indexOf(name) + 1).padStart(12, "0")}`;
const pinned = (name: string, content: string): Point =>
  ({ id: ID(name), score: 0.95, payload: { content, created_at: OLD, pinned: true, pinned_at: OLD } });
const plain = (name: string, content: string, extra: Record<string, unknown> = {}): Point =>
  ({ id: ID(name), score: 0.95, payload: { content, created_at: OLD, ...extra } });

const merge = (min_cluster_size: number) =>
  callTool("memory_organize", { operation: "cluster", action: "merge", query: "q", min_cluster_size });
const deletedIds = () =>
  deletes.filter((d) => d.collection === "claude_memories").flatMap((d) => d.ids as string[]);
const storedPoints = () =>
  stores.filter((s) => s.collection === "claude_memories").flatMap((s) => s.points);

beforeEach(() => {
  for (const k of ENV_KEYS) { savedEnv[k] = process.env[k]; delete process.env[k]; }
  process.env.QDRANT_URL = QDRANT_URL;
  process.env.OLLAMA_URL = OLLAMA_URL;
  deletes = [];
  stores = [];
  searched = { claude_memories: [] };
  installFetchStub();
});
afterEach(() => {
  globalThis.fetch = realFetch;
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k];
  }
});

describe("memory_organize merge leaves pinned memories alone", () => {
  it("a cluster of 3 with 1 pinned merges and deletes only the 2 unpinned", async () => {
    searched.claude_memories = [
      plain("plain-a", "alpha"),
      pinned("pinned-b", "keep me"),
      plain("unpinned-c", "gamma", { pinned: false }),
    ];
    const res = await merge(3);
    expect(res.isError, res.text).toBeFalsy();
    expect(deletedIds()).toEqual(["plain-a", "unpinned-c"].map(ID));
    const stored = storedPoints();
    expect(stored).toHaveLength(1);
    expect(stored[0].payload.source_ids).toEqual(["plain-a", "unpinned-c"].map(ID));
    expect(stored[0].payload.content).toBe("alpha\n\n---\n\ngamma");
    const out = JSON.parse(res.text);
    expect(out.memories_merged).toBe(2);
    expect(out.pinned_skipped).toBe(1);
    expect(out.merged_id).toBe(stored[0].id);
  });

  it("a cluster of 2 with 1 pinned stores and deletes nothing", async () => {
    searched.claude_memories = [plain("plain-a", "alpha"), pinned("pinned-b", "keep me")];
    const res = await merge(2);
    expect(res.isError, res.text).toBeFalsy();
    expect(deletes).toEqual([]);
    expect(storedPoints()).toEqual([]);
    const out = JSON.parse(res.text);
    expect(out.success).toBe(true);
    expect(out.memories_merged).toBe(0);
    expect(out.pinned_skipped).toBe(1);
    expect(out.message).toMatch(/pinned memories are not merged/i);
  });

  it("an all-pinned cluster stores and deletes nothing", async () => {
    searched.claude_memories = [
      pinned("pinned-a", "one"), pinned("pinned-b", "two"), pinned("pinned-c", "three"),
    ];
    const res = await merge(3);
    expect(res.isError, res.text).toBeFalsy();
    expect(deletes).toEqual([]);
    expect(storedPoints()).toEqual([]);
    const out = JSON.parse(res.text);
    expect(out.success).toBe(true);
    expect(out.memories_merged).toBe(0);
    expect(out.pinned_skipped).toBe(3);
  });
});
