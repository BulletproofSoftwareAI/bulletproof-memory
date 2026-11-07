#!/usr/bin/env node
/**
 * Stage-19 runner — T1's remediation round counter. Follows the stage-15 →
 * stage-18 line: one shared makePool(), sequential awaits, pool.end() in a
 * finally, and a `--dry-run` flag whose every step is read-only.
 *
 * ONE STEP, and the partial-apply machinery is still here on purpose. Stage-18
 * had two independent pieces and needed C-S18-6's "which pieces landed" report;
 * this stage has one, so the report can only ever say "the one step failed".
 * The scaffolding stays because the NEXT stage to copy this file will not
 * necessarily have one step, and a runner that reports success on a failed step
 * is the failure mode worth carrying dead code to avoid.
 *
 * !! DO NOT RUN IN COMMIT MODE UNSUPERVISED. This applies DDL to the live
 * !! database that the SessionEnd capture hook writes to. The DDL is additive
 * !! and takes an ACCESS EXCLUSIVE lock only for a catalog update (PG 11+ does
 * !! not rewrite the table for an added NOT NULL DEFAULT), but a lock is a lock:
 * !! `lock_timeout` is 3s and a concurrent capture will simply make the run
 * !! fail rather than queue behind it.
 * !!
 * !!   npm run migrate:stage-19:dry     read-only; prints the SQL and guards
 * !!   npm run migrate:stage-19         the supervised apply
 * !!   npm run parity:stage-19          read-only; must exit 0 afterwards
 */
import { makePool } from "../stage-8/lib/pg.js";
import { migrateRemediationRounds } from "./migrate-remediation-rounds.js";

interface Step {
  name: string;
  run: (pool: import("pg").Pool, dryRun: boolean) => Promise<void>;
}

const STEPS: Step[] = [
  { name: "remediation-rounds", run: migrateRemediationRounds },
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

    // A PARTIAL APPLY MUST NEVER BE ABLE TO READ AS A SUCCESS (C-S18-6). The
    // completion line prints only if EVERY step returned; on any failure the
    // operator is told which pieces landed and the parity check is named as the
    // next command, so they learn the real state of the database before deciding
    // anything.
    if (failure === null) {
      console.log(dryRun ? "[stage-19] dry run complete" : "[stage-19] migration complete");
      return;
    }

    const notRun = STEPS.map((s) => s.name).filter((n) => !completed.includes(n) &&
                                                          n !== failure!.step);
    console.error(`\n[stage-19] FAILED at step '${failure.step}': ${failure.error.message}`);
    console.error(`[stage-19] completed: ${completed.length ? completed.join(", ") : "(none)"}`);
    console.error(`[stage-19] failed:    ${failure.step}`);
    console.error(`[stage-19] not run:   ${notRun.length ? notRun.join(", ") : "(none)"}`);
    console.error("[stage-19] Run `npm run parity:stage-19` NOW — before deciding anything — " +
                  "to establish what is actually in the database. The step's two statements " +
                  "share one transaction, so the expected answer is 'neither', but read it " +
                  "out of the catalog rather than assuming it.");
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
