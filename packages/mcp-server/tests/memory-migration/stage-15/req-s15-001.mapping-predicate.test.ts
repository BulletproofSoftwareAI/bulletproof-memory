/**
 * req-s15-001 §3.3 mapping predicate — hermetic race replay (Phase 7 T2).
 *
 * WHY THIS FILE EXISTS
 * req-s15-001's "BOTH directions over live data" test was a recorded flake
 * (B3-owned: failed once, passed 14). The cause was not timing noise but a
 * WRONG PREDICATE:
 *
 *   asserted:  archived_at IS NOT NULL  =>  lifecycle_state = 'archived'
 *   enforced:  session_transcripts_archive_state_agrees_check
 *              CHECK ((lifecycle_state IN ('archived','purged')) = (archived_at IS NOT NULL))
 *
 * A `purged` row carries archived_at BY REQUIREMENT (purge is reachable only
 * from archived, and the trigger forbids clearing archived_at), so every legal
 * purged row was counted as a violation. Sibling req-s15-002 exercises the
 * archived -> purged edge on its own seed rows, and vitest runs files in
 * parallel — whenever the whole-table scan overlapped that window, it failed.
 * It only ever fired under STAGE15_ALLOW_APPLY=1, which is why bare runs looked
 * stable and the flake read as concurrency noise.
 *
 * A bare run CANNOT reproduce the race (the sibling is gated off) and this
 * agent may not set apply flags or write to live Postgres, so the fix is proved
 * here instead: the predicate is replayed against a synthetic row set that
 * includes exactly the row the race produced. No database, no network.
 *
 * Mutation check: revert either predicate below to the two-state form and
 * "the shipped predicate accepts a legal purged row" fails.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

interface Row {
  label: string;
  lifecycle_state: string;
  archived_at: string | null;
}

/** The predicate as it ships in req-s15-001 after the Phase 7 T2 fix. */
function violationsShipped(rows: Row[]) {
  return {
    archived_wrong_state: rows.filter(
      (r) => r.archived_at !== null && !["archived", "purged"].includes(r.lifecycle_state)),
    state_without_archive: rows.filter(
      (r) => r.archived_at === null && ["archived", "purged"].includes(r.lifecycle_state)),
  };
}

/** The predicate as it shipped BEFORE the fix — retained to prove the bug. */
function violationsLegacyTwoState(rows: Row[]) {
  return {
    archived_wrong_state: rows.filter(
      (r) => r.archived_at !== null && r.lifecycle_state !== "archived"),
    state_without_archive: rows.filter(
      (r) => r.archived_at === null && r.lifecycle_state === "archived"),
  };
}

const T = "2026-08-14T00:00:00Z";

/** Every row shape session_transcripts_archive_state_agrees_check permits. */
const LEGAL_ROWS: Row[] = [
  { label: "captured",  lifecycle_state: "captured",  archived_at: null },
  { label: "extracted", lifecycle_state: "extracted", archived_at: null },
  { label: "verified",  lifecycle_state: "verified",  archived_at: null },
  { label: "archived",  lifecycle_state: "archived",  archived_at: T },
  // THE ROW THE RACE PRODUCED: legal, and the old predicate called it a violation.
  { label: "purged",    lifecycle_state: "purged",    archived_at: T },
];

/** Row shapes the CHECK constraint forbids — the predicate must still catch these. */
const ILLEGAL_ROWS: Row[] = [
  { label: "captured with archived_at",  lifecycle_state: "captured",  archived_at: T },
  { label: "extracted with archived_at", lifecycle_state: "extracted", archived_at: T },
  { label: "archived without archived_at", lifecycle_state: "archived", archived_at: null },
  { label: "purged without archived_at",   lifecycle_state: "purged",   archived_at: null },
];

describe("req-s15-001 §3.3 mapping predicate", () => {
  it("the shipped predicate accepts a legal purged row — the race replay", () => {
    const purgedOnly = LEGAL_ROWS.filter((r) => r.label === "purged");
    const v = violationsShipped(purgedOnly);
    expect(v.archived_wrong_state).toHaveLength(0);
    expect(v.state_without_archive).toHaveLength(0);
  });

  it("the legacy two-state predicate FLAGGED that same legal row — the bug", () => {
    const purgedOnly = LEGAL_ROWS.filter((r) => r.label === "purged");
    const v = violationsLegacyTwoState(purgedOnly);
    // This is the exact false positive that made req-s15-001 flake whenever the
    // sibling suite held a row in the purged state.
    expect(v.archived_wrong_state).toHaveLength(1);
  });

  it("the shipped predicate reports zero violations across ALL legal states", () => {
    const v = violationsShipped(LEGAL_ROWS);
    expect(v.archived_wrong_state.map((r) => r.label)).toEqual([]);
    expect(v.state_without_archive.map((r) => r.label)).toEqual([]);
  });

  it("the shipped predicate is not vacuous — it still catches every illegal shape", () => {
    // Widening to IN ('archived','purged') must not have blunted the assertion.
    for (const row of ILLEGAL_ROWS) {
      const v = violationsShipped([row]);
      const caught = v.archived_wrong_state.length + v.state_without_archive.length;
      expect(caught, `predicate missed illegal row: ${row.label}`).toBe(1);
    }
  });

  it("catches a purged row that lost archived_at — which the legacy predicate could not", () => {
    const row = ILLEGAL_ROWS.find((r) => r.label === "purged without archived_at")!;
    expect(violationsShipped([row]).state_without_archive).toHaveLength(1);
    // Strictly stronger, not weaker: the old form was blind to this corruption.
    expect(violationsLegacyTwoState([row]).state_without_archive).toHaveLength(0);
  });

  it("stays bound to the DDL the migration actually installs", () => {
    // Guards against the test predicate and the CHECK constraint drifting apart,
    // which is what allowed the two-state reading to survive in the first place.
    const sql = readFileSync(
      join(process.cwd(), "scripts/migrations/stage-15/migrate-lifecycle-state.ts"), "utf8");
    const m = sql.match(
      /ADD CONSTRAINT session_transcripts_archive_state_agrees_check\s*\n\s*CHECK \(([^;]+)\);/);
    expect(m, "archive_state_agrees CHECK not found in the stage-15 migration").toBeTruthy();
    const check = m![1];
    expect(check).toContain("'archived'");
    expect(check).toContain("'purged'");
    expect(check).toContain("archived_at IS NOT NULL");
  });
});
