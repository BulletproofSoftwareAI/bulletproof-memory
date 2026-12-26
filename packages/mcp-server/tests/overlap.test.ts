// Two operations at once, and one that breaks off. The second one runs completely right before a request of the first
// one, for its requests in turn; then the same with the first one dying there. After every run the same things hold
// (`check`); the pairs also run one after the other. Store and operations: tests/helpers/overlap.ts.
//
// The short form takes a third of the requests, each pair starting at another one. OVERLAP_EVERY=1 takes all of them.
import { afterAll, beforeAll, describe, expect } from "vitest";
import { A, atRequest, B, check, entries, fill, H, it, LEARNT, load, LT, NAMES, own, OWN, P, Q, q, quiet, S, start, TA, TB, unload, where } from "./helpers/overlap.js";

const EVERY = Number(process.env.OVERLAP_EVERY ?? 3);
beforeAll(load, 60_000);
afterAll(unload);

/** Runs `first`, with `other` (or its end) at its n-th request; null when it has fewer. */
async function run(first: string, n: number, other: string | "dies"): Promise<string[] | null> {
  fill();
  let seen = 0, reached = false, busy = false, second: any;
  atRequest(async () => {
    if (busy) return;
    if (reached && other === "dies") throw new Error("gone");
    if (++seen !== n) return;
    reached = true;
    if (other === "dies") throw new Error("gone");
    busy = true;
    second = await start(other);
    busy = false;
  });
  const one = await start(first);
  await quiet();
  atRequest(null);
  if (!reached) return null;
  return check(other === "dies" ? [[first, one]] : [[first, one], [other, second]]);
}

/** Every finding of a pair, as "what: at how many of the requests, the first of them". */
async function pair(first: string, other: string | "dies", offset: number): Promise<string[]> {
  const found = new Map<string, number[]>();
  let runs = 0;
  for (let n = 1 + (offset % EVERY); n < 2000; n += EVERY) {
    const bad = await run(first, n, other);
    if (!bad) break;
    runs++;
    for (const b of bad) found.set(b, [...(found.get(b) ?? []), n]);
  }
  return [...found].map(([what, at]) => `${first} + ${other}: ${what}: ${at.length} of ${runs} runs, first at request ${at[0]}`);
}

describe("each operation alone", () => {
  it("does its work, so that a pair means something", async () => {
    const did: Record<string, unknown> = {};
    for (const name of NAMES) {
      fill();
      const r = await start(name);
      await quiet();
      did[name] = r?.isError ? r.text.slice(0, 200) : ({
        "delete A": () => r.success && !where(TA).length, "delete B": () => r.success && !where(TB).length,
        "promote": () => !q.col("short_term_memory").has(OWN.promote) && where(own(OWN.promote)).length === 1,
        "transfer": () => !q.col(LT).has(OWN.transfer) && q.col("memories_warm").size === 1,
        "prune": () => !q.col(LT).has(OWN.prune) && q.col("memories_cold").size === 1,
        "cycle": () => !q.col("memories_hot").has(OWN.cycle) && where(own(OWN.cycle)).length === 1,
        "recall": () => q.col("memories_hot").has(OWN.recall),
        "hold": () => where(LEARNT).some((w) => w.startsWith(Q)),
        "summary": () => entries().filter((e) => e.p.is_summary && e.x !== S && e.x !== H).length === 1,
        "merge": () => entries().some((e) => e.x !== A && e.x !== S && e.x !== H && String(e.p.content).includes(TA) && String(e.p.content).includes(TB)),
        "verify": () => (q.col(LT).get(OWN.verify)?.verification_history as unknown[]).length === 2,
        "edit": () => JSON.stringify(q.col("procedures").get(P)).includes("look twice"),
      } as Record<string, () => unknown>)[name]!();
    }
    expect(did).toEqual(Object.fromEntries(NAMES.map((n) => [n, true])));
  });
});

describe("one operation after the other", () => {
  NAMES.forEach((first) => it(`${first}, then each other one`, async () => {
    const found: string[] = [];
    for (const other of NAMES) if (first !== other) {
      fill();
      const one = await start(first); await quiet();
      const second = await start(other); await quiet();
      found.push(...(await check([[first, one], [other, second]])).map((b) => `${first}, then ${other}: ${b}`));
    }
    expect(found).toEqual([]);
  }, 60_000));
});

describe("two operations at once", () => {
  NAMES.forEach((first, i) => it(`${first}, with each other one at its requests`, async () => {
    const found: string[] = [];
    for (const [j, other] of NAMES.entries()) if (first !== other) found.push(...await pair(first, other, i + j));
    expect(found).toEqual([]);
  }, 600_000));
});

describe("an operation that breaks off", () => {
  NAMES.forEach((first, i) => it(`${first}, at its requests`, async () => {
    expect(await pair(first, "dies", i)).toEqual([]);
  }, 600_000));
});
