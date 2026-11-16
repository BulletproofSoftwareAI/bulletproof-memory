// T9 — polarity backfill PG helpers in src/postgres-cold.ts.
// Spec docs/specs/2026-10-10-memory-polarity-architecture.md §6.1, §6.5, §6.6, §6.7, §6.9.
//
// Hermetic: a recording pool is injected through setPoolForTests; no live Postgres.
// Pins: static $N-only SQL (C-S11-A, C-POL-9d), the three-key write set (C-POL-9b),
// one transaction per batch with SET LOCAL inside it (§6.6, finding B1), ROLLBACK on
// error, zero statements for an invalid batch, and per-row rowCounts.

import { describe, it, expect, afterEach } from "vitest";
import type { Pool } from "pg";
import {
  COLD_POLARITY_SQL,
  COLD_POLARITY_STATEMENT_TIMEOUT_SQL,
  scanColdPolarity,
  labelColdPolarityBatch,
  stampColdLegacyBatch,
  restoreColdPolarityBatch,
  scanColdByRun,
  snapshotColdPolarity,
  countColdPolarity,
  setPoolForTests,
  type ColdLabelRow,
} from "../src/postgres-cold.js";

interface Call { sql: string; params: unknown[] | undefined }
interface Recorder {
  pool: Pool;
  calls: Call[];
  releases: Array<Error | undefined>;
  connects: () => number;
}

/** A pool whose client records every statement. `respond` decides each result or throws. */
function recordingPool(respond: (sql: string, params: unknown[] | undefined, n: number) => unknown = () => ({ rowCount: 1, rows: [] })): Recorder {
  const calls: Call[] = [];
  const releases: Array<Error | undefined> = [];
  let connects = 0;
  const client = {
    query: async (sql: string, params?: unknown[]) => {
      calls.push({ sql, params });
      return respond(sql, params, calls.length);
    },
    release: (err?: Error) => { releases.push(err); },
  };
  return {
    pool: { connect: async () => { connects += 1; return client; } } as unknown as Pool,
    calls, releases, connects: () => connects,
  };
}

const RUN = "bf-20261010T120000Z";
const sqls = (r: Recorder) => r.calls.map((c) => c.sql);

afterEach(() => { setPoolForTests(null); });

describe("COLD_POLARITY_SQL — static templates (C-S11-A, C-POL-9b, C-POL-9d)", () => {
  const all = Object.entries(COLD_POLARITY_SQL);

  it("no template contains a JS interpolation marker", () => {
    for (const [, sql] of all) expect(sql).not.toContain("${");
  });

  it("every write targets memory.memories_cold and writes only the three polarity keys", () => {
    const writes = [COLD_POLARITY_SQL.label, COLD_POLARITY_SQL.stampLegacy, COLD_POLARITY_SQL.restoreSnapshot, COLD_POLARITY_SQL.restoreMarker];
    for (const sql of writes) {
      expect(sql.startsWith("UPDATE memory.memories_cold SET payload = ")).toBe(true);
      const keys = new Set(Array.from(sql.matchAll(/'\{?([a-z_]+)\}?'/g), (m) => m[1]));
      for (const k of keys) {
        expect(["polarity", "polarity_source", "polarity_backfill_run", "explicit", "legacy", "backfill\\_%"]).toContain(k);
      }
    }
    for (const [, sql] of all) expect(sql).not.toContain("gov_approval_status");
  });

  it("every conditional write excludes explicit rows or keys on legacy/backfill_* only", () => {
    expect(COLD_POLARITY_SQL.label).toContain("COALESCE(payload->>'polarity_source','') <> 'explicit'");
    expect(COLD_POLARITY_SQL.label).toContain("COALESCE(payload->>'polarity','') = ''");
    expect(COLD_POLARITY_SQL.label).toContain("payload IS NOT NULL");
    expect(COLD_POLARITY_SQL.stampLegacy).toContain("COALESCE(payload->>'polarity_source','') = ''");
    expect(COLD_POLARITY_SQL.stampLegacy).toContain("COALESCE(payload->>'polarity','') <> ''");
    expect(COLD_POLARITY_SQL.restoreSnapshot).toContain("payload->>'polarity_backfill_run' = $2");
    expect(COLD_POLARITY_SQL.restoreSnapshot).toContain("<> 'explicit'");
    expect(COLD_POLARITY_SQL.restoreMarker).toContain("payload->>'polarity_backfill_run' = $2");
    expect(COLD_POLARITY_SQL.restoreMarker).not.toMatch(/'explicit'\s*THEN/);
  });

  it("the scan matches the §6.1 keyset predicate", () => {
    expect(COLD_POLARITY_SQL.scan).toContain("WHERE ($1::text IS NULL OR qdrant_id::text > $1) ORDER BY qdrant_id LIMIT $2");
    expect(COLD_POLARITY_SQL.scan).toContain("(payload IS NULL) AS payload_null");
  });
});

