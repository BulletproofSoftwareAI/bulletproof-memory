/**
 * Stage #11 — REQ-S5-005 parity check.
 *
 * Phase 7 T2 — expectation updated to stage-11 contract (Phase 7 T2).
 * This suite is a POINT-IN-TIME migration gate: it asserts Qdrant and Postgres
 * counts agree to within a tolerance of 2, which is only meaningful immediately
 * after a migration run. Live data has legitimately diverged since (the COLD
 * tier keeps accepting writes), so on a bare run the precondition "a fresh
 * migration run" is absent and the suite skips saying so.
 *
 * The tolerance must NOT be raised to make this pass: tolerance 2 is the whole
 * assertion. Widening it to absorb months of legitimate drift would convert a
 * real parity gate into a test that can never fail, which is strictly worse
 * than an honest skip. Re-run against a fresh migration instead:
 *
 *   npm run migrate:stage-11 && PARITY_ASSERT_FRESH_MIGRATION=1 npm run test:stage-11
 *
 * PARITY_ASSERT_FRESH_MIGRATION only re-enables read-only assertions. It never
 * triggers a migration, and this suite never writes to Qdrant or Postgres.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { exportPgEnvToProcess, pgEnv, tcpProbe, qdrantCollectionExists } from './_helpers.js';

const FRESH_MIGRATION_ASSERTED = process.env.PARITY_ASSERT_FRESH_MIGRATION === '1';

/** Non-null when the suite cannot honestly run; the text names the precondition. */
let skipReason: string | null = null;

beforeAll(async () => {
  exportPgEnvToProcess();
  const c = pgEnv();
  const stackOnline = await tcpProbe(c.host, c.port, 1500);
  if (!stackOnline) {
    skipReason =
      `service unreachable: Postgres ${c.host}:${c.port} — NOTHING WAS VERIFIED. ` +
      'Run `source scripts/lifecycle-env.sh` and retry.';
    return;
  }
  if (!(await qdrantCollectionExists('memories_cold'))) {
    skipReason =
      'Qdrant source collection absent: memories_cold — parity is unverifiable without it. ' +
      'Collections are operator/live territory; this suite never creates them.';
    return;
  }
  if (!FRESH_MIGRATION_ASSERTED) {
    skipReason =
      'point-in-time migration parity gate — live data legitimately diverged post-migration; ' +
      're-run only against a fresh migration run ' +
      '(`npm run migrate:stage-11 && PARITY_ASSERT_FRESH_MIGRATION=1 npm run test:stage-11`). ' +
      'Tolerance is deliberately NOT raised to absorb this drift.';
  }
});

function runParityCheck(): Promise<{ code: number; stderr: string }> {
  return new Promise((resolve) => {
    const script = join(process.cwd(), 'scripts/migrations/stage-11/parity-check.ts');
    const child = spawn('npx', ['tsx', script], { env: { ...process.env } });
    let stderr = '';
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('close', (code) => resolve({ code: code ?? 1, stderr }));
  });
}

describe('Stage #11 — parity check (REQ-S5-005)', () => {
  it('parity-check exits 0 with overall: true', { timeout: 60_000 }, async (ctx) => {
    if (skipReason) ctx.skip(skipReason);
    const { code, stderr } = await runParityCheck();
    expect(stderr).toContain('"overall"');
    const firstBrace = stderr.indexOf('{');
    const lastBrace = stderr.lastIndexOf('}');
    expect(firstBrace).toBeGreaterThanOrEqual(0);
    const summary = JSON.parse(stderr.slice(firstBrace, lastBrace + 1));
    expect(summary.overall).toBe(true);
    expect(summary.results.length).toBe(1);
    expect(summary.results[0].collection).toBe('memories_cold');
    expect(code).toBe(0);
  });

  it('reports delta and within_tolerance', { timeout: 60_000 }, async (ctx) => {
    if (skipReason) ctx.skip(skipReason);
    const { stderr } = await runParityCheck();
    const firstBrace = stderr.indexOf('{');
    const lastBrace = stderr.lastIndexOf('}');
    const summary = JSON.parse(stderr.slice(firstBrace, lastBrace + 1));
    expect(summary.results[0].within_tolerance).toBe(true);
    expect(summary.results[0].delta).toBeLessThanOrEqual(2);
    expect(summary.results[0].missing.length).toBe(0);
  });
});
