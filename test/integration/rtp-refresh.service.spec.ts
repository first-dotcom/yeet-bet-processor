import { randomUUID } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
// FIX I1 — the oracle imports the SAME single-source RTP metric-column
// fragments the worker + raw RTP queries use, so the oracle can NEVER silently
// diverge from the production aggregate (the rollup exists ONLY to equal it).
import { RTP_METRIC_COLS_CASINO, RTP_METRIC_COLS_USER } from '../../src/db/actions.repository.js'
import { type Db, type DbContext, makeDb } from '../../src/db/client.js'
import { type RefreshResult, refreshRtpRollup } from '../../src/services/rtp-refresh.service.js'
import { type SeedAccount, resetDbForTest, testDatabaseUrl } from '../fixtures/db-reset.js'
import { type SeedActionRow, seedActions } from '../fixtures/seedActions.js'

const TEST_DB_URL = testDatabaseUrl()

// Unique per-describe user prefix (patterns.md "Test user isolation"): every
// non-acceptance test seeds its OWN users so a seed-drift bug never masquerades
// as a worker bug.
const PFX = `rfr-${Date.now()}`
let n = 0
const uid = () => `${PFX}-${n++}`

// Fixed UTC instants. The worker buckets by the row's OWN created_at UTC
// HOUR-START (D46 hourly-bucket amendment; D44 §9 — markRolledBack never
// touches created_at so a rolled-back row keeps its original-hour bucket).
//   HOUR_A  = 2026-03-02T10:00:00Z bucket = 2026-03-02T10:00:00Z
//   HOUR_A2 = 2026-03-02T10:42:00Z bucket = 2026-03-02T10:00:00Z (SAME hour
//             as HOUR_A — same calendar day AND same UTC hour, so these two
//             still collapse to ONE bucket)
//   HOUR_AX = 2026-03-02T22:30:00Z bucket = 2026-03-02T22:00:00Z (same
//             calendar day as HOUR_A but a DIFFERENT UTC hour → SEPARATE
//             bucket; this is the day→hour split the amendment introduces)
//   HOUR_B  = 2026-03-03T08:00:00Z bucket = 2026-03-03T08:00:00Z
//   HOUR_C  = 2026-03-04T12:00:00Z bucket = 2026-03-04T12:00:00Z
const HOUR_A = new Date('2026-03-02T10:00:00Z')
const HOUR_A2 = new Date('2026-03-02T10:42:00Z') // same UTC hour as HOUR_A
const HOUR_AX = new Date('2026-03-02T22:30:00Z') // same day, different hour
const HOUR_B = new Date('2026-03-03T08:00:00Z')
const HOUR_C = new Date('2026-03-04T12:00:00Z')

// The UTC hour-start ISO string of an instant — the test-side oracle for the
// expected `bucket` value. MUST match the worker's hourBucket SQL
// (date_trunc('hour', ts AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') and A3's
// slice helper byte-for-byte (the reconciliation gate).
const hourBucketOf = (d: Date): string => {
  const h = new Date(d)
  h.setUTCMinutes(0, 0, 0)
  return h.toISOString()
}
const BUCKET_A = hourBucketOf(HOUR_A) // == BUCKET of HOUR_A2
const BUCKET_AX = hourBucketOf(HOUR_AX)
const BUCKET_B = hourBucketOf(HOUR_B)
const BUCKET_C = hourBucketOf(HOUR_C)

let ctx: DbContext
let db: Db

beforeEach(() => {
  ctx = makeDb({ connectionString: TEST_DB_URL })
  db = ctx.db
})

afterEach(async () => {
  if (ctx) await ctx.pool.end()
})

