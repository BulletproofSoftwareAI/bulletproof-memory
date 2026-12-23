// pin_memory promises "Pinned memories persist in their tier until unpinned"
// (src/index.ts pin_memory). Until this fix only the in-server
// HippocampalConsolidation honoured `pinned`; the scheduled n8n workflows and
// the memory_prune engine pruned, drained or expired pinned memories anyway.
//
// Also covers a data-loss path in PruningEngine.executePrune: when the point had
// no stored vector and re-embedding failed, the cold copy was skipped but the
// original was still deleted.
//
// Pure unit test: the workflow Code nodes run in node:vm with a fake
// helpers.httpRequest; no n8n, Qdrant or Ollama.

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import vm from "node:vm";
import type { MemoryEnhancementDeps } from "../src/memory-enhancements.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const WORKFLOWS = join(__dirname, "..", "..", "..", "workflows");

type Json = Record<string, any>;
const PAST = new Date(Date.now() - 86_400_000).toISOString();

function codeNode(file: string, name: string): string {
  const wf = JSON.parse(readFileSync(join(WORKFLOWS, file), "utf8"));
  const copies = [...wf.nodes, ...(wf.activeVersion?.nodes ?? [])].filter((n: Json) => n.name === name);
  expect(copies.length).toBeGreaterThan(0);
  const codes = new Set(copies.map((n: Json) => n.parameters.jsCode));
  expect(codes.size, `${file} :: ${name} copies differ`).toBe(1);
  return copies[0].parameters.jsCode;
}

/** Run a Code node against an in-memory Qdrant. Returns what it stored and deleted. */
async function runCode(code: string, collections: Record<string, Json[]>, extra: Json = {}) {
  const stored: Array<{ collection: string; id: string }> = [];
  const deleted: Array<{ collection: string; ids: string[] }> = [];
  const helpers = {
    httpRequest: async (req: Json) => {
      const url: string = req.url;
      const body = typeof req.body === "string" ? JSON.parse(req.body) : req.body;
      if (url.includes("/api/embed")) return { embeddings: [[0.1, 0.2]], embedding: [0.1, 0.2] };
      const m = url.match(/\/collections\/([^/]+)\/points(\/[a-z]+)?$/);
      if (!m) return {};
      const [, coll, op] = m;
      if (op === "/scroll") return { result: { points: collections[coll] ?? [] } };
      if (op === "/delete") { deleted.push({ collection: coll, ids: qdrantDeleteSelection(body, collections[coll] ?? []) }); return {}; }
      if (!op && req.method === "PUT") { for (const p of body.points) stored.push({ collection: coll, id: p.id }); return {}; }
      return {};
    },
  };
  const ctx = vm.createContext({ helpers, $env: {}, console, Date, JSON, Math, Promise, ...extra });
  const result = await vm.runInContext(`(async () => {\n${code}\n})()`, ctx);
  const deletedIds = (coll: string) => deleted.filter((d) => d.collection === coll).flatMap((d) => d.ids);
  return { result, stored, deletedIds };
}

describe("n8n workflows leave pinned memories alone", () => {
  // Pruning, consolidation and tier transfer: workflows-on-server.test.ts, "a pin holds".
  it("the TTL sweep does not list a pinned memory as expired", async () => {
    const code = codeNode("memory-ttl-sweep-daily-0300-utc.json", "Filter Expired");
    const points = [
      { id: "pinned", payload: { content: "a", expires_at: PAST, pinned: true } },
      { id: "plain", payload: { content: "b", expires_at: PAST } },
    ];
    const $input = { first: () => ({ json: { result: { points } } }) };
    const $ = () => ({ first: () => ({ json: { collection: "claude_memories" } }) });
    const { result } = await runCode(code, {}, { $input, $ });
    expect(result[0].json.point_ids).toEqual(["plain"]);
  });
});

// ── memory-compaction-workflow (every 6 h, activated at import) ──────────────
// The workflow summarises the oldest half of each type and then deletes the
// originals from claude_memories. Here the Code nodes that choose run over
// pinned + unpinned memories.
const COMPACTION = "memory-compaction-workflow.json";

/** The ids a Qdrant points/delete selector removes from `points` (has_id, match.value, must/must_not). */
function qdrantDeleteSelection(body: Json, points: Json[]): string[] {
  if (Array.isArray(body.points)) return points.filter((p) => body.points.includes(p.id)).map((p) => p.id);
  const f = body.filter;
  if (!f) throw new Error("delete body has neither points nor filter");
  for (const k of Object.keys(f)) if (k !== "must" && k !== "must_not") throw new Error(`unsupported clause ${k}`);
  const holds = (p: Json, c: Json): boolean => {
    if ("has_id" in c) return c.has_id.includes(p.id);
    if (typeof c.key === "string" && c.match && "value" in c.match) return p.payload?.[c.key] === c.match.value;
    throw new Error(`unsupported condition ${JSON.stringify(c)}`);
  };
  return points
    .filter((p) => (f.must ?? []).every((c: Json) => holds(p, c)) && !(f.must_not ?? []).some((c: Json) => holds(p, c)))
    .map((p) => p.id);
}

