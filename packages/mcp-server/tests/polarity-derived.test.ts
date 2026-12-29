// memory-polarity spec rev 3.6 §5.2 (T6): fresh-payload paths with derivation.
//   REQ-POL-009 (derived memories carry the most restrictive source polarity, polarity_source
//   "derived"), C-POL-3 (and the least-trusted provenance, always present; LLM paths are
//   `generated`), REQ-POL-018 (the concat paths carry gov_approval_status when any source has it).
//
// Paths, by symbol (§5.2 rows 1-6):
//   1 memory_summarize            buildSummaryPayload           (concat)  src/index.ts
//   2 memory_organize summarize   buildClusterSummaryPayload    (concat)  src/index.ts
//   3 memory_organize merge       buildMergedPayload            (concat)  src/index.ts
//   4 abstraction facts           AbstractionEngine.extractFacts         (llm) src/memory-enhancements.ts
//   5 abstraction principles      AbstractionEngine.groupIntoPrinciples  (llm) src/memory-enhancements.ts
//   6 consolidation extraction    HippocampalConsolidation.runConsolidationCycle (llm) src/frontier-capabilities.ts
// Rows 7-8 (n8n compaction, abstract-memories.py) are T7/T8 and live in their own tests.
//
// Hermetic. The MCP-level cases drive the registered tools through an SDK client over an
// in-memory transport pair, with Qdrant and Ollama behind a global fetch stub on dead loopback
// ports; every CLAUDE_MEMORY_PG_* variable is cleared so no pool to the live Postgres is built.
// The engine cases use stub deps. Nothing here reaches a live service.
import { keepingPoints } from "./helpers/kept-points.js";
import { deletedIds } from "./helpers/deleted-ids.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildSummaryPayload, buildClusterSummaryPayload, buildMergedPayload } from "../src/index.js";
import { polarityBoost } from "../src/polarity.js";
import { AbstractionEngine, type MemoryEnhancementDeps } from "../src/memory-enhancements.js";
import { HippocampalConsolidation, type FrontierDeps } from "../src/frontier-capabilities.js";

const QDRANT_URL = "http://127.0.0.1:59979";   // never dialed: the stub intercepts
const OLLAMA_URL = "http://127.0.0.1:59977";
const NOW = "2026-10-10T12:00:00.000Z";

const ENV_KEYS = [
  "QDRANT_URL", "OLLAMA_URL",
  "CLAUDE_MEMORY_PG_USER", "CLAUDE_MEMORY_PG_DB", "CLAUDE_MEMORY_PG_PASSWORD",
  "CLAUDE_MEMORY_PG_HOST", "CLAUDE_MEMORY_PG_PORT",
  "STAGE_8_DUAL_WRITE", "STAGE_11_DUAL_WRITE", "STAGE_13_DUAL_WRITE",
] as const;

const uid = (n: number): string => `00000000-0000-0000-0000-${String(n).padStart(12, "0")}`;
type Payload = Record<string, unknown>;

// ── C-POL-3 sources (synthetic) ──────────────────────────────────────────────
const GEN_CONSTRAINT: Payload = { content: "gen rule", polarity: "constraint", provenance_status: "generated" };
const UC_PREFERENCE: Payload = { content: "uc pref", polarity: "preference", provenance_status: "user_confirmed" };
const OBS_CONSTRAINT: Payload = { content: "obs rule", polarity: "constraint", provenance_status: "observed" };
const OBS_FACT: Payload = { content: "obs fact", provenance_status: "observed" };
const PENDING: Payload = { content: "pending one", provenance_status: "observed", gov_approval_status: "pending_review" };
const APPROVED: Payload = { content: "approved one", provenance_status: "observed", gov_approval_status: "approved" };
// Review H2: a constraint the boost already refuses (it needs confirmation).
const UNCONFIRMED_CONSTRAINT: Payload = {
  content: "unconfirmed rule", polarity: "constraint", provenance_status: "user_confirmed", requires_user_confirmation: true };

const DERIVED_KEYS = ["polarity", "polarity_source", "provenance_status", "gov_approval_status", "requires_user_confirmation"];
const withoutDerived = (p: Payload): Payload =>
  Object.fromEntries(Object.entries(p).filter(([k]) => !DERIVED_KEYS.includes(k)));

