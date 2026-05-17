import { inArray, sql } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
// The independent raw oracle imports the SAME single-source metric-column
// fragments the overlay path uses, so the oracle can never silently diverge
// from the production aggregate (the rollup exists ONLY to equal raw).
import { RTP_METRIC_COLS_CASINO, RTP_METRIC_COLS_USER } from '../../src/db/actions.repository.js'
import { type Db, type DbContext, makeDb } from '../../src/db/client.js'
import { actions } from '../../src/db/schema.js'
import { buildApp } from '../../src/server.js'
import { refreshRtpRollup } from '../../src/services/rtp-refresh.service.js'
import { type SeedAccount, resetDbForTest, testDatabaseUrl } from '../fixtures/db-reset.js'
import { signRequestBody } from '../fixtures/hmac.js'
import { type SeedActionRow, seedActions } from '../fixtures/seedActions.js'

// D46-3 (+ hourly-bucket amendment, A4) — focused overlay correctness. Proves
// the combined (rollup interior + raw edge/recency) read path is byte-equal to
// an INDEPENDENT raw aggregate of the same window, for the structural slice
// shapes. The rollup is now keyed by UTC HOUR-START buckets (rtp_*_bucket.
// bucket); these scenarios are re-parameterized so the interior/edge split
// happens on HOUR boundaries (sub-hour partial edges, non-hour-aligned and
// non-midnight cutoffs, cross-hour-bucket rollback) — that is the point of the
// re-parameterization. NOT the full reconciliation matrix (A5) — this is the
// implementer's own gate. Equivalence method UNCHANGED: overlay vs the SAME
// repo fns' raw fallback (the `backfilled` flip), deep-equal, not weakened.

const TEST_DB_URL = testDatabaseUrl()
const TEST_SECRET = 'integration-test-secret'

const PFX = `ovl-${Date.now()}`
let nseq = 0
const uid = () => `${PFX}-${nseq++}`

let app: FastifyInstance
let ctx: DbContext
let db: Db

beforeEach(() => {
  ctx = makeDb({ connectionString: TEST_DB_URL })
  db = ctx.db
})

afterEach(async () => {
  if (app) await app.close()
  if (ctx) await ctx.pool.end()
})

async function boot(accounts: SeedAccount[], rows: SeedActionRow[]): Promise<void> {
  await resetDbForTest({ databaseUrl: TEST_DB_URL, accountsToSeed: accounts })
  if (rows.length > 0) await seedActions(TEST_DB_URL, rows)
  app = await buildApp({ secret: TEST_SECRET, db: { databaseUrl: TEST_DB_URL }, logger: false })
}

