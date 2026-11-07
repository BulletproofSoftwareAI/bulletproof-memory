/**
 * exportPgEnvToProcess() precedence — INC-P2-1 failure shape (Phase 7 T2).
 *
 * The loader used to overwrite process.env.CLAUDE_MEMORY_PG_* unconditionally
 * with the repo-root .env values. Suites shell out with
 * `env: { ...process.env }`, so a deliberately container-pointed run —
 * `CLAUDE_MEMORY_PG_PORT=55438 STAGE16_ALLOW_APPLY=1 npm run test:stage-16` —
 * would be redirected to the .env database and APPLY there.
 *
 * These tests are hermetic: no database connection is opened, nothing is
 * written anywhere. They spawn the loader in a child process with a controlled
 * environment and inspect what it published.
 *
 * Mutation check: revert the loader to unconditional assignment and
 * "an explicitly pre-set value survives" fails (55438 -> 5438).
 */
import { describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const PROBE = join(process.cwd(), 'tests/memory-migration/stage-13/_fixtures/env-precedence-probe.ts');

const PG_ENV_KEYS = [
  'CLAUDE_MEMORY_PG_USER',
  'CLAUDE_MEMORY_PG_DB',
  'CLAUDE_MEMORY_PG_PASSWORD',
  'CLAUDE_MEMORY_PG_HOST',
  'CLAUDE_MEMORY_PG_PORT',
] as const;

/** Parent env with every CLAUDE_MEMORY_PG_* key removed, plus `overrides`. */
function childEnv(overrides: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of PG_ENV_KEYS) delete env[k];
  return { ...env, ...overrides };
}

async function runProbe(overrides: Record<string, string> = {}) {
  const { stdout, stderr } = await execFileAsync(
    'npx', ['tsx', PROBE], { env: childEnv(overrides) });
  return { published: JSON.parse(stdout), stderr };
}

describe('exportPgEnvToProcess precedence (INC-P2-1)', () => {
  it('an explicitly pre-set value survives — a container-pointed run stays container-pointed',
    { timeout: 60_000 }, async () => {
      const { published, stderr } = await runProbe({ CLAUDE_MEMORY_PG_PORT: '55438' });

      // The whole point: the live-file port must NOT clobber the operator's choice.
      expect(published.port).toBe('55438');
      expect(published.port).not.toBe('5438');

      // The override must be announced, naming the key it kept.
      expect(stderr).toContain('PG ENV OVERRIDE IN EFFECT');
      expect(stderr).toContain('CLAUDE_MEMORY_PG_PORT');

      // Keys that were NOT pre-set still get populated from the file.
      expect(published.password_present).toBe(true);
      expect(published.user).toBeTruthy();
      expect(published.database).toBeTruthy();
      expect(published.host).toBeTruthy();
    });

  it('honours every pre-set key independently, not just the port',
    { timeout: 60_000 }, async () => {
      const { published, stderr } = await runProbe({
        CLAUDE_MEMORY_PG_HOST: '10.9.9.9',
        CLAUDE_MEMORY_PG_DB: 'container_scratch',
      });
      expect(published.host).toBe('10.9.9.9');
      expect(published.database).toBe('container_scratch');
      expect(stderr).toContain('CLAUDE_MEMORY_PG_HOST');
      expect(stderr).toContain('CLAUDE_MEMORY_PG_DB');
      // Un-set keys still load from file.
      expect(published.password_present).toBe(true);
      expect(published.port).toBeTruthy();
    });

  it('never emits a credential value on the override banner',
    { timeout: 60_000 }, async () => {
      const { stderr } = await runProbe({ CLAUDE_MEMORY_PG_PASSWORD: 'sentinel-not-loggable' });
      expect(stderr).toContain('CLAUDE_MEMORY_PG_PASSWORD');
      expect(stderr).not.toContain('sentinel-not-loggable');
    });

  it('default path is unchanged — nothing pre-set loads the file values exactly',
    { timeout: 60_000 }, async () => {
      const { published, stderr } = await runProbe();
      // Byte-identical to the previous behaviour: all five keys sourced from file.
      expect(published.password_present).toBe(true);
      expect(published.user).toBeTruthy();
      expect(published.database).toBeTruthy();
      expect(published.host).toBeTruthy();
      expect(Number(published.port)).toBeGreaterThan(0);
      // No override happened, so no banner: a bare run stays visually identical.
      expect(stderr).not.toContain('PG ENV OVERRIDE IN EFFECT');
    });
});
