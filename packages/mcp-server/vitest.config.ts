import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    exclude: ['node_modules', 'dist'],
    globals: false,
    environment: 'node',
    // Points BULLETPROOF_MEMORY_REPLICAS at the replica1/replica2 fixture table.
    setupFiles: ['tests/setup/replicas-env.ts'],
    // On a busy machine: TEST_TIMEOUT_MS=60000 npm test
    testTimeout: Number(process.env.TEST_TIMEOUT_MS) || 10_000,
    // Stage-final / Sub-task A: integration tests against the live memgraph
    // container via docker-exec shell-out can run 15-20s for the graphStore
    // sequence. Loosen the worker-RPC heartbeat so per-test timeout overrides
    // (via `it(..., {timeout}, ...)`) aren't shadowed by RPC-update timeouts.
    teardownTimeout: 30_000,
  },
});
