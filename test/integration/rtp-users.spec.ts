import { randomUUID } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { afterEach, describe, expect, test } from 'vitest'
import { buildApp } from '../../src/server.js'
import { type SeedAccount, resetDbForTest, testDatabaseUrl } from '../fixtures/db-reset.js'
import { signRequestBody } from '../fixtures/hmac.js'
import { type SeedActionRow, seedActions } from '../fixtures/seedActions.js'

const TEST_DB_URL = testDatabaseUrl()
const TEST_SECRET = 'integration-test-secret'

// Half-open window [FROM, TO). IN is comfortably inside; AT_* are the exact
// boundary instants; BEFORE is outside.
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
  return app.inject({ method: 'POST', url: '/reports/rtp/users', headers, payload: rawBody })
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

interface RtpItem {
  user_id: string
  currency: string
  rounds: number
  total_bet: number
  total_win: number
  rtp: number | null
  rolled_back_bet_total: number
  rolled_back_win_total: number
}
const parse = (body: string) => JSON.parse(body) as { items: RtpItem[]; next_cursor: string | null }

// ─────────────────────────── auth + validation ──────────────────────────────

describe('rtp_users_auth_and_validation', () => {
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

  test('malformed_iso_no_offset_returns_400_schema', async () => {
    await boot([], [])
    const res = await call({ from: '2026-03-01T00:00:00', to: TO })
    expect(res.statusCode).toBe(400)
  })

  test('malformed_iso_space_separator_returns_400_schema', async () => {
    await boot([], [])
    const res = await call({ from: '2026-03-01 00:00:00Z', to: TO })
    expect(res.statusCode).toBe(400)
  })

  test('limit_over_100_returns_400_schema', async () => {
    await boot([], [])
    const res = await call({ from: FROM, to: TO, limit: 101 })
    expect(res.statusCode).toBe(400)
  })

  test('user_ids_over_100_returns_400_schema', async () => {
    await boot([], [])
    const res = await call({
      from: FROM,
      to: TO,
      user_ids: Array.from({ length: 101 }, (_, i) => `u${i}`),
    })
    expect(res.statusCode).toBe(400)
  })

  test('from_after_to_returns_400_code_206', async () => {
    await boot([], [])
    const res = await call({ from: TO, to: FROM })
    expect(res.statusCode).toBe(400)
    expect(res.json()).toEqual({ code: 206, message: 'Invalid time range' })
  })

  test('from_equals_to_returns_400_code_206', async () => {
    await boot([], [])
    const res = await call({ from: FROM, to: FROM })
    expect(res.statusCode).toBe(400)
    expect(res.json()).toEqual({ code: 206, message: 'Invalid time range' })
  })

  test('range_over_90_days_returns_400_code_206', async () => {
    await boot([], [])
    const res = await call({ from: '2026-01-01T00:00:00Z', to: '2026-06-01T00:00:00Z' })
    expect(res.statusCode).toBe(400)
    expect(res.json()).toEqual({ code: 206, message: 'Invalid time range' })
  })

  test('impossible_date_returns_400_code_206', async () => {
    await boot([], [])
    const res = await call({ from: '2026-02-30T00:00:00Z', to: TO })
    expect(res.statusCode).toBe(400)
    expect(res.json()).toEqual({ code: 206, message: 'Invalid time range' })
  })

  test('garbage_cursor_returns_400_not_500', async () => {
    await boot([], [])
    // base64url("abc") → JSON.parse("abc") throws → InvalidCursorError → 400.
    const res = await call({ from: FROM, to: TO, cursor: 'YWJj' })
    expect(res.statusCode).toBe(400)
    expect(res.statusCode).not.toBe(500)
  })
})

// ─────────────────────────────── happy path ─────────────────────────────────

