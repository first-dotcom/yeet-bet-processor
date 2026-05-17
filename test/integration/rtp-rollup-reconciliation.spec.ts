import { randomUUID } from 'node:crypto'
import { sql } from 'drizzle-orm'
import fc from 'fast-check'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import {
  type FindRtpByUserArgs,
  type FindRtpCasinoArgs,
  type RtpCasinoRow,
  type RtpUserRow,
  findRtpByUser,
  findRtpCasino,
} from '../../src/db/actions.repository.js'
import { type Db, type DbContext, makeDb } from '../../src/db/client.js'
import { refreshRtpRollup } from '../../src/services/rtp-refresh.service.js'
import { type SeedAccount, resetDbForTest, testDatabaseUrl } from '../fixtures/db-reset.js'
import { type SeedActionRow, seedActions } from '../fixtures/seedActions.js'

// ─────────────────────────────────────────────────────────────────────────────
// D46-6 — RTP rollup⇄raw RECONCILIATION GATE.
//
// The authoritative correctness proof that the D46 read overlay (the
// rollup-interior + raw-edge/recency combine, active when
// `rtp_refresh_state.backfilled=true`) returns a result BYTE-IDENTICAL to the
// system's OWN original raw single-pass aggregate (active when
// `backfilled=false`). The equivalence asserted is NOT "overlay == a
// hand-rolled oracle"; it is "overlay == the EXACT query the codebase would
// otherwise run" — the strongest possible reconciliation: the same two repo
// functions (`findRtpByUser`/`findRtpCasino`), the same args, only the master
// switch flipped between the two calls.
//
// Method per scenario:
//   1. resetDbForTest (clean slate; truncates actions/accounts/rollup tables,
//      resets rtp_refresh_state → cutoff=epoch, backfilled=false) + seed
//      parent accounts.
//   2. seedActions the scenario's rows with EXPLICIT createdAt + all statuses.
//   3. refreshRtpRollup(db,{backfill:true,...}) → populates rollup +
//      backfilled=true; optionally a follow-up `UPDATE rtp_refresh_state SET
//      cutoff=$X` to deterministically position the requested window's slices
//      (interior vs edges vs recency) — the rtp-read-overlay.spec.ts pattern.
//   4. ROLLUP result = findRtp* with backfilled=true (overlay).
//   5. RAW result   = the SAME findRtp* call with backfilled flipped to false
//      first (the codebase's own original raw query answers).
//   6. assert DEEP EQUALITY of the two result sets (items normalized to a
//      stable user_id,currency order).
//
// ONE divergence is pinned (everything else is byte-equal):
//   • s24 / s24b — cross-HOUR game_id reuse: the INTENDED, irreducible
//     `d1_cross_round_exploit` / D46 §2 residual (rounds-only; exact for all
//     legitimate/spec/acceptance/runner/benchmark traffic). Asserted AS a
//     divergence; not papered over. (The rollup buckets by UTC HOUR — D46
//     hourly-bucket amendment — so the residual class is now a game_id reused
//     across distinct UTC HOUR buckets, not across calendar days; same
//     non-additive `Σ per-bucket COUNT(DISTINCT game_id)` mechanism.)
//
// s26 — a SECOND, distinct, FIXABLE rollup≠raw bug found by THIS suite, now
//   FIXED. A user/currency whose only in-window rows are excluded-status
//   (rejected / noop_matched_pre_rollback / pre_rollback_pending) is omitted
//   by the raw query (D44 §16) but used to appear as a PHANTOM all-zero row in
//   the overlay (the worker staged keys for excluded-status-only buckets →
//   wrote a zeroed rollup row; the overlay has no zero-row suppression). That
//   contradicted D46 §1 ("overlay makes every read exact"). The fix: the
//   worker's `recomputeStaged` upserts now carry a HAVING gate mirroring the
//   raw predicate exactly, so an excluded-status-only / rollback-only bucket
//   produces NO rollup row. s26 now asserts the CORRECTED invariant
//   overlay == raw == []. This was a reconciliation-caught WORKER bug, NOT the
//   irreducible s24 residual.
//
// Property test: SHIPPED (bottom of file) — fixed fast-check seed + small
// numRuns, unique game_ids per row so the cross-HOUR-reuse residual is
// excluded by construction and overlay==raw holds exactly.
// ─────────────────────────────────────────────────────────────────────────────

const TEST_DB_URL = testDatabaseUrl()

// Per-describe-isolated user prefix (patterns.md "Test user isolation"): every
// test seeds its OWN users so a seed-drift bug can never masquerade as a
// rollup/overlay bug. The rtp_refresh_state row (id=1) is a process-wide
// singleton; cross-test isolation relies on vitest.config.ts
// `fileParallelism:false` + each test's own resetDbForTest (re-pins
// cutoff=epoch/backfilled=false) before it runs (same model as
// rtp-refresh.service.spec.ts).
const PFX = `rcn-${Date.now()}`
let nseq = 0
const uid = () => `${PFX}-${nseq++}`

// Fixed UTC instants. The worker buckets every row by its OWN created_at UTC
// HOUR-start (D46 hourly-bucket amendment; D44 §9 — markRolledBack never moves
// created_at). Scenarios cover a multi-day window AND multi-hour spreads so the
// slice tiling (interior / startEdge / endEdge / recency) is exercised at HOUR
// granularity.
const D = (s: string): Date => new Date(s)

let ctx: DbContext
let db: Db

beforeEach(() => {
  ctx = makeDb({ connectionString: TEST_DB_URL })
  db = ctx.db
})

afterEach(async () => {
  if (ctx) await ctx.pool.end()
})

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

// resetDbForTest already truncates the rollup tables + resets the singleton
// (cutoff=epoch, backfilled=false) — clean slate. seedActions / resetDbForTest
// open + close their own pools; these run on our ctx pool AFTER those.
async function setup(accounts: SeedAccount[], rows: SeedActionRow[]): Promise<void> {
  await resetDbForTest({ databaseUrl: TEST_DB_URL, accountsToSeed: accounts })
  if (rows.length > 0) await seedActions(TEST_DB_URL, rows)
}

const OPTS = { statementTimeoutMs: 0, safetyMarginMs: 0 }

async function setBackfilled(v: boolean): Promise<void> {
  await db.execute(sql`UPDATE rtp_refresh_state SET backfilled = ${v} WHERE id = 1`)
}
async function setCutoff(at: Date): Promise<void> {
  await db.execute(
    sql`UPDATE rtp_refresh_state SET cutoff = ${at.toISOString()}::timestamptz WHERE id = 1`,
  )
}

// Normalize a result set to a stable (user_id?,currency) order so deep-equality
// is order-independent (the repo already ORDER BYs user_id,currency / currency,
// but normalizing makes the assertion robust to any future reordering).
function sortUser(rows: RtpUserRow[]): RtpUserRow[] {
  return [...rows].sort((a, b) =>
    a.user_id === b.user_id
      ? a.currency < b.currency
        ? -1
        : a.currency > b.currency
          ? 1
          : 0
      : a.user_id < b.user_id
        ? -1
        : 1,
  )
}
function sortCasino(rows: RtpCasinoRow[]): RtpCasinoRow[] {
  return [...rows].sort((a, b) => (a.currency < b.currency ? -1 : a.currency > b.currency ? 1 : 0))
}

// Assert-and-return the single row a scenario expects (avoids `arr[0]!`
// non-null assertions — biome `noNonNullAssertion` is on everywhere).
function only<T>(rows: T[]): T {
  expect(rows).toHaveLength(1)
  const r = rows[0]
  if (r === undefined) throw new Error('expected exactly one row')
  return r
}

// The reconciliation primitive: run the SAME repo fn twice — once with the
// overlay active (backfilled=true), once with the original raw query
// (backfilled=false) — and return both for the caller to deep-compare. The
// rollup must already be populated (refreshRtpRollup) when this is called.
async function reconcileUsers(
  args: FindRtpByUserArgs,
): Promise<{ overlay: RtpUserRow[]; raw: RtpUserRow[] }> {
  await setBackfilled(true)
  const overlay = sortUser(await findRtpByUser(db, args))
  await setBackfilled(false)
  const raw = sortUser(await findRtpByUser(db, args))
  await setBackfilled(true) // restore the active state for any follow-up
  return { overlay, raw }
}
async function reconcileCasino(
  args: FindRtpCasinoArgs,
): Promise<{ overlay: RtpCasinoRow[]; raw: RtpCasinoRow[] }> {
  await setBackfilled(true)
  const overlay = sortCasino(await findRtpCasino(db, args))
  await setBackfilled(false)
  const raw = sortCasino(await findRtpCasino(db, args))
  await setBackfilled(true)
  return { overlay, raw }
}