// ── §5.2 rows 1-3: the pure builders ────────────────────────────────────────
describe("concat builders (§5.2 rows 1-3)", () => {
  const builders = {
    summarize: (sources: Payload[]) => buildSummaryPayload({
      summary: "S", memory_ids: sources.map((_s, i) => uid(i + 1)), tier: "long_term", sourcePayloads: sources, now: NOW }),
    cluster_summarize: (sources: Payload[]) => buildClusterSummaryPayload({
      summary: "S", candidates: sources.map((payload, i) => ({ id: uid(i + 1), payload })), now: NOW }),
    merge: (sources: Payload[]) => buildMergedPayload({
      merged: "S", candidates: sources.map((payload, i) => ({ id: uid(i + 1), payload })), now: NOW }),
  } as const;

  it("keep every pre-polarity field byte-equal and in order (regression pin)", () => {
    const sources = [OBS_FACT, OBS_FACT];
    // The pre-polarity literals, copied from src/index.ts at 8b7a226.
    expect(withoutDerived(builders.summarize(sources))).toEqual({
      content: "S", type: "context", summarized_from: [uid(1), uid(2)], created_at: NOW, tier: "long_term", is_summary: true,
    });
    expect(Object.keys(builders.summarize(sources)).slice(0, 6))
      .toEqual(["content", "type", "summarized_from", "created_at", "tier", "is_summary"]);
    expect(withoutDerived(builders.cluster_summarize(sources))).toEqual({
      content: "S", type: "context", is_cluster_summary: true, member_ids: [uid(1), uid(2)], created_at: NOW, tier: "long_term",
    });
    expect(Object.keys(builders.cluster_summarize(sources)).slice(0, 6))
      .toEqual(["content", "type", "is_cluster_summary", "member_ids", "created_at", "tier"]);
    expect(withoutDerived(builders.merge(sources))).toEqual({
      content: "S", type: "context", is_merged: true, source_ids: [uid(1), uid(2)], created_at: NOW, tier: "long_term",
    });
    expect(Object.keys(builders.merge(sources)).slice(0, 6))
      .toEqual(["content", "type", "is_merged", "source_ids", "created_at", "tier"]);
  });

  for (const [name, build] of Object.entries(builders)) {
    describe(name, () => {
      it("C-POL-3: generated constraint + user_confirmed preference → constraint, generated, boost 1.0", () => {
        const p = build([GEN_CONSTRAINT, UC_PREFERENCE]);
        expect(p).toMatchObject({ polarity: "constraint", polarity_source: "derived", provenance_status: "generated" });
        expect(polarityBoost(p)).toEqual({ boost: 1, reason: "ineligible:generated" });
      });

      it("C-POL-3: observed constraint + observed fact → constraint, observed, boost 1.5", () => {
        const p = build([OBS_CONSTRAINT, OBS_FACT]);
        expect(p).toMatchObject({ polarity: "constraint", polarity_source: "derived", provenance_status: "observed" });
        expect(polarityBoost(p)).toEqual({ boost: 1.5, reason: "constraint" });
      });

      it("most restrictive polarity: directive + preference → directive", () => {
        const p = build([{ ...UC_PREFERENCE }, { ...UC_PREFERENCE, polarity: "directive" }]);
        expect(p).toMatchObject({ polarity: "directive", polarity_source: "derived", provenance_status: "user_confirmed" });
      });

      it("finding 7: no-polarity sources are still stamped least-trust, and get no polarity keys", () => {
        const p = build([{ content: "a", provenance_status: "inferred" }, { content: "b", provenance_status: "user_confirmed" }]);
        expect(p.provenance_status).toBe("inferred");
        expect(p).not.toHaveProperty("polarity");
        expect(p).not.toHaveProperty("polarity_source");
        // A source with no provenance counts as its derived value: source "user" → observed, {} → observed.
        expect(build([{ content: "a", source: "user" }, { content: "b" }]).provenance_status).toBe("observed");
        // An invalid provenance counts as generated.
        expect(build([{ content: "a", provenance_status: "bogus" }, OBS_FACT]).provenance_status).toBe("generated");
      });

      it("REQ-POL-018: carries gov_approval_status when any source has it, omits it otherwise", () => {
        expect(build([OBS_FACT, PENDING]).gov_approval_status).toBe("pending_review");
        expect(build([OBS_FACT, OBS_FACT])).not.toHaveProperty("gov_approval_status");
        expect(build([OBS_FACT, APPROVED])).not.toHaveProperty("gov_approval_status");
      });

      it("H2: a source needing confirmation keeps the derived constraint boost-ineligible", () => {
        expect(polarityBoost(UNCONFIRMED_CONSTRAINT)).toEqual({ boost: 1, reason: "ineligible:requires_confirmation" });
        const p = build([UNCONFIRMED_CONSTRAINT, UC_PREFERENCE]);
        expect(p).toMatchObject({
          polarity: "constraint", polarity_source: "derived", provenance_status: "user_confirmed",
          requires_user_confirmation: true,
        });
        expect(polarityBoost(p)).toEqual({ boost: 1, reason: "ineligible:requires_confirmation" });
        // Only a literal true is inherited; no source flag → no key.
        expect(build([OBS_CONSTRAINT, { ...OBS_FACT, requires_user_confirmation: "true" }]))
          .not.toHaveProperty("requires_user_confirmation");
        expect(build([OBS_CONSTRAINT, { ...OBS_FACT, requires_user_confirmation: false }]))
          .not.toHaveProperty("requires_user_confirmation");
      });
    });
  }

  it("a cluster candidate with no payload counts as an empty source (derives as observed)", () => {
    const p = buildMergedPayload({ merged: "S", candidates: [{ id: uid(1) }, { id: uid(2), payload: UC_PREFERENCE }], now: NOW });
    expect(p).toMatchObject({ polarity: "preference", polarity_source: "derived", provenance_status: "observed" });
  });
});

