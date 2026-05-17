import { sql } from 'drizzle-orm'
import { type DbContext, makeDb } from '../../src/db/client.js'
import { accounts } from '../../src/db/schema.js'

export interface SeedAccount {
  userId: string
  currency: string
  balance: bigint
}

export interface ResetOptions {
  databaseUrl: string
  accountsToSeed: SeedAccount[]
}

export function testDatabaseUrl(): string {
  const url = process.env.DATABASE_URL_TEST
  if (!url) {
    throw new Error(
      'DATABASE_URL_TEST is not set. Tests require a dedicated test Postgres instance — see .env.example.',
    )
  }
  return url
}

export async function resetDbForTest(opts: ResetOptions): Promise<void> {
  // Defense-in-depth: refuse if the URL doesn't look like a test target.
  // No reliance on env vars; the URL is passed explicitly.
  const looksLocal =
    opts.databaseUrl.includes('localhost') || opts.databaseUrl.includes('127.0.0.1')
  const looksTestDb = /[_-]test(?:\?|$|\/)/.test(opts.databaseUrl)
  if (!looksLocal || !looksTestDb) {
    throw new Error(
      `resetDbForTest refused: databaseUrl does not look like a test target. Expected localhost + database name containing "_test" or "-test". Got: ${opts.databaseUrl.replace(/:[^@/]*@/, ':***@')}`,
    )
  }

  const ctx: DbContext = makeDb({ connectionString: opts.databaseUrl })
  try {
    // TRUNCATE both — accounts must also be wiped or leftover test users
    // (probe-*, nobody-*) accumulate across runs. The composite FK between
    // actions and accounts allows a single multi-table TRUNCATE statement.
    // The two D46 rollup tables have no FK to actions/accounts so they are
    // truncated in a separate statement (a single TRUNCATE listing FK-unrelated
    // tables is still valid, but keeping them apart documents the independence
    // and survives a future FK addition without a silent ordering hazard).
    await ctx.db.execute(sql`TRUNCATE TABLE actions, accounts`)
    await ctx.db.execute(sql`TRUNCATE TABLE rtp_user_bucket, rtp_casino_bucket`)
    // Reset the singleton refresh-state to the pristine pre-backfill clock so
    // EVERY existing test stays on the raw read path (backfilled=false ⇒ the
    // overlay master switch falls back to the original raw query — identical
    // behavior, 385 tests unaffected) and D46 tasks get a clean rollup slate.
    // Defensively upsert id=1 first in case a test DB predates the migration
    // seed row (mirrors the worker's readState INSERT … ON CONFLICT).
    await ctx.db.execute(
      sql`INSERT INTO rtp_refresh_state (id) VALUES (1) ON CONFLICT (id) DO NOTHING`,
    )
    await ctx.db.execute(
      sql`UPDATE rtp_refresh_state SET cutoff = '1970-01-01T00:00:00Z', last_refresh_at = NULL, backfilled = false WHERE id = 1`,
    )
    if (opts.accountsToSeed.length > 0) {
      await ctx.db.insert(accounts).values(opts.accountsToSeed)
    }
  } finally {
    await ctx.pool.end()
  }
}