describe('rtp_users_happy_path', () => {
  test('basic_per_user_rtp', async () => {
    await boot([acct('u1')], [bet('u1', 'g1', 1000n, IN), win('u1', 'g1', 950n, IN)])
    const res = await call({ from: FROM, to: TO })
    expect(res.statusCode).toBe(200)
    const { items, next_cursor } = parse(res.body)
    expect(next_cursor).toBeNull()
    expect(items).toEqual([
      {
        user_id: 'u1',
        currency: 'USD',
        rounds: 1,
        total_bet: 1000,
        total_win: 950,
        rtp: 0.95,
        rolled_back_bet_total: 0,
        rolled_back_win_total: 0,
      },
    ])
  })

  test('multiple_users_ordered_by_user_then_currency', async () => {
    await boot(
      [acct('a-user'), acct('b-user')],
      [bet('a-user', 'ga', 100n, IN), bet('b-user', 'gb', 200n, IN)],
    )
    const { items } = parse((await call({ from: FROM, to: TO })).body)
    expect(items.map((i) => i.user_id)).toEqual(['a-user', 'b-user'])
  })

  test('same_user_two_currencies_two_rows_currency_ordered', async () => {
    await boot(
      [acct('u1', 'USD'), acct('u1', 'EUR')],
      [bet('u1', 'gu', 100n, IN, 'applied', 'USD'), bet('u1', 'ge', 100n, IN, 'applied', 'EUR')],
    )
    const { items } = parse((await call({ from: FROM, to: TO })).body)
    expect(items.map((i) => `${i.user_id}:${i.currency}`)).toEqual(['u1:EUR', 'u1:USD'])
  })
})

// ───────────────────────── rolled-back semantics ────────────────────────────