// Default reconciliation window: 2026-03-01 .. 2026-03-10 (9 days, hour-
// aligned). Most scenarios seed rows on distinct UTC hours inside it; cutoff
// placement (setCutoff) decides which slices the overlay tiles into.
const W_FROM = D('2026-03-01T00:00:00Z')
const W_TO = D('2026-03-10T00:00:00Z')
const usersArgs = (over: Partial<FindRtpByUserArgs> = {}): FindRtpByUserArgs => ({
  fromDate: W_FROM,
  toDate: W_TO,
  limit: 50,
  ...over,
})
const casinoArgs = (over: Partial<FindRtpCasinoArgs> = {}): FindRtpCasinoArgs => ({
  fromDate: W_FROM,
  toDate: W_TO,
  ...over,
})

// A cutoff far in the future ⇒ the whole hour-aligned window is interior
// rollup (the heaviest overlay code path — pure rollup, no raw slices).
const FUTURE = D('2030-01-01T00:00:00Z')

// ─────────────────────────────── 1–13 ───────────────────────────────────────
describe('rtp_rollup_reconciliation_action_shapes', () => {
  test('s01_single_applied_bet_overlay_equals_raw', async () => {
    const u = uid()
    await setup([acct(u)], [bet(u, 'g1', 1000n, D('2026-03-03T05:00:00Z'))])
    await refreshRtpRollup(db, { ...OPTS, backfill: true })
    await setCutoff(FUTURE)
    const { overlay, raw } = await reconcileUsers(usersArgs())
    expect(overlay).toEqual(raw)
    expect(overlay).toEqual([
      {
        user_id: u,
        currency: 'USD',
        total_bet: 1000n,
        total_win: 0n,
        rounds: 1n,
        rtp: 0, // bets, no wins ⇒ numerator COALESCE → 0.0 (not null)
        rolled_back_bet_total: 0n,
        rolled_back_win_total: 0n,
      },
    ])
  })

  test('s02_bet_plus_win_same_request_overlay_equals_raw', async () => {
    const u = uid()
    await setup(
      [acct(u)],
      [
        bet(u, 'g1', 1000n, D('2026-03-03T05:00:00Z')),
        win(u, 'g1', 950n, D('2026-03-03T05:00:01Z')),
      ],
    )
    await refreshRtpRollup(db, { ...OPTS, backfill: true })
    await setCutoff(FUTURE)
    const { overlay, raw } = await reconcileUsers(usersArgs())
    expect(overlay).toEqual(raw)
    expect(overlay[0]).toMatchObject({ total_bet: 1000n, total_win: 950n, rounds: 1n, rtp: 0.95 })
  })

  test('s03_multiple_bets_across_days_same_user_overlay_equals_raw', async () => {
    const u = uid()
    await setup(
      [acct(u)],
      [
        bet(u, 'g1', 100n, D('2026-03-02T05:00:00Z')),
        win(u, 'g1', 90n, D('2026-03-02T06:00:00Z')),
        bet(u, 'g2', 200n, D('2026-03-05T05:00:00Z')),
        bet(u, 'g3', 300n, D('2026-03-08T05:00:00Z')),
        win(u, 'g3', 600n, D('2026-03-08T06:00:00Z')),
      ],
    )
    await refreshRtpRollup(db, { ...OPTS, backfill: true })
    await setCutoff(FUTURE)
    const { overlay, raw } = await reconcileUsers(usersArgs())
    expect(overlay).toEqual(raw)
    expect(overlay[0]).toMatchObject({ total_bet: 600n, total_win: 690n, rounds: 3n })
  })

  test('s04_cross_user_same_day_overlay_equals_raw', async () => {
    const a = uid()
    const b = uid()
    await setup(
      [acct(a), acct(b)],
      [
        bet(a, 'a1', 1000n, D('2026-03-04T05:00:00Z')),
        win(a, 'a1', 800n, D('2026-03-04T06:00:00Z')),
        bet(b, 'b1', 500n, D('2026-03-04T05:00:00Z')),
        win(b, 'b1', 600n, D('2026-03-04T06:00:00Z')),
      ],
    )
    await refreshRtpRollup(db, { ...OPTS, backfill: true })
    await setCutoff(FUTURE)
    const { overlay, raw } = await reconcileUsers(usersArgs())
    expect(overlay).toEqual(raw)
    expect(overlay).toHaveLength(2)
  })

  test('s05_multiple_currencies_same_user_same_day_overlay_equals_raw', async () => {
    const u = uid()
    await setup(
      [acct(u, 'USD'), acct(u, 'EUR')],
      [
        bet(u, 'gU', 1000n, D('2026-03-04T05:00:00Z'), 'applied', 'USD'),
        win(u, 'gU', 950n, D('2026-03-04T06:00:00Z'), 'applied', 'USD'),
        bet(u, 'gE', 400n, D('2026-03-04T05:00:00Z'), 'applied', 'EUR'),
        win(u, 'gE', 100n, D('2026-03-04T06:00:00Z'), 'applied', 'EUR'),
      ],
    )
    await refreshRtpRollup(db, { ...OPTS, backfill: true })
    await setCutoff(FUTURE)
    const { overlay, raw } = await reconcileUsers(usersArgs())
    expect(overlay).toEqual(raw)
    // Currency isolation: the two (user,currency) rows are independent.
    const usd = overlay.find((r) => r.currency === 'USD')
    const eur = overlay.find((r) => r.currency === 'EUR')
    expect(usd).toMatchObject({ total_bet: 1000n, total_win: 950n })
    expect(eur).toMatchObject({ total_bet: 400n, total_win: 100n })
  })

  test('s06_rolled_back_bet_same_day_overlay_equals_raw', async () => {
    const u = uid()
    await setup(
      [acct(u)],
      [
        bet(u, 'g1', 1000n, D('2026-03-04T05:00:00Z'), 'applied'),
        win(u, 'g1', 900n, D('2026-03-04T06:00:00Z'), 'applied'),
        bet(u, 'g2', 500n, D('2026-03-04T07:00:00Z'), 'rolled_back'),
      ],
    )
    await refreshRtpRollup(db, { ...OPTS, backfill: true })
    await setCutoff(FUTURE)
    const { overlay, raw } = await reconcileUsers(usersArgs())
    expect(overlay).toEqual(raw)
    expect(overlay[0]).toMatchObject({
      total_bet: 1000n,
      rolled_back_bet_total: 500n,
      rounds: 1n,
    })
  })

  test('s07_rolled_back_bet_cross_day_overlay_equals_raw', async () => {
    // Bet on day N (rolled up applied first), rollback row on day N+3, then a
    // second refresh re-touches day N via the rollback→target join. The bet's
    // created_at never moves (markRolledBack only flips status), so it still
    // buckets on day N — the worker reclassifies day N. Overlay must equal raw.
    const u = uid()
    const betId = randomUUID()
    await setup(
      [acct(u)],
      [
        { ...bet(u, 'gx', 600n, D('2026-03-02T10:00:00Z'), 'applied'), actionId: betId },
        win(u, 'gx', 540n, D('2026-03-02T11:00:00Z'), 'applied'),
      ],
    )
    // Refresh #1: day N rolled up as APPLIED.
    await refreshRtpRollup(db, { ...OPTS, backfill: true })
    // Pin cutoff to a known instant so the rollback row deterministically lands
    // in window #2 (rtp-refresh.service.spec.ts cross-day pattern).
    const T0 = D('2026-03-10T00:00:00Z')
    const RB_AT = D('2026-03-05T00:00:00Z') // day N+3, still inside [from,to)
    await setCutoff(T0)
    await db.execute(sql`UPDATE actions SET status = 'rolled_back' WHERE action_id = ${betId}`)
    await seedActions(TEST_DB_URL, [
      {
        userId: u,
        currency: 'USD',
        actionType: 'rollback',
        amount: null,
        gameId: 'gx',
        originalActionId: betId,
        status: 'applied',
        createdAt: RB_AT,
      },
    ])
    // Refresh #2: rollback row joins to its day-N target → re-recompute day N.
    await refreshRtpRollup(db, { ...OPTS, backfill: true })
    await setCutoff(FUTURE) // whole window interior so the rollup answers
    const { overlay, raw } = await reconcileUsers(usersArgs())
    expect(overlay).toEqual(raw)
    expect(overlay[0]).toMatchObject({
      total_bet: 0n, // bet no longer applied
      total_win: 540n,
      rounds: 0n,
      rolled_back_bet_total: 600n, // bucketed on the target's (earlier) day
    })
  })

  test('s08_rolled_back_win_same_day_overlay_equals_raw', async () => {
    const u = uid()
    await setup(
      [acct(u)],
      [
        bet(u, 'g1', 1000n, D('2026-03-04T05:00:00Z'), 'applied'),
        win(u, 'g1', 900n, D('2026-03-04T06:00:00Z'), 'applied'),
        win(u, 'g2', 700n, D('2026-03-04T07:00:00Z'), 'rolled_back'),
      ],
    )
    await refreshRtpRollup(db, { ...OPTS, backfill: true })
    await setCutoff(FUTURE)
    const { overlay, raw } = await reconcileUsers(usersArgs())
    expect(overlay).toEqual(raw)
    expect(overlay[0]).toMatchObject({
      total_win: 900n,
      rolled_back_win_total: 700n,
    })
  })

  test('s09_rolled_back_win_cross_day_overlay_equals_raw', async () => {
    const u = uid()
    const winId = randomUUID()
    await setup(
      [acct(u)],
      [
        bet(u, 'gx', 1000n, D('2026-03-02T10:00:00Z'), 'applied'),
        { ...win(u, 'gx', 940n, D('2026-03-02T11:00:00Z'), 'applied'), actionId: winId },
      ],
    )
    await refreshRtpRollup(db, { ...OPTS, backfill: true })
    await setCutoff(D('2026-03-10T00:00:00Z'))
    await db.execute(sql`UPDATE actions SET status = 'rolled_back' WHERE action_id = ${winId}`)
    await seedActions(TEST_DB_URL, [
      {
        userId: u,
        currency: 'USD',
        actionType: 'rollback',
        amount: null,
        gameId: 'gx',
        originalActionId: winId,
        status: 'applied',
        createdAt: D('2026-03-05T00:00:00Z'),
      },
    ])
    await refreshRtpRollup(db, { ...OPTS, backfill: true })
    await setCutoff(FUTURE)
    const { overlay, raw } = await reconcileUsers(usersArgs())
    expect(overlay).toEqual(raw)
    expect(overlay[0]).toMatchObject({
      total_bet: 1000n,
      total_win: 0n, // the only win is now rolled_back
      rolled_back_win_total: 940n,
    })
  })

  test('s10_pre_rollback_pending_then_noop_matched_overlay_equals_raw', async () => {
    const u = uid()
    await setup(
      [acct(u)],
      [
        bet(u, 'g1', 800n, D('2026-03-03T05:00:00Z'), 'applied'),
        win(u, 'g1', 760n, D('2026-03-03T06:00:00Z'), 'applied'),
        // a pre_rollback_pending rollback that later got matched (its target
        // bet noop'd). Neither status contributes to any RTP metric.
        {
          userId: u,
          currency: 'USD',
          actionType: 'rollback',
          amount: null,
          gameId: 'g2',
          originalActionId: randomUUID(),
          status: 'pre_rollback_pending',
          createdAt: D('2026-03-03T07:00:00Z'),
        },
        bet(u, 'g2', 500n, D('2026-03-03T07:30:00Z'), 'noop_matched_pre_rollback'),
      ],
    )
    await refreshRtpRollup(db, { ...OPTS, backfill: true })
    await setCutoff(FUTURE)
    const { overlay, raw } = await reconcileUsers(usersArgs())
    expect(overlay).toEqual(raw)
    expect(overlay[0]).toMatchObject({
      total_bet: 800n, // noop'd bet excluded
      total_win: 760n,
      rounds: 1n,
      rolled_back_bet_total: 0n,
    })
  })

  test('s11_pre_rollback_pending_never_matched_overlay_equals_raw', async () => {
    const u = uid()
    await setup(
      [acct(u)],
      [
        bet(u, 'g1', 800n, D('2026-03-03T05:00:00Z'), 'applied'),
        {
          userId: u,
          currency: 'USD',
          actionType: 'rollback',
          amount: null,
          gameId: 'g9',
          originalActionId: randomUUID(),
          status: 'pre_rollback_pending',
          createdAt: D('2026-03-03T07:00:00Z'),
        },
      ],
    )
    await refreshRtpRollup(db, { ...OPTS, backfill: true })
    await setCutoff(FUTURE)
    const { overlay, raw } = await reconcileUsers(usersArgs())
    expect(overlay).toEqual(raw)
    expect(overlay[0]).toMatchObject({ total_bet: 800n, rounds: 1n })
  })

  test('s12_idempotency_replay_inserts_no_row_no_double_count', async () => {
    // An idempotent replay inserts NO new actions row (Stripe pattern, D8) —
    // the worker sees nothing new. Re-refreshing over the same data must NOT
    // double any total (recompute-overwrite). Overlay==raw throughout.
    const u = uid()
    await setup(
      [acct(u)],
      [
        bet(u, 'g1', 1000n, D('2026-03-03T05:00:00Z')),
        win(u, 'g1', 950n, D('2026-03-03T06:00:00Z')),
      ],
    )
    await refreshRtpRollup(db, { ...OPTS, backfill: true })
    // Re-run the worker over the SAME rows (cutoff back to epoch) — replay-safe.
    await setCutoff(D('1970-01-01T00:00:00Z'))
    await refreshRtpRollup(db, { ...OPTS, backfill: true })
    await setCutoff(FUTURE)
    const { overlay, raw } = await reconcileUsers(usersArgs())
    expect(overlay).toEqual(raw)
    expect(overlay[0]).toMatchObject({ total_bet: 1000n, total_win: 950n, rounds: 1n })
  })

  test('s13_partial_success_batch_applied_and_rejected_overlay_equals_raw', async () => {
    const u = uid()
    await setup(
      [acct(u)],
      [
        bet(u, 'g1', 1000n, D('2026-03-03T05:00:00Z'), 'applied'),
        win(u, 'g1', 900n, D('2026-03-03T06:00:00Z'), 'applied'),
        bet(u, 'g2', 999_999_999n, D('2026-03-03T07:00:00Z'), 'rejected'), // insufficient
      ],
    )
    await refreshRtpRollup(db, { ...OPTS, backfill: true })
    await setCutoff(FUTURE)
    const { overlay, raw } = await reconcileUsers(usersArgs())
    expect(overlay).toEqual(raw)
    expect(overlay[0]).toMatchObject({
      total_bet: 1000n, // rejected bet excluded
      total_win: 900n,
      rounds: 1n,
    })
  })
})

