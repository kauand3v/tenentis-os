import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'unit',
          include: ['tests/unit/**/*.test.ts'],
          environment: 'node',
        },
      },
      {
        // Security gate: real PostgreSQL, real roles, real RLS. Never mocked.
        test: {
          name: 'tenant-security',
          // Through a shared transaction-mode pooler, tests that deliberately
          // poison a server connection would otherwise hit test files running
          // in parallel (they fail closed with 400, which is correct, but makes
          // assertions nondeterministic). Run files one at a time in that mode.
          fileParallelism: !process.env.TENENTIS_TEST_POOLER_URL,
          include: ['tests/integration/**/*.test.ts'],
          environment: 'node',
          globalSetup: ['tests/support/global-setup.ts'],
          testTimeout: 30_000,
          hookTimeout: 60_000,
        },
      },
    ],
  },
});
