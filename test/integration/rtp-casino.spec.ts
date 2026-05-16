import { randomUUID } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { afterEach, describe, expect, test } from 'vitest'
import { buildApp } from '../../src/server.js'
import { type SeedAccount, resetDbForTest, testDatabaseUrl } from '../fixtures/db-reset.js'
import { signRequestBody } from '../fixtures/hmac.js'
import { type SeedActionRow, seedActions } from '../fixtures/seedActions.js'

const TEST_DB_URL = testDatabaseUrl()
const TEST_SECRET = 'integration-test-secret'

const FROM = '2026-03-01T00:00:00Z'
const TO = '2026-03-08T00:00:00Z'
const IN = new Date('2026-03-03T00:00:00Z')
const AT_FROM = new Date('2026-03-01T00:00:00Z')
const AT_TO = new Date('2026-03-08T00:00:00Z')
const BEFORE = new Date('2026-02-28T00:00:00Z')

let app: FastifyInstance

async function boot(accounts: SeedAccount[], rows: SeedActionRow[]): Promise<void> {
  await resetDbForTest({ databaseUrl: TEST_DB_URL, accountsToSeed: accounts })
  if (rows.length > 0) await seedActions(TEST_DB_URL, rows)
  app = await buildApp({ secret: TEST_SECRET, db: { databaseUrl: TEST_DB_URL }, logger: false })
}

afterEach(async () => {
  if (app) await app.close()
})

function inject(rawBody: string, authHeader: string | null) {
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (authHeader !== null) headers.authorization = authHeader
  return app.inject({ method: 'POST', url: '/reports/rtp/casino', headers, payload: rawBody })
}
const call = (body: object) => {
  const raw = JSON.stringify(body)
  return inject(raw, signRequestBody(raw, TEST_SECRET))
}

const acct = (userId: string, currency = 'USD', balance = 1_000_000n): SeedAccount => ({
  userId,
  currency,
  balance,
})
const bet = (
  userId: string,
  gameId: string,
  amount: bigint,
  createdAt: Date,
  status: SeedActionRow['status'] = 'applied',
  currency = 'USD',
): SeedActionRow => ({ userId, currency, actionType: 'bet', amount, gameId, status, createdAt })
const win = (
  userId: string,
  gameId: string,
  amount: bigint,
  createdAt: Date,
  status: SeedActionRow['status'] = 'applied',
  currency = 'USD',
): SeedActionRow => ({ userId, currency, actionType: 'win', amount, gameId, status, createdAt })

// Casino row = per-user shape MINUS user_id (D44 §6).
interface CasinoItem {
  currency: string
  rounds: number
  total_bet: number
  total_win: number
  rtp: number | null
  rolled_back_bet_total: number
  rolled_back_win_total: number
}
const parse = (body: string) => JSON.parse(body) as { items: CasinoItem[]; next_cursor: null }

// ───────────────────────────── auth ─────────────────────────────────────────

describe('rtp_casino_auth', () => {
  test('missing_authorization_returns_403', async () => {
    await boot([], [])
    const res = await inject(JSON.stringify({ from: FROM, to: TO }), null)
    expect(res.statusCode).toBe(403)
  })

  test('valid_hmac_malformed_json_returns_400', async () => {
    await boot([], [])
    const raw = '{"from":'
    const res = await inject(raw, signRequestBody(raw, TEST_SECRET))
    expect(res.statusCode).toBe(400)
  })
})

// ─────────────────────────────── happy path ─────────────────────────────────