// ── §5.2 rows 1-3 through the registered tools ──────────────────────────────
interface StubState {
  points: Record<string, Record<string, Payload>>;   // collection → id → payload (getPoint)
  search: Record<string, Array<{ id: string; score: number; payload: Payload }>>;
  puts: Array<{ collection: string; payload: Payload }>;
  deletes: Array<{ collection: string; ids: unknown }>;
}
const realFetch = globalThis.fetch;
const savedEnv: Record<string, string | undefined> = {};
let stub: StubState;

function installFetchStub(): void {
  const json = (body: unknown): Response =>
    new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    let body: any = null;
    try { body = init?.body ? JSON.parse(String(init.body)) : null; } catch { body = null; }
    const path = url.replace(/^https?:\/\/[^/]+/, "").split("?")[0];
    if (url.startsWith(`${OLLAMA_URL}/api/embeddings`)) return json({ embedding: new Array(768).fill(0.01) });
    if (url.startsWith(`${OLLAMA_URL}/api/generate`)) return json({ response: "internal" });
    const coll = path.match(/^\/collections\/([^/]+)\/points(?:\/(search|delete|payload))?$/);
    if (coll) {
      const c = decodeURIComponent(coll[1]);
      if (coll[2] === "payload") { // null removes a field, as in Qdrant
        for (const id of deletedIds(body)) for (const [k, v] of Object.entries(stub.points[c]?.[id as string] ? body.payload : {})) if (v === null) delete stub.points[c][id as string][k]; else stub.points[c][id as string][k] = v as any;
        return json({ result: { status: "acknowledged" } });
      }
      if (coll[2] === "search") return json({ result: stub.search[c] ?? [] });
      if (coll[2] === "delete") { stub.deletes.push({ collection: c, ids: deletedIds(body) }); for (const id of deletedIds(body)) delete stub.points[c]?.[id as string]; return json({ result: {} }); }
      if (method === "PUT") {
        // A stored point can be read back, as in Qdrant.
        for (const p of body?.points ?? []) { stub.puts.push({ collection: c, payload: p.payload }); (stub.points[c] ??= {})[p.id] = p.payload; }
        return json({ result: { status: "acknowledged" } });
      }
      if (method === "POST" && Array.isArray(body?.ids)) {
        const found = body.ids.filter((id: string) => stub.points[c]?.[id])
          .map((id: string) => ({ id, payload: stub.points[c][id] }));
        return json({ result: found });
      }
    }
    if (path.endsWith("/points/scroll")) { // only by id: the sources of a derived text are read again
      const held = stub.points[decodeURIComponent(path.split("/")[2])] ?? {}, ids: string[] = body?.filter?.must?.[0]?.has_id ?? [];
      return json({ result: { points: ids.filter((id) => held[id]).map((id) => ({ id, payload: held[id] })), next_page_offset: null } });
    }
    return json({ result: [] });
  }) as typeof fetch;
}