// ─────────────────────────── 14–22 window tiling ────────────────────────────
describe('rtp_rollup_reconciliation_window_slices', () => {
  // Common multi-day spread (rows also at distinct UTC HOURS within each day so
  // each row owns its own hour bucket) so every slice shape — interior /
  // startEdge / endEdge / recency — has data to tile at HOUR granularity.
  async function seedSpread(u: string): Promise<void> {
    await setup(
      [acct(u)],
      [
        bet(u, 'gA', 1000n, D('2026-03-02T08:00:00Z')),
        win(u, 'gA', 950n, D('2026-03-02T09:00:00Z')),
        bet(u, 'gB', 500n, D('2026-03-05T12:00:00Z')),
        win(u, 'gB', 480n, D('2026-03-05T13:00:00Z')),
        bet(u, 'gC', 700n, D('2026-03-08T17:00:00Z')),
        win(u, 'gC', 700n, D('2026-03-08T18:00:00Z')),
      ],
    )
    await refreshRtpRollup(db, { ...OPTS, backfill: true })
  }

  test('s14_window_hour_aligned_interior_only_equals_raw', async () => {
    const u = uid()
    await seedSpread(u)
    // [03-01T00:00Z, 03-10T00:00Z) is hour-aligned (midnight is also an exact
    // HOUR boundary) + FUTURE cutoff ⇒ pure whole-hour interior, no edges.
    // Genuine multi-day span (9 days = 216 hour buckets) — the wide-window
    // interior path.
    await setCutoff(FUTURE)
    const { overlay, raw } = await reconcileUsers(usersArgs())
    expect(overlay).toEqual(raw)
    expect(overlay[0]).toMatchObject({ total_bet: 2200n, rounds: 3n })
  })

  test('s15_window_with_start_edge_only_equals_raw', async () => {
    const u = uid()
    await seedSpread(u)
    await setCutoff(FUTURE)
    // Sub-hour-unaligned `from` (06:30) ⇒ startEdge (partial first UTC HOUR
    // bucket) + interior; hour-aligned `to` (00:00) ⇒ no endEdge.
    const { overlay, raw } = await reconcileUsers(
      usersArgs({ fromDate: D('2026-03-02T06:30:00Z'), toDate: D('2026-03-09T00:00:00Z') }),
    )
    expect(overlay).toEqual(raw)
  })

  test('s16_window_with_end_edge_only_equals_raw', async () => {
    const u = uid()
    await seedSpread(u)
    await setCutoff(FUTURE)
    // Hour-aligned `from`, sub-hour-unaligned `to` (20:15) ⇒ interior +
    // endEdge (partial last UTC HOUR bucket), no startEdge.
    const { overlay, raw } = await reconcileUsers(
      usersArgs({ fromDate: D('2026-03-02T00:00:00Z'), toDate: D('2026-03-08T20:15:00Z') }),
    )
    expect(overlay).toEqual(raw)
  })

  test('s17_window_with_both_edges_plus_interior_equals_raw', async () => {
    const u = uid()
    await seedSpread(u)
    await setCutoff(FUTURE)
    const { overlay, raw } = await reconcileUsers(
      usersArgs({ fromDate: D('2026-03-02T06:30:00Z'), toDate: D('2026-03-08T20:15:00Z') }),
    )
    expect(overlay).toEqual(raw)
  })

  test('s18_window_entirely_before_cutoff_full_rollup_no_recency_equals_raw', async () => {
    const u = uid()
    await seedSpread(u)
    await setCutoff(D('2026-03-20T00:00:00Z')) // cutoff > to ⇒ no recency
    const { overlay, raw } = await reconcileUsers(usersArgs())
    expect(overlay).toEqual(raw)
  })

  test('s19_window_entirely_in_recency_cutoff_before_window_equals_raw', async () => {
    const u = uid()
    await seedSpread(u)
    // cutoff BEFORE the window ⇒ everything is recency (raw); no rollup data
    // contributes — the overlay must STILL equal the raw query.
    await setCutoff(D('2026-02-01T00:00:00Z'))
    const { overlay, raw } = await reconcileUsers(usersArgs())
    expect(overlay).toEqual(raw)
    expect(overlay[0]).toMatchObject({ total_bet: 2200n, rounds: 3n })
  })

  test('s20_window_spanning_cutoff_on_hour_boundary_interior_plus_recency_equals_raw', async () => {
    const u = uid()
    await seedSpread(u)
    // cutoff EXACTLY on a non-midnight UTC HOUR boundary inside the window ⇒
    // interior = whole hour buckets [03-01T00:00Z, 03-05T13:00Z) + recency
    // [03-05T13:00Z, 03-10T00:00Z), NO partial edges (both window bounds AND
    // the cutoff are hour-aligned). Spans multiple days.
    await setCutoff(D('2026-03-05T13:00:00Z'))
    const { overlay, raw } = await reconcileUsers(usersArgs())
    expect(overlay).toEqual(raw)
  })

  test('s20b_window_spanning_sub_hour_cutoff_all_slices_equals_raw', async () => {
    const u = uid()
    await seedSpread(u)
    // Sub-hour-unaligned cutoff (12:30, mid-hour) with a sub-hour-unaligned
    // window (06:30 .. 20:15) ⇒ startEdge + interior + endEdge + recency all
    // present simultaneously at HOUR granularity (the densest tiling). The
    // recency lower bound is the raw cutoff itself (12:30, NOT hour-floored) —
    // the slice helper keeps recency instant-precise; only the interior is
    // hour-bucket-aligned. Multi-day span.
    await setCutoff(D('2026-03-05T12:30:00Z'))
    const { overlay, raw } = await reconcileUsers(
      usersArgs({ fromDate: D('2026-03-02T06:30:00Z'), toDate: D('2026-03-08T20:15:00Z') }),
    )
    expect(overlay).toEqual(raw)
  })

  test('s21_empty_window_returns_empty_items_equals_raw', async () => {
    const u = uid()
    await setup([acct(u)], [bet(u, 'g1', 100n, D('2026-02-15T00:00:00Z'))]) // outside window
    await refreshRtpRollup(db, { ...OPTS, backfill: true })
    await setCutoff(FUTURE)
    const { overlay, raw } = await reconcileUsers(usersArgs())
    expect(overlay).toEqual(raw)
    expect(overlay).toEqual([])
  })

  test('s22_sub_second_precision_half_open_window_bounds_equals_raw', async () => {
    // JS `Date` resolves to MILLISECONDS only (PG stores µs, but the repo binds
    // JS Date params, so ms is the testable boundary precision). Pin the
    // half-open `[from, to)` contract at ms granularity: a row exactly AT
    // `from` (inclusive) is in; a row exactly AT `to` (exclusive) is out; a row
    // 1 ms below `from` is out; a row 1 ms below `to` is in.
    const u = uid()
    const from = D('2026-03-03T00:00:00.123Z')
    const to = D('2026-03-08T23:59:59.456Z')
    await setup(
      [acct(u)],
      [
        bet(u, 'gAtFrom', 1000n, from), // exactly at `from` → INCLUDED
        win(u, 'gJustBelowTo', 950n, new Date(to.getTime() - 1)), // < to → INCLUDED
        bet(u, 'gBelowFrom', 777n, new Date(from.getTime() - 1)), // < from → OUT
        bet(u, 'gAtTo', 888n, to), // exactly at `to` → EXCLUDED (half-open)
      ],
    )
    await refreshRtpRollup(db, { ...OPTS, backfill: true })
    await setCutoff(FUTURE)
    const args = usersArgs({ fromDate: from, toDate: to })
    const { overlay, raw } = await reconcileUsers(args)
    expect(overlay).toEqual(raw)
    // Only gAtFrom (1000 bet) + gJustBelowTo (950 win) are in window.
    expect(only(overlay)).toMatchObject({ total_bet: 1000n, total_win: 950n, rounds: 1n })
  })

  test('s22b_bucket_seam_exactly_on_hour_boundary_and_1ms_after_equals_raw', async () => {
    // NEW (A5 — A4-reviewer's bucket-seam concern). The ONLY place a hour-
    // bucket regression could now hide is the boundary between two adjacent
    // UTC hour buckets: a row whose created_at is EXACTLY a UTC hour boundary
    // (T10:00:00.000Z) must bucket into that hour; a row 1 ms LATER
    // (T10:00:00.001Z) must bucket into the SAME hour; and a row 1 ms BEFORE
    // (T09:59:59.999Z) must bucket into the PRIOR hour. This proves the JS
    // `floorToBucket` epoch math (rtp-window.ts: floor(getTime()/3600000)*…)
    // is byte-identical to the worker's SQL `date_trunc('hour', ts AT TIME
    // ZONE 'UTC') AT TIME ZONE 'UTC'` AT the seam — overlay must equal raw
    // exactly there. Two distinct hour buckets are forced by separating two
    // rounds across the boundary, and the window/cutoff make BOTH buckets
    // interior so the seam is resolved by the rollup, not raw.
    const u = uid()
    const ONHOUR = D('2026-03-04T10:00:00.000Z') // exact UTC hour boundary
    const PLUS1MS = D('2026-03-04T10:00:00.001Z') // 1 ms after → SAME hour
    const MINUS1MS = D('2026-03-04T09:59:59.999Z') // 1 ms before → PRIOR hour
    await setup(
      [acct(u)],
      [
        // Round gPrior: lives entirely in the 09:00 hour bucket (its bet is
        // 1 ms below the 10:00 boundary).
        bet(u, 'gPrior', 300n, MINUS1MS),
        win(u, 'gPrior', 270n, MINUS1MS),
        // Round gSeam: bet EXACTLY on the 10:00 boundary, win 1 ms later —
        // both must land in the SAME 10:00 hour bucket (rounds=1 there).
        bet(u, 'gSeam', 1000n, ONHOUR),
        win(u, 'gSeam', 950n, PLUS1MS),
      ],
    )
    await refreshRtpRollup(db, { ...OPTS, backfill: true })
    await setCutoff(FUTURE) // both hour buckets fully interior (rollup answers)
    const { overlay, raw } = await reconcileUsers(usersArgs())
    expect(overlay).toEqual(raw)
    // Aggregated over the whole window the two rounds collapse to one
    // (user,currency) row; the seam math being correct is what makes
    // overlay==raw hold (a 1-bucket misplacement would split/misattribute a
    // round and break the equality).
    expect(only(overlay)).toMatchObject({
      total_bet: 1300n,
      total_win: 1220n,
      rounds: 2n, // gPrior + gSeam, distinct game_ids
    })
  })
})