describe("labelColdPolarityBatch (§6.1, §6.6)", () => {
  const rows: ColdLabelRow[] = [
    { qdrant_id: "a1", polarity: "constraint", polarity_source: "backfill_ollama" },
    { qdrant_id: "b2", polarity: "preference", polarity_source: "backfill_regex" },
  ];

  it("runs one transaction: BEGIN, SET LOCAL, one UPDATE per row with $N params, COMMIT", async () => {
    const rec = recordingPool((sql, _p, n) => (sql === COLD_POLARITY_SQL.label ? { rowCount: n === 3 ? 1 : 0, rows: [] } : { rowCount: null, rows: [] }));
    setPoolForTests(rec.pool);
    const counts = await labelColdPolarityBatch(RUN, rows);
    expect(sqls(rec)).toEqual(["BEGIN", COLD_POLARITY_STATEMENT_TIMEOUT_SQL, COLD_POLARITY_SQL.label, COLD_POLARITY_SQL.label, "COMMIT"]);
    expect(rec.calls[2].params).toEqual(["constraint", "backfill_ollama", RUN, "a1"]);
    expect(rec.calls[3].params).toEqual(["preference", "backfill_regex", RUN, "b2"]);
    expect(counts).toEqual([1, 0]);
    expect(rec.connects()).toBe(1);
    expect(rec.releases).toEqual([undefined]);
  });

  it("an UPDATE error rolls back, releases the client and rethrows", async () => {
    const rec = recordingPool((sql, _p, n) => {
      if (sql === COLD_POLARITY_SQL.label && n === 4) throw new Error("boom");
      return { rowCount: 1, rows: [] };
    });
    setPoolForTests(rec.pool);
    await expect(labelColdPolarityBatch(RUN, rows)).rejects.toThrow("postgres query failed (error)");
    expect(sqls(rec)).toEqual(["BEGIN", COLD_POLARITY_STATEMENT_TIMEOUT_SQL, COLD_POLARITY_SQL.label, COLD_POLARITY_SQL.label, "ROLLBACK"]);
    expect(sqls(rec)).not.toContain("COMMIT");
    expect(rec.releases).toEqual([undefined]);
  });

  it("a failed ROLLBACK releases the client as broken", async () => {
    const rec = recordingPool((sql) => {
      if (sql === COLD_POLARITY_SQL.label) throw new Error("boom");
      if (sql === "ROLLBACK") throw new Error("connection lost");
      return { rowCount: 1, rows: [] };
    });
    setPoolForTests(rec.pool);
    await expect(labelColdPolarityBatch(RUN, rows)).rejects.toThrow("postgres query failed (error)");
    expect(rec.releases).toHaveLength(1);
    expect(rec.releases[0]).toBeInstanceOf(Error);
  });

  it.each([
    ["prop- run id (PG is never propagated)", "prop-replica1-20261010T120000Z", rows],
    ["empty run id", "", rows],
    ["run id with a quote", "bf-x'; DROP TABLE x;--", rows],
    ["polarity outside the enum", RUN, [{ qdrant_id: "a", polarity: "rule", polarity_source: "backfill_regex" }]],
    ["source explicit", RUN, [{ qdrant_id: "a", polarity: "constraint", polarity_source: "explicit" }]],
    ["source ollama (hot-path value)", RUN, [{ qdrant_id: "a", polarity: "constraint", polarity_source: "ollama" }]],
    ["empty qdrant_id", RUN, [{ qdrant_id: "", polarity: "constraint", polarity_source: "backfill_regex" }]],
    ["oversized batch", RUN, Array.from({ length: 501 }, (_, i) => ({ qdrant_id: `id${i}`, polarity: "constraint", polarity_source: "backfill_regex" }))],
  ])("refuses %s with zero statements", async (_name, runId, batch) => {
    const rec = recordingPool();
    setPoolForTests(rec.pool);
    await expect(labelColdPolarityBatch(runId as string, batch as ColdLabelRow[])).rejects.toThrow(/postgres-cold/);
    expect(rec.calls).toHaveLength(0);
    expect(rec.connects()).toBe(0);
  });

  it("an empty batch opens no connection", async () => {
    const rec = recordingPool();
    setPoolForTests(rec.pool);
    expect(await labelColdPolarityBatch(RUN, [])).toEqual([]);
    expect(rec.connects()).toBe(0);
  });

  it("accepts a sweep run id", async () => {
    const rec = recordingPool();
    setPoolForTests(rec.pool);
    expect(await labelColdPolarityBatch("sweep-20261010T130000Z", [rows[0]])).toEqual([1]);
  });
});

