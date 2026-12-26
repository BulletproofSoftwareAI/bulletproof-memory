// A test that ran out of time leaves the store of the next one alone (tests/helpers/overlap.ts).
import { afterAll, beforeAll, expect, it } from "vitest";
import { A, atRequest, B, fill, load, LT, mine, q, start, turn, underWay, unload } from "./helpers/overlap.js";

beforeAll(load, 60_000);
afterAll(unload);

it("what still runs for a test that ended sends no request, fills no store and counts nowhere", async () => {
  let go = (): void => {}, waits = (): void => {};
  const held = new Promise<void>((r) => { go = r; }), reached = new Promise<void>((r) => { waits = r; });
  let answer: any, later: unknown;
  // The first test: its delete waits at its first request, as when the time is up.
  const first = turn(async () => {
    fill();
    atRequest(() => { waits(); return held; });
    answer = await start("delete A");
    try { fill(); } catch (err) { later = err; }
    mine();
  });
  await reached;
  await turn(async () => {
    fill();
    expect(underWay()).toBe(0);
    q.col(LT).delete(B);
    const before = JSON.stringify(q.store[LT] && [...q.col(LT)]);
    go();
    await expect(first).rejects.toThrow("this test has ended");
    expect(String(later)).toContain("this test has ended");
    expect(answer.success).not.toBe(true);
    expect(JSON.stringify([...q.col(LT)])).toBe(before);
    expect(await start("delete A")).toMatchObject({ success: true }); // the server of this one works
    expect(q.col(LT).has(A)).toBe(false);
  });
});