type IndexModule = typeof import("../src/index.js");

async function callTool(name: string, args: Record<string, unknown>): Promise<{ text: string; isError?: boolean }> {
  vi.resetModules();
  const idx: IndexModule = await import("../src/index.js");
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await idx._connectServerForTests(serverT);
  const client = new Client({ name: "polarity-derived-test", version: "0.0.0" });
  await client.connect(clientT);
  try {
    const res: any = await client.callTool({ name, arguments: args });
    return { text: res.content?.[0]?.text ?? "", isError: res.isError };
  } finally {
    await client.close();
  }
}

const putsTo = (collection: string): Payload[] => stub.puts.filter((p) => p.collection === collection).map((p) => p.payload);

// File-wide: PG and dual-write env cleared (so no engine path can build a pool to the live
// Postgres), Qdrant/Ollama pointed at dead loopback ports, and every fetch stubbed.
beforeEach(() => {
  for (const k of ENV_KEYS) { savedEnv[k] = process.env[k]; delete process.env[k]; }
  process.env.QDRANT_URL = QDRANT_URL;
  process.env.OLLAMA_URL = OLLAMA_URL;
  stub = { points: {}, search: {}, puts: [], deletes: [] };
  installFetchStub();
});
afterEach(() => {
  globalThis.fetch = realFetch;
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k];
  }
});

describe("registered tools carry the derived fields (§5.2 rows 1-3)", () => {

  it("memory_summarize collects the source payloads (a missing id is not a source)", async () => {
    stub.points.claude_memories = { [uid(1)]: OBS_CONSTRAINT, [uid(2)]: OBS_FACT };
    const res = await callTool("memory_summarize", { memory_ids: [uid(1), uid(2), uid(3)], tier: "long_term" });
    expect(res.isError, res.text).toBeFalsy();
    const [p] = putsTo("claude_memories");
    expect(p).toMatchObject({
      // Only the ids whose text the summary holds (one per section), so an
      // erasure can remove a section (1.1.10).
      is_summary: true, summarized_from: [uid(1), uid(2)],
      polarity: "constraint", polarity_source: "derived", provenance_status: "observed",
    });
    expect(p).not.toHaveProperty("gov_approval_status");
    expect(polarityBoost(p).boost).toBe(1.5);
  });

  it("memory_summarize: a generated source pulls the summary down and a pending source tags it", async () => {
    stub.points.working_memory = { [uid(1)]: GEN_CONSTRAINT, [uid(2)]: PENDING };
    const res = await callTool("memory_summarize", { memory_ids: [uid(1), uid(2)], tier: "working" });
    expect(res.isError, res.text).toBeFalsy();
    const [p] = putsTo("working_memory");
    expect(p).toMatchObject({
      polarity: "constraint", polarity_source: "derived", provenance_status: "generated", gov_approval_status: "pending_review",
    });
    expect(polarityBoost(p)).toEqual({ boost: 1, reason: "ineligible:generated" });
  });

  it("memory_organize cluster summarize derives over the candidates' payloads", async () => {
    stub.search.claude_memories = [
      { id: uid(11), score: 0.95, payload: OBS_CONSTRAINT },
      { id: uid(12), score: 0.94, payload: UC_PREFERENCE },
      { id: uid(13), score: 0.93, payload: PENDING },
    ];
    stub.points.claude_memories = { [uid(11)]: OBS_CONSTRAINT, [uid(12)]: UC_PREFERENCE, [uid(13)]: PENDING }; // what a search finds is there
    const res = await callTool("memory_organize", { operation: "cluster", query: "q", action: "summarize" });
    expect(res.isError, res.text).toBeFalsy();
    const [p] = putsTo("claude_memories");
    expect(p).toMatchObject({
      is_cluster_summary: true, member_ids: [uid(11), uid(12), uid(13)],
      polarity: "constraint", polarity_source: "derived", provenance_status: "observed", gov_approval_status: "pending_review",
    });
    expect(stub.deletes).toEqual([]);   // originals preserved
  });

  it("memory_organize cluster merge: C-POL-3 merge(generated constraint + user_confirmed preference)", async () => {
    stub.search.claude_memories = [
      { id: uid(21), score: 0.95, payload: GEN_CONSTRAINT },
      { id: uid(22), score: 0.94, payload: UC_PREFERENCE },
    ];
    stub.points.claude_memories = { [uid(21)]: GEN_CONSTRAINT, [uid(22)]: UC_PREFERENCE }; // what a search finds is there
    const res = await callTool("memory_organize", { operation: "cluster", query: "q", action: "merge", min_cluster_size: 2 });
    expect(res.isError, res.text).toBeFalsy();
    const [p] = putsTo("claude_memories");
    expect(p).toMatchObject({
      is_merged: true, source_ids: [uid(21), uid(22)],
      polarity: "constraint", polarity_source: "derived", provenance_status: "generated",
    });
    expect(p).not.toHaveProperty("gov_approval_status");
    expect(polarityBoost(p)).toEqual({ boost: 1, reason: "ineligible:generated" });
    expect(stub.deletes).toEqual([uid(21), uid(22)].map((id) => ({ collection: "claude_memories", ids: [id] })));   // one conditional delete each
  });
});

