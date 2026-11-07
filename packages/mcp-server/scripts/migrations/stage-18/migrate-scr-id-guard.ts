/**
 * Stage-18 / G-33 (ruling A) — `scr_id` may not move at the archive or purge
 * edge of `memory.session_transcripts_state_guard()`.
 *
 * !! THIS FILE SUPERSEDES THE FUNCTION DEFINITION IN
 * !! scripts/migrations/stage-15/migrate-lifecycle-state.ts.
 * !! stage-15 IS NOT EDITED. An applied migration is history, not source: the
 * !! whole point of a stage number is that it records what the database was
 * !! asked to do on a date, and rewriting it would destroy the only account of
 * !! that. A plpgsql function can only change by CREATE OR REPLACE of the WHOLE
 * !! body, so the entire stage-15 body is re-declared here VERBATIM plus the two
 * !! new RAISEs. If you are reading this to find the live definition, this file
 * !! is it — but read it out of the database (parity-check.ts) to be sure.
 *
 * WHY THIS IS NOT ALREADY IMPOSSIBLE. CHECK 3d exempts `archived`/`purged` from
 * scr_id coherence DELIBERATELY — the D24 cohort is legitimately NULL — so
 * nothing else in the schema stops an archive UPDATE from also nulling the
 * pointer on its way past. And `db._scr_id_dangling` cannot see the result,
 * because a NULLed pointer on an archived row is LEGAL-SHAPED. The tombstone's
 * only route back to the surviving SCR would disappear with no trace that it
 * ever existed.
 *
 * NOR IS IT ONLY REACHABLE FROM RAW SQL. `db.SETTABLE_FIELDS` is
 * `frozenset({"scr_id", "expires_at"})`, so `scr_id` is app-writable through
 * `db.set_state` on ANY edge. It cannot complete an archive alone (it may not
 * write `archived_at`, so CHECK 3b and edge (2) reject it), but the write
 * whitelist already names the column — one extra kwarg on a future purge writer
 * is the whole distance.
 *
 * EDGE (3) IS RECOMMENDED YES FOR THE OPPOSITE REASON to "same guard, why not":
 * once the ciphertext is destroyed the SCR is the ONLY surviving account of the
 * session, so the pointer matters MORE at that edge than at the last one. Phase
 * 2 ships no writer of `purged` at all (P9-C16), which makes this the cheapest
 * possible moment to close it.
 *
 * SCOPE. `IS DISTINCT FROM` means the `captured -> archived` leg (the shipped
 * D24 backfill path) is unaffected: CHECK 3d pins `scr_id` NULL on the
 * `captured` side, so NULL -> NULL never fires the RAISE. Only the `verified`
 * leg can bite.
 *
 * !! BREAK-GLASS (C-S18-7): re-declare the function from
 * !! scripts/migrations/stage-18/rollback/state-guard-stage15.sql, which is the
 * !! pre-apply dump captured at apply time. `CREATE OR REPLACE` only — the
 * !! stage-15 `CREATE TRIGGER` binding is never dropped by this file, so there
 * !! is no window in EITHER direction in which the table has no guard.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Pool } from "pg";

const HERE = dirname(fileURLToPath(import.meta.url));
export const ROLLBACK_DUMP = join(HERE, "rollback", "state-guard-stage15.sql");

/**
 * The stage-15 markers G2 reports on as a SECONDARY, human-readable signal.
 *
 * IT IS NOT THE GATE, and C-S18-2 is explicit about why: a marker list cannot
 * cover the parts of this function that contain no text to match. The most
 * important of those is the UNCHANGED-STATE EARLY RETURN, which is the live
 * capture hot path — dropping it silently breaks every SessionEnd write-through
 * with an "illegal transition" that no marker in this list would have caught.
 * Exact SHA-256 equality against the committed dump is the gate.
 */
export const STAGE15_MARKERS = [
  "archiving a row must also set lifecycle_state",
  "archived_at may never be cleared",
  "('captured','extracted'), ('extracted','verified')",
  "transition to archived requires archive_ref set",
  "purge must set purged_at",
  "must increment reopen_count",
  "must null scr_id",
  "illegal lifecycle_state transition",
] as const;