describe('rtp_casino_happy_path', () => {
  test('single_currency_aggregate', async () => {
    await boot(
      [acct('u1'), acct('u2')],
      [
        bet('u1', 'g1', 1000n, IN),
        win('u1', 'g1', 950n, IN),
        bet('u2', 'g2', 1000n, IN),
        win('u2', 'g2', 850n, IN),
      ],
    )
    const res = await call({ from: FROM, to: TO })
    expect(res.statusCode).toBe(200)
    const { items, next_cursor } = parse(res.body)
    expect(next_cursor).toBeNull()
    expect(items).toEqual([
      {
        currency: 'USD',
        rounds: 2, // distinct (u1,g1),(u2,g2)
        total_bet: 2000,
        total_win: 1800,
        rtp: 0.9,
        rolled_back_bet_total: 0,
        rolled_back_win_total: 0,
      },
    ])
  })

  test('multi_currency_two_rows_isolated_and_currency_ordered', async () => {
    await boot(
      [acct('u1', 'USD'), acct('u2', 'EUR')],
      [
        bet('u1', 'g1', 1000n, IN, 'applied', 'USD'),
        win('u1', 'g1', 900n, IN, 'applied', 'USD'),
        bet('u2', 'g2', 500n, IN, 'applied', 'EUR'),
        win('u2', 'g2', 250n, IN, 'applied', 'EUR'),
      ],
    )
    const { items } = parse((await call({ from: FROM, to: TO })).body)
    expect(items).toEqual([
      {
        currency: 'EUR',
        rounds: 1,
        total_bet: 500,
        total_win: 250,
        rtp: 0.5,
        rolled_back_bet_total: 0,
        rolled_back_win_total: 0,
      },
      {
        currency: 'USD',
        rounds: 1,
        total_bet: 1000,
        total_win: 900,
        rtp: 0.9,
        rolled_back_bet_total: 0,
        rolled_back_win_total: 0,
      },
    ])
  })

  test('rounds_is_count_distinct_user_game', async () => {
    // 3 users × 2 game_ids each, all applied bets → 6 distinct (user,game).
    const ids = ['u1', 'u2', 'u3']
    await boot(
      ids.map((u) => acct(u)),
      ids.flatMap((u) => [bet(u, 'gA', 100n, IN), bet(u, 'gB', 100n, IN)]),
    )
    const { items } = parse((await call({ from: FROM, to: TO })).body)
    expect(items[0]).toMatchObject({ currency: 'USD', rounds: 6, total_bet: 600 })
  })

  test('reused_game_id_across_users_counts_per_user', async () => {
    // Same game_id string for two users → 2 distinct (user,game) rounds,
    // NOT 1 (proves the tuple, not a global DISTINCT game_id — D44 §8).
    await boot(
      [acct('u1'), acct('u2')],
      [bet('u1', 'SHARED', 100n, IN), bet('u2', 'SHARED', 100n, IN)],
    )
    const { items } = parse((await call({ from: FROM, to: TO })).body)
    expect(items[0]).toMatchObject({ rounds: 2, total_bet: 200 })
  })
})

// ───────────────────────── rolled-back semantics ────────────────────────────

describe('rtp_casino_rollback_semantics', () => {
  test('rolled_back_excluded_from_totals_and_tracked', async () => {
    await boot(
      [acct('u1')],
      [
        bet('u1', 'g1', 1000n, IN, 'applied'),
        win('u1', 'g1', 900n, IN, 'applied'),
        bet('u1', 'g2', 500n, IN, 'rolled_back'),
        win('u1', 'g3', 300n, IN, 'rolled_back'),
      ],
    )
    const { items } = parse((await call({ from: FROM, to: TO })).body)
    expect(items[0]).toEqual({
      currency: 'USD',
      rounds: 1, // only g1 has an applied bet
      total_bet: 1000,
      total_win: 900,
      rtp: 0.9,
      rolled_back_bet_total: 500,
      rolled_back_win_total: 300,
    })
  })

  test('rollback_action_row_itself_never_summed', async () => {
    const rolledBetId = randomUUID()
    await boot(
      [acct('u1')],
      [
        bet('u1', 'g1', 1000n, IN, 'applied'),
        { ...bet('u1', 'g2', 500n, IN, 'rolled_back'), actionId: rolledBetId },
        {
          userId: 'u1',
          currency: 'USD',
          actionType: 'rollback',
          amount: 500n,
          gameId: 'g2',
          originalActionId: rolledBetId,
          status: 'applied',
          createdAt: IN,
        },
      ],
    )
    const { items } = parse((await call({ from: FROM, to: TO })).body)
    expect(items[0]).toMatchObject({
      total_bet: 1000,
      rolled_back_bet_total: 500, // NOT 1000 — the rollback row excluded
      rolled_back_win_total: 0,
    })
  })
})

// ──────────────────────────── currency filter ───────────────────────────────

describe('rtp_casino_currency_filter', () => {
  test('filter_returns_only_matching_currency', async () => {
    await boot(
      [acct('u1', 'USD'), acct('u2', 'EUR'), acct('u3', 'GBP')],
      [
        bet('u1', 'g1', 100n, IN, 'applied', 'USD'),
        bet('u2', 'g2', 100n, IN, 'applied', 'EUR'),
        bet('u3', 'g3', 100n, IN, 'applied', 'GBP'),
      ],
    )
    const { items } = parse((await call({ from: FROM, to: TO, currency: 'USD' })).body)
    expect(items.map((i) => i.currency)).toEqual(['USD'])
  })

  test('currency_filter_is_case_sensitive', async () => {
    await boot([acct('u1', 'USD')], [bet('u1', 'g1', 100n, IN)])
    const { items, next_cursor } = parse((await call({ from: FROM, to: TO, currency: 'usd' })).body)
    expect(items).toEqual([])
    expect(next_cursor).toBeNull()
  })
})

// ────────────────────────────── time window ─────────────────────────────────

