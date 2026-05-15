// Vitest global setup. Runs ONCE for the entire test run, in the main process.
// This is now the ONLY env validation point for tests — there is no per-file
// setup file, and individual tests pass DATABASE_URL_TEST through resetDbForTest
// and buildApp explicitly.
import { existsSync } from 'node:fs'
import { config as dotenvConfig } from 'dotenv'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { makeDb } from '../src/db/client.js'

export default async function globalSetup(): Promise<void> {
  if (existsSync('.env')) {
    dotenvConfig({ path: '.env' })
  }

  const url = process.env.DATABASE_URL_TEST
  if (!url) {
    throw new Error('DATABASE_URL_TEST is not set. Add it to .env (see .env.example).')
  }

  const looksLocal = url.includes('localhost') || url.includes('127.0.0.1')
  const looksTestDb = /[_-]test(?:\?|$|\/)/.test(url)
  if (!looksLocal || !looksTestDb) {
    throw new Error(
      `DATABASE_URL_TEST does not look like a test target. Expected localhost + database name containing "_test" or "-test". Got: ${url.replace(/:[^@/]*@/, ':***@')}`,
    )
  }

  const ctx = makeDb({ connectionString: url })
  try {
    await migrate(ctx.db, { migrationsFolder: './drizzle/migrations' })
  } finally {
    await ctx.pool.end()
  }
}
