// Round 9 (1.1.11): cascading_delete erases what was derived FROM a memory,
// never what it was derived from.
// - An edge is followed only from the origin to the derived end:
//     derived_from, caused_by: source = derived, target = origin (target -> source)
//     informed:                source informed target          (source -> target)
//   Other edge types are not followed.
// - memory_organize link writes edge_type (and still relationship), and the
//   cascade reads relationship on links written before 1.1.11.
//
// Hermetic: the stateful Qdrant fetch stub (tests/helpers/qdrant-erasure-stub.ts).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { callTool, createQdrantStub, MEMORY_COLLECTIONS, OLLAMA_URL, QDRANT_URL, type QdrantStub } from "./helpers/qdrant-erasure-stub.js";

const ENV_KEYS = [
  "QDRANT_URL", "OLLAMA_URL",
  "CLAUDE_MEMORY_PG_USER", "CLAUDE_MEMORY_PG_DB", "CLAUDE_MEMORY_PG_PASSWORD",
  "CLAUDE_MEMORY_PG_HOST", "CLAUDE_MEMORY_PG_PORT",
  "STAGE_8_DUAL_WRITE", "STAGE_11_DUAL_WRITE", "STAGE_13_DUAL_WRITE",
] as const;

const P = "aaaaaaaa-2222-4ccc-8ddd-00000000a001"; // the parent (origin)
const C = "aaaaaaaa-2222-4ccc-8ddd-00000000c001"; // the child, derived from P
const G = "aaaaaaaa-2222-4ccc-8ddd-00000000c002"; // the grandchild, derived from C
const Q2 = "aaaaaaaa-2222-4ccc-8ddd-00000000a002"; // a second parent of C
const savedEnv: Record<string, string | undefined> = {};
let q: QdrantStub;

const cid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const present = (id: string) => MEMORY_COLLECTIONS.some((c) => q.col(c).has(id));

