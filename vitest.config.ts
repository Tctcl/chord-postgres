import { defineConfig } from 'vitest/config'

/**
 * Tests live next to the code they cover in `src/`, except the Postgres-backed suites, which are in `test/` because
 * they share one real database and must not be picked up by a package-wide unit run.
 *
 * Globals are off: import `describe`, `it` and `expect` from `vitest`.
 */
export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts', 'test/**/*.test.ts'],
    restoreMocks: true,
    clearMocks: true,
    // A suite that connects to Postgres and commits is slower than a unit test; two writers contending for the store's
    // advisory lock is slower still.
    testTimeout: 30_000,
    hookTimeout: 30_000,
    // One file at a time: the suites share a database, and a pool per worker would hide connection-loss behaviour.
    fileParallelism: false,
    passWithNoTests: false,
  },
})
