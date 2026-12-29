// Which facts and principles a derived text names as its sources, and what it takes over from them.
// A delete finds a principle only through the sources it names (src/erasure.ts DERIVED_LINK_FIELDS).
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { HippocampalConsolidation } from "../src/frontier-capabilities.js";
import { AbstractionEngine } from "../src/memory-enhancements.js";
import { createQdrantStub, type Json, type QdrantStub } from "./helpers/qdrant-erasure-stub.js";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
let q: QdrantStub, prompts: string[], said: Record<string, unknown>;
const KINDS = [
  { kind: "principle", method: "groupIntoPrinciples", field: "source_fact_ids", collection: "claude_memories" },
  { kind: "heuristic", method: "groupIntoHeuristics", field: "source_principle_ids", collection: "heuristics" },
] as const;
beforeEach(() => { q = createQdrantStub(); prompts = []; said = {}; });
afterEach(() => q.restore());

const engine = () => new AbstractionEngine({ ...q.deps(), ollamaGenerate: async (prompt: string) => {
  prompts.push(prompt);
  for (const [k, v] of Object.entries(said)) if (prompt.includes(`"${k}"`)) return JSON.stringify(v);
  return prompt.includes("JSON array of strings") ? JSON.stringify(["the first fact", "the second fact", "the third fact"]) : "[]";
} } as any);
const items = (more: Json[] = [{}, {}, {}]) => more.map((m, i) => ({ id: id(501 + i), content: `source number ${i}`, source_ids: [], tier: "fact", project: "p", ...m }));

describe.each(KINDS)("the sources of a $kind", ({ kind, method, field, collection }) => {
  const make = async (indices: unknown, list: Json[] = items()) => {
    said = { [kind]: [{ [kind]: `a ${kind} that was derived`, ...(indices === undefined ? {} : { source_indices: indices }) }] };
    const made = await (engine() as any)[method](list) as Json[];
    return { made, stored: [...q.col(collection).values()].filter((p) => p.tier === kind) };
  };
  it("are numbered from 0 in the prompt, as it asks for them", async () => {
    await make([0, 1]);
    expect([...prompts[0].matchAll(/^(\d+)\. [\s\S]*?source number (\d)/gm)].map((m) => [m[1], m[2]])).toEqual([["0", "0"], ["1", "1"], ["2", "2"]]);
  });
  it.each([[[0, 2], [501, 503]], [[1], [502]], [[1, 1, 0], [502, 501]]])("are those it names: %j", async (indices, ids) => {
    expect((await make(indices)).stored.map((p) => p[field])).toEqual([ids.map(id)]);
  });
  it.each([[[1, 2, 3]], [[0, -1]], [[0, 1.5]], [["0", 1]], [[null]], [[]], [undefined], ["0"], [{ 0: 1 }]])("are all of the prompt when one of them is not a source, or none is named: %j", async (indices) => {
    const { stored, made } = await make(indices);
    expect(stored.map((p) => p[field])).toEqual([[501, 502, 503].map(id)]);
    expect(made[0].source_ids).toEqual([501, 502, 503].map(id));
  });
  it.each([["two projects", [{}, { project: "other" }, {}]], ["one without a project", [{}, { project: undefined }, {}]]])("are not guessed across projects: %s, and nothing is stored", async (_n, more) => {
    expect(await make([7], items(more as Json[]))).toEqual({ made: [], stored: [] });
    // Named rightly, it is stored as before.
    expect((await make([0, 1], items(more as Json[]))).stored).toHaveLength(1);
  });
  it("give it the strictest of what they carry", async () => {
    const { stored, made } = await make([0, 1, 2], items([
      { polarity: "preference", sensitivity: "internal" }, { polarity: "constraint", sensitivity: "restricted", requires_user_confirmation: true }, { sensitivity: "public", gov_approval_status: "pending_review" },
    ]));
    const strict = { polarity: "constraint", sensitivity: "restricted", requires_user_confirmation: true, gov_approval_status: "pending_review", provenance_status: "generated" };
    expect([stored[0], made[0]]).toEqual([expect.objectContaining(strict), expect.objectContaining(strict)]);
  });
  it("give it nothing that none of them carries, and not from one it does not name", async () => {
    const { stored } = await make([0], items([{}, { polarity: "constraint", sensitivity: "restricted", requires_user_confirmation: true, gov_approval_status: "pending_review" }, {}]));
    for (const k of ["polarity", "sensitivity", "requires_user_confirmation", "gov_approval_status"]) expect(stored[0], k).not.toHaveProperty(k);
  });
});

