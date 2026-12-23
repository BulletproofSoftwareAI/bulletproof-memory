// Two, three and four movers of one memory at the same time: at every request a seeded generator says who goes next.
// The movers are the server's own (consolidation cycle, tier_transfer), over an in-memory store.
// Some movers are slow, some die on the way, and there may be two deletes. A copy that is not settled is shown to nobody, so it does not count.
// Another number of runs or another seed: MOVER_RUNS, MOVER_SEED.
import { randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { describe, expect, it } from "vitest";
import { eraseMemory } from "../src/erasure.js";
import { HippocampalConsolidation } from "../src/frontier-capabilities.js";

type P = Record<string, any>;
const A = "11111111-1111-4111-8111-111111111111";
const OLD = new Date(Date.now() - 10 * 86_400_000).toISOString();
const TIERS = { hot: "memories_hot", warm: "memories_warm", long_term: "claude_memories", pruned: "memories_cold" } as const;
type Tier = keyof typeof TIERS;
const ALL = [...Object.values(TIERS), "short_term_memory", "working_memory", "memory_quarantine"];
const RUNS = Number(process.env.MOVER_RUNS ?? 400), SEED = Number(process.env.MOVER_SEED ?? 20261222);

let store: Record<string, Map<string, P>> = {};
let incomplete = 0; // deletes that said they were not complete
const col = (c: string) => (store[c] ??= new Map());
const matches = (id: string, p: P, f: P): boolean => {
  const holds = (x: P): boolean => {
    if (x.has_id) return x.has_id.map(String).includes(id);
    if (x.is_empty) return p[x.is_empty.key] === undefined || p[x.is_empty.key] === null;
    if (x.key && x.match) return "any" in x.match ? x.match.any.includes(p[x.key]) : p[x.key] === x.match.value;
    if (x.must || x.must_not || x.should) return matches(id, p, x);
    throw new Error(`unsupported condition ${JSON.stringify(x)}`);
  };
  return (f.must ?? []).every(holds) && (!f.should?.length || f.should.some(holds)) && !(f.must_not ?? []).some(holds);
};

const job = new AsyncLocalStorage<number>();
let waiting: Array<{ n: number; go: () => void }> = [];
const step = () => { const n = job.getStore(); return n === undefined ? Promise.resolve() : new Promise<void>((go) => { waiting.push({ n, go }); }); };
const deps = (): any => ({
  generateEmbedding: async () => [0.1, 0.2],
  getPoint: async (c: string, id: string) => { await step(); const p = col(c).get(String(id)); return p ? { id: String(id), payload: structuredClone(p), vector: [0.1, 0.2] } : null; },
  storePoint: async (c: string, id: string, _v: number[], payload: P) => { await step(); col(c).set(String(id), structuredClone(payload)); },
  createPoint: async (c: string, id: string, _v: number[], payload: P) => { await step(); if (!col(c).has(String(id))) col(c).set(String(id), structuredClone(payload)); return true; },
  scrollPoints: async (c: string, filter?: P) => { await step(); return [...col(c)].filter(([id, p]) => matches(id, p, filter ?? {})).map(([id, p]) => ({ id, payload: structuredClone(p), vector: [0.1, 0.2] })); },
  deletePoints: async (c: string, ids: string[], only?: P) => { await step(); for (const id of ids.map(String)) if (col(c).has(id) && (!only || matches(id, col(c).get(id)!, only))) col(c).delete(id); },
  changePayload: async (c: string, id: string, fields: P, only: P) => { await step(); const p = col(c).get(String(id)); if (p && matches(String(id), p, only)) Object.assign(p, structuredClone(fields)); },
  updatePayload: async (c: string, ids: string[], fields: P) => { await step(); for (const id of ids.map(String)) if (col(c).has(id)) Object.assign(col(c).get(id)!, structuredClone(fields)); },
  changeVector: async () => { await step(); },
  guard: { hold: async () => { throw new Error("nothing here is held"); }, report: () => {} },
  searchPoints: async () => [], logAudit: async () => null, qdrantRequest: async () => ({}), ollamaGenerate: async () => null, computeTemporalScore: () => 1,
  generateUUID: () => randomUUID(),
});

/** A small seeded generator (mulberry32). */
const generator = (seed: number) => () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32; };
const PAIRS = (Object.keys(TIERS) as Tier[]).flatMap((from) => (Object.keys(TIERS) as Tier[]).filter((to) => to !== from).map((to) => [from, to] as const));

