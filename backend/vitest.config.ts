import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globalSetup: ['tests/globalSetup.ts'],
    setupFiles: ['tests/setupEnv.ts', 'tests/contractSetup.ts'],
    fileParallelism: false,
    testTimeout: 20000,
    hookTimeout: 60000,
    coverage: {
      provider: 'v8',
      include: ['src/**'],
      // Process startup only (D-44).
      exclude: ['src/server.ts', 'src/types.d.ts'],
      reporter: ['text', 'json-summary', 'html'],
      // Phase 3 gate (D-44, D-51). Thresholds only go up; lowering one needs a decision entry.
      thresholds: {
        lines: 80,
        statements: 80,
        functions: 80,
        branches: 75,
        // Critical money/stock modules and security code.
        'src/modules/{orders,payments,refunds,returns,inventory}/**': { lines: 95, functions: 95, branches: 90 },
        'src/{lib/idempotency,lib/auth,middleware/auth}.ts': { lines: 95, functions: 95, branches: 90 },
        'src/modules/reviews/**': { lines: 90, branches: 80 },
      },
    },
  },
});