// ── §5.2 rows 4-5: AbstractionEngine ────────────────────────────────────────
function enhancementDeps(answers: string[]): { deps: MemoryEnhancementDeps; stored: Array<{ collection: string; payload: Payload }> } {
  const stored: Array<{ collection: string; payload: Payload }> = [];
  let n = 1000;
  const queue = [...answers];
  const deps = {
    generateEmbedding: async () => new Array(8).fill(0.1),
    storePoint: async (collection: string, _id: string, _v: number[], payload: Payload) => { stored.push({ collection, payload }); },
    scrollPoints: async () => [], searchPoints: async () => [], deletePoints: async () => {}, updatePayload: async () => {},
    logAudit: async () => null, qdrantRequest: async () => ({}), generateUUID: () => uid(n++),
    getPoint: async () => null, ollamaGenerate: async () => queue.shift() ?? null, computeTemporalScore: () => 1,
  } as unknown as MemoryEnhancementDeps;
  return { deps: keepingPoints(deps), stored };
}

describe("AbstractionEngine (§5.2 rows 4-5, REQ-POL-009)", () => {
  it("consolidate: facts and principles are `generated` with no polarity; heuristics stay as they are", async () => {
    const { deps, stored } = enhancementDeps([
      JSON.stringify(["Never run migrations on Friday", "The deploy host is a replica"]),
      JSON.stringify([{ principle: "Deploys follow a calendar", source_indices: [0, 1] }]),
      "[]",
    ]);
    const engine = new AbstractionEngine(deps);
    const result = await engine.consolidate([
      { id: uid(1), content: "episode one" }, { id: uid(2), content: "episode two" },
    ]);
    const memories = stored.filter((s) => s.collection === "claude_memories").map((s) => s.payload);
    const facts = memories.filter((p) => p.tier === "fact");
    const principles = memories.filter((p) => p.tier === "principle");
    expect(facts).toHaveLength(2);
    expect(principles).toHaveLength(1);
    for (const p of [...facts, ...principles]) {
      expect(p.provenance_status).toBe("generated");
      expect(p).not.toHaveProperty("polarity");
      expect(p).not.toHaveProperty("polarity_source");
      expect(p).not.toHaveProperty("gov_approval_status");
      expect(polarityBoost({ ...p, polarity: "constraint" }).reason).toBe("ineligible:generated");
    }
    // ExtractedItem carries the derived fields as stored (§5.2 row 4).
    for (const f of result.facts) {
      expect(f.provenance_status).toBe("generated");
      expect(f).not.toHaveProperty("polarity");
    }
    // Edges are untouched by derivation.
    for (const e of stored.filter((s) => s.collection === "memory_links")) {
      expect(e.payload).not.toHaveProperty("provenance_status");
    }
  });

  it("C-POL-3: an LLM principle from a user_confirmed constraint → constraint, generated, boost 1.0", async () => {
    const { deps, stored } = enhancementDeps([
      JSON.stringify([{ principle: "Keep secrets out of logs", source_indices: [0, 1] }]),
    ]);
    const engine = new AbstractionEngine(deps);
    const facts = [
      { id: uid(51), content: "fact one", source_ids: [], tier: "fact", polarity: "constraint", provenance_status: "user_confirmed" },
      { id: uid(52), content: "fact two", source_ids: [], tier: "fact", polarity: "preference", provenance_status: "user_confirmed" },
    ];
    await (engine as any).groupIntoPrinciples(facts);
    const [p] = stored.filter((s) => s.collection === "claude_memories").map((s) => s.payload);
    expect(p).toMatchObject({
      tier: "principle", source_fact_ids: [uid(51), uid(52)],
      polarity: "constraint", polarity_source: "derived", provenance_status: "generated",
    });
    expect(polarityBoost(p)).toEqual({ boost: 1, reason: "ineligible:generated" });
  });

  it("a principle inherits the review tag from a tagged source fact, and only then", async () => {
    const { deps, stored } = enhancementDeps([
      JSON.stringify([{ principle: "Principle from tagged", source_indices: [0] }, { principle: "Principle untagged", source_indices: [1] }]),
    ]);
    const engine = new AbstractionEngine(deps);
    await (engine as any).groupIntoPrinciples([
      { id: uid(61), content: "tagged", source_ids: [], tier: "fact", provenance_status: "generated", gov_approval_status: "pending_review" },
      { id: uid(62), content: "untagged", source_ids: [], tier: "fact", provenance_status: "generated" },
    ]);
    const principles = stored.filter((s) => s.collection === "claude_memories").map((s) => s.payload);
    expect(principles[0].gov_approval_status).toBe("pending_review");
    expect(principles[1]).not.toHaveProperty("gov_approval_status");
  });

  it("H2: a principle inherits requires_user_confirmation from any source fact, and only then", async () => {
    const { deps, stored } = enhancementDeps([
      JSON.stringify([{ principle: "Principle from unconfirmed", source_indices: [0, 1] }, { principle: "Principle confirmed", source_indices: [1] }]),
    ]);
    const engine = new AbstractionEngine(deps);
    await (engine as any).groupIntoPrinciples([
      { id: uid(71), content: "needs ok", source_ids: [], tier: "fact", polarity: "constraint", provenance_status: "user_confirmed", requires_user_confirmation: true },
      { id: uid(72), content: "fine", source_ids: [], tier: "fact", provenance_status: "user_confirmed" },
    ]);
    const principles = stored.filter((s) => s.collection === "claude_memories").map((s) => s.payload);
    expect(principles[0].requires_user_confirmation).toBe(true);
    expect(principles[1]).not.toHaveProperty("requires_user_confirmation");
  });
});