async function run(seed: number, movers: number, also: "nothing" | "delete" | "edit"): Promise<string | null> {
  const next = generator(seed), pick = <T,>(list: readonly T[]) => list[Math.floor(next() * list.length)];
  store = {}; waiting = [];
  const tiers = (Object.keys(TIERS) as Tier[]).filter(() => next() < 0.5);
  if (tiers.length === 0) tiers.push(pick(["hot", "warm", "long_term"] as Tier[]));
  for (const t of tiers) col(TIERS[t]).set(A, { content: "the text", created_at: OLD, recall_count: 3, last_consolidated: OLD, tier: t });
  const names: string[] = [];
  const jobs: Array<() => Promise<unknown>> = Array.from({ length: movers }, () => {
    if (next() < 0.4) { names.push("cycle"); return () => new HippocampalConsolidation(deps()).runConsolidationCycle(); }
    const [from, to] = pick(PAIRS);
    names.push(`${from}>${to}`);
    // The memory, or the copy that another mover has just made there.
    return async () => { await step(); const id = [...col(TIERS[from]).keys()].pop(); if (id) await new HippocampalConsolidation(deps()).tierTransfer(id, from, to, "t"); };
  });
  let erased: any, edited = false, ending = "";
  if (also === "delete") for (let n = next() < 0.3 ? 2 : 1; n > 0; n--) { // now and then two at once: one that is not complete says so for both
    jobs.push(async () => { const r = await eraseMemory(A, deps() as any); if (!erased || r.errors.length || r.still_present.length) erased = r; });
  }
  if (also === "edit") jobs.push(async () => { await step(); for (const m of Object.values(store)) for (const p of m.values()) { p.content = "the edited text"; p.updated_at = new Date().toISOString(); edited = true; } });
  const speed = jobs.map(() => pick([1, 1, 0.1, 0.01])), dies = jobs.map((_, n) => (n < movers && next() < 0.2 ? Math.floor(next() * 25) : Infinity)); // and some movers die on the way // a slow job stays where it is while the others go on
  const dead = new Set<number>();
  let left = jobs.length;
  for (const [n, start] of jobs.entries()) void job.run(n, async () => { await step(); await start(); }).catch((e: Error) => { ending += ` ${n}:${e.message.slice(0, 60)}`; }).finally(() => { left--; });
  const settled = () => new Promise<void>((r) => { setImmediate(r); });
  for (await settled(); left > 0; await settled()) {
    if (waiting.length === 0) continue;
    let at = next() * waiting.reduce((sum, w) => sum + speed[w.n], 0);
    const i = waiting.findIndex((w) => (at -= speed[w.n]) < 0);
    const [w] = waiting.splice(i < 0 ? waiting.length - 1 : i, 1);
    if (dead.has(w.n)) continue; // it had two requests under way
    if (dies[w.n]-- <= 0) { dead.add(w.n); left--; } else w.go();
  }
  const texts = Object.entries(store).filter(([c]) => ALL.includes(c)).flatMap(([c, m]) => [...m].filter(([, p]) => !p.unfinished_until).map(([id, p]) => [`${c}/${id === A ? "A" : "new"}`, String(p.content)] as const));
  const what = `seed ${seed}, ${names.join(", ")} from ${tiers.join("+")}`;
  if (also === "delete" && (erased?.errors.length || erased?.still_present.length)) incomplete++;
  if (also === "delete" && !erased) throw new Error(`the delete gave no answer | ${what}`); // then this test is wrong
  if (also === "delete" && !store.audit_log?.size) throw new Error(`the delete wrote no note | ${what}`);
  if (also === "delete") return texts.length > 0 && !erased?.errors.length && !erased?.still_present.length && !/may have the text/.test(ending) ? `LEFT ${texts.map(([x]) => x)} | ${what}` : null;
  if (texts.length === 0) return `LOST | ${what}`;
  return edited && !texts.some(([, t]) => t === "the edited text") ? `EDIT LOST | ${what}` : null;
}

describe.each([2, 3, 4])("%i movers", (movers) => {
  it.each([["nothing", "the memory is never lost"], ["delete", "a delete at the same time leaves nothing, or says so"], ["edit", "an edit at the same time is never lost"]] as const)("and %s: %s", { timeout: 600_000 }, async (also) => {
    const bad: string[] = [];
    incomplete = 0;
    for (let i = 0; i < RUNS; i++) { const b = await run(SEED + i * 7919, movers, also); if (b) bad.push(b); }
    if (process.env.MOVER_RUNS) process.stdout.write(`ORDER ${movers} movers + ${also} | seed ${SEED} | ${RUNS} runs | ${incomplete} incomplete | ${bad.length} bad ${bad.slice(0, 2).join(" || ")}\n`);
    expect(bad.slice(0, 5), `${bad.length} of ${RUNS}`).toEqual([]);
  });
});
