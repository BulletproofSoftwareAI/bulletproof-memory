// Review finding B1 (HIGH): `SET LOCAL statement_timeout`
// was issued OUTSIDE a transaction block on every Postgres write path in this branch.
// Postgres answers that with `WARNING: SET LOCAL can only be used in transaction
// blocks` — a WARNING, not an error, so node-pg resolves the query and the failure is
// completely silent — and the statement timeout stays unlimited. A wedged Postgres
// could then pin a pooled client on the recall hot path forever, which is the exact
// failure the timeout exists to prevent.
//
// These tests pin the statement ORDER on a mock pool (no live PG needed) via the
// existing setPoolForTests injection seam, so a regression to the old ordering fails
// here rather than in production.

import { describe, it, expect, afterEach, beforeEach } from "vitest";
import type { Pool } from "pg";
import {
  writeRecallTrace,
  recordTraceFeedback,
  setPoolForTests,
  __closePoolForTests,
  __buildPoolConfigForTests,
} from "../src/recall-trace.js";
import {
  mirrorAuditLog,
  mirrorEpisode,
  setPoolForTests as setMirrorPoolForTests,
  __closePoolForTests as __closeMirrorPoolForTests,
  __resetStatsForTests,
} from "../src/postgres-mirror.js";

/** A pool whose single client records every SQL text it is asked to run. */
function recordingPool(): { pool: Pool; statements: string[]; released: () => number } {
  const statements: string[] = [];
  let releases = 0;
  const client = {
    query: (sql: string) => {
      statements.push(typeof sql === "string" ? sql.trim() : String(sql));
      return Promise.resolve({ rowCount: 1, rows: [] });
    },
    release: () => { releases += 1; },
  };
  return {
    pool: { connect: () => Promise.resolve(client) } as unknown as Pool,
    statements,
    released: () => releases,
  };
}

const isBegin = (s: string) => /^BEGIN\b/i.test(s);
const isCommit = (s: string) => /^COMMIT\b/i.test(s);
const isSetLocalTimeout = (s: string) => /^SET\s+LOCAL\s+statement_timeout\b/i.test(s);
const isSetSessionTimeout = (s: string) => /^SET\s+statement_timeout\b/i.test(s);

/**
 * The core regression assertion: no `SET LOCAL` may appear unless a `BEGIN` has
 * already been issued on the SAME client checkout before it.
 */
function assertNoSetLocalOutsideTransaction(statements: string[]): void {
  let inTransaction = false;
  for (const s of statements) {
    if (isBegin(s)) inTransaction = true;
    else if (isCommit(s) || /^ROLLBACK\b/i.test(s)) inTransaction = false;
    else if (isSetLocalTimeout(s)) {
      expect(inTransaction, `SET LOCAL issued outside a transaction block: ${s}`).toBe(true);
    }
  }
}

