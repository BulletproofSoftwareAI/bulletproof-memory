/**
 * Stage-18 / REQ-S18-004 — agreement between pieces of SOURCE.
 *
 * NO DATABASE, AND IT NEVER SKIPS. That is the point: every other suite in this
 * directory is behind a reachability probe and an explicit apply opt-in, so on
 * an ordinary `npm test` they all skip and stage-18 would otherwise be entirely
 * unverified. These assertions cost nothing and run everywhere — the same
 * reasoning stage-15 used for its `db.VALID_TRANSITIONS` text test.
 *
 * Two claims, both of which are about a fact that lives in two files at once
 * and can therefore drift silently:
 *
 *   1. `_promotable`'s WHERE and the stage-18 index predicate name the same
 *      three conjuncts. If they diverge, the index silently stops covering the
 *      feed it exists for — no error, no wrong answer, just a scan.
 *   2. `db.set_review_state` is called from exactly three regions of
 *      transcript_lifecycle.py, and cmd_promote is not one of them. That is the
 *      whole of G-20 rec B stated as an invariant.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, "..", "..", "..");
const TL_PY = join(REPO, "scripts", "lifecycle", "transcript_lifecycle.py");
const MIGRATION = join(REPO, "scripts", "migrations", "stage-18",
                       "migrate-promotion-integrity.ts");

const tl = readFileSync(TL_PY, "utf8");
const migration = readFileSync(MIGRATION, "utf8");

const CONJUNCTS: Array<[string, RegExp]> = [
  ["valid_until IS NULL", /valid_until\s+IS\s+NULL/],
  ["promoted_at IS NULL", /promoted_at\s+IS\s+NULL/],
  ["review_state = 'approved'", /review_state\s*=\s*'approved'/],
];

/**
 * Slice one top-level function out of transcript_lifecycle.py: from its `def`
 * to the next top-level `def` or `# ---` banner.
 *
 * EXPLICIT REGION BOUNDARIES (C-S18-4). A whole-file count of
 * `db.set_review_state(` cannot answer the question at all — it would trip over
 * cmd_verify_archived's call and report "still four writers" whichever way the
 * change went. Naming all four slices is what makes the assertion mean what it
 * says.
 */
function region(name: string): string {
  const start = tl.indexOf(`\ndef ${name}(`);
  if (start < 0) throw new Error(`region not found: ${name}`);
  const rest = tl.slice(start + 1);
  const nextDef = rest.slice(1).search(/\n(?=def )/);
  const nextBanner = rest.search(/\n# -{10,}/);
  const candidates = [nextDef >= 0 ? nextDef + 1 : -1, nextBanner]
    .filter((n) => n > 0);
  const end = candidates.length ? Math.min(...candidates) : rest.length;
  return rest.slice(0, end);
}

function countWrites(name: string): number {
  return region(name).split("db.set_review_state(").length - 1;
}

describe("stage-18 source agreement", () => {
  it("_promotable and the index predicate name the same terms", () => {
    const promotable = region("_promotable");
    // The index predicate, read out of the migration's SQL rather than restated
    // here — a copy in this file could agree with itself while both disagreed
    // with what actually ships.
    const idxStart = migration.indexOf("CREATE INDEX IF NOT EXISTS session_concepts_promotable_idx");
    expect(idxStart).toBeGreaterThan(0);
    const idxPredicate = migration.slice(idxStart, migration.indexOf(";", idxStart));

    for (const [label, re] of CONJUNCTS) {
      expect(re.test(promotable), `_promotable is missing ${label}`).toBe(true);
      expect(re.test(idxPredicate), `the index predicate is missing ${label}`).toBe(true);
    }
    // And the feed is still oldest-first with a bounded page.
    expect(promotable).toMatch(/ORDER BY created_at ASC/);
    expect(promotable).toMatch(/LIMIT %s/);
  });

  it("set_review_state is called from exactly three regions, and cmd_promote is not one of them", () => {
    // G-20 rec B, as an invariant rather than a diff. cmd_promote was the fourth
    // writer; its risky arm now refuses instead of re-grading, because
    // cmd_review hard-aborts on approve+risky and a re-graded record would be
    // one no human is permitted to un-stick.
    expect(countWrites("cmd_promote")).toBe(0);
    expect(countWrites("cmd_verify")).toBe(1);
    expect(countWrites("cmd_verify_archived")).toBe(1);
    expect(countWrites("cmd_review")).toBe(1);

    // Whole-file total, as the backstop: three live writers and no fifth one
    // hiding in a region this test does not name.
    const total = tl.split("db.set_review_state(").length - 1;
    expect(total).toBe(3);
  });

  it("every live set_review_state caller handles PromotedRecordImmutable explicitly", () => {
    // §1.7. The exception subclasses RuntimeError, so a generic `except
    // Exception` would silently convert a gate refusal into an
    // infrastructure-failure counter — and into main()'s `unfinished` sum.
    for (const name of ["cmd_verify", "cmd_verify_archived", "cmd_review"]) {
      const body = region(name);
      // Scoped to THIS try block, not to the function: cmd_verify has several
      // unrelated `except Exception` handlers earlier on, so a first-occurrence
      // comparison would be measuring the wrong pair.
      const call = body.indexOf("db.set_review_state(");
      expect(call, `${name} does not call set_review_state`).toBeGreaterThan(0);
      const tail = body.slice(call);

      const explicit = tail.indexOf("except db.PromotedRecordImmutable");
      const generic = tail.indexOf("except Exception");
      expect(explicit, `${name} has no PromotedRecordImmutable arm after the write`)
        .toBeGreaterThan(0);
      expect(generic, `${name} has no generic handler after the write`)
        .toBeGreaterThan(0);
      // The explicit arm must come FIRST, or Python never reaches it:
      // PromotedRecordImmutable subclasses RuntimeError.
      expect(explicit, `${name}'s explicit arm is not before its generic one`)
        .toBeLessThan(generic);
    }
  });

  it("cmd_promote rolls back on every post-lock exit path (correction B)", () => {
    // lock_promotable takes FOR UPDATE after the confirmation. The sub-second
    // hold property only holds if nothing carries that lock into the next
    // iteration's confirmer() prompt, so every `continue` after the lock must be
    // preceded by a rollback.
    const body = region("cmd_promote");
    const lock = body.indexOf("db.lock_promotable(");
    expect(lock).toBeGreaterThan(0);
    const afterLock = body.slice(lock);

    for (const marker of [
      "promoted point did not read back",
      "write failed",
      "no longer approved",
      "promoted by another run",
    ]) {
      const at = afterLock.indexOf(marker);
      expect(at, `post-lock path not found: ${marker}`).toBeGreaterThan(0);
      // The nearest preceding rollback must be closer than the nearest
      // preceding statement that could only belong to another branch.
      const before = afterLock.slice(Math.max(0, at - 500), at);
      expect(before, `${marker} does not roll back before continuing`)
        .toMatch(/conn\.rollback\(\)/);
    }
  });
});
