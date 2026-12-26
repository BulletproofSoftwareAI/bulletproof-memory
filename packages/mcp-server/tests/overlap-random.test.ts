// Three operations at once in a random order of their requests, with one of them or the whole server ending at a
// random request; and a second delete after one that stopped or waits, at each of its requests. A delete comes last.
// Store, operations and what holds after a run: tests/helpers/overlap.ts.
//
// Everything random comes from the seed of the run, the clock and the ids too, so a run can be repeated by its seed:
// put it into one of the lists HITS twice, and look at the second run. The first run of a process asks the store for its
// version once (`GET /`), and the server remembers the answer. That one request more gives all that follow another order.
// Nothing else was seen to carry over: the second and the third run of a seed send the same requests.
// Long form: RAND_SEED=<base> RAND_RUNS=<n> npm run test:random (RAND_LOG=<file> takes one line per run).
import crypto from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { appendFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { afterAll, beforeAll, describe, expect, vi } from "vitest";
import { A, ALL, atRequest, B, check, checkDaily, checkNested, EVERYDAY, checkMade, fill, fillDaily, fillMade, fillNested, forget, it, load, mine, MORE, NAMES, notHeard, notSaid, q, SEVERAL, start, startUp, TA, underWay, unload } from "./helpers/overlap.js";

/** The short form takes every ninth position, each round starting at another one; the long form (OVERLAP_EVERY=1) takes all. */
const EVERY = Number(process.env.OVERLAP_EVERY ?? 9);
const LIMIT = Math.max(120_000, Number(process.env.TEST_TIMEOUT_MS) || 0);
/** One operation that is slow: after `after` requests it waits until `until` others are done. */
let slow: { at: number; after: number; until: number } | null = null;
let state = 1, clock = 0, stay = 0, last = ""; // `stay`: how likely the same operation goes on
const real = { randomUUID: crypto.randomUUID, random: Math.random };
const rnd = () => { state = (state + 0x6d2b79f5) | 0; let t = Math.imul(state ^ (state >>> 15), 1 | state); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const hex = (n: number) => Array.from({ length: n }, () => Math.floor(rnd() * 16).toString(16)).join("");
const uuid = () => `${hex(8)}-${hex(4)}-4${hex(3)}-8${hex(3)}-${hex(12)}` as ReturnType<typeof crypto.randomUUID>;
function useIds(randomUUID: typeof crypto.randomUUID, random: () => number): void {
  crypto.randomUUID = randomUUID; syncBuiltinESMExports();
  Object.defineProperty(globalThis.crypto, "randomUUID", { value: randomUUID, configurable: true });
  Math.random = random;
}
const begin = (seed: number, more = false) => { mine(); state = seed; clock = Date.parse("2026-12-22T12:00:00Z"); vi.useFakeTimers({ toFake: ["Date"], now: clock }); fill(more, more && rnd() < 0.6); stay = more ? [0, 0.9, 0.98][Math.floor(rnd() * 3)]! : 0; last = ""; slow = more && rnd() < 0.5 ? { at: Math.floor(rnd() * 4), after: 1 + Math.floor(rnd() * 12), until: 1 + Math.floor(rnd() * 3) } : null; };

beforeAll(async () => { useIds(uuid, rnd); await load(); }, 60_000);
afterAll(async () => { vi.useRealTimers(); useIds(real.randomUUID, real.random); await unload(); });

/** What ends at the last step of a plan or at a random request: nothing, one operation, or the server with all of them. `fails`: only that request. */
type End = "none" | "all" | "one" | "fails";
/** [operation, its next n requests | "end": all it has left | "dies"] */
type Plan = Array<[string, number | "end" | "dies"]>;
const who = new AsyncLocalStorage<string>();

/** The operations at once: whenever all of them wait for the store, one of the waiting requests is let through. */
async function together(ops: string[], end: End, order: number | Plan | { afterDone: number }): Promise<{ steps: number; died: boolean; answers: Array<[string, any]> }> {
  const waiting: Array<{ op: string; go: () => void; fail: () => void }> = [], dead = new Set<string>();
  const plan = Array.isArray(order) ? order.map((p): Plan[number] => [...p]) : null;
  // { afterDone: n }: one that waited while another ran to its end dies at its n-th request after that.
  let done = 0, late: { op: string; left: number } | null = null;
  const diesLate = (op: string): boolean => {
    if (typeof order === "number" || Array.isArray(order)) return false;
    if (answers.length > done && (!slow || op === ops[slow.at])) { done = answers.length; late = { op, left: order.afterDone }; }
    return late?.op === op && --late.left === 0;
  };
  const answers: Array<[string, any]> = [];
  let steps = 0, left = ops.length;
  const isDead = (op: string) => dead.has("*") || dead.has(op);
  atRequest(() => {
    const op = who.getStore() ?? "?";
    if (isDead(op)) throw new Error("gone");
    return new Promise<void>((go, no) => waiting.push({ op, go, fail: () => no(new Error("gone")) }));
  });
  const all = ops.map((op) => who.run(op, () => start(op)).then((r) => { answers.push([op, isDead(op) ? { isError: true, text: "gone" } : r]); left--; }));
  /** Which waiting request is next, and whether its operation ends there. */
  const choose = (): [number, boolean] => {
    if (!plan) {
      const other = waiting.filter((w) => w.op !== ops[slow?.at ?? -1]);
      if (slow && slow.after <= 0 && answers.length < slow.until && other.length > 0) {
        const w = other.find((x) => x.op === last && rnd() < stay) ?? other[Math.floor(rnd() * other.length)]!;
        last = w.op;
        return [waiting.indexOf(w), end !== "none" && (steps === order || diesLate(last))];
      }
      const on = stay > 0 && rnd() < stay ? waiting.findIndex((w) => w.op === last) : -1, at = on >= 0 ? on : Math.floor(rnd() * waiting.length);
      last = waiting[at]!.op;
      if (slow && last === ops[slow.at]) slow.after--;
      return [at, end !== "none" && (steps === order || diesLate(last))];
    }
    while (plan.length) {
      const p = plan[0]!, at = waiting.findIndex((w) => w.op === p[0]);
      if (at < 0 || p[1] === 0) { plan.shift(); continue; }
      if (typeof p[1] === "number") p[1]--;
      if (p[1] === "dies") { plan.length = 0; return [at, true]; }
      return [at, false];
    }
    return [0, false];
  };
  for (let idle = 0; left > 0 || waiting.length || underWay() || idle < 3;) {
    for (let same = 0, last = -1; same < 5;) { await new Promise((r) => setImmediate(r)); const now = waiting.length * 1000 + underWay(); same = now === last ? same + 1 : 0; last = now; }
    mine();
    if (!waiting.length) { if (left === 0 && !underWay()) idle++; else await new Promise((r) => setTimeout(r, 0)); continue; }
    idle = 0;
    waiting.sort((a, b) => ops.indexOf(a.op) - ops.indexOf(b.op));
    vi.setSystemTime(clock += 7);
    steps++;
    const [at, ends] = choose(), next = waiting.splice(at, 1)[0]!;
    if (!ends) { next.go(); continue; }
    if (end === "fails") { next.fail(); continue; }
    dead.add(end === "all" ? "*" : next.op);
    next.fail();
    for (let i = waiting.length; i-- > 0;) if (isDead(waiting[i]!.op)) waiting.splice(i, 1)[0]!.fail();
  }
  await Promise.all(all);
  atRequest(null);
  return { steps, died: dead.size > 0, answers };
}

/** What holds after every run, then a delete of A once more. A server that ended starts again, with nothing in memory. */
async function after(r: { died: boolean; answers: Array<[string, any]> }, end: End): Promise<string[]> {
  if (r.died && end === "all") await load();
  // When nothing stopped, nothing has to be tidied up first, except a held copy: another delete may write it from what it
  // read before. The start, every hour and every delete look for that (docs/ADMINISTRATOR.md); check() looks after it.
  const gone = r.died ? undefined : r.answers.find(([o, a]) => o === "delete A" && a?.success === true)?.[1], early = gone ? notSaid(TA, gone).filter((w) => !w.startsWith("memory_quarantine/")).filter((w) => !w.startsWith("open_deletes/")) : []; // the record of another delete that says it is not finished may have it
  await startUp();
  const bad = [...(early.length ? [`0 delete A says done, and before the next look it is left in ${early[0]}`] : []), ...await check(r.answers)], last = await forget(A);
  if (last.success !== true || notSaid(TA, last).length) bad.push(`7 the last delete of A: ${last.success}, left ${notSaid(TA, last)[0] ?? "nothing"}`);
  // That delete may have left a text for one that broke off: repeating that one clears it.
  for (let round = 0; round < 3; round++) for (const x of new Set([...q.col("open_deletes").values()].map((p) => String(p.memory_id)))) await forget(x);
  if (q.col("open_deletes").size) bad.push("8 a text is left on the record of a delete");
  return bad;
}

describe("a delete that stops or waits, and another delete", () => {
  const [a, b] = ["delete A", "delete B"];
  const FORMS: Array<[string, string[], (n: number) => Plan]> = [
    ["merge; A stops; B", ["merge", a, b], (n) => [["merge", "end"], [a, n], [a, "dies"], [b, "end"]]],
    ["merge; A waits; B; A goes on", ["merge", a, b], (n) => [["merge", "end"], [a, n], [b, "end"], [a, "end"]]],
    ["merge; B stops; A", ["merge", a, b], (n) => [["merge", "end"], [b, n], [b, "dies"], [a, "end"]]],
    ["merge; B waits; A; B goes on", ["merge", a, b], (n) => [["merge", "end"], [b, n], [a, "end"], [b, "end"]]],
    ["summary; A stops; B", ["summary", a, b], (n) => [["summary", "end"], [a, n], [a, "dies"], [b, "end"]]],
    ["summary; A waits; B; A goes on", ["summary", a, b], (n) => [["summary", "end"], [a, n], [b, "end"], [a, "end"]]],
    ["A stops; merge; B", ["merge", a, b], (n) => [[a, n], [a, "dies"], ["merge", "end"], [b, "end"]]],
    ["merge stops; A; B", ["merge", a, b], (n) => [["merge", n], ["merge", "dies"], [a, "end"], [b, "end"]]],
    ["merge waits; A; B; merge goes on", ["merge", a, b], (n) => [["merge", n], [a, "end"], [b, "end"], ["merge", "end"]]],
    ["merge waits; B; A; merge goes on", ["merge", a, b], (n) => [["merge", n], [b, "end"], [a, "end"], ["merge", "end"]]],
  ];
  // A delete of A that stops takes the longest: in parts, each with its share of the requests, so that a slow machine ends each in time.
  const inParts = FORMS.flatMap(([name, ops, plan], i) => { const parts = name.includes("A stops") ? 3 : 1; return Array.from({ length: parts }, (_, part) => ({ i, name, ops, plan, part, parts })); });
  for (const { i, name, ops, plan, part, parts } of inParts) it(`${name}, at each request${parts > 1 ? ` (${part + 1} of ${parts})` : ""}`, async () => {
    const red: string[] = [];
    let runs = 0;
    for (let n = (i % EVERY) + part * EVERY; n < 2000; n += parts * EVERY, runs++) {
      begin(11);
      const r = await together(ops, "one", plan(n));
      if (name.includes("stops") && !r.died) break;
      const bad = await after(r, "one");
      if (bad.length) red.push(`${n}: ${bad.join(" | ")}`);
      if (!name.includes("stops") && n > 250) break; // all of the first delete's requests
    }
    expect(runs).toBeGreaterThan(0);
    expect(red.length ? [`${red.length} of ${runs}`, ...red.slice(0, 3)] : []).toEqual([]);
  }, LIMIT);
});

/** `pin B`: B is changed while it is merged, so the merge is made again without it. In parts: together the first one is too long for a slow machine. */
const PARTS = 4;
it.each([...Array.from({ length: PARTS }, (_, part) => ["B is being deleted", part + 1, PARTS, "delete B"] as const), ["B is pinned", 1, 1, "pin B"] as const])("a merge waits, A is deleted, %s, the merge goes on, at each request (%i of %i)", async (_name, part, parts, other) => {
  const ops = ["merge", "delete A", other], red: string[] = [], whole = other === "pin B";
  let runs = 0;
  // From about the first removal of an original on; the long form takes the requests before it too.
  for (let n = (EVERY === 1 ? 1 : 20) + part - 1; n < 32; n += parts) for (let k = 1 + ((n * 2) % EVERY); k < (whole ? 1 + EVERY : 170); k += EVERY, runs++) {
    begin(11);
    const r = await together(ops, "none", [["merge", n], ["delete A", "end"], [other, whole ? "end" : k], ["merge", "end"], [other, "end"]]);
    const bad = await after(r, "none");
    if (bad.length) red.push(`${n}/${k}: ${bad.join(" | ")}`);
  }
  expect(runs).toBeGreaterThan(0);
  expect(red.length ? [`${red.length} of ${runs}`, ...red.slice(0, 3)] : []).toEqual([]);
}, LIMIT);

/** The new merge names what M0 was made from, and M0 is gone: a delete of M0 has to find it all the same. */
it.each([["merge M0", "delete M0", []], ["delete M0", "merge M0", []], ["merge M0", "delete M0", ["pin D"]]])("a merge of a merge: %s waits, %s runs, %j, at each request", async (first, second, more) => {
  const red: string[] = [];
  let runs = 0;
  for (let n = 0; n < (first === "merge M0" ? 45 : 170); n += first === "merge M0" ? 1 : Math.ceil(EVERY / 2), runs++) {
    begin(11);
    await fillNested();
    await together([first, second, ...more], "none", [[first, n], [second, "end"], ...more.map((o): Plan[number] => [o, "end"]), [first, "end"]]);
    const bad = checkNested();
    if (bad.length) red.push(`${n}: ${bad.join(" | ")}`);
  }
  expect(red.length ? [`${red.length} of ${runs}`, ...red.slice(0, 3)] : []).toEqual([]);
}, LIMIT);

it.each(["goes on", "stops"])("a release waits, A is deleted, the release %s, at each request", async (then) => {
  const red: string[] = [];
  let runs = 0;
  for (let n = 0; n < 40; n++) for (let k = then === "stops" ? n % EVERY : 0; k < (then === "stops" ? 40 : 1); k += EVERY) {
    begin(11, true);
    const r = await together(["release", "delete A"], "one", [["release", n], ["delete A", "end"], ["release", then === "stops" ? k : "end"], ...(then === "stops" ? [["release", "dies"] as Plan[number]] : [])]);
    if (then === "stops" && !r.died) break;
    runs++;
    const bad = await after(r, "one");
    if (bad.length) red.push(`${n}, ${k}: ${bad.join(" | ")}`);
  }
  expect(runs).toBeGreaterThan(10);
  expect(red.length ? [`${red.length} of ${runs}`, ...red.slice(0, 3)] : []).toEqual([]);
}, LIMIT);

it("a move over a copy that is there waits, A is deleted, the move goes on and stops, at each request", async () => {
  const red: string[] = [];
  let runs = 0;
  for (let n = 0; n < 40; n++) for (let k = n % EVERY; k < 40; k += EVERY) {
    begin(11, true);
    const r = await together(["archive", "delete A"], "one", [["archive", n], ["delete A", "end"], ["archive", k], ["archive", "dies"]]);
    if (!r.died) break;
    runs++;
    const bad = await after(r, "one");
    if (bad.length) red.push(`${n}, ${k}: ${bad.join(" | ")}`);
  }
  expect(runs).toBeGreaterThan(EVERY === 1 ? 20 : 10);
  expect(red.length ? [`${red.length} of ${runs}`, ...red.slice(0, 3)] : []).toEqual([]);
}, LIMIT);

const HITS = [1000006000874, 7005011], HITS_OF_ALL = [20261282798090, 424244273894, 424244277383, 424244277827, 424244286208];
const BASE = Number(process.env.RAND_SEED ?? 7), RUNS = Number(process.env.RAND_RUNS ?? 150), LOG = process.env.RAND_LOG;
/** The runs with these seeds; `more`: four of all operations, often one after the other. */
async function runs(seeds: number[], more: boolean, from = more ? MORE : NAMES): Promise<string[]> {
  const red: string[] = [];
  for (const seed of seeds) {
    begin(seed, more);
    const pool = [...from], ops: string[] = [];
    while (ops.length < (more ? 4 : 3)) ops.push(pool.splice(Math.floor(rnd() * pool.length), 1)[0]!);
    if (more ? rnd() < 0.5 && !ops.includes("delete A") : rnd() < 0.5 && !ops.some((o) => o.startsWith("delete"))) ops[Math.floor(rnd() * ops.length)] = rnd() < 0.7 ? "delete A" : "delete B";
    const end = (["none", "all", "one"] as const)[Math.floor(rnd() * 3)]!;
    const at = 1 + Math.floor(rnd() * (ops.some((o) => o.startsWith("delete")) ? (rnd() < 0.5 ? 60 : 260) : 40));
    const order = more && rnd() < 0.5 ? { afterDone: 1 + Math.floor(rnd() * 8) } : at;
    const r = await together(ops, end, order), bad = await after(r, end);
    const line = `${seed}\t${more ? "more: " : ""}${ops.join(" + ")}\t${end}${r.died ? `@${typeof order === "number" ? at : `${order.afterDone} after another`}` : ""}\t${r.steps}\t${bad.length ? `RED ${bad.join(" | ")}` : "ok"}`;
    if (LOG) appendFileSync(LOG, `${line}\n`);
    if (bad.length) red.push(line);
    if (red.length >= Number(process.env.RAND_STOP ?? 40)) break;
  }
  return red;
}
const from = (base: number) => Array.from({ length: RUNS }, (_, i) => base * 1_000_003 + i);
it(`three operations at once, ${RUNS} runs from seed ${BASE} and those that once found something`, async () => {
  expect(await runs([...HITS, ...from(BASE)], false)).toEqual([]);
}, 7_200_000);
it(`four of all operations, at once or one after the other, ${RUNS} runs from seed ${BASE} and those that once found something`, async () => {
  expect([...await runs(HITS_OF_ALL, true), ...await runs(from(BASE), true, ALL)]).toEqual([]);
}, 7_200_000);

it(`everyday sentences: what nobody deleted stays as it was, ${RUNS} runs from seed ${BASE}`, async () => {
  const red: string[] = [];
  for (const seed of from(BASE)) {
    begin(seed, true); fillDaily();
    const pool = [...EVERYDAY], ops: string[] = [];
    while (ops.length < 3) ops.push(pool.splice(Math.floor(rnd() * pool.length), 1)[0]!);
    const end = (["none", "all", "one", "fails"] as const)[Math.floor(rnd() * 4)]!, at = 1 + Math.floor(rnd() * (rnd() < 0.5 ? 40 : 200));
    const r = await together(ops, end, at), daily = await (async () => { if (r.died && end === "all") await load(); return checkDaily(r.answers); })();
    const bad = [...daily, ...await after({ answers: r.answers.map(([o, x]) => [o === "delete A too" && !ops.includes("delete A") ? "delete A" : o, x]), died: r.died || end === "fails" }, end === "all" ? "one" : end)];
    // After every delete there is, too.
    for (const x of ["delete ok", "delete one of two", "delete A too"]) await start(x);
    bad.push(...(await checkDaily([])).filter((b) => !bad.includes(b)));
    const line = `${seed}\teveryday: ${ops.join(" + ")}\t${end}@${at}\t${r.steps}\t${bad.length ? `RED ${bad.join(" | ")}` : "ok"}`;
    if (LOG) appendFileSync(LOG, `${line}\n`);
    if (bad.length) red.push(line);
    if (red.length >= Number(process.env.RAND_STOP ?? 40)) break;
  }
  expect(red).toEqual([]);
}, 7_200_000);

it(`texts made from several memories: what quotes them stays and is named, ${RUNS} runs from seed ${BASE}`, async () => {
  const red: string[] = [];
  for (const seed of from(BASE)) {
    begin(seed, true); fill(true); await fillMade();
    const pool = [...SEVERAL], ops: string[] = [];
    while (ops.length < 4) ops.push(pool.splice(Math.floor(rnd() * pool.length), 1)[0]!);
    if (!ops.some((o) => /summary$/.test(o) && o !== "summary")) ops[Math.floor(rnd() * ops.length)] = rnd() < 0.5 ? "delete summary" : "delete old summary";
    const end = (["none", "all", "one", "fails"] as const)[Math.floor(rnd() * 4)]!, at = 1 + Math.floor(rnd() * (rnd() < 0.5 ? 60 : 260));
    const r = await together([...new Set(ops)], end, at), answered = new Set(r.answers.filter(([, x]) => x?.success === true).map(([o]) => o)), silent = new Set(r.died ? ops.filter((o) => !answered.has(o)) : []);
    if (silent.size) notHeard();
    if (r.died && end === "all") await load();
    const bad = await checkMade(r.answers, silent);
    bad.push(...await after({ answers: r.answers, died: r.died || end === "fails" }, end === "all" ? "one" : end));
    // After every delete there is, too.
    for (const o of ["delete summary", "delete old summary"]) await start(o);
    bad.push(...(await checkMade([...r.answers, ["delete A", null]], new Set([...silent, "delete summary", "delete old summary"]))).filter((b) => !bad.includes(b)));
    const line = `${seed}\tseveral: ${ops.join(" + ")}\t${end}@${at}\t${r.steps}\t${bad.length ? `RED ${bad.join(" | ")}` : "ok"}`;
    if (LOG) appendFileSync(LOG, `${line}\n`);
    if (bad.length) red.push(line);
    if (red.length >= Number(process.env.RAND_STOP ?? 40)) break;
  }
  expect(red).toEqual([]);
}, 7_200_000);