describe("recall-trace — statement_timeout is actually in effect", () => {
  afterEach(async () => {
    await __closePoolForTests();
  });

  it("writeRecallTrace opens the transaction BEFORE setting the timeout", async () => {
    const { pool, statements, released } = recordingPool();
    setPoolForTests(pool);

    await writeRecallTrace({
      trace_id: crypto.randomUUID(),
      query: "order probe",
      project: "self-test",
      strategy: "vector-first",
      results: [{ memory_id: crypto.randomUUID(), rank: 1, score: 0.9, tier: "long_term" }],
    });

    expect(statements[0]).toMatch(/^BEGIN$/i);
    expect(isSetLocalTimeout(statements[1])).toBe(true);
    expect(statements[1]).toMatch(/400ms/);
    // The timeout is set before ANY data statement runs on this checkout.
    const firstInsert = statements.findIndex((s) => /^INSERT/i.test(s));
    expect(firstInsert).toBeGreaterThan(1);
    expect(isCommit(statements[statements.length - 1])).toBe(true);
    assertNoSetLocalOutsideTransaction(statements);
    expect(released()).toBe(1); // client always returned to the pool
  });

  it("recordTraceFeedback wraps its UPDATE loop in one transaction with the timeout set inside it", async () => {
    const { pool, statements } = recordingPool();
    setPoolForTests(pool);

    const res = await recordTraceFeedback({
      trace_id: crypto.randomUUID(),
      used_memory_ids: [crypto.randomUUID(), crypto.randomUUID()],
      ignored: [{ memory_id: crypto.randomUUID(), reason: "stale" }],
    });

    expect(res.ok).toBe(true);
    expect(statements[0]).toMatch(/^BEGIN$/i);
    expect(isSetLocalTimeout(statements[1])).toBe(true);
    expect(statements[1]).toMatch(/500ms/);
    // All three UPDATEs run after the timeout is in force, inside the same txn.
    const updates = statements.filter((s) => /^UPDATE/i.test(s));
    expect(updates.length).toBe(3);
    expect(statements.findIndex((s) => /^UPDATE/i.test(s))).toBeGreaterThan(1);
    expect(isCommit(statements[statements.length - 1])).toBe(true);
    assertNoSetLocalOutsideTransaction(statements);
  });

  it("recordTraceFeedback rolls back and stays fail-open when an UPDATE fails", async () => {
    const statements: string[] = [];
    const client = {
      query: (sql: string) => {
        statements.push(sql.trim());
        if (/^UPDATE/i.test(sql.trim())) return Promise.reject(new Error("canceling statement due to statement timeout"));
        return Promise.resolve({ rowCount: 0, rows: [] });
      },
      release: () => {},
    };
    setPoolForTests({ connect: () => Promise.resolve(client) } as unknown as Pool);

    const res = await recordTraceFeedback({ trace_id: crypto.randomUUID(), used_memory_ids: ["x"] });

    expect(res.ok).toBe(false);       // reported, not thrown
    expect(res.updated).toBe(0);
    expect(statements.some((s) => /^ROLLBACK$/i.test(s))).toBe(true);
  });

  it("carries a connection-level statement_timeout so even BEGIN is bounded", () => {
    // SET LOCAL cannot bound the BEGIN that precedes it; the pool-level timeout
    // (sent in the pg startup packet) is what closes that residual hole.
    const prev = { ...process.env };
    process.env.CLAUDE_MEMORY_PG_USER = "probe";
    process.env.CLAUDE_MEMORY_PG_DB = "probe";
    process.env.CLAUDE_MEMORY_PG_PASSWORD = "probe";
    try {
      const cfg = __buildPoolConfigForTests();
      expect(cfg.statement_timeout).toBe(500);
      expect(cfg.connectionTimeoutMillis).toBe(2_000);
    } finally {
      process.env = prev;
    }
  });
});

describe("postgres-mirror — statement_timeout is actually in effect", () => {
  const prevEnv = { ...process.env };

  beforeEach(() => {
    __resetStatsForTests();
  });

  afterEach(async () => {
    await __closeMirrorPoolForTests();
    process.env = { ...prevEnv };
  });

  it("stage-8 execInsert uses a session-scoped SET (valid outside a transaction)", async () => {
    process.env.STAGE_8_DUAL_WRITE = "true";
    const { pool, statements } = recordingPool();
    setMirrorPoolForTests(pool);

    await mirrorAuditLog(crypto.randomUUID(), { action: "probe", timestamp: new Date().toISOString() });

    expect(isSetSessionTimeout(statements[0])).toBe(true);
    expect(isSetLocalTimeout(statements[0])).toBe(false); // the bug being fixed
    expect(statements[0]).toMatch(/250ms/);
    expect(statements[1]).toMatch(/^INSERT INTO operational\.audit_log/i);
    assertNoSetLocalOutsideTransaction(statements);
  });

  it("stage-13 execInsert uses a session-scoped SET (valid outside a transaction)", async () => {
    process.env.STAGE_13_DUAL_WRITE = "true";
    const { pool, statements } = recordingPool();
    setMirrorPoolForTests(pool);

    await mirrorEpisode(crypto.randomUUID(), { task: "probe", project: "self-test", status: "complete" });

    expect(isSetSessionTimeout(statements[0])).toBe(true);
    expect(isSetLocalTimeout(statements[0])).toBe(false);
    expect(statements[0]).toMatch(/250ms/);
    expect(statements[1]).toMatch(/^INSERT INTO memory\.episodes/i);
    assertNoSetLocalOutsideTransaction(statements);
  });
});