// ─────────────────────── 23–28 rounds / surfacing / math ────────────────────
describe('rtp_rollup_reconciliation_rounds_and_surfacing', () => {
  test('s23_same_game_id_same_hour_multiple_bets_rounds_is_one_equals_raw', async () => {
    const u = uid()
    await setup(
      [acct(u)],
      [
        // All four rows in the SAME UTC HOUR bucket (03-04T05:00 .. 05:45) ⇒
        // one rollup row, COUNT(DISTINCT game_id)=1, no boundary crossed.
        bet(u, 'gSame', 100n, D('2026-03-04T05:00:00Z')),
        bet(u, 'gSame', 200n, D('2026-03-04T05:15:00Z')),
        bet(u, 'gSame', 300n, D('2026-03-04T05:30:00Z')),
        win(u, 'gSame', 540n, D('2026-03-04T05:45:00Z')),
      ],
    )
    await refreshRtpRollup(db, { ...OPTS, backfill: true })
    await setCutoff(FUTURE)
    const { overlay, raw } = await reconcileUsers(usersArgs())
    expect(overlay).toEqual(raw)
    // Same game_id, same UTC hour bucket ⇒ COUNT(DISTINCT game_id)=1 (the
    // rollup row's own distinct count; no cross-HOUR-bucket boundary so the
    // s24 residual does NOT apply).
    expect(overlay[0]).toMatchObject({ total_bet: 600n, total_win: 540n, rounds: 1n })
  })

  // ───────────────────────────────────────────────────────────────────────────
  // s24 — THE DOCUMENTED, DETERMINISTIC DIVERGENCE (D46 §2 residual /
  // `d1_cross_round_exploit` known gap). This is NOT a bug.
  //
  // `rounds` = COUNT(DISTINCT game_id) over a window is mathematically
  // NON-ADDITIVE. The overlay sums per-HOUR-BUCKET (rollup) + per-RANGE (raw)
  // distinct counts: Σ(per-segment COUNT(DISTINCT game_id)). When ONE game_id
  // is reused by the SAME user across K distinct UTC HOUR buckets, each
  // bucket's rollup row counts it once, so the overlay's SUM(rounds) =
  // raw_rounds + (K − 1) for that (user,game) — it OVER-counts by exactly the
  // number of EXTRA reuse buckets. The raw whole-window query COUNT(DISTINCT
  // game_id) collapses it to 1. (Pre-amendment this residual triggered on
  // cross-DAY reuse; under the D46 hourly-bucket amendment the boundary is now
  // a UTC HOUR — the SAME residual class, just a finer bucket. It is STILL
  // deterministic and STILL ZERO in tests/runner/benchmark/normal play, where
  // every round uses a UNIQUE game_id.)
  //
  // Per D46 §2 the round-entity (`rtp_round`) gives this a clean positive
  // definition ("a round = a distinct (user,currency,game_id), counted once at
  // its first applied bet" — equivalently §6-definable as "a round counted
  // once per (user,currency,bucket) it has an applied bet in"). It is exact
  // for 100% of legitimate / spec / acceptance / runner / benchmark / normal
  // play (every such flow uses a UNIQUE game_id per round — D6/D44 §8). The
  // ONLY trigger is cross-HOUR-bucket game_id REUSE, i.e. the already-
  // documented `d1_cross_round_exploit`. No scalable design can be bit-exact
  // here (irreducible; spec §6-defined).
  //
  // This test PINS the EXACT, deterministic divergence: rollup.rounds =
  // raw.rounds + (reuse_buckets − 1) for that game/user, and ALL OTHER metrics
  // (total_bet/total_win/rolled_back_*/rtp) remain byte-equal. A regression
  // that "fixes" it (rollup.rounds == raw) OR worsens it (any other delta)
  // fails this test.
  // ───────────────────────────────────────────────────────────────────────────
  test('s24_cross_hour_game_id_reuse_documented_divergence_pinned', async () => {
    const u = uid()
    // SAME game_id 'gReuse' reused in 3 distinct UTC HOUR buckets on the SAME
    // calendar day (10:00 / 12:00 / 14:00) ⇒ reuse_buckets=3. (Same-day proves
    // the residual is now an HOUR-bucket — not a day — phenomenon.)
    await setup(
      [acct(u)],
      [
        bet(u, 'gReuse', 100n, D('2026-03-04T10:00:00Z')),
        win(u, 'gReuse', 95n, D('2026-03-04T10:30:00Z')),
        bet(u, 'gReuse', 100n, D('2026-03-04T12:00:00Z')),
        win(u, 'gReuse', 95n, D('2026-03-04T12:30:00Z')),
        bet(u, 'gReuse', 100n, D('2026-03-04T14:00:00Z')),
        win(u, 'gReuse', 95n, D('2026-03-04T14:30:00Z')),
        // A normal unique-game_id round in another hour — must reconcile
        // exactly (no residual).
        bet(u, 'gUniq', 200n, D('2026-03-04T16:00:00Z')),
        win(u, 'gUniq', 190n, D('2026-03-04T16:30:00Z')),
      ],
    )
    await refreshRtpRollup(db, { ...OPTS, backfill: true })
    await setCutoff(FUTURE) // whole window interior — 3 separate rollup buckets

    await setBackfilled(true)
    const overlay = sortUser(await findRtpByUser(db, usersArgs()))
    await setBackfilled(false)
    const raw = sortUser(await findRtpByUser(db, usersArgs()))
    await setBackfilled(true)

    const o = only(overlay)
    const r = only(raw)

    const REUSE_BUCKETS = 3n
    // raw whole-window: 1 (gReuse, collapsed) + 1 (gUniq) = 2 distinct game_ids.
    expect(r.rounds).toBe(2n)
    // overlay: gReuse counted once PER reuse hour bucket (3) + gUniq (1) = 4.
    expect(o.rounds).toBe(r.rounds + (REUSE_BUCKETS - 1n))
    expect(o.rounds).toBe(4n)
    // EVERY OTHER metric is byte-equal — the divergence is rounds-ONLY.
    expect(o.total_bet).toBe(r.total_bet)
    expect(o.total_win).toBe(r.total_win)
    expect(o.rolled_back_bet_total).toBe(r.rolled_back_bet_total)
    expect(o.rolled_back_win_total).toBe(r.rolled_back_win_total)
    expect(o.rtp).toBe(r.rtp) // rtp is derived from totals, not rounds
    expect(o.user_id).toBe(r.user_id)
    expect(o.currency).toBe(r.currency)
  })

  test('s24b_casino_cross_hour_game_id_reuse_documented_divergence_pinned', async () => {
    // Casino side mirrors s24: rounds = COUNT(DISTINCT (user_id,game_id)); the
    // same per-segment-sum non-additivity applies under cross-HOUR-bucket reuse
    // (D46 hourly-bucket amendment — same residual class, finer bucket).
    const u = uid()
    await setup(
      [acct(u)],
      [
        // SAME (user,game) 'cReuse' reused across 2 distinct UTC HOUR buckets
        // on the SAME day (10:00 / 13:00) ⇒ reuse_buckets=2.
        bet(u, 'cReuse', 100n, D('2026-03-05T10:00:00Z')),
        win(u, 'cReuse', 95n, D('2026-03-05T10:30:00Z')),
        bet(u, 'cReuse', 100n, D('2026-03-05T13:00:00Z')),
        win(u, 'cReuse', 95n, D('2026-03-05T13:30:00Z')),
      ],
    )
    await refreshRtpRollup(db, { ...OPTS, backfill: true })
    await setCutoff(FUTURE)
    await setBackfilled(true)
    const overlay = sortCasino(await findRtpCasino(db, casinoArgs()))
    await setBackfilled(false)
    const raw = sortCasino(await findRtpCasino(db, casinoArgs()))
    await setBackfilled(true)
    const o = only(overlay)
    const r = only(raw)
    expect(r.rounds).toBe(1n) // raw collapses the reused (user,game) to 1
    expect(o.rounds).toBe(2n) // overlay sums 1 per reuse hour bucket (2)
    expect(o.rounds).toBe(r.rounds + 1n)
    expect(o.total_bet).toBe(r.total_bet)
    expect(o.total_win).toBe(r.total_win)
    expect(o.rtp).toBe(r.rtp)
  })

  test('s25_rolled_back_only_user_surfaces_with_zero_totals_equals_raw', async () => {
    // Phase-e §9: a user whose only in-window activity is rolled_back appears
    // with rolled_back_*_total set and total_*=0 (status IN applied,rolled_back
    // is in the predicate, so the row is NOT omitted).
    const u = uid()
    await setup(
      [acct(u)],
      [
        bet(u, 'g1', 800n, D('2026-03-03T05:00:00Z'), 'rolled_back'),
        win(u, 'g2', 700n, D('2026-03-03T06:00:00Z'), 'rolled_back'),
      ],
    )
    await refreshRtpRollup(db, { ...OPTS, backfill: true })
    await setCutoff(FUTURE)
    const { overlay, raw } = await reconcileUsers(usersArgs())
    expect(overlay).toEqual(raw)
    expect(overlay).toEqual([
      {
        user_id: u,
        currency: 'USD',
        total_bet: 0n,
        total_win: 0n,
        rounds: 0n,
        rtp: null, // denominator (applied bets) is 0 ⇒ NULLIF → null
        rolled_back_bet_total: 800n,
        rolled_back_win_total: 700n,
      },
    ])
  })

  // ───────────────────────────────────────────────────────────────────────────
  // s26 — FOUND-AND-FIXED worker bug (a reconciliation-caught rollup≠raw
  // divergence; distinct from — and NOT — the irreducible cross-HOUR-game_id-
  // reuse residual of s24, which stays pinned).
  //
  // EXPECTED (D44 §16, "omit absent users"): a user/currency whose ONLY
  // in-window activity is excluded-status rows (`rejected` /
  // `noop_matched_pre_rollback` / `pre_rollback_pending`) is OMITTED ENTIRELY
  // by the raw query — its WHERE `status IN ('applied','rolled_back') AND
  // action_type IN ('bet','win')` filters every row out ⇒ no GROUP, no row.
  //
  // THE BUG (now fixed): the D46 worker's `stageAffectedKeys` stages a
  // (user,currency,bucket) key for ANY actions row in the window — INCLUDING
  // excluded-status-only buckets — and `recomputeStaged` then wrote an
  // ALL-ZERO `rtp_user_bucket` / `rtp_casino_bucket` row for such a bucket. The
  // READ overlay sums interior rollup rows with no zero-row suppression / no
  // HAVING, so that phantom zeroed row surfaced as a spurious
  // `(user_id,currency)` / `(currency)` group — wire-visible on
  // /reports/rtp/users and /reports/rtp/casino, absent from the raw/original
  // path. This contradicted D46 §1 ("overlay makes every read exact") and was
  // NOT the D46 §2 irreducible residual (it affected ROW PRESENCE, not just
  // `rounds`, and had zero legitimate-traffic excuse).
  //
  // THE FIX: `recomputeStaged` now adds a HAVING gate to BOTH the user and
  // casino recompute upserts, mirroring the raw predicate EXACTLY —
  //   HAVING COUNT(*) FILTER (
  //     WHERE actions.status IN ('applied','rolled_back')
  //       AND actions.action_type IN ('bet','win')) > 0
  // so a (user,currency,bucket) is emitted iff it has ≥1 qualifying row, i.e.
  // exactly the per-bucket groups the raw query produces. The metric FILTER
  // expressions are unchanged; only the GROUP's existence is gated. An
  // excluded-status-only / rollback-only bucket now produces NO rollup row, so
  // the overlay can no longer synthesize a phantom group. (HAVING is
  // bucket-agnostic — unchanged by the hourly amendment.)
  //
  // This test now PINS the CORRECTED invariant: overlay == raw == [] (the
  // excluded-status-only user/currency is omitted by BOTH paths). A regression
  // that reintroduces the phantom zero row fails here.
  // ───────────────────────────────────────────────────────────────────────────
  test('s26_excluded_status_only_user_omitted_by_both_overlay_and_raw', async () => {
    const u = uid()
    await setup(
      [acct(u)],
      [
        bet(u, 'g1', 100n, D('2026-03-03T05:00:00Z'), 'rejected'),
        bet(u, 'g2', 100n, D('2026-03-03T06:00:00Z'), 'noop_matched_pre_rollback'),
        {
          userId: u,
          currency: 'USD',
          actionType: 'rollback',
          amount: null,
          gameId: 'g3',
          originalActionId: randomUUID(),
          status: 'pre_rollback_pending',
          createdAt: D('2026-03-03T07:00:00Z'),
        },
      ],
    )
    await refreshRtpRollup(db, { ...OPTS, backfill: true })
    await setCutoff(FUTURE)

    await setBackfilled(true)
    const overlay = sortUser(await findRtpByUser(db, usersArgs()))
    const overlayCasino = sortCasino(await findRtpCasino(db, casinoArgs()))
    await setBackfilled(false)
    const raw = sortUser(await findRtpByUser(db, usersArgs()))
    const rawCasino = sortCasino(await findRtpCasino(db, casinoArgs()))
    await setBackfilled(true)

    // CORRECTED INVARIANT (worker HAVING gate fix): the excluded-status-only
    // user/currency is omitted by BOTH paths. RAW omits it per D44 §16
    // (`status IN ('applied','rolled_back') AND action_type IN ('bet','win')`
    // filters every row out ⇒ no GROUP). The OVERLAY now agrees: the worker's
    // recompute HAVING gate writes NO rollup row for an excluded-status-only
    // day, so the overlay has no interior row to synthesize a phantom group
    // from. overlay == raw == [] (user + casino).
    expect(raw).toEqual([])
    expect(rawCasino).toEqual([])
    expect(overlay).toEqual([])
    expect(overlayCasino).toEqual([])
    expect(overlay).toEqual(raw)
    expect(overlayCasino).toEqual(rawCasino)
  })

  test('s27_bet_day_n_rollback_day_n_plus_90_max_range_edge_equals_raw', async () => {
    // Max-range edge: bet on day N, rollback ~90 days later; the window covers
    // BOTH. The bet's created_at stays on day N (markRolledBack flips status
    // only) so it buckets on day N; the rollback row buckets on day N+90.
    const u = uid()
    const betId = randomUUID()
    const FROM = D('2026-03-01T00:00:00Z')
    const TO = D('2026-05-30T00:00:00Z') // 90 days — inside RTP_MAX_RANGE_DAYS
    await setup(
      [acct(u)],
      [{ ...bet(u, 'g90', 1000n, D('2026-03-02T10:00:00Z'), 'applied'), actionId: betId }],
    )
    await refreshRtpRollup(db, { ...OPTS, backfill: true })
    await setCutoff(D('2026-06-15T00:00:00Z')) // > to ⇒ all interior
    await db.execute(sql`UPDATE actions SET status = 'rolled_back' WHERE action_id = ${betId}`)
    await seedActions(TEST_DB_URL, [
      {
        userId: u,
        currency: 'USD',
        actionType: 'rollback',
        amount: null,
        gameId: 'g90',
        originalActionId: betId,
        status: 'applied',
        createdAt: D('2026-05-29T10:00:00Z'), // ~88 days later, in window
      },
    ])
    await refreshRtpRollup(db, { ...OPTS, backfill: true })
    await setCutoff(D('2026-06-15T00:00:00Z'))
    const args = usersArgs({ fromDate: FROM, toDate: TO })
    const { overlay, raw } = await reconcileUsers(args)
    expect(overlay).toEqual(raw)
    expect(overlay[0]).toMatchObject({
      total_bet: 0n,
      rounds: 0n,
      rolled_back_bet_total: 1000n,
    })
  })

  test('s28_rtp_math_edges_bets_only_zero_and_no_bets_null_equals_raw', async () => {
    const bonly = uid() // applied bets, ZERO applied wins ⇒ rtp = 0.0
    const wonly = uid() // applied wins, ZERO applied bets ⇒ rtp = null (NULLIF)
    await setup(
      [acct(bonly), acct(wonly)],
      [
        bet(bonly, 'b1', 1000n, D('2026-03-03T05:00:00Z'), 'applied'),
        bet(bonly, 'b2', 500n, D('2026-03-04T05:00:00Z'), 'applied'),
        win(wonly, 'w1', 300n, D('2026-03-03T05:00:00Z'), 'applied'),
      ],
    )
    await refreshRtpRollup(db, { ...OPTS, backfill: true })
    await setCutoff(FUTURE)
    const { overlay, raw } = await reconcileUsers(usersArgs())
    expect(overlay).toEqual(raw)
    const b = overlay.find((r) => r.user_id === bonly)
    const w = overlay.find((r) => r.user_id === wonly)
    expect(b).toMatchObject({ total_bet: 1500n, total_win: 0n, rounds: 2n, rtp: 0 })
    expect(w).toMatchObject({ total_bet: 0n, total_win: 300n, rounds: 0n, rtp: null })
  })
})