beforeEach(() => {
  for (const k of ENV_KEYS) { savedEnv[k] = process.env[k]; delete process.env[k]; }
  process.env.QDRANT_URL = QDRANT_URL;
  process.env.OLLAMA_URL = OLLAMA_URL;
  q = createQdrantStub();
  q.install();
});
afterEach(() => {
  q.restore();
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

async function cascade(id: string) {
  const { DataSovereignty } = await import("../src/advanced-memory.js");
  return new DataSovereignty(q.deps()).cascadingDelete(id, "eu");
}

/** The link that records "C was derived from P" for each followed edge type. */
const CHILD_OF_PARENT: Array<[string, { source_id: string; target_id: string }]> = [
  ["derived_from", { source_id: C, target_id: P }],
  ["caused_by", { source_id: C, target_id: P }],
  ["informed", { source_id: P, target_id: C }],
];

describe("R9-1: cascading_delete follows an edge only from the origin to what was derived from it", () => {
  for (const [edge, ends] of CHILD_OF_PARENT) {
    it(`${edge}: erasing the parent erases the child`, async () => {
      q.col("claude_memories").set(P, { content: "parent" });
      q.col("claude_memories").set(C, { content: "child" });
      q.col("memory_links").set(cid(1), { ...ends, edge_type: edge });
      const res = await cascade(P);
      expect(res.flagged_descendants).toEqual([C]);
      expect(present(P)).toBe(false);
      expect(present(C)).toBe(false);
      expect(res.gdpr_compliant).toBe(true);
    });

    it(`${edge}: erasing the child keeps the parent`, async () => {
      q.col("claude_memories").set(P, { content: "parent" });
      q.col("claude_memories").set(C, { content: "child" });
      q.col("memory_links").set(cid(1), { ...ends, edge_type: edge });
      const res = await cascade(C);
      expect(res.flagged_descendants).toEqual([]);
      expect(present(C)).toBe(false);
      expect(present(P)).toBe(true);
      expect(res.deleted_ids).toEqual([C]);
    });
  }

  it("the walk goes on down to the grandchild, and keeps the child's other parent", async () => {
    for (const id of [P, Q2, C, G]) q.col("claude_memories").set(id, { content: `m ${id}` });
    q.col("memory_links").set(cid(1), { source_id: C, target_id: P, edge_type: "derived_from" });
    q.col("memory_links").set(cid(2), { source_id: C, target_id: Q2, edge_type: "derived_from" });
    q.col("memory_links").set(cid(3), { source_id: G, target_id: C, edge_type: "caused_by" });
    const res = await cascade(P);
    expect([...res.flagged_descendants].sort()).toEqual([C, G].sort());
    expect([P, C, G].filter(present)).toEqual([]);
    expect(present(Q2)).toBe(true);
  });

  it("erasing a grandchild keeps its whole ancestry", async () => {
    for (const id of [P, C, G]) q.col("claude_memories").set(id, { content: `m ${id}` });
    q.col("memory_links").set(cid(1), { source_id: C, target_id: P, edge_type: "derived_from" });
    q.col("memory_links").set(cid(2), { source_id: C, target_id: G, edge_type: "informed" }); // C informed G
    const res = await cascade(G);
    expect(res.flagged_descendants).toEqual([]);
    expect([P, C].filter(present)).toEqual([P, C]);
  });

  for (const edge of ["related", "supports", "supersedes", "contradicts", "extends", "prerequisite"]) {
    it(`a ${edge} edge is not followed either way`, async () => {
      q.col("claude_memories").set(P, { content: "parent" });
      q.col("claude_memories").set(C, { content: "child" });
      q.col("memory_links").set(cid(1), { source_id: C, target_id: P, edge_type: edge });
      q.col("memory_links").set(cid(2), { source_id: P, target_id: C, edge_type: edge });
      const res = await cascade(P);
      expect(res.flagged_descendants).toEqual([]);
      expect(present(C)).toBe(true);
    });
  }
});

describe("R9-2: links made with memory_organize are followed", () => {
  it("memory_organize link writes edge_type as well as relationship", async () => {
    const r = await callTool("memory_organize", { operation: "link", source_id: C, target_id: P, relationship: "derived_from" });
    expect(r.json?.success, r.text).toBe(true);
    expect(q.col("memory_links").get(r.json.link_id)).toMatchObject({ source_id: C, target_id: P, edge_type: "derived_from", relationship: "derived_from" });
  });

  it("a derived_from link made with memory_organize is followed by the cascade", async () => {
    q.col("claude_memories").set(P, { content: "parent" });
    q.col("claude_memories").set(C, { content: "child" });
    const r = await callTool("memory_organize", { operation: "link", source_id: C, target_id: P, relationship: "derived_from" });
    expect(r.json?.success, r.text).toBe(true);
    const res = await cascade(P);
    expect(res.flagged_descendants).toEqual([C]);
    expect(present(C)).toBe(false);
  });

  it("a link written before 1.1.11 with only relationship is followed, in its direction", async () => {
    q.col("claude_memories").set(P, { content: "parent" });
    q.col("claude_memories").set(C, { content: "child" });
    q.col("memory_links").set(cid(1), { source_id: C, target_id: P, relationship: "derived_from", strength: 1 });
    const kept = await cascade(C);
    expect(kept.flagged_descendants).toEqual([]);
    expect(present(P)).toBe(true);
    q.col("claude_memories").set(C, { content: "child" });
    const res = await cascade(P);
    expect(res.flagged_descendants).toEqual([C]);
    expect(present(C)).toBe(false);
  });
});

// Round 10 (1.1.12): a link a writer generated on its own (auto_generated: true)
// is never followed. memory_store infers causal links from a similarity score
// (createCausalEdgesAsync: source = the new memory, target = an older similar
// one); a similar memory is not a derived one.
const NEW = "aaaaaaaa-2222-4ccc-8ddd-00000000b001";
const OLD = "aaaaaaaa-2222-4ccc-8ddd-00000000b002";
/** Content that makes inferCausalEdgeType return each type it can return. */
const INFERRED: Array<[string, string]> = [
  ["resolved_by", "fixed the flaky build"],
  ["caused_by", "the build broke because of the cache"],
  ["supersedes", "use the new endpoint instead"],
  ["contradicts", "this contradicts the earlier note"],
  ["derived_from", "based on the earlier note"],
  ["informed", "a plain note about the build"],
];

describe("R10-1: cascading_delete never follows an auto-generated link", () => {
  for (const [edge] of INFERRED) {
    for (const [erase, keep] of [[NEW, OLD], [OLD, NEW]] as const) {
      it(`an auto-generated ${edge} link from the new memory to the old one: erasing ${erase === NEW ? "the new" : "the old"} memory keeps the other`, async () => {
        q.col("claude_memories").set(NEW, { content: "new" });
        q.col("claude_memories").set(OLD, { content: "old" });
        q.col("memory_links").set(cid(9), {
          source_id: NEW, target_id: OLD, edge_type: edge, relationship: edge,
          confidence: 0.9, strength: 0.9, evidence: "0123456789abcdef", auto_generated: true,
        });
        const res = await cascade(erase);
        expect(res.flagged_descendants).toEqual([]);
        expect(present(erase)).toBe(false);
        expect(present(keep)).toBe(true);
      });
    }
  }

  for (const [edge, content] of INFERRED) {
    it(`memory_store writes an auto-generated ${edge} link to a similar older memory; erasing the new memory keeps the old one`, async () => {
      q.col("claude_memories").set(OLD, { content: "an older note about the build" });
      q.searchHits.claude_memories = [OLD];
      q.searchScore = edge === "informed" ? 0.9 : 0.85;
      const s = await callTool("memory_store", { content, type: "fact" });
      expect(s.json?.success, s.text).toBe(true);
      const newId = s.json.id as string;
      await vi.waitFor(() => expect([...q.col("memory_links").values()].length).toBe(1), { timeout: 5000 });
      const link = [...q.col("memory_links").values()][0];
      expect(link).toMatchObject({ source_id: newId, target_id: OLD, edge_type: edge, auto_generated: true });
      q.searchHits.claude_memories = [];
      const res = await cascade(newId);
      expect(res.flagged_descendants).toEqual([]);
      expect(present(OLD)).toBe(true);
      expect(present(newId)).toBe(false);
    });
  }

  it("an explicitly written derivation link is still followed when an auto-generated one joins the same memories", async () => {
    q.col("claude_memories").set(P, { content: "parent" });
    q.col("claude_memories").set(C, { content: "child" });
    q.col("memory_links").set(cid(1), { source_id: C, target_id: P, edge_type: "derived_from", relationship: "derived_from" });
    q.col("memory_links").set(cid(2), { source_id: C, target_id: P, edge_type: "informed", auto_generated: true });
    const res = await cascade(P);
    expect(res.flagged_descendants).toEqual([C]);
    expect(present(C)).toBe(false);
  });

  it("a fact consolidated from an episode, and a principle from that fact, are still erased with the episode, through their payload sources", async () => {
    const EP = "aaaaaaaa-2222-4ccc-8ddd-00000000e001";
    const FACT = "aaaaaaaa-2222-4ccc-8ddd-00000000f001";
    q.col("claude_memories").set(EP, { content: "episode text" });
    q.col("claude_memories").set(FACT, { content: "a fact from the episode", type: "fact", source_episode_ids: [EP] });
    const PRINCIPLE = "aaaaaaaa-2222-4ccc-8ddd-00000000f002";
    q.col("claude_memories").set(PRINCIPLE, { content: "a principle from the fact", type: "principle", source_fact_ids: [FACT] });
    q.col("memory_links").set(cid(3), { source_id: FACT, target_id: EP, edge_type: "derived_from", relationship: "derived_from", auto_generated: true });
    q.col("memory_links").set(cid(4), { source_id: PRINCIPLE, target_id: FACT, edge_type: "derived_from", relationship: "derived_from", auto_generated: true });
    const res = await cascade(EP);
    // 1.1.13: the consolidation links (auto_generated, no evidence) are followed again.
    expect([...res.flagged_descendants].sort()).toEqual([FACT, PRINCIPLE].sort());
    expect(present(FACT)).toBe(false);
    expect(present(PRINCIPLE)).toBe(false);
    expect(res.summaries_deleted.map((d) => d.id).sort()).toEqual([FACT, PRINCIPLE].sort());
  });
});
