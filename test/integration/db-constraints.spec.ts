// audit-1 FIX 4 (MEDIUM): the actions.amount ledger-integrity CHECK
// (chk_amount_non_negative) rejects negative amounts at the DB layer — the
// last line of defense for RTP/ledger correctness if any non-route writer
// ever attempts a negative amount.
import { sql } from 'drizzle-orm'
import { beforeEach, describe, expect, test } from 'vitest'
import { makeDb } from '../../src/db/client.js'
import { accounts, actions } from '../../src/db/schema.js'
import { resetDbForTest, testDatabaseUrl } from '../fixtures/db-reset.js'

const TEST_DB_URL = testDatabaseUrl()
const GAME = 'acceptance:test'
const GAME_ID = '1761032910245540510'
const dbCtx = () => makeDb({ connectionString: TEST_DB_URL })

describe('db_constraints_amount_non_negative', () => {
  let U: string
  beforeEach(async () => {
    U = `audit1chk-${Date.now()}-${Math.floor(Math.random() * 1e6)}`
    await resetDbForTest({
      databaseUrl: TEST_DB_URL,
      accountsToSeed: [{ userId: U, currency: 'USD', balance: 1000n }],
    })
  })

  test('negative_amount_insert_rejected_by_check_constraint', async () => {
    const ctx = dbCtx()
    try {
      let code: string | undefined
      let constraint: string | undefined
      try {
        await ctx.db.insert(actions).values({
          actionId: '11111111-2222-4333-8444-555555555555',
          userId: U,
          currency: 'USD',
          actionType: 'bet',
          amount: -1n,
          game: GAME,
          gameId: GAME_ID,
          finished: null,
          originalActionId: null,
          status: 'applied',
          errorCode: null,
          txId: null,
        })
      } catch (e) {
        // drizzle-orm 0.44 wraps the pg error; the driver error (with the
        // SQLSTATE code) is on `.cause`. Fall back to top-level for safety.
        const err = e as { code?: string; constraint?: string; cause?: unknown }
        const pg = (err.cause as { code?: string; constraint?: string } | undefined) ?? err
        code = pg.code
        constraint = pg.constraint
      }
      // 23514 = Postgres check_violation, from chk_amount_non_negative.
      expect(code).toBe('23514')
      expect(constraint).toBe('chk_amount_non_negative')
    } finally {
      await ctx.pool.end()
    }
  })
})

describe('db_constraints_account_balance_non_negative', () => {
  let U: string
  beforeEach(() => {
    U = `dbalchk-${Date.now()}-${Math.floor(Math.random() * 1e6)}`
  })

  test('negative_balance_insert_rejected_by_check_constraint', async () => {
    await resetDbForTest({ databaseUrl: TEST_DB_URL, accountsToSeed: [] })
    const ctx = dbCtx()
    try {
      let code: string | undefined
      let constraint: string | undefined
      try {
        await ctx.db.insert(accounts).values({ userId: U, currency: 'USD', balance: -1n })
      } catch (e) {
        const err = e as { code?: string; constraint?: string; cause?: unknown }
        const pg = (err.cause as { code?: string; constraint?: string } | undefined) ?? err
        code = pg.code
        constraint = pg.constraint
      }
      expect(code).toBe('23514')
      expect(constraint).toBe('chk_account_balance_non_negative')
    } finally {
      await ctx.pool.end()
    }
  })

  test('update_existing_balance_to_negative_rejected_by_check_constraint', async () => {
    await resetDbForTest({
      databaseUrl: TEST_DB_URL,
      accountsToSeed: [{ userId: U, currency: 'USD', balance: 1000n }],
    })
    const ctx = dbCtx()
    try {
      let code: string | undefined
      let constraint: string | undefined
      try {
        await ctx.db.execute(
          sql`UPDATE accounts SET balance = -1 WHERE user_id = ${U} AND currency = 'USD'`,
        )
      } catch (e) {
        const err = e as { code?: string; constraint?: string; cause?: unknown }
        const pg = (err.cause as { code?: string; constraint?: string } | undefined) ?? err
        code = pg.code
        constraint = pg.constraint
      }
      expect(code).toBe('23514')
      expect(constraint).toBe('chk_account_balance_non_negative')
    } finally {
      await ctx.pool.end()
    }
  })
})
