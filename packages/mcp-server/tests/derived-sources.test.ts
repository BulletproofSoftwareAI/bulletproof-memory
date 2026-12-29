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
  const there = async (ids: string[]): Promise<Json[]> => ids.map((x) => ({ collection: "episodes", id: x, payload: {} }));
  const held = async (ids: string[]) => ids.map((x) => ({ collection: "episodes", id: x, payload: x === EP ? { quarantine_status: "quarantined" } : {} }));
  /** The first text is stored, and then EP is put into quarantine. */
  const heldLater = () => { let reads = 0; return (ids: string[]) => (reads++ === 0 ? there(ids) : held(ids)); };
  const broken = async () => { throw new Error("the store does not answer"); };

  it("is left out when it was put into quarantine meanwhile", async () => {
    const r = await new AbstractionEngine(reading(held)).consolidate(episodes);
    expect([r.held_back, r.facts.map((f) => f.source_ids)]).toEqual([[EP], [[OTHER]]]);
  });
  it("is left out when it is not found again", async () => {
    const r = await new AbstractionEngine(reading(async (ids) => (await there(ids)).filter((x) => x.id !== EP))).consolidate(episodes);
    expect([r.held_back, r.facts.map((f) => f.source_ids), [...q.col("claude_memories").values()].map((p) => p.source_episode_ids)]).toEqual([[EP], [[OTHER]], [[OTHER]]]);
  });
  it("ends the facts when one was stored before, and the answer names that one: nothing more is made from it", async () => {
    const prompts: string[] = [];
    const r = await new AbstractionEngine(reading(heldLater(), async (p) => { prompts.push(p); return JSON.stringify(["the first fact", "the second fact", "the third fact"]); })).consolidate(episodes);
    expect([r.facts, r.principles, r.held_back, r.made_from_held_back, prompts.length]).toEqual([[], [], [EP], [...q.col("claude_memories").keys()], 1]);
    expect([...q.col("claude_memories").values()].map((p) => p.content)).toEqual(["the first fact"]);
  });
  it("ends the extraction of a cycle when one was stored before, and the answer names that one", async () => {
    for (const x of [EP, OTHER]) q.col("episodes").set(x, { content: `episode ${x}`, created_at: new Date().toISOString() });
    const prompts: string[] = [];
    const r = await new HippocampalConsolidation(reading(heldLater(), async (p) => { prompts.push(p); return p.includes('"facts"') ? JSON.stringify({ facts: ["the first fact", "the second fact"] }) : "[]"; })).runConsolidationCycle();
    const stored = [...q.col("memories_warm").entries()].filter(([, p]) => p.source_episode_ids);
    expect([r.extractions, r.held_back, r.made_from_held_back, stored.map(([, p]) => p.content), prompts.filter((p) => p.includes('"facts"')).length]).toEqual([1, [EP], stored.map(([x]) => x), ["the first fact"], 1]);
  });
  it("is said when the store stops after a text was stored: facts, principles and heuristics, and the others are still made", async () => {
    said = { principle: [{ principle: "a first principle", source_indices: [0, 1] }, { principle: "a second principle", source_indices: [1, 2] }], heuristic: [{ heuristic: "a rule of thumb", source_indices: [0, 1] }] };
    const deps = { ...(engine() as any).deps, storePoint: async (c: string, ...rest: any[]) => { if (c === "memory_links") await broken(); return (q.deps() as any).storePoint(c, ...rest); } };
    const r = await new AbstractionEngine(deps).consolidate(episodes);
    expect([r.facts.length, r.principles.length, r.heuristics.length, r.not_stored_errors]).toEqual([3, 2, 1, undefined]);
    expect(r.stored_with_errors).toEqual([...r.facts, ...r.principles, ...r.heuristics].map((x) => ({ id: x.id, error: "the store does not answer" })));
  });
  it("is said when it cannot be read whether the write screen holds the stored text, which is then not used further", async () => {
    const read = new Map<string, number>(), inner = (q.deps() as any).getPoint;
    const getPoint = async (c: string, x: string) => { if (c === "claude_memories") { read.set(x, (read.get(x) ?? 0) + 1); if (read.get(x) === 3) await broken(); } return inner(c, x); };
    const r = await new AbstractionEngine({ ...reading(there), getPoint }).consolidate(episodes);
    expect([r.facts, r.stored_with_errors]).toEqual([[], [...q.col("claude_memories").keys()].map((x) => ({ id: x, error: "the store does not answer" }))]);
    expect(r.stored_with_errors).toHaveLength(1);
  });
  it("is named with the text that was stored and could not be read again", async () => {
    const seen = new Map<string, number>(), inner = (q.deps() as any).getPoint;
    const getPoint = async (c: string, x: string) => { if (c === "claude_memories") { seen.set(x, (seen.get(x) ?? 0) + 1); if (seen.size === 1 && seen.get(x) === 3) await broken(); } return inner(c, x); };
    const r = await new AbstractionEngine({ ...reading(heldLater(), async () => JSON.stringify(["the first fact", "the second fact"])), getPoint }).consolidate(episodes);
    const stored = [...q.col("claude_memories").keys()];
    expect([stored.length, r.held_back, r.made_from_held_back, r.stored_with_errors?.map((x) => x.id)]).toEqual([1, [EP], stored, stored]);
  });
  it("takes its own text and what was made from it out of the answer when it is a fact or a principle of the same run", async () => {
    const other = (text: string) => ({ content: text, quarantine_status: "quarantined" });
    const run = async (kind: "principle" | "heuristic") => {
      q.col("claude_memories").clear(); q.col("heuristics").clear();
      const point = (text: string) => [...q.col("claude_memories").entries()].find(([, p]) => p.content === text)!;
      const all = async (ids: string[]) => ids.flatMap((x) => ["episodes", "claude_memories"].flatMap((c) => (c === "episodes" && episodes.some((e) => e.id === x) ? [{ collection: c, id: x, payload: {} }] : c !== "episodes" && q.col(c).has(x) ? [{ collection: c, id: x, payload: q.col(c).get(x)! }] : [])));
      const r = await new AbstractionEngine(reading(all, async (p) => {
        if (p.includes("JSON array of strings")) return JSON.stringify(["fact one", "fact two", "fact three"]);
        if (p.includes('"principle"')) {
          if (kind === "principle") return JSON.stringify([{ principle: "principle one", source_indices: [0, 1] }, { principle: "principle two", source_indices: [1, 2] }, { principle: "principle three", source_indices: [0, 2] }]);
          return JSON.stringify([{ principle: "principle one", source_indices: [0, 1] }, { principle: "principle two", source_indices: [1, 2] }]);
        }
        const [x, was] = point("principle one"); q.col("claude_memories").set(x, { ...was, ...other("principle one") });
        return JSON.stringify([{ heuristic: "heuristic one", source_indices: [0, 1] }]);
      })).consolidate(episodes);
      return { r, point };
    };
    const byPrinciple = await run("heuristic");
    expect([byPrinciple.r.facts.length, byPrinciple.r.principles.map((x) => x.content), byPrinciple.r.heuristics, byPrinciple.r.held_back]).toEqual([3, ["principle two"], [], [byPrinciple.point("principle one")[0]]]);
    // A fact that is held after the first principle was made from it.
    const store = (q.deps() as any).storePoint, deps = q.deps;
    q.deps = (() => ({ ...(deps() as any), storePoint: async (c: string, x: string, v: number[], p: Json) => {
      if (p.content === "principle three") { const [f, was] = [...q.col("claude_memories").entries()].find(([, y]) => y.content === "fact one")!; q.col("claude_memories").set(f, { ...was, ...other("fact one") }); }
      return store(c, x, v, p);
    } })) as any;
    const byFact = await run("principle");
    expect([byFact.r.facts.map((x) => x.content), byFact.r.principles.map((x) => x.content), byFact.r.held_back, byFact.r.made_from_held_back]).toEqual([["fact two", "fact three"], ["principle two"], [byFact.point("fact one")[0]], [byFact.point("principle one")[0]]]);
  });
  it("is linked, and only the links that were written are counted, in the answer and in the audit log", async () => {
    let links = 0;
    const audit: Json[] = [], store = (q.deps() as any).storePoint;
    const deps = { ...reading(there), logAudit: async (action: string, d: Json) => { audit.push({ action, ...d }); }, storePoint: async (c: string, ...rest: any[]) => { if (c === "memory_links" && ++links > 1) await broken(); return store(c, ...rest); } };
    const r = await new AbstractionEngine(deps).consolidate(episodes);
    expect([r.facts.length, r.edges_created, audit.find((a) => a.action === "memory_consolidation")?.edges_created, q.col("memory_links").size]).toEqual([1, 1, 1, 1]);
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
