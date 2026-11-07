#!/usr/bin/env node
/**
 * Stage-20 runner: the `telemetry` schema (session telemetry, Phase A). The
 * stage-19 runner shape: one shared makePool(), sequential awaits, pool.end()
 * in a finally, and a `--dry-run` flag whose every step is read-only.
 *
 * ONE STEP, and the partial-apply report stays anyway: a runner that reports
 * success on a failed step is the failure mode worth carrying the scaffolding to
 * avoid (C-S18-6), and the next stage to copy this file may have more steps.
 *
 * The first line printed is the effective target host:port (never the user,
 * password or a connection string, C-S8-B), so a run redirected at a rehearsal
 * database is visibly redirected and a run at the live port is visibly live.
 *
 * !! DO NOT RUN IN COMMIT MODE UNSUPERVISED. This applies DDL to the live
 * !! database. The DDL is additive (a new schema; nothing outside it is read or
 * !! altered) and runs in one transaction with lock_timeout 3s.
 * !!
 * !!   npm run migrate:stage-20:dry     read-only; prints the guards and the SQL
 * !!   npm run migrate:stage-20         the supervised apply (spec §3.19 step 2)
 * !!   npm run parity:stage-20          read-only; must exit 0 afterwards
 */
import { makePool } from "../stage-8/lib/pg.js";
import { pgConn } from "../stage-8/lib/env.js";
import { migrateTelemetrySchema } from "./migrate-telemetry-schema.js";

interface Step {
  name: string;
  run: (pool: import("pg").Pool, dryRun: boolean) => Promise<void>;
}

const STEPS: Step[] = [
  { name: "telemetry-schema", run: migrateTelemetrySchema },
];

async function main(): Promise<void> {
  const dryRun = process.argv.includes("--dry-run");
  const target = pgConn();
  console.log(`[stage-20] target ${target.host}:${target.port} (${dryRun ? "dry run, read-only" : "COMMIT"})`);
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
    // completion line prints only if EVERY step returned.
    if (failure === null) {
      console.log(dryRun ? "[stage-20] dry run complete" : "[stage-20] migration complete");
      return;
    }

    const notRun = STEPS.map((s) => s.name).filter((n) => !completed.includes(n) &&
                                                          n !== failure!.step);
    console.error(`\n[stage-20] FAILED at step '${failure.step}': ${failure.error.message}`);
    console.error(`[stage-20] completed: ${completed.length ? completed.join(", ") : "(none)"}`);
    console.error(`[stage-20] failed:    ${failure.step}`);
    console.error(`[stage-20] not run:   ${notRun.length ? notRun.join(", ") : "(none)"}`);
    console.error("[stage-20] Run `npm run parity:stage-20` NOW, before deciding anything, " +
                  "to establish what is actually in the database. The step runs in one " +
                  "transaction, so the expected answer is 'schema absent', but read it out " +
                  "of the catalog rather than assuming it.");
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}

main().catch((e) => { console.error((e as Error).message); process.exit(1); });
