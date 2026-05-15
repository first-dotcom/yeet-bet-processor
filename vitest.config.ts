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
  },
})