describe('rtp_users_rollback_semantics', () => {
  test('rolled_back_bet_excluded_from_total_and_tracked_separately', async () => {
    await boot(
      [acct('u1')],
      [
        bet('u1', 'g1', 1000n, IN, 'applied'),
        win('u1', 'g1', 900n, IN, 'applied'),
        bet('u1', 'g2', 500n, IN, 'rolled_back'),
      ],
    )
    const { items } = parse((await call({ from: FROM, to: TO })).body)
    expect(items[0]).toEqual({
      user_id: 'u1',
      currency: 'USD',
      rounds: 1, // only g1 has an APPLIED bet
      total_bet: 1000, // rolled-back 500 excluded
      total_win: 900,
      rtp: 0.9,
      rolled_back_bet_total: 500,
      rolled_back_win_total: 0,
    })
  })

  test('rolled_back_win_excluded_and_tracked', async () => {
    await boot(
      [acct('u1')],
      [bet('u1', 'g1', 1000n, IN, 'applied'), win('u1', 'g1', 700n, IN, 'rolled_back')],
    )
    const { items } = parse((await call({ from: FROM, to: TO })).body)
    expect(items[0]).toMatchObject({
      total_bet: 1000,
      total_win: 0,
      rtp: 0,
      rolled_back_win_total: 700,
      rolled_back_bet_total: 0,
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
    // rolled_back_bet_total counts ONLY the rolled-back bet (500), NOT the
    // action_type='rollback' row's amount (would be 1000 if double-counted).
    expect(items[0]).toMatchObject({
      total_bet: 1000,
      rolled_back_bet_total: 500,
      rolled_back_win_total: 0,
    })
  })
})

// ──────────────────────────────── filters ───────────────────────────────────

describe('rtp_users_filters', () => {
  test('currency_filter_returns_only_matching', async () => {
    await boot(
      [acct('u1', 'USD'), acct('u2', 'USD'), acct('u3', 'EUR')],
      [
        bet('u1', 'g1', 100n, IN, 'applied', 'USD'),
        bet('u2', 'g2', 100n, IN, 'applied', 'USD'),
        bet('u3', 'g3', 100n, IN, 'applied', 'EUR'),
      ],
    )
    const { items } = parse((await call({ from: FROM, to: TO, currency: 'USD' })).body)
    expect(items.map((i) => i.user_id)).toEqual(['u1', 'u2'])
  })

  test('currency_filter_is_case_sensitive', async () => {
    await boot([acct('u1', 'USD')], [bet('u1', 'g1', 100n, IN)])
    const { items, next_cursor } = parse((await call({ from: FROM, to: TO, currency: 'usd' })).body)
    expect(items).toEqual([])
    expect(next_cursor).toBeNull()
  })

  test('user_ids_filter_returns_subset', async () => {
    await boot(
      [acct('u1'), acct('u2'), acct('u3')],
      [bet('u1', 'g1', 100n, IN), bet('u2', 'g2', 100n, IN), bet('u3', 'g3', 100n, IN)],
    )
    const { items } = parse((await call({ from: FROM, to: TO, user_ids: ['u1', 'u2'] })).body)
    expect(items.map((i) => i.user_id)).toEqual(['u1', 'u2'])
  })

  test('user_ids_with_inactive_user_omitted', async () => {
    await boot(
      [acct('uActive'), acct('uIdle')],
      [bet('uActive', 'g1', 100n, IN)], // uIdle account exists but no actions
    )
    const { items } = parse(
      (await call({ from: FROM, to: TO, user_ids: ['uActive', 'uIdle'] })).body,
    )
    expect(items.map((i) => i.user_id)).toEqual(['uActive'])
  })
})

// ────────────────────────────── time window ─────────────────────────────────

describe('rtp_users_time_window', () => {
  test('boundary_from_inclusive_to_exclusive', async () => {
    await boot(
      [acct('u1')],
      [bet('u1', 'gFrom', 100n, AT_FROM, 'applied'), bet('u1', 'gTo', 200n, AT_TO, 'applied')],
    )
    const { items } = parse((await call({ from: FROM, to: TO })).body)
    // gFrom (== from) included; gTo (== to) excluded by half-open `< to`.
    expect(items[0]).toMatchObject({ total_bet: 100, rounds: 1 })
  })

  test('empty_window_returns_empty_items', async () => {
    await boot([acct('u1')], [bet('u1', 'g1', 100n, BEFORE, 'applied')])
    const { items, next_cursor } = parse((await call({ from: FROM, to: TO })).body)
    expect(items).toEqual([])
    expect(next_cursor).toBeNull()
  })

  test('action_outside_window_excluded', async () => {
    await boot(
      [acct('u1')],
      [bet('u1', 'gOut', 999n, BEFORE, 'applied'), bet('u1', 'gIn', 100n, IN, 'applied')],
    )
    const { items } = parse((await call({ from: FROM, to: TO })).body)
    expect(items[0]).toMatchObject({ total_bet: 100, rounds: 1 })
  })
})

// ────────────────────────────── pagination ──────────────────────────────────

describe('rtp_users_pagination', () => {
  test('full_then_partial_page_union_no_duplicates', async () => {
    const ids = Array.from({ length: 60 }, (_, i) => `pg-user-${String(i).padStart(2, '0')}`)
    await boot(
      ids.map((id) => acct(id)),
      ids.map((id) => bet(id, `g-${id}`, 100n, IN)),
    )
    const p1 = parse((await call({ from: FROM, to: TO, limit: 50 })).body)
    expect(p1.items).toHaveLength(50)
    expect(p1.next_cursor).not.toBeNull()
    const p2 = parse((await call({ from: FROM, to: TO, limit: 50, cursor: p1.next_cursor })).body)
    expect(p2.items).toHaveLength(10)
    expect(p2.next_cursor).toBeNull()
    const all = [...p1.items, ...p2.items].map((i) => i.user_id)
    expect(new Set(all).size).toBe(60)
    expect(all).toEqual([...ids])
  })

  test('cursor_plus_user_ids_combined', async () => {
    await boot(
      [acct('u1'), acct('u2'), acct('u3'), acct('u4')],
      [
        bet('u1', 'g1', 100n, IN),
        bet('u2', 'g2', 100n, IN),
        bet('u3', 'g3', 100n, IN),
        bet('u4', 'g4', 100n, IN),
      ],
    )
    const p1 = parse(
      (await call({ from: FROM, to: TO, user_ids: ['u1', 'u2', 'u3'], limit: 2 })).body,
    )
    expect(p1.items.map((i) => i.user_id)).toEqual(['u1', 'u2'])
    const p2 = parse(
      (
        await call({
          from: FROM,
          to: TO,
          user_ids: ['u1', 'u2', 'u3'],
          limit: 2,
          cursor: p1.next_cursor,
        })
      ).body,
    )
    expect(p2.items.map((i) => i.user_id)).toEqual(['u3'])
    expect(p2.next_cursor).toBeNull()
  })

  test('limit_one_walks_all_rows_in_order', async () => {
    const ids = ['w0', 'w1', 'w2', 'w3', 'w4']
    await boot(
      ids.map((id) => acct(id)),
      ids.map((id) => bet(id, `g-${id}`, 100n, IN)),
    )
    const seen: string[] = []
    let cursor: string | null = null
    for (let i = 0; i < 10; i++) {
      const body: Record<string, unknown> = { from: FROM, to: TO, limit: 1 }
      if (cursor !== null) body.cursor = cursor
      const page = parse((await call(body)).body)
      if (page.items.length === 0) break
      seen.push(page.items[0].user_id)
      cursor = page.next_cursor
      if (cursor === null) break
    }
    expect(seen).toEqual(ids)
  })
})

// ─────────────────────────────── rtp math ───────────────────────────────────

describe('rtp_users_rtp_math', () => {
  test('bets_only_rtp_is_zero', async () => {
    await boot([acct('u1')], [bet('u1', 'g1', 1000n, IN)])
    const { items } = parse((await call({ from: FROM, to: TO })).body)
    expect(items[0]).toMatchObject({ total_bet: 1000, total_win: 0, rtp: 0 })
  })

  test('bets_and_wins_exact_four_dp', async () => {
    await boot([acct('u1')], [bet('u1', 'g1', 800n, IN), win('u1', 'g1', 600n, IN)])
    const { items } = parse((await call({ from: FROM, to: TO })).body)
    expect(items[0]).toMatchObject({ total_bet: 800, total_win: 600, rtp: 0.75 })
  })

  test('win_without_bet_rtp_null_rounds_zero', async () => {
    await boot([acct('u1')], [win('u1', 'g1', 500n, IN, 'applied')])
    const { items } = parse((await call({ from: FROM, to: TO })).body)
    expect(items[0]).toMatchObject({
      rounds: 0,
      total_bet: 0,
      total_win: 500,
      rtp: null,
    })
  })

  test('all_bets_rolled_back_with_applied_win_rtp_null', async () => {
    // D6 point 3: rolled-back-only bet + applied win ⇒ denominator 0 ⇒ null
    // (not infinite). The bet is still surfaced via rolled_back_bet_total.
    await boot(
      [acct('u1')],
      [bet('u1', 'g1', 400n, IN, 'rolled_back'), win('u1', 'g1', 200n, IN, 'applied')],
    )
    const { items } = parse((await call({ from: FROM, to: TO })).body)
    expect(items[0]).toMatchObject({
      rounds: 0,
      total_bet: 0,
      total_win: 200,
      rtp: null,
      rolled_back_bet_total: 400,
    })
  })
})

// ───────────────────────── large (in-range) values ──────────────────────────

describe('rtp_users_large_values', () => {
  test('near_max_safe_sum_renders_without_precision_loss', async () => {
    const big = 9_000_000_000_000_000n // < Number.MAX_SAFE_INTEGER (9.007e15)
    await boot([acct('u1')], [bet('u1', 'g1', big, IN), win('u1', 'g1', big, IN)])
    const res = await call({ from: FROM, to: TO })
    expect(res.statusCode).toBe(200)
    const { items } = parse(res.body)
    expect(items[0]).toMatchObject({
      total_bet: 9_000_000_000_000_000,
      total_win: 9_000_000_000_000_000,
      rtp: 1,
      rounds: 1,
    })
  })

  test('sum_exactly_max_safe_integer_renders', async () => {
    // Boundary: a single-row sum == Number.MAX_SAFE_INTEGER is in-range
    // (the bigint serializer rejects only values OUTSIDE the safe range).
    const max = 9_007_199_254_740_991n
    await boot([acct('u1')], [bet('u1', 'g1', max, IN), win('u1', 'g1', max, IN)])
    const res = await call({ from: FROM, to: TO })
    expect(res.statusCode).toBe(200)
    const { items } = parse(res.body)
    expect(items[0]).toMatchObject({
      total_bet: 9_007_199_254_740_991,
      total_win: 9_007_199_254_740_991,
      rtp: 1,
    })
  })
})

// ───────────── cross-page consistency (P7 — D44 §11 documented) ──────────────
//
// The report is consistent within a page, NOT transactional across pages: a
// row inserted between page reads that sorts AFTER the cursor position DOES
// appear on a later page. This locks the documented (not-a-bug) behavior.

describe('rtp_users_cross_page_concurrency', () => {
  test('row_inserted_after_cursor_appears_on_next_page', async () => {
    // cpd's account is seeded up front (FK), but its action lands only
    // between page 1 and page 2 — a concurrent write after the cursor.
    await boot(
      [acct('cpa'), acct('cpb'), acct('cpc'), acct('cpd')],
      [bet('cpa', 'ga', 100n, IN), bet('cpb', 'gb', 100n, IN), bet('cpc', 'gc', 100n, IN)],
    )
    const p1 = parse((await call({ from: FROM, to: TO, limit: 2 })).body)
    expect(p1.items.map((i) => i.user_id)).toEqual(['cpa', 'cpb'])
    expect(p1.next_cursor).not.toBeNull()

    await seedActions(TEST_DB_URL, [bet('cpd', 'gd', 100n, IN)])

    const p2 = parse((await call({ from: FROM, to: TO, limit: 2, cursor: p1.next_cursor })).body)
    // cpd (inserted mid-pagination, sorts after the cursor) surfaces here —
    // documented per-page-not-snapshot semantics, not a bug.
    expect(p2.items.map((i) => i.user_id)).toEqual(['cpc', 'cpd'])
  })
})

// ───────────── status-exclusion edges (L4 — locks the WHERE filter) ──────────
//
// Outer WHERE + the actions_rtp_idx partial predicate both filter
// `status IN ('applied','rolled_back') AND action_type IN ('bet','win')`.
// These lock that only applied/rolled-back bet/win rows reach the aggregate.

describe('rtp_users_status_exclusion', () => {
  test('user_with_only_rolled_back_bet_appears_rounds_zero_tracked_separately', async () => {
    await boot([acct('u1')], [bet('u1', 'g1', 400n, IN, 'rolled_back')])
    const { items } = parse((await call({ from: FROM, to: TO })).body)
    // rolled_back row IS in the window set → the group exists, but it is
    // excluded from total_bet and surfaced only in rolled_back_bet_total.
    expect(items).toEqual([
      {
        user_id: 'u1',
        currency: 'USD',
        rounds: 0,
        total_bet: 0,
        total_win: 0,
        rtp: null,
        rolled_back_bet_total: 400,
        rolled_back_win_total: 0,
      },
    ])
  })

  test('user_with_only_rejected_actions_omitted', async () => {
    await boot([acct('u1')], [bet('u1', 'g1', 100n, IN, 'rejected')])
    const { items, next_cursor } = parse((await call({ from: FROM, to: TO })).body)
    expect(items).toEqual([]) // status 'rejected' ∉ WHERE → no group
    expect(next_cursor).toBeNull()
  })

  test('user_with_only_pre_rollback_pending_omitted', async () => {
    await boot(
      [acct('u1')],
      [
        {
          userId: 'u1',
          currency: 'USD',
          actionType: 'rollback',
          amount: null,
          gameId: 'g1',
          originalActionId: randomUUID(),
          status: 'pre_rollback_pending',
          createdAt: IN,
        },
      ],
    )
    const { items } = parse((await call({ from: FROM, to: TO })).body)
    expect(items).toEqual([]) // pre_rollback_pending ∉ WHERE; action_type ∉ WHERE
  })

  test('user_with_only_noop_matched_pre_rollback_omitted', async () => {
    await boot([acct('u1')], [bet('u1', 'g1', 100n, IN, 'noop_matched_pre_rollback')])
    const { items } = parse((await call({ from: FROM, to: TO })).body)
    expect(items).toEqual([]) // status ∉ WHERE even though action_type='bet'
  })
})

// ───────────────── schema lower bounds (L5 — symmetric coverage) ─────────────

describe('rtp_users_schema_bounds', () => {
  test('limit_zero_returns_400', async () => {
    await boot([], [])
    const res = await call({ from: FROM, to: TO, limit: 0 })
    expect(res.statusCode).toBe(400) // schema minimum:1
  })

  test('user_ids_empty_array_returns_400', async () => {
    await boot([], [])
    const res = await call({ from: FROM, to: TO, user_ids: [] })
    expect(res.statusCode).toBe(400) // schema minItems:1
  })
})