describe("stampColdLegacyBatch (§6.1, C-POL-9f)", () => {
  it("one transaction, ($1 run, $2 id) per row", async () => {
    const rec = recordingPool();
    setPoolForTests(rec.pool);
    expect(await stampColdLegacyBatch(RUN, ["x", "y"])).toEqual([1, 1]);
    expect(sqls(rec)).toEqual(["BEGIN", COLD_POLARITY_STATEMENT_TIMEOUT_SQL, COLD_POLARITY_SQL.stampLegacy, COLD_POLARITY_SQL.stampLegacy, "COMMIT"]);
    expect(rec.calls[2].params).toEqual([RUN, "x"]);
    expect(rec.calls[3].params).toEqual([RUN, "y"]);
  });
});

describe("restoreColdPolarityBatch (§6.7)", () => {
  it("snapshot entries pass had_* flags and jsonb before-values; marker entries pass (id, run)", async () => {
    const rec = recordingPool();
    setPoolForTests(rec.pool);
    const counts = await restoreColdPolarityBatch(RUN, [
      // (a) before-image lacked every key
      { kind: "snapshot", qdrant_id: "p1", had_polarity: false, had_polarity_source: false, had_polarity_backfill_run: false },
      // (b) legacy: polarity kept, source and marker absent before
      { kind: "snapshot", qdrant_id: "p2", had_polarity: true, polarity: "constraint", had_polarity_source: false, had_polarity_backfill_run: false },
      // recorded non-null values, including a stale marker and an empty-string polarity
      { kind: "snapshot", qdrant_id: "p3", had_polarity: true, polarity: "", had_polarity_source: true, polarity_source: "regex", had_polarity_backfill_run: true, polarity_backfill_run: "bf-older" },
      { kind: "marker", qdrant_id: "p4" },
    ]);
    expect(counts).toEqual([1, 1, 1, 1]);
    expect(sqls(rec)).toEqual([
      "BEGIN", COLD_POLARITY_STATEMENT_TIMEOUT_SQL,
      COLD_POLARITY_SQL.restoreSnapshot, COLD_POLARITY_SQL.restoreSnapshot, COLD_POLARITY_SQL.restoreSnapshot,
      COLD_POLARITY_SQL.restoreMarker, "COMMIT",
    ]);
    expect(rec.calls[2].params).toEqual(["p1", RUN, false, "null", false, "null", false, "null"]);
    expect(rec.calls[3].params).toEqual(["p2", RUN, true, '"constraint"', false, "null", false, "null"]);
    expect(rec.calls[4].params).toEqual(["p3", RUN, true, '""', true, '"regex"', true, '"bf-older"']);
    expect(rec.calls[5].params).toEqual(["p4", RUN]);
  });

  it("refuses a snapshot entry without boolean flags, with zero statements", async () => {
    const rec = recordingPool();
    setPoolForTests(rec.pool);
    await expect(restoreColdPolarityBatch(RUN, [
      { kind: "snapshot", qdrant_id: "p1", had_polarity: "no" as unknown as boolean, had_polarity_source: false, had_polarity_backfill_run: false },
    ])).rejects.toThrow(/had_\*/);
    expect(rec.calls).toHaveLength(0);
  });
});

