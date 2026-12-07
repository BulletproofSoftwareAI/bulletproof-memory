// Past-session search — read-only transaction helper and caps (plan Task 2).
//
// Hermetic: a recording pool is injected through setPoolForTests; no live Postgres.
// Pins: BEGIN READ ONLY, then SET LOCAL statement_timeout inside the transaction, then
// the work, then COMMIT; ROLLBACK and rethrow on error; an invalid timeout throws before
// a client is taken from the pool; clamp() never raises a cap.

import { describe, it, expect, afterEach } from "vitest";
import type { Pool } from "pg";
import { inColdReadOnlyTransaction, setPoolForTests } from "../src/postgres-cold.js";
import { clamp, PG_TIMEOUT_MS } from "../src/past-sessions/types.js";

interface Call { sql: string; params: unknown[] | undefined }
interface Recorder {
  pool: Pool;
  calls: Call[];
  releases: Array<Error | undefined>;
  connects: () => number;
}

/** A pool whose client records every statement. `respond` decides each result or throws. */
function recordingPool(respond: (sql: string, params: unknown[] | undefined) => unknown = () => ({ rows: [] })): Recorder {
  const calls: Call[] = [];
  const releases: Array<Error | undefined> = [];
  let connects = 0;
  const client = {
    query: async (sql: string, params?: unknown[]) => {
      calls.push({ sql, params });
      return respond(sql, params);
    },
    release: (err?: Error) => { releases.push(err); },
  };
  return {
    pool: { connect: async () => { connects += 1; return client; } } as unknown as Pool,
    calls, releases, connects: () => connects,
  };
}

const sqls = (r: Recorder) => r.calls.map((c) => c.sql);

afterEach(() => { setPoolForTests(null); });

describe("inColdReadOnlyTransaction", () => {
  it("runs BEGIN READ ONLY, SET LOCAL statement_timeout, the work, then COMMIT", async () => {
    const rec = recordingPool((sql) => (sql === "SELECT $1::int AS n" ? { rows: [{ n: 7 }] } : { rows: [] }));
    setPoolForTests(rec.pool);
    const out = await inColdReadOnlyTransaction(PG_TIMEOUT_MS, async (q) => {
      const r = await q("SELECT $1::int AS n", [7]);
      return r.rows[0].n;
    });
    expect(out).toBe(7);
    expect(sqls(rec)).toEqual([
      "BEGIN READ ONLY",
      "SET LOCAL statement_timeout = '2000ms'",
      "SELECT $1::int AS n",
      "COMMIT",
    ]);
    expect(rec.calls[2].params).toEqual([7]);
    expect(rec.connects()).toBe(1);
    expect(rec.releases).toEqual([undefined]);
  });

  it("work that throws produces ROLLBACK and rethrows", async () => {
    const rec = recordingPool();
    setPoolForTests(rec.pool);
    const boom = new Error("work failed");
    await expect(inColdReadOnlyTransaction(PG_TIMEOUT_MS, async (q) => {
      await q("SELECT 1", []);
      throw boom;
    })).rejects.toBe(boom);
    expect(sqls(rec)).toEqual([
      "BEGIN READ ONLY",
      "SET LOCAL statement_timeout = '2000ms'",
      "SELECT 1",
      "ROLLBACK",
    ]);
    expect(sqls(rec)).not.toContain("COMMIT");
    expect(rec.releases).toEqual([undefined]);
  });

  it("releases the client as broken when ROLLBACK also fails", async () => {
    const rbErr = new Error("rollback failed");
    const rec = recordingPool((sql) => {
      if (sql === "ROLLBACK") throw rbErr;
      return { rows: [] };
    });
    setPoolForTests(rec.pool);
    const boom = new Error("work failed");
    await expect(inColdReadOnlyTransaction(PG_TIMEOUT_MS, async () => { throw boom; })).rejects.toBe(boom);
    // setPoolForTests guards the pool (src/backend-error.ts), so the ROLLBACK error arrives
    // wrapped as a BackendError; what matters is that the client is released as broken.
    expect(rec.releases).toHaveLength(1);
    expect(rec.releases[0]).toBeInstanceOf(Error);
  });

  it.each([
    ["1.5", 1.5],
    ["-1", -1],
    ["0", 0],
    ["\"1; DROP\" cast to a number", Number("1; DROP")],
    ["\"1; DROP\" passed through unchecked", "1; DROP" as unknown as number],
    ["Infinity", Number.POSITIVE_INFINITY],
  ])("timeoutMs %s throws before connect() is called", async (_label, bad) => {
    const rec = recordingPool();
    setPoolForTests(rec.pool);
    let ran = false;
    await expect(inColdReadOnlyTransaction(bad, async () => { ran = true; return 1; })).rejects.toThrow(/timeout/i);
    expect(rec.connects()).toBe(0);
    expect(rec.calls).toEqual([]);
    expect(ran).toBe(false);
  });
});

describe("clamp", () => {
  it("uses the default when the input is undefined", () => {
    expect(clamp(undefined, 10, 25)).toBe(10);
  });
  it("never raises a cap", () => {
    expect(clamp(999, 10, 25)).toBe(25);
  });
  it("floors at 1", () => {
    expect(clamp(0, 10, 25)).toBe(1);
  });
});
