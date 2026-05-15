import { sql } from 'drizzle-orm'
import { config } from '../src/config.js'
import { makeDb } from '../src/db/client.js'
import { accounts } from '../src/db/schema.js'

// Acceptance account (spec §3 / scenarios) — ALWAYS present so the acceptance
// test scenarios still pass after a seed. Upserted first, never truncated away
// without --fresh.
const ACCEPTANCE_USER_ID = '8|USDT|USD'
const ACCEPTANCE_CURRENCY = 'USD'
const ACCEPTANCE_BALANCE = 74322001n

// Bulk seed defaults (phase c brainstorm OPEN-B): 10k users, fixed 1,000,000
// balance, single USD currency. Fixed balance ⇒ fully deterministic with no
// RNG; deterministic ids `seed-user-{i}` (1-indexed). Env-overridable.
const DEFAULT_USERS = 10_000
const DEFAULT_BALANCE = 1_000_000n
const CURRENCY = 'USD'
const CHUNK_SIZE = 1_000

function parseUsers(raw: string | undefined): number {
  if (raw === undefined) return DEFAULT_USERS
  const n = Number(raw)
  if (!Number.isInteger(n) || n < 0) {
    throw new Error(`SEED_USERS must be a non-negative integer, got: ${raw}`)
  }
  return n
}

function parseBalance(raw: string | undefined): bigint {
  if (raw === undefined) return DEFAULT_BALANCE
  try {
    const b = BigInt(raw)
    if (b < 0n) throw new Error('negative')
    return b
  } catch {
    throw new Error(`SEED_BALANCE must be a non-negative integer, got: ${raw}`)
  }
}

const fresh = process.argv.includes('--fresh')
const userCount = parseUsers(process.env.SEED_USERS)
const balance = parseBalance(process.env.SEED_BALANCE)

const { db, pool } = makeDb({ connectionString: config.DATABASE_URL })

const startedAt = Date.now()
let inserted = 0
let skipped = 0

try {
  await db.transaction(async (tx) => {
    if (fresh) {
      // actions has an FK to accounts — truncating both in one statement
      // sidesteps ordering. No --fresh ⇒ existing data is preserved.
      await tx.execute(sql`TRUNCATE TABLE actions, accounts`)
      console.log('--fresh: truncated actions, accounts')
    }

    // Acceptance account first.
    const acc = await tx
      .insert(accounts)
      .values({
        userId: ACCEPTANCE_USER_ID,
        currency: ACCEPTANCE_CURRENCY,
        balance: ACCEPTANCE_BALANCE,
      })
      .onConflictDoNothing()
      .returning({ userId: accounts.userId })
    if (acc.length > 0) inserted++
    else skipped++

    // Bulk users in chunked multi-row INSERTs (one transaction). Idempotent
    // via ON CONFLICT DO NOTHING; .returning() yields only the rows actually
    // inserted, so conflicts are counted as skipped.
    for (let start = 1; start <= userCount; start += CHUNK_SIZE) {
      const end = Math.min(start + CHUNK_SIZE - 1, userCount)
      const rows = []
      for (let i = start; i <= end; i++) {
        rows.push({ userId: `seed-user-${i}`, currency: CURRENCY, balance })
      }
      const res = await tx
        .insert(accounts)
        .values(rows)
        .onConflictDoNothing()
        .returning({ userId: accounts.userId })
      inserted += res.length
      skipped += rows.length - res.length
    }
  })

  const ms = Date.now() - startedAt
  console.log('--- seed summary ---')
  console.log(`fresh:      ${fresh}`)
  console.log(`requested:  ${userCount} bulk users + 1 acceptance account`)
  console.log(`inserted:   ${inserted}`)
  console.log(`skipped:    ${skipped} (already existed; re-run is idempotent)`)
  console.log(`balance:    bulk=${balance} acceptance=${ACCEPTANCE_BALANCE} currency=${CURRENCY}`)
  console.log(`acceptance: ${ACCEPTANCE_USER_ID}/${ACCEPTANCE_CURRENCY}`)
  console.log(`duration:   ${ms}ms`)
} finally {
  await pool.end()
}