function compactionMemories(): Json[] {
  // 60 facts in one project (threshold 50); the five oldest are pinned as pin_memory writes them.
  return Array.from({ length: 60 }, (_, i) => ({
    id: `m-${String(i).padStart(2, "0")}`,
    payload: {
      content: `fact ${i}`,
      type: "fact",
      project: "p",
      created_at: new Date(Date.UTC(2025, 0, 1 + i)).toISOString(),
      ...(i < 5 ? { pinned: true, pinned_at: "2025-06-01T00:00:00.000Z" } : {}),
    },
  }));
}

describe("memory compaction leaves pinned memories alone", () => {
  it("Identify Clusters and Create Summary never select a pinned memory", async () => {
    const points = compactionMemories();
    const asInput = (json: Json) => ({ $input: { first: () => ({ json }), all: () => [{ json }] } });
    const threshold = await runCode(codeNode(COMPACTION, "Check Compaction Threshold"), {}, asInput({ result: { points } }));
    expect(threshold.result.needsCompaction).toBe(true);
    const clusters = await runCode(codeNode(COMPACTION, "Identify Clusters"), {}, asInput(threshold.result));
    expect(clusters.result.length).toBe(1);
    const selected: string[] = clusters.result[0].memories.map((m: Json) => m.id);
    const pinned = points.filter((p) => p.payload.pinned === true).map((p) => p.id);
    expect(selected.filter((id) => pinned.includes(id))).toEqual([]);
    // Not vacuous: the oldest unpinned half (27 of 55) is still compacted.
    expect(selected).toEqual(points.slice(5, 5 + 27).map((p) => p.id));
    const summary = await runCode(codeNode(COMPACTION, "Create Summary"), {}, asInput(clusters.result[0]));
    expect(summary.result).toHaveLength(1);
    expect(summary.result[0].json.memories.map((m: Json) => m.id)).toEqual(selected);
  });
  // One pinned while the summary is stored: workflows-on-server.test.ts, "a pin holds".
});

// ── memory_prune (PruningEngine) ─────────────────────────────────────────────
function deps(over: Partial<MemoryEnhancementDeps> = {}) {
  const deleted: string[] = [];
  const stored: string[] = [];
  const d = {
    generateEmbedding: async () => [0.1, 0.2],
    storePoint: async (_c: string, id: string) => { stored.push(id); },
    scrollPoints: async () => [],
    searchPoints: async () => [],
    deletePoints: async (_c: string, ids: string[]) => { deleted.push(...ids); },
    updatePayload: async () => {},
    logAudit: async () => null,
    qdrantRequest: async () => ({}),
    generateUUID: () => "cold-id",
    getPoint: async () => null,
    ollamaGenerate: async () => null,
    computeTemporalScore: () => 1,
    ...over,
  } as MemoryEnhancementDeps;
  return { d, deleted, stored };
}

describe("PruningEngine respects pinned and never deletes without a cold copy", () => {
  it("identifyCandidates skips pinned points", async () => {
    const { PruningEngine } = await import("../src/memory-enhancements.js");
    const pts = [
      { id: "pinned", payload: { content: "a", status: "superseded", pinned: true } },
      { id: "plain", payload: { content: "b", status: "superseded" } },
    ];
    const { d } = deps({ scrollPoints: async () => pts });
    const ids = (await new PruningEngine(d).identifyCandidates()).map((c) => c.id);
    expect(ids).toEqual(["plain"]);
  });

  it("executePrune refuses a pinned memory and deletes nothing", async () => {
    const { PruningEngine } = await import("../src/memory-enhancements.js");
    const { d, deleted, stored } = deps({
      getPoint: async () => ({ id: "pinned", payload: { content: "a", pinned: true }, vector: [0.1] }),
    });
    await expect(new PruningEngine(d).executePrune("pinned")).rejects.toThrow(/pinned/);
    expect(deleted).toEqual([]);
    expect(stored).toEqual([]);
  });

  it("executePrune keeps the original when no vector can be stored in cold", async () => {
    const { PruningEngine } = await import("../src/memory-enhancements.js");
    const { d, deleted, stored } = deps({
      getPoint: async () => ({ id: "m1", payload: { content: "a" } }),
      generateEmbedding: async () => null,
    });
    await expect(new PruningEngine(d).executePrune("m1")).rejects.toThrow(/embedding/i);
    expect(stored).toEqual([]);
    expect(deleted).toEqual([]);
  });
});