export const STATE_GUARD_SQL = `
CREATE OR REPLACE FUNCTION memory.session_transcripts_state_guard()
RETURNS trigger AS $guard$
BEGIN
  -- (0) P9-C1 archive coherence, checked on EVERY update, not only on state
  --     changes: without this a writer could set archived_at and leave the state
  --     behind, producing a half-state no predicate describes.
  IF NEW.archived_at IS NOT NULL AND OLD.archived_at IS NULL
     AND NEW.lifecycle_state <> 'archived' THEN
    RAISE EXCEPTION
      'archiving a row must also set lifecycle_state = ''archived'' (got %)',
      NEW.lifecycle_state;
  END IF;
  IF OLD.archived_at IS NOT NULL AND NEW.archived_at IS NULL THEN
    RAISE EXCEPTION 'archived_at may never be cleared: an archived row is terminal';
  END IF;

  IF NEW.lifecycle_state IS NOT DISTINCT FROM OLD.lifecycle_state THEN
    RETURN NEW;                      -- the capture write-through takes this path
  END IF;

  -- (1) forward edges of the SCR pipeline
  IF (OLD.lifecycle_state, NEW.lifecycle_state) IN
       (('captured','extracted'), ('extracted','verified')) THEN
    RETURN NEW;
  END IF;

  -- (2) archive edges. P9-C2/P9-C3. Reachable from \`captured\` (the shipped D24
  --     evidence-gated path) and \`verified\` (SCR-gated). NEVER from \`extracted\`.
  IF NEW.lifecycle_state = 'archived'
     AND OLD.lifecycle_state IN ('captured','verified') THEN
    IF NEW.archive_ref IS NULL OR NEW.archived_at IS NULL
       OR NEW.content IS NOT NULL THEN
      RAISE EXCEPTION
        'transition to archived requires archive_ref set, archived_at set and content NULL';
    END IF;
    -- (2b) G-33. The tombstone's ONLY pointer to the surviving SCR. CHECK 3d
    --      exempts archived/purged from scr_id coherence deliberately (the D24
    --      cohort is legitimately NULL), so nothing else in the schema stops an
    --      archive UPDATE from also nulling it — and db._scr_id_dangling cannot
    --      see the result, because a NULLed pointer on an archived row is
    --      legal-shaped. The \`captured -> archived\` leg is pinned NULL on both
    --      sides by CHECK 3d, so this only ever bites the \`verified\` leg.
    IF NEW.scr_id IS DISTINCT FROM OLD.scr_id THEN
      RAISE EXCEPTION
        'archiving may not change scr_id (old=%, new=%): it is the tombstone''s only pointer to the surviving SCR',
        OLD.scr_id, NEW.scr_id;
    END IF;
    RETURN NEW;
  END IF;

  -- (3) terminal destruction of the ciphertext
  IF (OLD.lifecycle_state, NEW.lifecycle_state) = ('archived','purged') THEN
    IF NEW.purged_at IS NULL THEN
      RAISE EXCEPTION 'purge must set purged_at';
    END IF;
    -- (3b) G-33, edge (3). RECOMMENDED YES, and the reasoning is the opposite of
    --      "same guard, why not": once the ciphertext is destroyed the SCR is the
    --      ONLY surviving account of the session, so the pointer matters MORE at
    --      this edge than at the last one. There is no legitimate reason for a
    --      purge to move it, Phase 2 ships NO writer of \`purged\` at all (P9-C16),
    --      and db.SETTABLE_FIELDS names \`scr_id\`, so a future purge writer built
    --      on db.set_state could sever it with one extra kwarg.
    IF NEW.scr_id IS DISTINCT FROM OLD.scr_id THEN
      RAISE EXCEPTION
        'purge may not change scr_id (old=%, new=%): the SCR is all that survives a purge',
        OLD.scr_id, NEW.scr_id;
    END IF;
    RETURN NEW;
  END IF;

  -- (4) the ONE audited backwards edge (D12). A resumed session reuses its
  --     sessionId, so re-capture of a consolidated row is routine, not exotic.
  --     It must be explicit and must leave no pointer to an SCR built from
  --     superseded text.
  IF NEW.lifecycle_state = 'captured'
     AND OLD.lifecycle_state IN ('extracted','verified') THEN
    IF NEW.reopen_count IS DISTINCT FROM OLD.reopen_count + 1 THEN
      RAISE EXCEPTION
        'reopen % -> captured must increment reopen_count (old=%, new=%)',
        OLD.lifecycle_state, OLD.reopen_count, NEW.reopen_count;
    END IF;
    IF NEW.scr_id IS NOT NULL THEN
      RAISE EXCEPTION 'reopen % -> captured must null scr_id', OLD.lifecycle_state;
    END IF;
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'illegal lifecycle_state transition % -> %',
    OLD.lifecycle_state, NEW.lifecycle_state;
END;
$guard$ LANGUAGE plpgsql;
`;