it("what an episode carries reaches the heuristic", async () => {
  said = { principle: [{ principle: "a first principle", source_indices: [0, 1] }, { principle: "a second principle", source_indices: [1, 2] }], heuristic: [{ heuristic: "a rule of thumb", source_indices: [0, 1] }] };
  const strict = { sensitivity: "sensitive", requires_user_confirmation: true, gov_approval_status: "pending_review" };
  const r = await engine().consolidate([{ id: id(601), content: "an episode", project: "p" }, { id: id(602), content: "another episode", project: "p", ...strict } as any]);
  expect([r.facts.length, r.principles.length, r.heuristics.length]).toEqual([3, 2, 1]);
  for (const p of [...q.col("claude_memories").values(), ...q.col("heuristics").values()]) expect(p, p.tier).toMatchObject(strict);
});
it("a text that was not stored is counted in the answer", async () => {
  said = { principle: [{ principle: "a principle across projects", source_indices: [9] }] };
  const e = engine() as any;
  e.extractFacts = async () => items([{}, { project: "other" }, {}]);
  expect(await e.consolidate([])).toMatchObject({ principles: [], not_stored_sources_unclear: 1 });
});

describe("a source that cannot be used any more", () => {
  const EP = id(601), OTHER = id(602), episodes = [{ id: EP, content: "an episode", project: "p" }, { id: OTHER, content: "another episode", project: "p" }];
  const reading = (readAll: (ids: string[]) => Promise<Json[]>, ollamaGenerate?: (prompt: string) => Promise<string>): any => ({ ...q.deps(), readAll,
    ollamaGenerate: ollamaGenerate ?? (async (prompt: string) => (prompt.includes('"facts"') ? JSON.stringify({ facts: ["the first fact"] }) : prompt.includes("JSON array of strings") ? JSON.stringify(["the first fact"]) : "[]")) });
  const held = async (ids: string[]) => ids.filter((x) => x === EP).map((x) => ({ id: x, payload: { quarantine_status: "quarantined" } }));
  const broken = async () => { throw new Error("the store does not answer"); };

  it("is left out when it was put into quarantine meanwhile", async () => {
    const r = await new AbstractionEngine(reading(held)).consolidate(episodes);
    expect([r.held_back, r.facts.map((f) => f.source_ids)]).toEqual([[EP], [[OTHER]]]);
  });
  it("stops the text, and the answer says so, when it cannot be read: facts", async () => {
    const r = await new AbstractionEngine(reading(broken)).consolidate(episodes);
    expect([r.facts, r.not_stored_errors, q.col("claude_memories").size]).toEqual([[], ["the store does not answer"], 0]);
  });
  it("stops the text, and the answer says so, when it cannot be read: a consolidation cycle", async () => {
    q.col("episodes").set(EP, { content: "an episode", created_at: new Date().toISOString() });
    const r = await new HippocampalConsolidation(reading(broken)).runConsolidationCycle();
    expect([r.extractions, r.not_stored, r.not_stored_reason, q.col("memories_warm").size]).toEqual([0, 1, "the store does not answer", 0]);
  });
  it("is named only in the answer to the call that used it", async () => {
    let go = () => {};
    const both = new Promise<void>((r) => { go = r; });
    const e = new AbstractionEngine(reading(held, async (prompt) => {
      if (!prompt.includes("JSON array of strings")) return "[]";
      if (prompt.includes("another episode")) { await both; return JSON.stringify(["the second fact"]); } // this call waits until the other one is over
      return JSON.stringify(["the first fact"]);
    }));
    const second = e.consolidate([episodes[1]]);
    const first = await e.consolidate([episodes[0]]);
    go();
    expect([first.held_back, (await second).held_back]).toEqual([[EP], undefined]);
  });
});
