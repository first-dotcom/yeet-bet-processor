import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    // Integration tests share Postgres rows; file-level parallelism would race
    // resetDbForTest across files. See bugs.md BUG-5.
    fileParallelism: false,
    // Once-per-run: validate DATABASE_URL_TEST + apply migrations to the test DB.
    // The test DB URL is read explicitly inside global-setup; there is NO
    // process-wide env redirect (see patterns.md → "Test database isolation").
    globalSetup: ['./test/global-setup.ts'],
    // phase d 3/3: coverage (spec §7 code-quality criterion). Thresholds are
    // pinned at the measured baseline (this turn) so they ratchet against
    // regressions — they are NOT aspirational and must never be lowered
    // silently to make a failing run pass (raise them by adding tests).
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json-summary', 'html'],
      reportsDirectory: './coverage',
      include: ['src/**/*.ts'],
      exclude: [
        // Declarative Drizzle table/column DSL — no branches to exercise.
        'src/db/schema.ts',
      ],
      // Measured baseline this turn (global): stmts 93.4 / branch 86.3 /
      // funcs 95.5 / lines 93.4. Pinned ~3 pt below so a real regression
      // fails CI without micro-fluctuation flakiness. Ratchet UP by adding
      // tests; never DOWN to make a run pass (DO-NOT, phase d 3/3).
      thresholds: {
        lines: 90,
        functions: 92,
        branches: 83,
        statements: 90,
      },
    },
  },
})