function sha256(s: string): string {
  return createHash("sha256").update(s, "utf8").digest("hex");
}

// Both sides of the drift gate are normalised to a single trailing newline
// before hashing: psql appends one to its output and pg_get_functiondef does
// not carry one, so a byte-exact capture can still differ from the live read
// by trailing "\n" alone. The gate compares definitions, not capture tooling.
const norm = (s: string) => s.replace(/\n+$/, "\n");

export async function migrateScrIdGuard(pool: Pool, dryRun: boolean): Promise<void> {
  // G1 (fatal both modes): stage-18 REPLACES a function it does not create. If
  // it is absent, `CREATE OR REPLACE` would happily invent one that no trigger
  // is bound to, and the run would report success having guarded nothing.
  const fn = await pool.query(
    `SELECT to_regprocedure('memory.session_transcripts_state_guard()') AS f`);
  if (fn.rows[0].f === null) {
    throw new Error(
      "stage-18: memory.session_transcripts_state_guard() is absent; stage-15 must run first");
  }

  const live = await pool.query(
    `SELECT pg_get_functiondef(
              'memory.session_transcripts_state_guard()'::regprocedure) AS d`);
  const liveDef = String(live.rows[0].d ?? "");

  // G3 (idempotency signal), read BEFORE the drift gate so a second apply is
  // explained rather than merely rejected.
  const alreadyApplied = liveDef.includes("may not change scr_id");
  console.log(`[stage-18] live guard already carries the scr_id RAISEs: ${alreadyApplied}`);

  // G2 — EXACT-EQUALITY DRIFT GATE (C-S18-2, blocking).
  //
  // The live definition is compared BYTE FOR BYTE (SHA-256 of both) against the
  // committed pre-apply dump. Anything else would be a partial check: markers
  // cannot cover the unchanged-state early return, which has no text to match
  // and is the live capture hot path.
  //
  // A SECOND APPLY is the one legitimate mismatch, and it is recognised by the
  // idempotency signal above rather than by relaxing the gate.
  let dump: string | null = null;
  try {
    dump = readFileSync(ROLLBACK_DUMP, "utf8");
  } catch {
    dump = null;
  }

  if (dump === null) {
    const msg =
      `stage-18: the pre-apply dump ${ROLLBACK_DUMP} is missing. It is BOTH the ` +
      `trigger rollback and this gate's exact-equality reference, and it is not ` +
      `reconstructable from memory. Capture it first (read-only):\n` +
      `  psql -c "SELECT pg_get_functiondef(` +
      `'memory.session_transcripts_state_guard()'::regprocedure)" ` +
      `> scripts/migrations/stage-18/rollback/state-guard-stage15.sql\n` +
      `then commit it. See rollback/README.md.`;
    // FAIL CLOSED in commit mode: an ABSENT reference cannot be an exact match,
    // and treating "nothing to compare" as "no drift" is how a drift gate
    // becomes decorative.
    if (!dryRun) throw new Error(msg);
    console.log(`[stage-18][dry-run] DRIFT GATE CANNOT RUN: ${msg}`);
  } else if (alreadyApplied) {
    console.log("[stage-18] drift gate: live definition already carries the stage-18 " +
                "RAISEs, so it is expected to differ from the stage-15 dump (second apply)");
  } else {
    const liveHash = sha256(norm(liveDef));
    const dumpHash = sha256(norm(dump));
    console.log(`[stage-18] drift gate: live sha256=${liveHash}`);
    console.log(`[stage-18] drift gate: dump sha256=${dumpHash}`);
    if (liveHash !== dumpHash) {
      const msg =
        `stage-18: the live state guard does NOT match the committed pre-apply dump ` +
        `(${ROLLBACK_DUMP}). Someone replaced the function outside this migration ` +
        `line, and re-declaring the stage-15 body would silently discard their ` +
        `change. Reconcile the dump with the live definition before applying.`;
      if (!dryRun) throw new Error(msg);
      console.log(`[stage-18][dry-run] WOULD FAIL: ${msg}`);
    } else {
      console.log("[stage-18] drift gate: EXACT MATCH — the live guard is the stage-15 body");
    }
  }

  // The marker report, SECONDARY and human-readable. Never a gate.
  const missing = STAGE15_MARKERS.filter((m) => !liveDef.includes(m));
  console.log(`[stage-18] stage-15 markers present in the live guard: ` +
              `${STAGE15_MARKERS.length - missing.length}/${STAGE15_MARKERS.length}`);
  if (missing.length > 0) {
    console.log(`[stage-18] markers NOT found (report only — the SHA-256 gate above is ` +
                `the control): ${missing.join(" | ")}`);
  }

  // G4 (dry-run, informational): how many rows currently hold a pointer that
  // the archive edge would be able to move. Reported, never asserted.
  const held = await pool.query(
    `SELECT count(*) FILTER (WHERE lifecycle_state = 'verified'
                             AND scr_id IS NOT NULL)::int AS verified_with_scr,
            count(*) FILTER (WHERE lifecycle_state IN ('archived','purged')
                             AND scr_id IS NULL)::int AS terminal_without_scr
       FROM memory.session_transcripts`);
  console.log(`[stage-18] rows with a movable pointer (verified + scr_id): ` +
              `${held.rows[0].verified_with_scr}; terminal rows already NULL ` +
              `(the D24 cohort, untouched): ${held.rows[0].terminal_without_scr}`);

  // A SECOND APPLY DOES NOT RE-DECLARE. The live guard already carries the
  // stage-18 RAISEs, so `CREATE OR REPLACE` here would run with the drift gate
  // bypassed (the gate only applies to a first apply) — a bypass-then-clobber
  // that could silently discard an out-of-line change. Skipping also makes a
  // repeated run (e.g. the gated test suites' beforeAll) idempotent.
  if (alreadyApplied) {
    console.log("[stage-18] guard already carries the scr_id RAISEs; skipping re-declare " +
                "(drift gate applies only to first apply)");
    return;
  }

  if (dryRun) {
    console.log("[stage-18][dry-run] state guard re-declaration:\n" + STATE_GUARD_SQL);
    return;
  }

  // CREATE OR REPLACE FUNCTION only — the stage-15 CREATE TRIGGER binding is
  // never dropped, so there is no window in which the table has no guard.
  //
  // Explicit client for the reason §2.0 gives: pool.query() may take a
  // different pooled connection per call and SET LOCAL dies with its
  // transaction, so a bare SET LOCAL would have been cosmetic.
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL lock_timeout = '3s'");
    await client.query("SET LOCAL statement_timeout = '60s'");
    await client.query(STATE_GUARD_SQL);
    await client.query("COMMIT");
  } catch (e) {
    // The rollback gets its own try/catch so a dead connection cannot mask the
    // ORIGINAL DDL error with its own failure.
    try {
      await client.query("ROLLBACK");
    } catch (rb) {
      console.log(`[stage-18] ROLLBACK itself failed (reporting the DDL error ` +
                  `instead): ${(rb as Error).message}`);
    }
    throw new Error(`stage-18 scr-id-guard DDL failed: ${(e as Error).message}`);
  } finally {
    client.release();
  }
  console.log("[stage-18] state guard re-declared with the archive and purge scr_id RAISEs");
}
