import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    exclude: ['node_modules', 'dist'],
    globals: false,
    environment: 'node',
    // The tests load the server afresh for each call. Before Node 24 every AsyncLocalStorage ever
    // used stays in a list that each promise walks, so those files get slower call by call and run
    // out of memory. A server that runs loads once and has one. Node 24 has this on by itself.
    execArgv: Number(process.versions.node.split('.')[0]) < 24 ? ['--experimental-async-context-frame'] : [],
    // Points BULLETPROOF_MEMORY_REPLICAS at the replica1/replica2 fixture table.
    setupFiles: ['tests/setup/replicas-env.ts'],
    // Most tests use tools that an assistant's session is refused by default (forget, bulk edits, writes into
    // global). The default itself is tested in tests/access-control.test.ts, which clears this.
    env: { BPM_ACCESS_DEFAULT: 'admin' },
    // On a busy machine: TEST_TIMEOUT_MS=60000 npm test
    testTimeout: Number(process.env.TEST_TIMEOUT_MS) || 10_000,
    // Stage-final / Sub-task A: integration tests against the live memgraph
    // container via docker-exec shell-out can run 15-20s for the graphStore
    // sequence. Loosen the worker-RPC heartbeat so per-test timeout overrides
    // (via `it(..., {timeout}, ...)`) aren't shadowed by RPC-update timeouts.
    teardownTimeout: 30_000,
  },
});