describe("read helpers run in a READ ONLY transaction", () => {
  it("scanColdPolarity: keyset params and row mapping", async () => {
    const rec = recordingPool((sql) => sql === COLD_POLARITY_SQL.scan
      ? { rowCount: 2, rows: [
          { qdrant_id: "a", content: "x", polarity: null, polarity_source: null, polarity_backfill_run: null, payload_null: false, sensitivity: "internal" },
          { qdrant_id: "b", content: null, polarity: null, polarity_source: null, polarity_backfill_run: null, payload_null: true, sensitivity: null },
        ] }
      : { rowCount: null, rows: [] });
    setPoolForTests(rec.pool);
    const page = await scanColdPolarity(null, 500);
    expect(sqls(rec)).toEqual(["BEGIN READ ONLY", COLD_POLARITY_STATEMENT_TIMEOUT_SQL, COLD_POLARITY_SQL.scan, "COMMIT"]);
    expect(rec.calls[2].params).toEqual([null, 500]);
    expect(page.map((r) => [r.qdrant_id, r.payload_null])).toEqual([["a", false], ["b", true]]);
    await scanColdPolarity("b", 10);
    expect(rec.calls[6].params).toEqual(["b", 10]);
  });

  it.each([0, 1001, 2.5, Number.NaN])("scanColdPolarity refuses limit %s with zero statements", async (limit) => {
    const rec = recordingPool();
    setPoolForTests(rec.pool);
    await expect(scanColdPolarity(null, limit)).rejects.toThrow(/limit/);
    expect(rec.calls).toHaveLength(0);
  });

  it("a read error propagates (the backfill must not mistake a failure for an empty page)", async () => {
    const rec = recordingPool((sql) => { if (sql === COLD_POLARITY_SQL.scan) throw new Error("statement timeout"); return { rowCount: null, rows: [] }; });
    setPoolForTests(rec.pool);
    await expect(scanColdPolarity(null, 5)).rejects.toThrow("postgres query failed (error)");
    expect(sqls(rec).at(-1)).toBe("ROLLBACK");
  });

  it("scanColdByRun: ($1 run, $2 after, $3 limit) with defaults", async () => {
    const rec = recordingPool((sql) => sql === COLD_POLARITY_SQL.scanByRun
      ? { rowCount: 1, rows: [{ qdrant_id: "m1", polarity: "directive", polarity_source: "backfill_regex", polarity_backfill_run: RUN }] }
      : { rowCount: null, rows: [] });
    setPoolForTests(rec.pool);
    expect(await scanColdByRun(RUN)).toEqual([{ qdrant_id: "m1", polarity: "directive", polarity_source: "backfill_regex", polarity_backfill_run: RUN }]);
    expect(rec.calls[2].params).toEqual([RUN, null, 500]);
  });

  it("snapshotColdPolarity: one text[] param; absent keys come back null with had_*=false", async () => {
    const rec = recordingPool((sql) => sql === COLD_POLARITY_SQL.snapshot
      ? { rowCount: 1, rows: [{ qdrant_id: "s1", had_polarity: false, polarity: null, had_polarity_source: true, polarity_source: "", had_polarity_backfill_run: false, polarity_backfill_run: null }] }
      : { rowCount: null, rows: [] });
    setPoolForTests(rec.pool);
    const snap = await snapshotColdPolarity(["s1", "s2"]);
    expect(rec.calls[2].params).toEqual([["s1", "s2"]]);
    expect(snap).toEqual([{ qdrant_id: "s1", had_polarity: false, polarity: null, had_polarity_source: true, polarity_source: "", had_polarity_backfill_run: false, polarity_backfill_run: null }]);
    expect(sqls(rec)[0]).toBe("BEGIN READ ONLY");
  });

  it("countColdPolarity parses bigint strings", async () => {
    const rec = recordingPool((sql) => sql === COLD_POLARITY_SQL.count
      ? { rowCount: 1, rows: [{ empty_polarity: "7", null_payload: "2", marked: "41" }] }
      : { rowCount: null, rows: [] });
    setPoolForTests(rec.pool);
    expect(await countColdPolarity(RUN)).toEqual({ empty_polarity: 7, null_payload: 2, marked: 41 });
    expect(rec.calls[2].params).toEqual([RUN]);
  });
});