describe('rtp_casino_time_window', () => {
  test('half_open_boundary_from_inclusive_to_exclusive', async () => {
    await boot(
      [acct('u1')],
      [bet('u1', 'gFrom', 100n, AT_FROM, 'applied'), bet('u1', 'gTo', 200n, AT_TO, 'applied')],
    )
    const { items } = parse((await call({ from: FROM, to: TO })).body)
    expect(items[0]).toMatchObject({ total_bet: 100, rounds: 1 })
  })

  test('empty_window_returns_empty_items_next_cursor_null', async () => {
    await boot([acct('u1')], [bet('u1', 'g1', 100n, BEFORE, 'applied')])
    const { items, next_cursor } = parse((await call({ from: FROM, to: TO })).body)
    expect(items).toEqual([])
    expect(next_cursor).toBeNull()
  })
})

// ─────────────────────────────── rtp math ───────────────────────────────────

describe('rtp_casino_rtp_math', () => {
  test('bets_only_rtp_is_zero', async () => {
    await boot([acct('u1')], [bet('u1', 'g1', 1000n, IN)])
    const { items } = parse((await call({ from: FROM, to: TO })).body)
    expect(items[0]).toMatchObject({ total_bet: 1000, total_win: 0, rtp: 0 })
  })

  test('no_bets_rtp_null', async () => {
    await boot([acct('u1')], [win('u1', 'g1', 500n, IN, 'applied')])
    const { items } = parse((await call({ from: FROM, to: TO })).body)
    expect(items[0]).toMatchObject({ rounds: 0, total_bet: 0, total_win: 500, rtp: null })
  })

  test('bets_and_wins_exact_four_dp', async () => {
    await boot([acct('u1')], [bet('u1', 'g1', 800n, IN), win('u1', 'g1', 600n, IN)])
    const { items } = parse((await call({ from: FROM, to: TO })).body)
    expect(items[0]).toMatchObject({ total_bet: 800, total_win: 600, rtp: 0.75 })
  })

  test('per_currency_nullif_isolation', async () => {
    // USD has bets+wins → real rtp; EUR has only a win (no bet) → rtp null.
    // Proves NULLIF(SUM bet,0) is applied PER currency group, not globally.
    await boot(
      [acct('u1', 'USD'), acct('u2', 'EUR')],
      [
        bet('u1', 'g1', 1000n, IN, 'applied', 'USD'),
        win('u1', 'g1', 900n, IN, 'applied', 'USD'),
        win('u2', 'g2', 400n, IN, 'applied', 'EUR'),
      ],
    )
    const { items } = parse((await call({ from: FROM, to: TO })).body)
    const eur = items.find((i) => i.currency === 'EUR')
    const usd = items.find((i) => i.currency === 'USD')
    expect(eur).toMatchObject({ total_bet: 0, total_win: 400, rtp: null, rounds: 0 })
    expect(usd).toMatchObject({ total_bet: 1000, total_win: 900, rtp: 0.9, rounds: 1 })
  })
})

// ──────────────────────────────── errors ────────────────────────────────────

describe('rtp_casino_errors', () => {
  test('from_after_to_returns_400_code_206', async () => {
    await boot([], [])
    const res = await call({ from: TO, to: FROM })
    expect(res.statusCode).toBe(400)
    expect(res.json()).toEqual({ code: 206, message: 'Invalid time range' })
  })

  test('range_over_90_days_returns_400_code_206', async () => {
    await boot([], [])
    const res = await call({ from: '2026-01-01T00:00:00Z', to: '2026-06-01T00:00:00Z' })
    expect(res.statusCode).toBe(400)
    expect(res.json()).toEqual({ code: 206, message: 'Invalid time range' })
  })

  test('impossible_date_feb30_returns_400_code_206', async () => {
    // Verifies the sub-commit-2 strict calendar guard applies on this route.
    await boot([], [])
    const res = await call({ from: '2026-02-30T00:00:00Z', to: TO })
    expect(res.statusCode).toBe(400)
    expect(res.json()).toEqual({ code: 206, message: 'Invalid time range' })
  })

  test('malformed_iso_returns_400_schema', async () => {
    await boot([], [])
    const res = await call({ from: '2026-03-01T00:00:00', to: TO })
    expect(res.statusCode).toBe(400)
  })
})

// ────────────────────────────── envelope shape ──────────────────────────────

describe('rtp_casino_envelope_shape', () => {
  test('next_cursor_always_null_even_with_data', async () => {
    await boot([acct('u1')], [bet('u1', 'g1', 100n, IN)])
    const { next_cursor } = parse((await call({ from: FROM, to: TO })).body)
    expect(next_cursor).toBeNull()
  })

  test('body_rejects_user_ids_field_400', async () => {
    await boot([], [])
    const res = await call({ from: FROM, to: TO, user_ids: ['u1'] })
    expect(res.statusCode).toBe(400)
  })

  test('body_rejects_cursor_field_400', async () => {
    await boot([], [])
    const res = await call({ from: FROM, to: TO, cursor: 'x' })
    expect(res.statusCode).toBe(400)
  })
})