// ───────────────────── casino-side reconciliations ──────────────────────────
// Casino groups by currency; rounds = COUNT(DISTINCT (user_id,game_id)).
// Reconcile the casino path for scenario shapes 2,5,7,17,20 (24 covered above).
describe('rtp_rollup_reconciliation_casino', () => {
  test('s_casino_bet_plus_win_same_request_equals_raw', async () => {
    const u = uid()
    await setup(
      [acct(u)],
      [
        bet(u, 'g1', 1000n, D('2026-03-03T05:00:00Z')),
        win(u, 'g1', 950n, D('2026-03-03T06:00:00Z')),
      ],
    )
    await refreshRtpRollup(db, { ...OPTS, backfill: true })
    await setCutoff(FUTURE)
    const { overlay, raw } = await reconcileCasino(casinoArgs())
    expect(overlay).toEqual(raw)
    expect(overlay[0]).toMatchObject({ total_bet: 1000n, total_win: 950n, rounds: 1n, rtp: 0.95 })
  })

  test('s_casino_multi_currency_isolation_equals_raw', async () => {
    const a = uid()
    const b = uid()
    await setup(
      [acct(a, 'USD'), acct(b, 'EUR')],
      [
        bet(a, 'gU', 1000n, D('2026-03-04T05:00:00Z'), 'applied', 'USD'),
        win(a, 'gU', 950n, D('2026-03-04T06:00:00Z'), 'applied', 'USD'),
        bet(b, 'gE', 400n, D('2026-03-04T05:00:00Z'), 'applied', 'EUR'),
        win(b, 'gE', 500n, D('2026-03-04T06:00:00Z'), 'applied', 'EUR'),
      ],
    )
    await refreshRtpRollup(db, { ...OPTS, backfill: true })
    await setCutoff(FUTURE)
    const { overlay, raw } = await reconcileCasino(casinoArgs())
    expect(overlay).toEqual(raw)
    expect(overlay).toHaveLength(2)
    const usd = overlay.find((r) => r.currency === 'USD')
    const eur = overlay.find((r) => r.currency === 'EUR')
    expect(usd).toMatchObject({ total_bet: 1000n, total_win: 950n })
    expect(eur).toMatchObject({ total_bet: 400n, total_win: 500n }) // USD must NOT leak
  })

  test('s_casino_currency_filter_equals_raw', async () => {
    const u = uid()
    await setup(
      [acct(u, 'USD'), acct(u, 'EUR')],
      [
        bet(u, 'gU', 1000n, D('2026-03-03T05:00:00Z'), 'applied', 'USD'),
        win(u, 'gU', 950n, D('2026-03-03T06:00:00Z'), 'applied', 'USD'),
        bet(u, 'gE', 500n, D('2026-03-05T05:00:00Z'), 'applied', 'EUR'),
      ],
    )
    await refreshRtpRollup(db, { ...OPTS, backfill: true })
    await setCutoff(D('2026-03-06T00:00:00Z'))
    const { overlay, raw } = await reconcileCasino(casinoArgs({ currency: 'USD' }))
    expect(overlay).toEqual(raw)
    expect(overlay).toEqual([
      {
        currency: 'USD',
        total_bet: 1000n,
        total_win: 950n,
        rounds: 1n,
        rtp: 0.95,
        rolled_back_bet_total: 0n,
        rolled_back_win_total: 0n,
      },
    ])
  })

  test('s_casino_cross_day_rollback_equals_raw', async () => {
    const u = uid()
    const betId = randomUUID()
    await setup(
      [acct(u)],
      [
        { ...bet(u, 'gx', 600n, D('2026-03-02T10:00:00Z'), 'applied'), actionId: betId },
        win(u, 'gx', 540n, D('2026-03-02T11:00:00Z'), 'applied'),
      ],
    )
    await refreshRtpRollup(db, { ...OPTS, backfill: true })
    await setCutoff(D('2026-03-10T00:00:00Z'))
    await db.execute(sql`UPDATE actions SET status = 'rolled_back' WHERE action_id = ${betId}`)
    await seedActions(TEST_DB_URL, [
      {
        userId: u,
        currency: 'USD',
        actionType: 'rollback',
        amount: null,
        gameId: 'gx',
        originalActionId: betId,
        status: 'applied',
        createdAt: D('2026-03-05T00:00:00Z'),
      },
    ])
    await refreshRtpRollup(db, { ...OPTS, backfill: true })
    await setCutoff(FUTURE)
    const { overlay, raw } = await reconcileCasino(casinoArgs())
    expect(overlay).toEqual(raw)
    expect(overlay[0]).toMatchObject({
      total_bet: 0n,
      total_win: 540n,
      rolled_back_bet_total: 600n,
    })
  })

  test('s_casino_both_edges_plus_interior_unaligned_equals_raw', async () => {
    const a = uid()
    const b = uid()
    await setup(
      [acct(a), acct(b)],
      [
        bet(a, 'gE1', 100n, D('2026-03-02T08:00:00Z')),
        win(a, 'gE1', 90n, D('2026-03-02T09:00:00Z')),
        bet(b, 'gI', 1000n, D('2026-03-05T12:00:00Z')),
        win(b, 'gI', 1200n, D('2026-03-05T13:00:00Z')),
        bet(a, 'gE2', 700n, D('2026-03-08T17:00:00Z')),
      ],
    )
    await refreshRtpRollup(db, { ...OPTS, backfill: true })
    await setCutoff(FUTURE)
    const { overlay, raw } = await reconcileCasino(
      casinoArgs({ fromDate: D('2026-03-02T06:30:00Z'), toDate: D('2026-03-08T20:15:00Z') }),
    )
    expect(overlay).toEqual(raw)
  })

  test('s_casino_window_spanning_cutoff_equals_raw', async () => {
    const a = uid()
    const b = uid()
    await setup(
      [acct(a), acct(b)],
      [
        bet(a, 'gA', 1000n, D('2026-03-02T10:00:00Z')), // interior (≤ cutoff)
        win(a, 'gA', 900n, D('2026-03-02T11:00:00Z')),
        bet(b, 'gB', 400n, D('2026-03-07T09:00:00Z')), // recency (> cutoff)
        win(b, 'gB', 200n, D('2026-03-07T10:00:00Z')),
      ],
    )
    await refreshRtpRollup(db, { ...OPTS, backfill: true })
    await setCutoff(D('2026-03-05T12:30:00Z')) // non-midnight ⇒ all slices
    const { overlay, raw } = await reconcileCasino(casinoArgs())
    expect(overlay).toEqual(raw)
  })
})

