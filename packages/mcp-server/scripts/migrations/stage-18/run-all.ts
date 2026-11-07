#!/usr/bin/env node
/**
 * Stage-18 runner — G-34 (promotion integrity), the G-20 index rider, and G-33
 * (the scr_id guard). Follows the stage-15 → stage-17 line: one shared
 * makePool(), sequential awaits, pool.end() in a finally, and a `--dry-run`
 * flag whose every step is read-only.
 *
 * ORDER: promotion-integrity (`session_concepts`) first, then scr-id-guard
 * (the `session_transcripts` trigger) — matching stage-15's
 * concepts-before-lifecycle ordering. The two are INDEPENDENT (§5): neither
 * DDL piece depends on the other having landed, which is what makes the
 * partial-failure report below actionable rather than alarming.
 *
 * !! DO NOT RUN IN COMMIT MODE UNSUPERVISED. This applies DDL to the live
 * !! database on the capture path. The plan's §4 sequence requires a held
 * !! extraction lockf, a quiescence check against pg_stat_activity, and a
 * !! committed pre-apply dump of the state guard BEFORE this runs.
 * !!
 * !!   npm run migrate:stage-18:dry     read-only; prints the SQL and guards
 * !!   npm run migrate:stage-18         the supervised apply
 * !!   npm run parity:stage-18          read-only; must exit 0 afterwards
 */
import { makePool } from "../stage-8/lib/pg.js";
import { migratePromotionIntegrity } from "./migrate-promotion-integrity.js";
import { migrateScrIdGuard } from "./migrate-scr-id-guard.js";

interface Step {
  name: string;
  run: (pool: import("pg").Pool, dryRun: boolean) => Promise<void>;
}

const STEPS: Step[] = [
  { name: "promotion-integrity", run: migratePromotionIntegrity },
  { name: "scr-id-guard", run: migrateScrIdGuard },
];

async function main(): Promise<void> {
  const dryRun = process.argv.includes("--dry-run");
  const pool = makePool();
  const completed: string[] = [];
  let failure: { step: string; error: Error } | null = null;

  try {
    for (const step of STEPS) {
      try {
        await step.run(pool, dryRun);
        completed.push(step.name);
      } catch (e) {
        failure = { step: step.name, error: e as Error };
        break;
      }
    }

    // C-S18-6. A PARTIAL APPLY MUST NEVER BE ABLE TO READ AS A SUCCESS. The
    // completion line is printed only if EVERY step returned; on any failure the
    // operator is told which pieces landed, and the parity check is named as the
    // next command so they learn the real state of the database before deciding
    // anything. §5's rollbacks are per-piece and independent, which is only
    // useful if you know which piece you have.
    if (failure === null) {
      console.log(dryRun ? "[stage-18] dry run complete" : "[stage-18] migration complete");
      return;
    }

    const notRun = STEPS.map((s) => s.name).filter((n) => !completed.includes(n) &&
                                                          n !== failure!.step);
    console.error(`\n[stage-18] FAILED at step '${failure.step}': ${failure.error.message}`);
    console.error(`[stage-18] completed: ${completed.length ? completed.join(", ") : "(none)"}`);
    console.error(`[stage-18] failed:    ${failure.step}`);
    console.error(`[stage-18] not run:   ${notRun.length ? notRun.join(", ") : "(none)"}`);
    console.error("[stage-18] THIS IS A PARTIAL APPLY. Run `npm run parity:stage-18` NOW — " +
                  "before deciding anything — to establish which pieces are actually in the " +
                  "database. Rollbacks are per-piece and independent (stage-18 plan §5).");
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