// ── §5.2 row 6: hippocampal consolidation extraction ────────────────────────
describe("HippocampalConsolidation extraction (§5.2 row 6, REQ-POL-009)", () => {
  it("extracted items are `generated`, with no polarity and no gov field", async () => {
    const stored: Array<{ collection: string; payload: Payload }> = [];
    let n = 2000;
    const deps = {
      generateEmbedding: async () => new Array(8).fill(0.1),
      storePoint: async (collection: string, _id: string, _v: number[], payload: Payload) => { stored.push({ collection, payload }); },
      scrollPoints: async (collection: string) => collection === "episodes"
        ? [{ id: uid(1), payload: { content: "the operator said never deploy on friday", polarity: "constraint", provenance_status: "user_confirmed" } }]
        : [],
      searchPoints: async () => [], deletePoints: async () => {}, updatePayload: async () => {},
      logAudit: async () => null, qdrantRequest: async () => ({}), generateUUID: () => uid(n++),
      getPoint: async () => null,
      ollamaGenerate: async () => JSON.stringify({ facts: ["Never deploy on Friday"], patterns: [], decisions: ["Use a replica"] }),
      computeTemporalScore: () => 1,
    } as unknown as FrontierDeps;
    await new HippocampalConsolidation(keepingPoints(deps)).runConsolidationCycle();
    const extracted = stored.filter((s) => s.collection === "memories_warm").map((s) => s.payload);
    expect(extracted).toHaveLength(2);
    for (const p of extracted) {
      expect(p).toMatchObject({ source: "consolidation_extraction", provenance_status: "generated" });
      expect(p).not.toHaveProperty("polarity");
      expect(p).not.toHaveProperty("polarity_source");
      expect(p).not.toHaveProperty("gov_approval_status");
      expect(polarityBoost({ ...p, polarity: "constraint" }).reason).toBe("ineligible:generated");
    }
  });
});