// ─────────────────────── pagination / filter parity ─────────────────────────
describe('rtp_rollup_reconciliation_pagination_and_filters', () => {
  test('s_overlay_keyset_pagination_pages_equal_raw_pages', async () => {
    const ids = Array.from({ length: 7 }, () => uid()).sort()
    await setup(
      ids.map((id) => acct(id)),
      ids.flatMap((id, k) => [
        bet(id, `g-${id}`, BigInt(100 * (k + 1)), D('2026-03-04T05:00:00Z')),
        win(id, `g-${id}`, BigInt(90 * (k + 1)), D('2026-03-04T06:00:00Z')),
      ]),
    )
    await refreshRtpRollup(db, { ...OPTS, backfill: true })
    await setCutoff(FUTURE)

    // Page the overlay (limit 3) and stitch; compare to a single raw page of 50
    // AND to the same paginated raw walk — both must agree.
    async function walk(): Promise<RtpUserRow[]> {
      const out: RtpUserRow[] = []
      let cursor: { userId: string; currency: string } | undefined
      for (;;) {
        const page = await findRtpByUser(db, usersArgs({ limit: 3, ...(cursor ? { cursor } : {}) }))
        out.push(...page)
        if (page.length < 3) break
        const last = page[page.length - 1]
        if (last === undefined) break
        cursor = { userId: last.user_id, currency: last.currency }
      }
      return out
    }
    await setBackfilled(true)
    const overlayWalk = await walk()
    await setBackfilled(false)
    const rawWalk = await walk()
    const rawSingle = sortUser(await findRtpByUser(db, usersArgs({ limit: 50 })))
    await setBackfilled(true)

    expect(overlayWalk.map((r) => r.user_id)).toEqual(ids)
    expect(sortUser(overlayWalk)).toEqual(sortUser(rawWalk))
    expect(sortUser(overlayWalk)).toEqual(rawSingle)
  })

  test('s_overlay_currency_filter_equals_raw', async () => {
    const u = uid()
    await setup(
      [acct(u, 'USD'), acct(u, 'EUR')],
      [
        bet(u, 'gU', 1000n, D('2026-03-03T05:00:00Z'), 'applied', 'USD'),
        win(u, 'gU', 950n, D('2026-03-03T06:00:00Z'), 'applied', 'USD'),
        bet(u, 'gE', 500n, D('2026-03-05T05:00:00Z'), 'applied', 'EUR'),
        win(u, 'gE', 480n, D('2026-03-05T06:00:00Z'), 'applied', 'EUR'),
      ],
    )
    await refreshRtpRollup(db, { ...OPTS, backfill: true })
    await setCutoff(D('2026-03-04T12:00:00Z')) // EUR row lands in recency
    const { overlay, raw } = await reconcileUsers(usersArgs({ currency: 'EUR' }))
    expect(overlay).toEqual(raw)
    expect(overlay).toEqual([
      {
        user_id: u,
        currency: 'EUR',
        total_bet: 500n,
        total_win: 480n,
        rounds: 1n,
        rtp: 0.96,
        rolled_back_bet_total: 0n,
        rolled_back_win_total: 0n,
      },
    ])
  })

  test('s_user_ids_path_bypasses_overlay_identical_pre_post_backfill', async () => {
    // The user_ids path is the indexed seek (D46 §3) — UNCHANGED, identical
    // whether backfilled is true or false (it never goes through the overlay).
    const u1 = uid()
    const u2 = uid()
    await setup(
      [acct(u1), acct(u2)],
      [
        bet(u1, 'g1', 1000n, D('2026-03-03T05:00:00Z')),
        win(u1, 'g1', 800n, D('2026-03-03T06:00:00Z')),
        bet(u2, 'g2', 500n, D('2026-03-04T05:00:00Z')),
      ],
    )
    await setBackfilled(false)
    const beforeRaw = sortUser(await findRtpByUser(db, usersArgs({ userIds: [u1, u2] })))
    await refreshRtpRollup(db, { ...OPTS, backfill: true })
    await setCutoff(D('2026-03-04T00:00:00Z')) // would split if it went overlay
    await setBackfilled(true)
    const afterOverlayFlag = sortUser(await findRtpByUser(db, usersArgs({ userIds: [u1, u2] })))
    expect(afterOverlayFlag).toEqual(beforeRaw) // identical — overlay bypassed
  })
})

