// Vitest setup file (vitest.config.ts setupFiles): points BULLETPROOF_MEMORY_REPLICAS at a
// private copy of tests/fixtures/replicas.json before any test file imports
// src/polarity-targets.ts, which reads the replica table once at load.
//
// The loader refuses a group/other-writable file, and a git checkout's mode depends on the
// umask, so the fixture is copied to a fresh 0600 file in a temporary directory that is
// removed when the worker exits. Tests of the loader itself call loadTargetTable() with
// their own env object and never depend on this variable.

import { copyFileSync, chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const REPLICAS_FIXTURE = join(dirname(fileURLToPath(import.meta.url)), "..", "fixtures", "replicas.json");

// Once per worker process: setup files run again for every test file in the same worker.
const KEY = Symbol.for("bulletproof-memory.tests.replicas-env");
const g = globalThis as unknown as Record<symbol, string | undefined>;
if (g[KEY] === undefined) {
  const dir = mkdtempSync(join(tmpdir(), "bpm-replicas-"));
  const file = join(dir, "replicas.json");
  copyFileSync(REPLICAS_FIXTURE, file);
  chmodSync(file, 0o600);
  g[KEY] = file;
  process.once("exit", () => { rmSync(dir, { recursive: true, force: true }); });
}
process.env.BULLETPROOF_MEMORY_REPLICAS = g[KEY];