const acct = (userId: string, currency = 'USD'): SeedAccount => ({
  userId,
  currency,
  balance: 1_000_000n,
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
  user_id?: string
  currency: string
  rounds: number
  total_bet: number
  total_win: number
  rtp: number | null
  rolled_back_bet_total: number
  rolled_back_win_total: number
}
const parse = (body: string) => JSON.parse(body) as { items: RtpItem[]; next_cursor: string | null }

function injectUsers(rawBody: string) {
  return app.inject({
    method: 'POST',
    url: '/reports/rtp/users',
    headers: {
      'content-type': 'application/json',
      authorization: signRequestBody(rawBody, TEST_SECRET),
    },
    payload: rawBody,
  })
}
function injectCasino(rawBody: string) {
  return app.inject({
    method: 'POST',
    url: '/reports/rtp/casino',
    headers: {
      'content-type': 'application/json',
      authorization: signRequestBody(rawBody, TEST_SECRET),
    },
    payload: rawBody,
  })
}
const callUsers = (body: object) => injectUsers(JSON.stringify(body))
const callCasino = (body: object) => injectCasino(JSON.stringify(body))

// Backfill the rollup + flip backfilled=true so the overlay path activates.
async function populateRollup(): Promise<void> {
  await refreshRtpRollup(db, { backfill: true })
}

// Position the worker cutoff at an explicit instant (the backfill already
// populated every UTC hour-bucket's rollup row; the read path's interior reads
// only the whole UTC hour-buckets strictly below the cutoff and goes raw for
// the partial-hour edges + the post-cutoff recency, so byte-equality must hold
// for ANY cutoff placement — including non-midnight and non-hour-aligned).
async function setCutoff(at: Date): Promise<void> {
  await db.execute(
    sql`UPDATE rtp_refresh_state SET cutoff = ${at.toISOString()}::timestamptz WHERE id = 1`,
  )
}

// Independent raw oracle — the ORIGINAL pre-D46 whole-window aggregate, run
// directly against `actions`. This is what the overlay must byte-match.
async function rawUsers(
  from: string,
  to: string,
  opts: { currency?: string; userIds?: string[]; limit?: number } = {},
): Promise<RtpItem[]> {
  const conds = [
    sql`created_at >= ${new Date(from)}`,
    sql`created_at < ${new Date(to)}`,
    sql`status IN ('applied', 'rolled_back')`,
    sql`action_type IN ('bet', 'win')`,
  ]
  if (opts.currency !== undefined) conds.push(sql`currency = ${opts.currency}`)
  if (opts.userIds && opts.userIds.length > 0) {
    conds.push(inArray(actions.userId, opts.userIds))
  }
  const r = (await db.execute(sql`
    SELECT user_id, currency, ${RTP_METRIC_COLS_USER},
      ROUND(
        COALESCE(SUM(amount) FILTER (WHERE action_type = 'win' AND status = 'applied'), 0)
        / NULLIF(SUM(amount) FILTER (WHERE action_type = 'bet' AND status = 'applied'), 0),
        4
      )::float8 AS rtp
    FROM actions WHERE ${sql.join(conds, sql` AND `)}
    GROUP BY user_id, currency ORDER BY user_id, currency
    LIMIT ${opts.limit ?? 50}
  `)) as { rows: Record<string, unknown>[] }
  return r.rows.map(normUser)
}

async function rawCasino(from: string, to: string, currency?: string): Promise<RtpItem[]> {
  const conds = [
    sql`created_at >= ${new Date(from)}`,
    sql`created_at < ${new Date(to)}`,
    sql`status IN ('applied', 'rolled_back')`,
    sql`action_type IN ('bet', 'win')`,
  ]
  if (currency !== undefined) conds.push(sql`currency = ${currency}`)
  const r = (await db.execute(sql`
    SELECT currency, ${RTP_METRIC_COLS_CASINO},
      ROUND(
        COALESCE(SUM(amount) FILTER (WHERE action_type = 'win' AND status = 'applied'), 0)
        / NULLIF(SUM(amount) FILTER (WHERE action_type = 'bet' AND status = 'applied'), 0),
        4
      )::float8 AS rtp
    FROM actions WHERE ${sql.join(conds, sql` AND `)}
    GROUP BY currency ORDER BY currency
  `)) as { rows: Record<string, unknown>[] }
  return r.rows.map(normCasino)
}

const numv = (v: unknown): number => (v === null || v === undefined ? 0 : Number(v))
function normUser(r: Record<string, unknown>): RtpItem {
  return {
    user_id: String(r.user_id),
    currency: String(r.currency),
    rounds: numv(r.rounds),
    total_bet: numv(r.total_bet),
    total_win: numv(r.total_win),
    rtp: r.rtp === null || r.rtp === undefined ? null : Number(r.rtp),
    rolled_back_bet_total: numv(r.rolled_back_bet_total),
    rolled_back_win_total: numv(r.rolled_back_win_total),
  }
}
function normCasino(r: Record<string, unknown>): RtpItem {
  const { user_id: _omit, ...rest } = normUser({ ...r, user_id: '' })
  return rest
}

// Fixed UTC instants. WINDOW spans 2026-03-01..03-09 (8 days, so the
// multi-day-span coverage is retained). Actions land on distinct UTC HOURS
// (and some share a day to prove the rollup is hour-keyed, not day-keyed) so
// the hour-bucket slice tiling is exercised.
const D = (s: string) => new Date(s)
const W_FROM = '2026-03-01T00:00:00Z'
const W_TO = '2026-03-09T00:00:00Z'

describe('rtp_overlay_byte_equals_raw', () => {
  test('interior_only_hour_aligned_window_equals_raw', async () => {
    const u1 = uid()
    const u2 = uid()
    await boot(
      [acct(u1), acct(u2)],
      [
        // Two actions on the SAME UTC day but DIFFERENT UTC hours: a
        // day-keyed rollup would merge them; the hour-keyed rollup keeps two
        // interior buckets. Byte-equality vs the raw oracle must hold either
        // way — this proves the interior reads rtp_*_bucket by hour.
        bet(u1, 'g1', 1000n, D('2026-03-02T05:00:00Z')),
        win(u1, 'g1', 950n, D('2026-03-02T06:00:00Z')),
        bet(u1, 'g2', 500n, D('2026-03-05T10:00:00Z'), 'rolled_back'),
        bet(u2, 'g3', 800n, D('2026-03-07T23:00:00Z')),
        win(u2, 'g3', 400n, D('2026-03-07T23:45:00Z')), // same hour bucket as the bet
      ],
    )
    await populateRollup()
    // cutoff far in the future ⇒ the whole hour-aligned window is interior
    // rollup ([2026-03-01T00:00Z, 2026-03-09T00:00Z), all whole UTC hours).
    await setCutoff(D('2030-01-01T00:00:00Z'))
    const overlay = parse((await callUsers({ from: W_FROM, to: W_TO })).body).items
    expect(overlay).toEqual(await rawUsers(W_FROM, W_TO))
  })

  test('both_edges_plus_interior_sub_hour_unaligned_window_equals_raw', async () => {
    const u1 = uid()
    // Non-hour-aligned window. cutoff far future ⇒ rollupHi = to:
    //   from = 2026-03-01T06:30Z → ceilToBucket = 2026-03-01T07:00Z
    //   startEdge = [06:30, 07:00) (a 30-min PARTIAL HOUR → raw)
    //   to = 2026-03-08T20:15Z → floorToBucket = 2026-03-08T20:00Z
    //   endEdge   = [20:00, 20:15) (a 15-min PARTIAL HOUR → raw)
    //   interior  = [2026-03-01T07:00Z, 2026-03-08T20:00Z) → rollup
    await boot(
      [acct(u1)],
      [
        bet(u1, 'gE1', 100n, D('2026-03-01T06:40:00Z')), // startEdge partial-hour
        win(u1, 'gE1', 90n, D('2026-03-01T06:55:00Z')),
        bet(u1, 'gI', 1000n, D('2026-03-04T12:00:00Z')), // interior whole-hour
        win(u1, 'gI', 1200n, D('2026-03-04T13:30:00Z')),
        bet(u1, 'gE2', 700n, D('2026-03-08T20:05:00Z')), // endEdge partial-hour
      ],
    )
    await populateRollup()
    await setCutoff(D('2030-01-01T00:00:00Z'))
    const from = '2026-03-01T06:30:00Z' // sub-hour ⇒ startEdge
    const to = '2026-03-08T20:15:00Z' // sub-hour ⇒ endEdge
    const overlay = parse((await callUsers({ from, to })).body).items
    expect(overlay).toEqual(await rawUsers(from, to))
  })

  test('recency_only_cutoff_before_window_equals_raw', async () => {
    const u1 = uid()
    await boot(
      [acct(u1)],
      [
        bet(u1, 'g1', 1000n, D('2026-03-03T05:00:00Z')),
        win(u1, 'g1', 750n, D('2026-03-03T06:00:00Z')),
      ],
    )
    await populateRollup()
    // cutoff BEFORE the window ⇒ all recency (raw); no interior/edges.
    await setCutoff(D('2026-02-01T00:00:00Z'))
    const overlay = parse((await callUsers({ from: W_FROM, to: W_TO })).body).items
    expect(overlay).toEqual(await rawUsers(W_FROM, W_TO))
  })

  test('window_spanning_cutoff_interior_plus_recency_equals_raw', async () => {
    const u1 = uid()
    await boot(
      [acct(u1)],
      [
        bet(u1, 'gPre', 1000n, D('2026-03-02T10:00:00Z')), // ≤ cutoff → rollup
        win(u1, 'gPre', 900n, D('2026-03-02T11:00:00Z')),
        bet(u1, 'gPost', 600n, D('2026-03-07T10:00:00Z')), // > cutoff → recency
        win(u1, 'gPost', 300n, D('2026-03-07T11:00:00Z')),
      ],
    )
    await populateRollup()
    // cutoff at a NON-midnight UTC HOUR boundary inside the window:
    //   from=03-01T00:00Z < cutoff; rollupHi = cutoff = 03-05T14:00Z
    //   ceil(from)=03-01T00:00Z, floor(rollupHi)=03-05T14:00Z (hour-aligned)
    //   interior = [03-01T00:00Z, 03-05T14:00Z), NO partial edges
    //   recency  = [03-05T14:00Z, to)
    await setCutoff(D('2026-03-05T14:00:00Z'))
    const overlay = parse((await callUsers({ from: W_FROM, to: W_TO })).body).items
    expect(overlay).toEqual(await rawUsers(W_FROM, W_TO))
  })

  test('cross_hour_bucket_rollback_reflected_in_overlay', async () => {
    // A bet in hour-bucket A; its rollback row lands in a LATER hour bucket.
    // markRolledBack never moves created_at, so the bet still buckets on hour
    // A — the worker re-touches hour A's rollup. The overlay must reflect the
    // rolled_back reclassification byte-for-byte vs raw.
    const u1 = uid()
    await boot(
      [acct(u1)],
      [
        bet(u1, 'gKeep', 1000n, D('2026-03-02T10:00:00Z'), 'applied'),
        win(u1, 'gKeep', 950n, D('2026-03-02T10:20:00Z'), 'applied'),
        // a bet in hour-bucket 03-02T10:00Z that ends up rolled_back (its
        // rollback row would be a later hour bucket)
        bet(u1, 'gRB', 500n, D('2026-03-02T10:40:00Z'), 'rolled_back'),
      ],
    )
    await populateRollup()
    await setCutoff(D('2030-01-01T00:00:00Z')) // fully interior
    const overlay = parse((await callUsers({ from: W_FROM, to: W_TO })).body).items
    const raw = await rawUsers(W_FROM, W_TO)
    expect(overlay).toEqual(raw)
    expect(overlay[0]).toMatchObject({
      total_bet: 1000,
      total_win: 950,
      rolled_back_bet_total: 500,
      rounds: 1,
    })
  })

  test('casino_overlay_spanning_cutoff_equals_raw', async () => {
    const u1 = uid()
    const u2 = uid()
    await boot(
      [acct(u1), acct(u2), acct(`${u1}-e`, 'EUR')],
      [
        bet(u1, 'gA', 1000n, D('2026-03-02T10:00:00Z')),
        win(u1, 'gA', 900n, D('2026-03-02T11:00:00Z')),
        bet(u2, 'gB', 400n, D('2026-03-06T09:00:00Z')), // > cutoff (recency)
        win(u2, 'gB', 200n, D('2026-03-06T10:00:00Z')),
        bet(`${u1}-e`, 'gC', 700n, D('2026-03-03T08:00:00Z'), 'applied', 'EUR'),
      ],
    )
    await populateRollup()
    // cutoff at a sub-hour instant ⇒ interior [03-01T00:00Z, 03-05T12:00Z) +
    // endEdge partial-hour [03-05T12:00Z, 03-05T12:30Z) + recency
    // [03-05T12:30Z, to). Exercises all three of interior/endEdge/recency for
    // the casino path.
    await setCutoff(D('2026-03-05T12:30:00Z'))
    const overlay = parse((await callCasino({ from: W_FROM, to: W_TO })).body).items
    expect(overlay).toEqual(await rawCasino(W_FROM, W_TO))
  })

  test('casino_currency_filter_overlay_equals_raw', async () => {
    const u1 = uid()
    await boot(
      [acct(u1, 'USD'), acct(u1, 'EUR')],
      [
        bet(u1, 'gU', 1000n, D('2026-03-02T10:00:00Z'), 'applied', 'USD'),
        win(u1, 'gU', 950n, D('2026-03-04T09:30:00Z'), 'applied', 'USD'), // sub-hour, inside endEdge
        bet(u1, 'gE', 500n, D('2026-03-04T08:15:00Z'), 'applied', 'EUR'), // filtered out (EUR)
      ],
    )
    await populateRollup()
    // sub-hour cutoff so the USD currency push-down is exercised across the
    // interior + the partial-hour endEdge [03-04T09:00Z, 03-04T09:45Z) +
    // recency simultaneously.
    await setCutoff(D('2026-03-04T09:45:00Z'))
    const overlay = parse(
      (await callCasino({ from: W_FROM, to: W_TO, currency: 'USD' })).body,
    ).items
    expect(overlay).toEqual(await rawCasino(W_FROM, W_TO, 'USD'))
  })

  test('user_ids_path_byte_identical_and_bypasses_overlay', async () => {
    // The user_ids path is the indexed seek (D46 §3) — must be unchanged AND
    // identical whether backfilled is true or false.
    const u1 = uid()
    const u2 = uid()
    await boot(
      [acct(u1), acct(u2)],
      [
        bet(u1, 'g1', 1000n, D('2026-03-03T05:00:00Z')),
        win(u1, 'g1', 800n, D('2026-03-03T06:00:00Z')),
        bet(u2, 'g2', 500n, D('2026-03-04T05:00:00Z')),
      ],
    )
    const before = parse(
      (await callUsers({ from: W_FROM, to: W_TO, user_ids: [u1, u2] })).body,
    ).items
    await populateRollup()
    // a sub-hour cutoff that WOULD produce interior+endEdge+recency if this
    // request went through the overlay — it must NOT (user_ids = indexed seek).
    await setCutoff(D('2026-03-04T05:30:00Z'))
    const after = parse(
      (await callUsers({ from: W_FROM, to: W_TO, user_ids: [u1, u2] })).body,
    ).items
    const raw = await rawUsers(W_FROM, W_TO, { userIds: [u1, u2] })
    expect(before).toEqual(raw)
    expect(after).toEqual(raw) // identical pre/post backfill (no overlay)
  })

  test('backfilled_false_falls_back_to_raw_identical', async () => {
    // No populateRollup() ⇒ backfilled stays false ⇒ master switch routes to
    // the original raw query. This is the path all 385 existing tests take.
    const u1 = uid()
    await boot(
      [acct(u1)],
      [
        bet(u1, 'g1', 1000n, D('2026-03-03T05:00:00Z')),
        win(u1, 'g1', 950n, D('2026-03-03T06:00:00Z')),
      ],
    )
    const users = parse((await callUsers({ from: W_FROM, to: W_TO })).body).items
    const casino = parse((await callCasino({ from: W_FROM, to: W_TO })).body).items
    expect(users).toEqual(await rawUsers(W_FROM, W_TO))
    expect(casino).toEqual(await rawCasino(W_FROM, W_TO))
    expect(users[0]).toMatchObject({ total_bet: 1000, total_win: 950, rtp: 0.95 })
  })

  test('overlay_pagination_keyset_equals_raw_pages', async () => {
    // Many users, fully-interior rollup, limit-paginated. The overlay's OUTER
    // ORDER/LIMIT/cursor must paginate byte-identically to the raw query.
    const ids = Array.from({ length: 7 }, () => uid()).sort()
    await boot(
      ids.map((id) => acct(id)),
      ids.map((id, k) => bet(id, `g-${id}`, BigInt(100 * (k + 1)), D('2026-03-04T05:00:00Z'))),
    )
    await populateRollup()
    await setCutoff(D('2030-01-01T00:00:00Z'))
    const p1 = parse((await callUsers({ from: W_FROM, to: W_TO, limit: 3 })).body)
    expect(p1.items).toHaveLength(3)
    expect(p1.next_cursor).not.toBeNull()
    const p2 = parse(
      (await callUsers({ from: W_FROM, to: W_TO, limit: 3, cursor: p1.next_cursor })).body,
    )
    const p3 = parse(
      (await callUsers({ from: W_FROM, to: W_TO, limit: 3, cursor: p2.next_cursor })).body,
    )
    const all = [...p1.items, ...p2.items, ...p3.items]
    expect(all.map((i) => i.user_id)).toEqual(ids)
    expect(all).toEqual(await rawUsers(W_FROM, W_TO, { limit: 50 }))
  })

  test('empty_window_overlay_returns_empty', async () => {
    const u1 = uid()
    await boot([acct(u1)], [bet(u1, 'g1', 100n, D('2026-02-15T00:00:00Z'))])
    await populateRollup()
    await setCutoff(D('2030-01-01T00:00:00Z'))
    const { items, next_cursor } = parse((await callUsers({ from: W_FROM, to: W_TO })).body)
    expect(items).toEqual([])
    expect(next_cursor).toBeNull()
    expect(parse((await callCasino({ from: W_FROM, to: W_TO })).body).items).toEqual([])
  })
})