// resetDbForTest currently truncates only actions, accounts. The worker tests
// also own the rollup tables + the singleton state row, so wipe them here and
// reset the cutoff to epoch (a later task generalizes resetDbForTest — D46-1
// review). seedActions / resetDbForTest open + close their own pools, so this
// must run on our ctx pool AFTER those.
//
// M6: the `rtp_refresh_state` row (id=1) is a process-wide SINGLETON shared by
// EVERY test in this file (and the rollup tables, though those are per-user
// isolated by `uid()`). Cross-test isolation therefore relies on SERIAL
// execution — vitest.config.ts sets `fileParallelism: false` (also BUG-5),
// and every test calls `resetRollup` in its own setup to re-pin
// cutoff=epoch / last_refresh_at=NULL before running.
async function resetRollup(accounts: SeedAccount[], rows: SeedActionRow[]): Promise<void> {
  await resetDbForTest({ databaseUrl: TEST_DB_URL, accountsToSeed: accounts })
  if (rows.length > 0) await seedActions(TEST_DB_URL, rows)
  await db.execute(sql`TRUNCATE rtp_user_bucket, rtp_casino_bucket`)
  await db.execute(
    sql`UPDATE rtp_refresh_state SET cutoff = '1970-01-01 00:00:00+00', last_refresh_at = NULL, backfilled = false WHERE id = 1`,
  )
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

// A direct raw aggregate over `actions` for ONE (user_id, currency,
// UTC-hour-bucket), mirroring actions.repository.ts FILTER semantics exactly
// — the test oracle the rollup must equal. The bucket filter uses the SAME
// UTC-hour-trunc rule as the worker's hourBucket (the reconciliation gate):
// date_trunc('hour', created_at AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'.
async function rawUserBucket(
  userId: string,
  currency: string,
  bucketIso: string,
): Promise<{
  total_bet: bigint
  total_win: bigint
  rounds: bigint
  rolled_back_bet_total: bigint
  rolled_back_win_total: bigint
}> {
  const r = (await db.execute(sql`
    SELECT ${RTP_METRIC_COLS_USER}
    FROM actions
    WHERE user_id = ${userId} AND currency = ${currency}
      AND date_trunc('hour', created_at AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
          = ${bucketIso}::timestamptz
  `)) as { rows: Record<string, unknown>[] }
  const row = r.rows[0]
  return {
    total_bet: BigInt(String(row.total_bet)),
    total_win: BigInt(String(row.total_win)),
    rounds: BigInt(String(row.rounds)),
    rolled_back_bet_total: BigInt(String(row.rolled_back_bet_total)),
    rolled_back_win_total: BigInt(String(row.rolled_back_win_total)),
  }
}

interface RollupRow {
  total_bet: bigint
  total_win: bigint
  rounds: bigint
  rolled_back_bet_total: bigint
  rolled_back_win_total: bigint
}

async function userBucketRow(
  userId: string,
  currency: string,
  bucketIso: string,
): Promise<RollupRow | null> {
  const r = (await db.execute(sql`
    SELECT total_bet, total_win, rounds, rolled_back_bet_total, rolled_back_win_total
    FROM rtp_user_bucket
    WHERE user_id = ${userId} AND currency = ${currency}
      AND bucket = ${bucketIso}::timestamptz
  `)) as { rows: Record<string, unknown>[] }
  if (r.rows.length === 0) return null
  const row = r.rows[0]
  return {
    total_bet: BigInt(String(row.total_bet)),
    total_win: BigInt(String(row.total_win)),
    rounds: BigInt(String(row.rounds)),
    rolled_back_bet_total: BigInt(String(row.rolled_back_bet_total)),
    rolled_back_win_total: BigInt(String(row.rolled_back_win_total)),
  }
}

async function casinoBucketRow(currency: string, bucketIso: string): Promise<RollupRow | null> {
  const r = (await db.execute(sql`
    SELECT total_bet, total_win, rounds, rolled_back_bet_total, rolled_back_win_total
    FROM rtp_casino_bucket
    WHERE currency = ${currency} AND bucket = ${bucketIso}::timestamptz
  `)) as { rows: Record<string, unknown>[] }
  if (r.rows.length === 0) return null
  const row = r.rows[0]
  return {
    total_bet: BigInt(String(row.total_bet)),
    total_win: BigInt(String(row.total_win)),
    rounds: BigInt(String(row.rounds)),
    rolled_back_bet_total: BigInt(String(row.rolled_back_bet_total)),
    rolled_back_win_total: BigInt(String(row.rolled_back_win_total)),
  }
}

async function casinoRawBucket(currency: string, bucketIso: string): Promise<RollupRow> {
  const r = (await db.execute(sql`
    SELECT ${RTP_METRIC_COLS_CASINO}
    FROM actions
    WHERE currency = ${currency}
      AND date_trunc('hour', created_at AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
          = ${bucketIso}::timestamptz
  `)) as { rows: Record<string, unknown>[] }
  const row = r.rows[0]
  return {
    total_bet: BigInt(String(row.total_bet)),
    total_win: BigInt(String(row.total_win)),
    rounds: BigInt(String(row.rounds)),
    rolled_back_bet_total: BigInt(String(row.rolled_back_bet_total)),
    rolled_back_win_total: BigInt(String(row.rolled_back_win_total)),
  }
}

// Opts with a 0 statement-timeout lag + 0 margin so created_at "now" rows are
// inside the window the instant they are seeded (the tests control all timing;
// the lag exists for prod commit-visibility skew, irrelevant to seeded fixtures
// with explicit past timestamps).
const OPTS = { statementTimeoutMs: 0, safetyMarginMs: 0 }

describe('rtp_refresh_applied_bet_win_same_bucket', () => {
  test('single_user_one_bucket_totals_rounds_match_raw', async () => {
    const u = uid()
    // HOUR_A (10:00) + HOUR_A2 (10:42) are the SAME UTC hour → still ONE
    // bucket (the multiple-rows-same-hour collapse the amendment preserves).
    await resetRollup([acct(u)], [bet(u, 'g1', 1000n, HOUR_A), win(u, 'g1', 950n, HOUR_A2)])
    const res = await refreshRtpRollup(db, OPTS)
    expect(res.skipped).toBe(false)
    expect(res.affectedUserBuckets).toBe(1)
    expect(res.affectedCasinoBuckets).toBe(1)

    const ud = await userBucketRow(u, 'USD', BUCKET_A)
    expect(ud).toEqual(await rawUserBucket(u, 'USD', BUCKET_A))
    expect(ud).toEqual({
      total_bet: 1000n,
      total_win: 950n,
      rounds: 1n,
      rolled_back_bet_total: 0n,
      rolled_back_win_total: 0n,
    })

    const cd = await casinoBucketRow('USD', BUCKET_A)
    expect(cd).toEqual(await casinoRawBucket('USD', BUCKET_A))
  })

  test('same_day_different_hours_split_into_separate_buckets', async () => {
    const u = uid()
    // HOUR_A (10:00) and HOUR_AX (22:30) — SAME calendar day, DIFFERENT UTC
    // hour. Under day bucketing these collapsed into one row; under hour
    // bucketing they are TWO separate buckets (the point of the amendment).
    await resetRollup([acct(u)], [bet(u, 'g1', 1000n, HOUR_A), bet(u, 'g2', 700n, HOUR_AX)])
    const res = await refreshRtpRollup(db, OPTS)
    expect(res.skipped).toBe(false)
    expect(res.affectedUserBuckets).toBe(2)
    expect(res.affectedCasinoBuckets).toBe(2)

    const a = await userBucketRow(u, 'USD', BUCKET_A)
    expect(a).toEqual(await rawUserBucket(u, 'USD', BUCKET_A))
    expect(a).toEqual({
      total_bet: 1000n,
      total_win: 0n,
      rounds: 1n,
      rolled_back_bet_total: 0n,
      rolled_back_win_total: 0n,
    })
    const ax = await userBucketRow(u, 'USD', BUCKET_AX)
    expect(ax).toEqual(await rawUserBucket(u, 'USD', BUCKET_AX))
    expect(ax).toEqual({
      total_bet: 700n,
      total_win: 0n,
      rounds: 1n,
      rolled_back_bet_total: 0n,
      rolled_back_win_total: 0n,
    })
    // The two hour buckets are distinct rows; neither aliases the other.
    expect(BUCKET_A).not.toBe(BUCKET_AX)
    expect(await casinoBucketRow('USD', BUCKET_A)).toEqual(await casinoRawBucket('USD', BUCKET_A))
    expect(await casinoBucketRow('USD', BUCKET_AX)).toEqual(await casinoRawBucket('USD', BUCKET_AX))
  })
})

describe('rtp_refresh_multi_bucket_multi_user_multi_currency', () => {
  test('every_user_bucket_and_casino_bucket_equals_raw', async () => {
    const a = uid()
    const b = uid()
    await resetRollup(
      [acct(a, 'USD'), acct(b, 'USD'), acct(b, 'EUR')],
      [
        bet(a, 'a1', 100n, HOUR_A),
        win(a, 'a1', 80n, HOUR_A),
        bet(a, 'a2', 200n, HOUR_B),
        bet(b, 'b1', 300n, HOUR_A, 'applied', 'USD'),
        bet(b, 'b2', 400n, HOUR_C, 'applied', 'EUR'),
        win(b, 'b2', 500n, HOUR_C, 'applied', 'EUR'),
      ],
    )
    const res = await refreshRtpRollup(db, OPTS)
    expect(res.skipped).toBe(false)

    for (const [user, cur, bkt] of [
      [a, 'USD', BUCKET_A],
      [a, 'USD', BUCKET_B],
      [b, 'USD', BUCKET_A],
      [b, 'EUR', BUCKET_C],
    ] as const) {
      expect(await userBucketRow(user, cur, bkt)).toEqual(await rawUserBucket(user, cur, bkt))
    }
    for (const [cur, bkt] of [
      ['USD', BUCKET_A],
      ['USD', BUCKET_B],
      ['EUR', BUCKET_C],
    ] as const) {
      expect(await casinoBucketRow(cur, bkt)).toEqual(await casinoRawBucket(cur, bkt))
    }
  })
})

describe('rtp_refresh_same_bucket_rolled_back', () => {
  test('rolled_back_bet_and_win_excluded_from_totals_tracked_separately', async () => {
    const u = uid()
    await resetRollup(
      [acct(u)],
      [
        bet(u, 'g1', 1000n, HOUR_A, 'applied'),
        win(u, 'g1', 900n, HOUR_A, 'applied'),
        bet(u, 'g2', 500n, HOUR_A, 'rolled_back'),
        win(u, 'g3', 700n, HOUR_A, 'rolled_back'),
      ],
    )
    await refreshRtpRollup(db, OPTS)
    const ud = await userBucketRow(u, 'USD', BUCKET_A)
    expect(ud).toEqual(await rawUserBucket(u, 'USD', BUCKET_A))
    expect(ud).toEqual({
      total_bet: 1000n, // rolled-back 500 excluded
      total_win: 900n, // rolled-back 700 excluded
      rounds: 1n, // only g1 has an APPLIED bet
      rolled_back_bet_total: 500n,
      rolled_back_win_total: 700n,
    })
  })

  test('window_with_only_excluded_statuses_writes_no_rollup_row', async () => {
    const u = uid()
    await resetRollup(
      [acct(u)],
      [
        bet(u, 'g1', 100n, HOUR_A, 'rejected'),
        bet(u, 'g2', 100n, HOUR_A, 'noop_matched_pre_rollback'),
        {
          userId: u,
          currency: 'USD',
          actionType: 'rollback',
          amount: null,
          gameId: 'g3',
          originalActionId: randomUUID(),
          status: 'pre_rollback_pending',
          createdAt: HOUR_A,
        },
      ],
    )
    // The (user,currency,bucket) key IS staged (rows exist in the window) but
    // every row is an excluded status / rollback action_type, so the recompute
    // HAVING gate (mirroring the raw query's `status IN ('applied',
    // 'rolled_back') AND action_type IN ('bet','win')` predicate) emits NO
    // group ⇒ NO rollup row is written. This matches the raw query exactly,
    // which omits such a (user,currency,bucket) entirely (D44 §16). The worker
    // still succeeds without error. (HAVING is bucket-agnostic — unchanged by
    // the hourly amendment; this is the s26 phantom-row guard.)
    const res = await refreshRtpRollup(db, OPTS)
    expect(res.skipped).toBe(false)
    expect(res.affectedUserBuckets).toBe(0)
    expect(res.affectedCasinoBuckets).toBe(0)

    expect(await userBucketRow(u, 'USD', BUCKET_A)).toBeNull()
    expect(await casinoBucketRow('USD', BUCKET_A)).toBeNull()
  })
})

describe('rtp_refresh_cross_bucket_rollback', () => {
  test('rollback_in_later_bucket_reclassifies_earlier_rolled_up_bucket', async () => {
    const u = uid()
    const betId = randomUUID()
    // 1. Bucket A: an applied bet + win (both BACKDATED to HOUR_A). Refresh
    //    #1 rolls bucket A up as applied; cutoff advances PAST it ("sealed").
    //    Cross-day is ALSO cross-hour now, so this is the cross-bucket
    //    reclassification path (the rollback target lives in an earlier,
    //    already-rolled-up UTC-hour bucket — source (b) of stageAffectedKeys).
    await resetRollup(
      [acct(u)],
      [
        { ...bet(u, 'gx', 600n, HOUR_A, 'applied'), actionId: betId },
        win(u, 'gx', 540n, HOUR_A, 'applied'),
      ],
    )
    const r1 = await refreshRtpRollup(db, OPTS)
    expect(r1.skipped).toBe(false)
    const after1 = await userBucketRow(u, 'USD', BUCKET_A)
    expect(after1).toEqual({
      total_bet: 600n,
      total_win: 540n,
      rounds: 1n,
      rolled_back_bet_total: 0n,
      rolled_back_win_total: 0n,
    })

    // After refresh #1 the cutoff jumped to ≈now (lag 0), sealing bucket A. To
    // test the cross-bucket reclassification DETERMINISTICALLY (no wall-clock
    // race on the few-ms-wide window a freshly-inserted row would need), pin
    // the cutoff to a known instant T0, then seed the rollback row with a
    // created_at provably inside (T0, now]. The worker reads cutoff from
    // state, so this fully controls which window the rollback row lands in.
    const T0 = new Date('2026-03-10T00:00:00Z') // > bucket A, < real now
    const RB_AT = new Date('2026-03-11T00:00:00Z') // in (T0, now] window
    await db.execute(
      sql`UPDATE rtp_refresh_state SET cutoff = ${T0.toISOString()}::timestamptz WHERE id = 1`,
    )

    // 2. The bet is rolled back: its status flips to rolled_back (markRolledBack
    //    only changes status — created_at stays on HOUR_A, D44 §9) AND a NEW
    //    rollback row lands at RB_AT (inside window #2, a far later UTC hour).
    //    Its target (the bet) still buckets in the earlier already-rolled-up
    //    bucket A.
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

    // 3. Refresh #2: the rollback row (in window) joins to its target, whose
    //    bucket A is the earlier already-rolled-up UTC-hour bucket — the
    //    worker must re-recompute bucket A via the rollback→target join
    //    (source b, hour-bucketed on the target's created_at).
    const r2 = await refreshRtpRollup(db, OPTS)
    expect(r2.skipped).toBe(false)

    const afterA = await userBucketRow(u, 'USD', BUCKET_A)
    expect(afterA).toEqual(await rawUserBucket(u, 'USD', BUCKET_A))
    expect(afterA).toEqual({
      total_bet: 0n, // bet no longer applied
      total_win: 540n,
      rounds: 0n, // the only applied bet is gone
      rolled_back_bet_total: 600n, // surfaced here, bucketed on the target's hour
      rolled_back_win_total: 0n,
    })
    // Casino bucket A mirrors.
    expect(await casinoBucketRow('USD', BUCKET_A)).toEqual(await casinoRawBucket('USD', BUCKET_A))
  })
})

describe('rtp_refresh_idempotency', () => {
  test('second_call_with_no_new_actions_is_noop', async () => {
    const u = uid()
    await resetRollup([acct(u)], [bet(u, 'g1', 100n, HOUR_A), win(u, 'g1', 90n, HOUR_A)])
    const r1 = await refreshRtpRollup(db, OPTS)
    expect(r1.skipped).toBe(false)
    const snap1 = await userBucketRow(u, 'USD', BUCKET_A)

    // Second call: no NEW actions since cutoff#1. The window (cutoff#1, now]
    // is empty so nothing is recomputed and the rollup data is unchanged.
    // (cutoff itself may advance a few ms of wall-clock — harmless: the
    // recompute-overwrite model is idempotent over an empty key set.)
    const r2 = await refreshRtpRollup(db, OPTS)
    expect(r2.skipped).toBe(false)
    expect(r2.affectedUserBuckets).toBe(0)
    expect(r2.affectedCasinoBuckets).toBe(0)
    expect(r2.cutoffNew.getTime()).toBeGreaterThanOrEqual(r1.cutoffNew.getTime())
    expect(await userBucketRow(u, 'USD', BUCKET_A)).toEqual(snap1)

    // Deterministic true no-op branch: pin cutoff into the FUTURE so
    // new_cutoff (= now − lag) <= cutoff → step 5 short-circuits, cutoff
    // unchanged, data unchanged.
    const future = new Date(Date.now() + 3_600_000)
    await db.execute(
      sql`UPDATE rtp_refresh_state SET cutoff = ${future.toISOString()}::timestamptz WHERE id = 1`,
    )
    const r3 = await refreshRtpRollup(db, OPTS)
    expect(r3.skipped).toBe(false)
    expect(r3.affectedUserBuckets).toBe(0)
    expect(r3.cutoffNew.getTime()).toBe(future.getTime())
    expect(await userBucketRow(u, 'USD', BUCKET_A)).toEqual(snap1)
  })

  test('rerun_over_same_window_overwrites_not_doubles', async () => {
    // Force the worker to re-process the SAME rows twice (reset the cutoff back
    // to epoch between runs). Recompute-overwrite ⇒ totals are NOT doubled.
    const u = uid()
    await resetRollup([acct(u)], [bet(u, 'g1', 100n, HOUR_A), win(u, 'g1', 90n, HOUR_A)])
    await refreshRtpRollup(db, OPTS)
    await db.execute(
      sql`UPDATE rtp_refresh_state SET cutoff = '1970-01-01 00:00:00+00' WHERE id = 1`,
    )
    await refreshRtpRollup(db, OPTS)
    expect(await userBucketRow(u, 'USD', BUCKET_A)).toEqual({
      total_bet: 100n,
      total_win: 90n,
      rounds: 1n,
      rolled_back_bet_total: 0n,
      rolled_back_win_total: 0n,
    })
  })
})

describe('rtp_refresh_advisory_lock', () => {
  test('lock_held_elsewhere_returns_skipped_result', async () => {
    const u = uid()
    await resetRollup([acct(u)], [bet(u, 'g1', 100n, HOUR_A)])

    // Hold the SAME advisory lock on a separate session-scoped connection.
    const blocker = makeDb({ connectionString: TEST_DB_URL })
    try {
      const LOCK_KEY = 0x52545031
      await blocker.db.execute(sql`SELECT pg_advisory_lock(${LOCK_KEY})`)
      const res = await refreshRtpRollup(db, { ...OPTS, advisoryLockKey: LOCK_KEY })
      expect(res.skipped).toBe(true)
      expect(res.affectedUserBuckets).toBe(0)
      expect(res.rowsProcessed).toBe(0)
      // cutoff unchanged → no rollup written.
      expect(await userBucketRow(u, 'USD', BUCKET_A)).toBeNull()
      await blocker.db.execute(sql`SELECT pg_advisory_unlock(${LOCK_KEY})`)
    } finally {
      await blocker.pool.end()
    }
  })
})

describe('rtp_refresh_backfill', () => {
  test('chunked_backfill_equals_single_window_refresh', async () => {
    // Spread rows across 3 distinct UTC hours (also distinct days); backfill
    // must chunk by created_at and still produce a rollup byte-identical to a
    // single-window refresh.
    const u1 = uid()
    const u2 = uid()
    const rows: SeedActionRow[] = [
      bet(u1, 'g-a', 100n, HOUR_A),
      win(u1, 'g-a', 95n, HOUR_A),
      bet(u1, 'g-b', 200n, HOUR_B),
      bet(u2, 'g-c', 300n, HOUR_B, 'rolled_back'),
      bet(u2, 'g-d', 400n, HOUR_C),
      win(u2, 'g-d', 360n, HOUR_C),
    ]
    await resetRollup([acct(u1), acct(u2)], rows)

    // Reference: a single non-backfill refresh.
    const ref = await refreshRtpRollup(db, OPTS)
    expect(ref.skipped).toBe(false)
    const refSnap = new Map<string, RollupRow | null>()
    for (const [user, bkt] of [
      [u1, BUCKET_A],
      [u1, BUCKET_B],
      [u2, BUCKET_B],
      [u2, BUCKET_C],
    ] as const) {
      refSnap.set(`${user}|${bkt}`, await userBucketRow(user, 'USD', bkt))
    }

    // Wipe rollup + reset cutoff, then run the CHUNKED backfill over the same
    // data. Result must be identical.
    await db.execute(sql`TRUNCATE rtp_user_bucket, rtp_casino_bucket`)
    await db.execute(
      sql`UPDATE rtp_refresh_state SET cutoff = '1970-01-01 00:00:00+00', backfilled = false WHERE id = 1`,
    )
    const bf = await refreshRtpRollup(db, { ...OPTS, backfill: true })
    expect(bf.skipped).toBe(false)

    for (const [user, bkt] of [
      [u1, BUCKET_A],
      [u1, BUCKET_B],
      [u2, BUCKET_B],
      [u2, BUCKET_C],
    ] as const) {
      const got = await userBucketRow(user, 'USD', bkt)
      expect(got).toEqual(refSnap.get(`${user}|${bkt}`))
      expect(got).toEqual(await rawUserBucket(user, 'USD', bkt))
      expect(await casinoBucketRow('USD', bkt)).toEqual(await casinoRawBucket('USD', bkt))
    }
  })

  test('multi_chunk_backfill_re_creates_temp_table_and_equals_raw', async () => {
    // FIX M1: span MORE than BACKFILL_CHUNK_DAYS (=7) so the backfill loop
    // iterates ≥3 chunks and actually re-CREATEs the _rtp_affected temp table
    // between chunks (the single-chunk test above never exercises the
    // re-CREATE path). 16-day span: minTs-1ms seed →
    //   chunk1 ≈ days [0, 7], chunk2 ≈ (7, 14], chunk3 ≈ (14, 16].
    // The chunk unit stays day-sized (it only bounds the per-statement scan)
    // while the ROLLUP buckets by UTC hour — each Dn is a distinct UTC hour so
    // each is its own bucket. A rolled_back row sits on day ~10 (chunk 2 — a
    // NON-first chunk) so the rolled-back FILTER is exercised after a
    // temp-table re-CREATE.
    const u1 = uid()
    const u2 = uid()
    // 2026-03-02 .. 2026-03-18 (16 calendar days apart, distinct UTC hours).
    const D0 = new Date('2026-03-02T10:00:00Z') // chunk 1
    const D1 = new Date('2026-03-04T09:00:00Z') // chunk 1
    const D5 = new Date('2026-03-07T11:00:00Z') // chunk 1 (≈ day 5)
    const D9 = new Date('2026-03-11T08:00:00Z') // chunk 2 (≈ day 9) — non-first
    const D10 = new Date('2026-03-12T15:00:00Z') // chunk 2 (≈ day 10) rolled_back
    const D15 = new Date('2026-03-17T12:00:00Z') // chunk 3 (≈ day 15)
    const rows: SeedActionRow[] = [
      bet(u1, 'm-a', 100n, D0),
      win(u1, 'm-a', 95n, D0),
      bet(u1, 'm-b', 200n, D1),
      bet(u2, 'm-c', 300n, D5),
      win(u2, 'm-c', 270n, D5),
      bet(u1, 'm-d', 400n, D9),
      bet(u2, 'm-e', 500n, D10, 'rolled_back'), // rolled_back on a non-first chunk
      win(u2, 'm-e', 480n, D10, 'rolled_back'),
      bet(u2, 'm-f', 600n, D15),
      win(u2, 'm-f', 540n, D15),
    ]
    await resetRollup([acct(u1), acct(u2)], rows)

    const bf = await refreshRtpRollup(db, { ...OPTS, backfill: true })
    expect(bf.skipped).toBe(false)

    // Every (user,cur,bucket) AND (cur,bucket) cell must equal an independent
    // raw oracle — proving the multi-chunk re-CREATE path stays byte-identical
    // under hour bucketing. Expected bucket = the UTC-hour-start of each Dn
    // (hourBucketOf — the same UTC-hour-trunc rule the worker uses).
    for (const [user, when] of [
      [u1, D0],
      [u1, D1],
      [u2, D5],
      [u1, D9],
      [u2, D10], // the rolled_back-only bucket (chunk 2)
      [u2, D15],
    ] as const) {
      const bkt = hourBucketOf(when)
      expect(await userBucketRow(user, 'USD', bkt)).toEqual(await rawUserBucket(user, 'USD', bkt))
    }
    for (const when of [D0, D1, D5, D9, D10, D15]) {
      const bkt = hourBucketOf(when)
      expect(await casinoBucketRow('USD', bkt)).toEqual(await casinoRawBucket('USD', bkt))
    }
    // Spot-check the cross-chunk rolled_back bucket: zero applied totals, the
    // rolled-back amounts tracked separately.
    expect(await userBucketRow(u2, 'USD', hourBucketOf(D10))).toEqual({
      total_bet: 0n,
      total_win: 0n,
      rounds: 0n,
      rolled_back_bet_total: 500n,
      rolled_back_win_total: 480n,
    })
  })
})

describe('rtp_refresh_empty_db', () => {
  test('backfill_over_zero_actions_is_clean_noop_with_advanced_cutoff', async () => {
    // FIX M7 (a): backfill with NO actions rows. The MIN(created_at) probe
    // returns NULL → the chunk loop never runs, nothing is staged/written, but
    // the run is NOT skipped and the cutoff still advances (liveness).
    const u = uid()
    await resetRollup([acct(u)], []) // account seeded, ZERO actions
    const before = await db.execute(sql`SELECT cutoff FROM rtp_refresh_state WHERE id = 1`)
    const r = await refreshRtpRollup(db, { ...OPTS, backfill: true })
    expect(r.skipped).toBe(false)
    expect(r.rowsProcessed).toBe(0)
    expect(r.affectedUserBuckets).toBe(0)
    expect(r.affectedCasinoBuckets).toBe(0)
    // No rollup rows written at all.
    const ucount = await db.execute(sql`SELECT COUNT(*)::int AS n FROM rtp_user_bucket`)
    const ccount = await db.execute(sql`SELECT COUNT(*)::int AS n FROM rtp_casino_bucket`)
    expect(Number((ucount as { rows: { n: number }[] }).rows[0].n)).toBe(0)
    expect(Number((ccount as { rows: { n: number }[] }).rows[0].n)).toBe(0)
    // Cutoff advanced past the epoch reset.
    const oldCutoff = new Date(String((before as { rows: { cutoff: string }[] }).rows[0].cutoff))
    expect(r.cutoffNew.getTime()).toBeGreaterThan(oldCutoff.getTime())
    expect(r.cutoffNew.getTime()).toBeGreaterThan(r.cutoffOld.getTime())
  })

  test('incremental_empty_actions_non_empty_window_recompute_skipped', async () => {
    // FIX M7 (b): incremental refresh, actions table empty but the window
    // (cutoff=epoch, now] is non-empty (a wide time range). Nothing to stage →
    // recompute skipped, zero rows written, no error, cutoff advances.
    const u = uid()
    await resetRollup([acct(u)], []) // ZERO actions; cutoff pinned to epoch
    const r = await refreshRtpRollup(db, OPTS) // incremental (no backfill)
    expect(r.skipped).toBe(false)
    expect(r.rowsProcessed).toBe(0)
    expect(r.affectedUserBuckets).toBe(0)
    expect(r.affectedCasinoBuckets).toBe(0)
    const ucount = await db.execute(sql`SELECT COUNT(*)::int AS n FROM rtp_user_bucket`)
    expect(Number((ucount as { rows: { n: number }[] }).rows[0].n)).toBe(0)
    expect(r.cutoffNew.getTime()).toBeGreaterThan(r.cutoffOld.getTime())
  })
})

// Type-only assertion: the exported RefreshResult shape is stable for the
// later read-path / boot tasks.
describe('rtp_refresh_result_shape', () => {
  test('exposes_documented_fields', async () => {
    const u = uid()
    await resetRollup([acct(u)], [bet(u, 'g1', 100n, HOUR_A)])
    const r: RefreshResult = await refreshRtpRollup(db, OPTS)
    expect(typeof r.skipped).toBe('boolean')
    expect(typeof r.rowsProcessed).toBe('number')
    expect(typeof r.affectedUserBuckets).toBe('number')
    expect(typeof r.affectedCasinoBuckets).toBe('number')
    expect(r.cutoffOld).toBeInstanceOf(Date)
    expect(r.cutoffNew).toBeInstanceOf(Date)
    expect(r.lastRefreshAt).toBeInstanceOf(Date)
  })
})
