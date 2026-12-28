import { defineConfig } from 'vitest/config'

/** The suites that start containers of their own and wait for Postgres' timeouts: `pnpm test:docker`. */
export default defineConfig({
  test: { environment: 'node', include: ['test/docker/**/*.test.ts'], passWithNoTests: false },
})
