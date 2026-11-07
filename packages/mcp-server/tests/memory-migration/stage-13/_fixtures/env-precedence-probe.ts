/**
 * Subprocess probe for exportPgEnvToProcess() precedence (Phase 7 T2).
 *
 * Runs the loader in a pristine child process so the assertion is about real
 * process.env behaviour under `env: { ...process.env }` shell-out, not about
 * in-process mutation that a sibling test could have already perturbed.
 *
 * Prints ONLY non-secret values. The password is reported as a boolean so the
 * probe can prove it was populated without ever emitting it.
 *
 * Not collected by vitest: the include glob is `tests/**\/*.test.ts`.
 */
import { exportPgEnvToProcess } from '../_helpers.js';

exportPgEnvToProcess();

process.stdout.write(JSON.stringify({
  user: process.env.CLAUDE_MEMORY_PG_USER ?? null,
  database: process.env.CLAUDE_MEMORY_PG_DB ?? null,
  host: process.env.CLAUDE_MEMORY_PG_HOST ?? null,
  port: process.env.CLAUDE_MEMORY_PG_PORT ?? null,
  password_present: Boolean(process.env.CLAUDE_MEMORY_PG_PASSWORD),
}));