// ──────────────────────────── property test ─────────────────────────────────
// SHIPPED. Bounded, FIXED fast-check seed + small numRuns ⇒ fully
// deterministic & fast (no flakiness). Generates a random set of actions (a
// few users/currencies, random applied/rolled_back bet/win across a few days
// at random UTC hours, random rollback targets) + a random [from,to) window +
// random cutoff position; asserts overlay==raw. The cross-HOUR-bucket
// game_id-reuse residual (s24) is excluded BY CONSTRUCTION: every action's
// game_id is GLOBALLY UNIQUE (a per-row sequential `g-${n}` id), so it is
// never reused in ANY other (user,currency,hour-bucket); therefore
// Σ(per-segment COUNT(DISTINCT game_id)) == raw whole-window COUNT(DISTINCT
// game_id) exactly and the property holds with no residual.
describe('rtp_rollup_reconciliation_property', () => {
  test('overlay_equals_raw_for_random_bounded_action_sets', async () => {
    const PUSER = `${PFX}-prop`
    // 6 candidate UTC days; the window/cutoff are chosen from a fixed grid of
    // instants so slice tiling (interior/edges/recency) varies across runs.
    // Generate VALUES (not indices into `as const` arrays — that yields
    // `string | undefined` under noUncheckedIndexedAccess and would force a
    // non-null assertion, which biome forbids).
    const dayArb = fc.constantFrom(
      '2026-04-01',
      '2026-04-02',
      '2026-04-03',
      '2026-04-04',
      '2026-04-05',
      '2026-04-06',
    )
    const instantArb = fc.constantFrom(
      '2026-03-31T00:00:00Z',
      '2026-04-01T00:00:00Z',
      '2026-04-02T06:30:00Z',
      '2026-04-03T12:00:00Z',
      '2026-04-05T18:45:00Z',
      '2026-04-07T00:00:00Z',
      '2026-04-09T00:00:00Z',
    )

    const actionArb = fc.record({
      userIx: fc.integer({ min: 0, max: 2 }),
      currency: fc.constantFrom('USD', 'EUR'),
      kind: fc.constantFrom('bet' as const, 'win' as const),
      status: fc.constantFrom('applied' as const, 'rolled_back' as const),
      day: dayArb,
      hour: fc.integer({ min: 0, max: 23 }),
      amount: fc.integer({ min: 1, max: 100_000 }),
    })

    await fc.assert(
      fc.asyncProperty(
        fc.array(actionArb, { minLength: 1, maxLength: 14 }),
        instantArb,
        instantArb,
        instantArb,
        async (acts, instA, instB, cutInst) => {
          // A valid window needs from < to; order the two endpoints.
          const ta = new Date(instA).getTime()
          const tb = new Date(instB).getTime()
          if (ta === tb) return // degenerate ⇒ skip (other ranges cover it)
          const fromDate = new Date(Math.min(ta, tb))
          const toDate = new Date(Math.max(ta, tb))

          // Distinct accounts actually used.
          const usedAccts = new Map<string, SeedAccount>()
          const rows: SeedActionRow[] = []
          let gseq = 0
          for (const a of acts) {
            const userId = `${PUSER}-u${a.userIx}`
            usedAccts.set(`${userId}|${a.currency}`, {
              userId,
              currency: a.currency,
              balance: 1_000_000n,
            })
            // UNIQUE game_id per ROW ⇒ no cross-day reuse ⇒ Σ per-segment
            // distinct == whole-window distinct (the s24 residual excluded by
            // construction).
            rows.push({
              userId,
              currency: a.currency,
              actionType: a.kind,
              amount: BigInt(a.amount),
              gameId: `g-${gseq++}`,
              status: a.status,
              createdAt: new Date(`${a.day}T${String(a.hour).padStart(2, '0')}:00:00Z`),
            })
          }
          await setup([...usedAccts.values()], rows)
          await refreshRtpRollup(db, { ...OPTS, backfill: true })
          await setCutoff(new Date(cutInst))

          const args = usersArgs({ fromDate, toDate, limit: 100 })
          await setBackfilled(true)
          const overlay = sortUser(await findRtpByUser(db, args))
          await setBackfilled(false)
          const raw = sortUser(await findRtpByUser(db, args))
          const cArgs = casinoArgs({ fromDate, toDate })
          await setBackfilled(true)
          const cOverlay = sortCasino(await findRtpCasino(db, cArgs))
          await setBackfilled(false)
          const cRaw = sortCasino(await findRtpCasino(db, cArgs))
          await setBackfilled(true)

          expect(overlay).toEqual(raw)
          expect(cOverlay).toEqual(cRaw)
        },
      ),
      { seed: 0x4d34_36, numRuns: 60, endOnFailure: true },
    )
  }, 120_000)
})
