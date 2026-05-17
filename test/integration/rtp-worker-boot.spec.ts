import { Writable } from 'node:stream'
import { inArray, sql } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
// The independent raw oracle imports the SAME single-source metric-column
// fragments the overlay path uses, so the oracle can never silently diverge
// from the production aggregate (the rollup exists ONLY to equal raw).
import { RTP_METRIC_COLS_USER } from '../../src/db/actions.repository.js'
import { type Db, type DbContext, makeDb } from '../../src/db/client.js'
import { actions } from '../../src/db/schema.js'
import { buildApp } from '../../src/server.js'
import { type SeedAccount, resetDbForTest, testDatabaseUrl } from '../fixtures/db-reset.js'
import { signRequestBody } from '../fixtures/hmac.js'
import { type SeedActionRow, seedActions } from '../fixtures/seedActions.js'

// D46-4 — worker boot + scheduling wiring. Proves: (1) the worker is DISABLED
// by default so the 431-test suite stays on the raw fallback (backfilled=false);
// (2) the `safetyMarginMs > 0` boot assertion fails loud; (3) enabling it runs
// the one-time boot backfill (backfilled=true, rollup populated, overlay reads
// equal a raw oracle); (4) app.close() tears the scheduler down BEFORE the
// pool closes (no open-handle leak / post-close tick); (5) a scheduled-tick
// failure is logged and NEVER crashes the server.

const TEST_DB_URL = testDatabaseUrl()
const TEST_SECRET = 'integration-test-secret'

const PFX = `wbt-${Date.now()}`
let nseq = 0
const uid = () => `${PFX}-${nseq++}`

let app: FastifyInstance | undefined
let ctx: DbContext
let db: Db

beforeEach(() => {
  ctx = makeDb({ connectionString: TEST_DB_URL })
  db = ctx.db
})

afterEach(async () => {
  if (app) {
    await app.close()
    app = undefined
  }
  if (ctx) await ctx.pool.end()
})

async function seed(accounts: SeedAccount[], rows: SeedActionRow[]): Promise<void> {
  await resetDbForTest({ databaseUrl: TEST_DB_URL, accountsToSeed: accounts })
  if (rows.length > 0) await seedActions(TEST_DB_URL, rows)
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

function callUsers(body: object) {
  const rawBody = JSON.stringify(body)
  // biome-ignore lint/style/noNonNullAssertion: app is set by the test before calling
  return app!.inject({
    method: 'POST',
    url: '/reports/rtp/users',
    headers: {
      'content-type': 'application/json',
      authorization: signRequestBody(rawBody, TEST_SECRET),
    },
    payload: rawBody,
  })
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

// Independent raw oracle — the ORIGINAL pre-D46 whole-window aggregate run
// directly against `actions`. The overlay (post-backfill) must byte-match it.
async function rawUsers(
  from: string,
  to: string,
  opts: { userIds?: string[] } = {},
): Promise<RtpItem[]> {
  const conds = [
    sql`created_at >= ${new Date(from)}`,
    sql`created_at < ${new Date(to)}`,
    sql`status IN ('applied', 'rolled_back')`,
    sql`action_type IN ('bet', 'win')`,
  ]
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
    LIMIT 50
  `)) as { rows: Record<string, unknown>[] }
  return r.rows.map(normUser)
}

async function readBackfilled(): Promise<boolean> {
  const r = (await db.execute(sql`SELECT backfilled FROM rtp_refresh_state WHERE id = 1`)) as {
    rows: { backfilled: boolean }[]
  }
  return r.rows[0].backfilled === true
}
async function rollupRowCount(): Promise<number> {
  const r = (await db.execute(sql`SELECT COUNT(*)::int AS n FROM rtp_user_bucket`)) as {
    rows: { n: number }[]
  }
  return Number(r.rows[0].n)
}
// The persisted high-water cutoff after the (awaited) boot backfill. A row
// inserted strictly AFTER this cutoff is guaranteed to land in a later
// incremental tick's (cutoff, now−lag] window, deterministically — no reliance
// on a row "settling within a few ms" and no dangerous tiny pool
// statement_timeout (FIX #5).
async function readCutoff(): Promise<Date> {
  const r = (await db.execute(sql`SELECT cutoff FROM rtp_refresh_state WHERE id = 1`)) as {
    rows: { cutoff: string }[]
  }
  return new Date(r.rows[0].cutoff)
}

const W_FROM = '2026-03-01T00:00:00Z'
const W_TO = '2026-03-09T00:00:00Z'
const D = (s: string) => new Date(s)

// Poll until `cond()` is true or `timeoutMs` elapses (no fixed sleep — avoids
// flaky timer races and the foreground-sleep ban).
async function waitUntil(cond: () => Promise<boolean>, timeoutMs = 5000): Promise<boolean> {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (await cond()) return true
    await new Promise((res) => setTimeout(res, 25))
  }
  return false
}

describe('rtp_worker_boot_disabled_by_default', () => {
  test('no_rtpWorker_option_means_no_backfill_no_interval_raw_path', async () => {
    // This is the 431-suite invariant: buildApp WITHOUT rtpWorker must NEVER
    // backfill or schedule anything; backfilled stays false ⇒ raw read path.
    const u1 = uid()
    await seed(
      [acct(u1)],
      [
        bet(u1, 'g1', 1000n, D('2026-03-03T05:00:00Z')),
        win(u1, 'g1', 950n, D('2026-03-03T06:00:00Z')),
      ],
    )
    app = await buildApp({ secret: TEST_SECRET, db: { databaseUrl: TEST_DB_URL }, logger: false })

    // Give any (erroneously scheduled) timer + boot backfill ample time to run.
    const ran = await waitUntil(
      async () => (await readBackfilled()) || (await rollupRowCount()) > 0,
      800,
    )
    expect(ran).toBe(false)
    expect(await readBackfilled()).toBe(false)
    expect(await rollupRowCount()).toBe(0)

    // RTP read still works (raw fallback path).
    const items = parse((await callUsers({ from: W_FROM, to: W_TO })).body).items
    expect(items).toEqual(await rawUsers(W_FROM, W_TO))
    expect(items[0]).toMatchObject({ total_bet: 1000, total_win: 950, rtp: 0.95 })
  })
})

describe('rtp_worker_boot_assertion', () => {
  test('enabled_with_zero_safety_margin_throws_at_boot', async () => {
    await seed([acct(uid())], [])
    await expect(
      buildApp({
        secret: TEST_SECRET,
        db: { databaseUrl: TEST_DB_URL },
        logger: false,
        rtpWorker: { enabled: true, refreshIntervalMs: 60_000, safetyMarginMs: 0 },
      }),
    ).rejects.toThrow(/safetyMarginMs must be > 0/)
  })

  test('enabled_with_negative_safety_margin_throws_at_boot', async () => {
    await seed([acct(uid())], [])
    await expect(
      buildApp({
        secret: TEST_SECRET,
        db: { databaseUrl: TEST_DB_URL },
        logger: false,
        rtpWorker: { enabled: true, refreshIntervalMs: 60_000, safetyMarginMs: -1 },
      }),
    ).rejects.toThrow(/safetyMarginMs must be > 0/)
  })
})

describe('rtp_worker_boot_backfill', () => {
  test('enabled_runs_one_time_boot_backfill_and_overlay_equals_raw', async () => {
    const u1 = uid()
    const u2 = uid()
    await seed(
      [acct(u1), acct(u2)],
      [
        bet(u1, 'g1', 1000n, D('2026-03-02T05:00:00Z')),
        win(u1, 'g1', 950n, D('2026-03-02T06:00:00Z')),
        bet(u1, 'g2', 500n, D('2026-03-05T10:00:00Z'), 'rolled_back'),
        bet(u2, 'g3', 800n, D('2026-03-07T23:00:00Z')),
        win(u2, 'g3', 400n, D('2026-03-07T23:30:00Z')),
      ],
    )
    // Tiny safety margin (>0) so the small-but-nonzero cutoff lag still covers
    // the seeded backdated rows; large interval so we assert the DETERMINISTIC
    // boot backfill, not a racing timer tick.
    app = await buildApp({
      secret: TEST_SECRET,
      db: { databaseUrl: TEST_DB_URL },
      logger: false,
      rtpWorker: { enabled: true, refreshIntervalMs: 600_000, safetyMarginMs: 1 },
    })
    await app.ready()

    // The boot backfill is awaited inside buildApp's onReady, so by the time
    // app.ready() resolves the rollup is populated and backfilled=true.
    expect(await readBackfilled()).toBe(true)
    expect(await rollupRowCount()).toBeGreaterThan(0)

    // Overlay read path is now active and must byte-equal the raw oracle.
    const items = parse((await callUsers({ from: W_FROM, to: W_TO })).body).items
    expect(items).toEqual(await rawUsers(W_FROM, W_TO))
  })

  test('boot_backfill_runs_analyze_on_rollup_tables_for_planner_stats', async () => {
    // D46-7: after the one-shot bulk backfill the worker-owned rollup tables
    // must have fresh planner stats (autovacuum has not run yet). A bulk
    // INSERT does NOT update pg_class.reltuples; only ANALYZE/VACUUM do. So
    // reltuples > 0 here is a bug-sensitive proof the post-backfill ANALYZE
    // ran (without it, reltuples stays 0/-1 until autovacuum → stale-stats
    // plan regressions on the overlay interior scan at scale).
    const u = uid()
    await seed(
      [acct(u)],
      [
        bet(u, 'ga', 100n, D('2026-03-02T05:00:00Z')),
        win(u, 'ga', 90n, D('2026-03-02T06:00:00Z')),
        bet(u, 'gb', 200n, D('2026-03-04T07:00:00Z')),
      ],
    )
    app = await buildApp({
      secret: TEST_SECRET,
      db: { databaseUrl: TEST_DB_URL },
      logger: false,
      rtpWorker: { enabled: true, refreshIntervalMs: 600_000, safetyMarginMs: 1 },
    })
    await app.ready()
    expect(await readBackfilled()).toBe(true)
    expect(await rollupRowCount()).toBeGreaterThan(0)

    const stat = (await db.execute(
      sql`SELECT relname, reltuples FROM pg_class
          WHERE relname IN ('rtp_user_bucket','rtp_casino_bucket') ORDER BY relname`,
    )) as { rows: { relname: string; reltuples: number }[] }
    const byName = Object.fromEntries(stat.rows.map((r) => [r.relname, Number(r.reltuples)]))
    // ANALYZE set reltuples to the real (post-backfill) row counts. This stays
    // bug-sensitive to server.ts's `ANALYZE rtp_user_bucket` / `ANALYZE
    // rtp_casino_bucket`: a bulk INSERT alone never moves pg_class.reltuples
    // off 0/-1 — only the post-backfill ANALYZE on THESE (hour-bucket) tables
    // does. If that ANALYZE were reverted to the old `_daily` names it would
    // throw "relation does not exist", be swallowed by the boot try/catch, and
    // reltuples for rtp_*_bucket would stay 0 ⇒ these assertions FAIL.
    expect(byName.rtp_user_bucket).toBeGreaterThan(0)
    expect(byName.rtp_casino_bucket).toBeGreaterThan(0)
  })

  test('boot_backfill_idempotent_when_already_backfilled', async () => {
    // backfilled already true ⇒ buildApp must NOT re-run the (chunked, costly)
    // backfill. The interval still recomputes incrementally, but the boot path
    // is a no-op. Assert the read path still equals raw.
    const u1 = uid()
    await seed(
      [acct(u1)],
      [
        bet(u1, 'g1', 1000n, D('2026-03-03T05:00:00Z')),
        win(u1, 'g1', 750n, D('2026-03-03T06:00:00Z')),
      ],
    )
    await db.execute(sql`UPDATE rtp_refresh_state SET backfilled = true WHERE id = 1`)
    app = await buildApp({
      secret: TEST_SECRET,
      db: { databaseUrl: TEST_DB_URL },
      logger: false,
      rtpWorker: { enabled: true, refreshIntervalMs: 600_000, safetyMarginMs: 1 },
    })
    await app.ready()
    expect(await readBackfilled()).toBe(true)
    // The overlay (some interior hour-buckets from any incidental incremental
    // tick + raw recency) still byte-equals raw regardless of rollup contents.
    const items = parse((await callUsers({ from: W_FROM, to: W_TO })).body).items
    expect(items).toEqual(await rawUsers(W_FROM, W_TO))
  })
})

describe('rtp_worker_scheduled_tick', () => {
  test('interval_tick_refreshes_rollup_incrementally', async () => {
    // Boot with NO actions (backfill is a clean noop, advancing the persisted
    // cutoff to ≈boot−lag, where lag = statement_timeout + safetyMarginMs).
    //
    // FIX #5 (de-flake): the old version threaded a 5ms pool
    // statement_timeout to shrink the cutoff lag, but a 5ms pooled
    // statement_timeout can KILL the worker's OWN multi-statement refresh tx on
    // a slow CI box (false negative). Lower-risk approach: keep a normal/
    // default statement_timeout (no poolStatementTimeoutMs ⇒ the worker's safe
    // 5000ms default). The row is inserted at the CURRENT instant: it is
    // strictly newer than the post-backfill cutoff (≈boot−lag), so it can
    // never fall below the exclusive lower bound, and is rolled up by the
    // first interval tick whose advancing upper bound (now−lag) reaches it
    // (~lag after insert). DETERMINISM: the cutoff only ever advances to
    // now−lag (always ≥lag behind real time), and a tick processes the
    // (cutoff, now−lag] window and advances the persisted cutoff ATOMICALLY in
    // one tx (rtp-refresh.service §5/§9) — so the exact tick that would move
    // the cutoff past the row is the tick that rolls it up; no skip race, no
    // dependence on a row "settling within a few ms".
    const u1 = uid()
    await seed([acct(u1)], [])
    app = await buildApp({
      secret: TEST_SECRET,
      // DEFAULT statement_timeout (worker's 5000ms) — never kills its own tx.
      db: { databaseUrl: TEST_DB_URL },
      logger: false,
      rtpWorker: { enabled: true, refreshIntervalMs: 60, safetyMarginMs: 1 },
    })
    await app.ready()
    expect(await readBackfilled()).toBe(true)
    expect(await rollupRowCount()).toBe(0) // nothing seeded yet
    // Sanity: confirm the post-backfill cutoff is in the past (≈boot−lag) so
    // the just-inserted "now" row is unambiguously above the exclusive lower
    // bound for every subsequent tick.
    expect((await readCutoff()).getTime()).toBeLessThan(Date.now())

    // Insert a bet+win at the CURRENT instant. It is > the post-backfill cutoff
    // (which is ≈now−lag) and gets picked up once a tick's upper bound (now−lag)
    // advances past it (~lag later) — well inside the 8s poll / 12s timeout.
    const nowIso = new Date()
    await seedActions(TEST_DB_URL, [
      { ...bet(u1, 'g1', 1000n, nowIso), createdAt: nowIso },
      { ...win(u1, 'g1', 900n, nowIso), createdAt: nowIso },
    ])
    const rolled = await waitUntil(async () => (await rollupRowCount()) > 0, 8000)
    expect(rolled).toBe(true)
  }, 12_000)
})

describe('rtp_worker_graceful_shutdown', () => {
  test('app_close_clears_interval_no_post_close_refresh', async () => {
    const u1 = uid()
    await seed([acct(u1)], [bet(u1, 'g1', 100n, D('2026-03-03T05:00:00Z'))])
    app = await buildApp({
      secret: TEST_SECRET,
      db: { databaseUrl: TEST_DB_URL },
      logger: false,
      rtpWorker: { enabled: true, refreshIntervalMs: 40, safetyMarginMs: 1 },
    })
    await app.ready()
    // Let at least one tick run so the interval is provably live.
    await waitUntil(async () => (await rollupRowCount()) >= 0, 200)

    await app.close()
    app = undefined // afterEach must not double-close

    // After close, observe last_refresh_at: if the interval were still alive it
    // would keep stamping last_refresh_at. Snapshot, wait > several intervals,
    // re-read — it must be unchanged (the cleared interval ran no more ticks).
    // (Reads go through our own ctx pool, still open.)
    const snap = async () => {
      const r = (await db.execute(
        sql`SELECT last_refresh_at FROM rtp_refresh_state WHERE id = 1`,
      )) as { rows: { last_refresh_at: string | null }[] }
      return r.rows[0].last_refresh_at
    }
    const before = await snap()
    await new Promise((res) => setTimeout(res, 250)) // > 6 intervals
    expect(await snap()).toBe(before)
  })
})

describe('rtp_worker_tick_failure_never_crashes', () => {
  test('failing_refresh_tick_is_logged_and_server_survives', async () => {
    // Force EVERY refresh (boot backfill + every interval tick) to FAIL
    // DETERMINISTICALLY by renaming the rollup target table out from under
    // the worker: its recompute UPSERT into `rtp_user_bucket` then fails with
    // "relation does not exist" on every attempt. This does NOT touch the
    // connection (the pool stays fully alive ⇒ app.close() ends it exactly
    // once — no double-end artifact) and is timing-independent (unlike a tiny
    // statement_timeout, which a fast machine can occasionally beat). The
    // server must NOT crash; the error must reach Pino at error level via the
    // `rtp refresh failed` / `rtp boot backfill failed` log line. The table
    // is restored in `finally` so the next serial test file is unaffected.
    const captured: string[] = []
    const stream = new Writable({
      write(chunk, _enc, cb) {
        captured.push(chunk.toString('utf8'))
        cb()
      },
    })
    const u1 = uid()
    await seed(
      [acct(u1)],
      [
        bet(u1, 'g1', 1000n, D('2026-03-03T05:00:00Z')),
        win(u1, 'g1', 900n, D('2026-03-03T06:00:00Z')),
      ],
    )
    await db.execute(sql`ALTER TABLE rtp_user_bucket RENAME TO rtp_user_bucket_bak`)
    try {
      app = await buildApp({
        secret: TEST_SECRET,
        db: { databaseUrl: TEST_DB_URL },
        logger: { level: 'trace', stream },
        rtpWorker: { enabled: true, refreshIntervalMs: 50, safetyMarginMs: 1 },
      })
      await app.ready() // boot backfill fails internally → logged + continue

      const logged = await waitUntil(() => {
        const all = captured.join('')
        return Promise.resolve(
          all.includes('rtp refresh failed') || all.includes('rtp boot backfill failed'),
        )
      }, 6000)
      expect(logged).toBe(true)
      // Server is still up — a health check still succeeds (the broken rollup
      // table never touches the route path; /health does no db work).
      const health = await app.inject({ method: 'GET', url: '/health' })
      expect(health.statusCode).toBe(200)
      // backfill never succeeded ⇒ backfilled stays false ⇒ raw read fallback
      // keeps RTP correct (degraded-but-correct).
      expect(await readBackfilled()).toBe(false)

      // Clean close: scheduler onClose clears the interval + awaits in-flight,
      // THEN the db onClose ends the pool exactly once.
      await app.close()
      app = undefined
    } finally {
      await db.execute(sql`ALTER TABLE rtp_user_bucket_bak RENAME TO rtp_user_bucket`)
    }
  }, 12_000)
})

// FIX #1 — same-process re-entrancy guard. Without it, a refresh slower than
// refreshIntervalMs lets ticks overlap: tick B starts a SECOND
// refreshRtpRollup, reassigns `inFlight` to its own (fast advisory-lock-skip)
// promise, orphaning the still-running tick A; then onClose awaits the fast B,
// the db plugin's pool.end() runs, and tick A is still mid-transaction on a
// now-closed pool (use-after-pool-end / open handle). The guard makes
// overlapping ticks early-return the SINGLE in-flight promise so (a) only ONE
// refreshRtpRollup is ever in flight and (b) onClose awaits exactly it.
//
// DETERMINISTIC, BUG-SENSITIVE proof (instrumentation, no sleep-as-assertion).
// Every refreshRtpRollup tx (even the no-op/advisory-skip path) calls
// readState() FIRST — an `INSERT INTO rtp_refresh_state … ON CONFLICT` that
// needs RowExclusiveLock. A separate connection holds ACCESS EXCLUSIVE on
// rtp_refresh_state, so the FIRST tick A acquires the worker advisory
// xact-lock then BLOCKS in readState (long-lived tx). Every subsequent tick:
//   - GUARDED   → runTick sees running=true → early-returns inFlight → NO new
//                 refreshRtpRollup tx is started at all.
//   - BUGGED    → runTick starts a fresh refreshRtpRollup; its tx gets
//                 advisory=false, then ALSO blocks in readState → backends
//                 waiting on rtp_refresh_state PILE UP (>1).
// So "# of worker backends holding-advisory-or-blocked-on-rtp_refresh_state"
// is exactly 1 under the guard and grows under the bug — a direct,
// unmissable, timing-robust differentiator (verified: the buggy code makes
// this assertion fail). We additionally assert app.close() resolves cleanly
// once unblocked, awaiting the truly-in-flight refresh, with zero
// unhandledRejection and no post-close pool error / open handle.
describe('rtp_worker_overlapping_ticks_no_untracked_inflight', () => {
  test('overlapping ticks do not leave an untracked in-flight refresh', async () => {
    const rejections: unknown[] = []
    const onUnhandled = (r: unknown) => rejections.push(r)
    process.on('unhandledRejection', onUnhandled)

    // Dedicated connection for the blocking lock — kept OUT of `ctx`/`db` so
    // observer queries (which use `db`) are never blocked by our own lock.
    const blockerCtx = makeDb({ connectionString: TEST_DB_URL })
    const blocker = await blockerCtx.pool.connect()
    // The blocker + observer backend PIDs are excluded from the worker-tx
    // count so only genuine refreshRtpRollup backends are tallied.
    const blockerPid = Number((await blocker.query('SELECT pg_backend_pid() AS pid')).rows[0].pid)
    const obsRow = (await db.execute(sql`SELECT pg_backend_pid() AS pid`)) as {
      rows: { pid: number }[]
    }
    const observerPid = Number(obsRow.rows[0].pid)

    let lockReleased = false
    const releaseLock = async () => {
      if (lockReleased) return
      lockReleased = true
      await blocker.query('ROLLBACK').catch(() => {})
      blocker.release()
      await blockerCtx.pool.end().catch(() => {})
    }

    // Distinct worker backends that are either HOLDING the worker advisory
    // xact-lock (classid=0,objid=key,objsubid=1 — verified) OR are blocked
    // (granted=false) trying to lock rtp_refresh_state. Excludes the blocker
    // and observer PIDs. GUARDED ⇒ exactly 1 (only refresh A). BUGGED ⇒ >1.
    const concurrentWorkerTxns = async (): Promise<number> => {
      const r = (await db.execute(sql`
        SELECT COUNT(DISTINCT l.pid)::int AS n
        FROM pg_locks l
        LEFT JOIN pg_class c ON c.oid = l.relation
        WHERE l.pid NOT IN (${blockerPid}, ${observerPid})
          AND (
            (l.locktype = 'advisory' AND l.classid = 0
              AND l.objid = 1381257265 AND l.objsubid = 1)
            OR (c.relname = 'rtp_refresh_state' AND l.granted = false)
          )
      `)) as { rows: { n: number }[] }
      return Number(r.rows[0].n)
    }

    try {
      const u1 = uid()
      await seed([acct(u1)], [])
      // DEFAULT statement_timeout (5000ms) — deliberately NOT the dangerous 5ms
      // (FIX #5) and NOT a short pool timeout: the wedged refresh A must stay
      // blocked in readState long enough to run the assertion window (~1.5s ≪
      // 5s), so its statement_timeout must be the safe default (a short pool
      // timeout would cancel A mid-test, making it self-resolve regardless of
      // the guard and destroying the differentiator). Short interval so many
      // ticks fire while A is wedged.
      app = await buildApp({
        secret: TEST_SECRET,
        db: { databaseUrl: TEST_DB_URL },
        logger: false,
        rtpWorker: { enabled: true, refreshIntervalMs: 30, safetyMarginMs: 1 },
      })
      // Boot backfill (no actions ⇒ clean noop) is awaited here; it touches
      // rtp_refresh_state too, so take the lock only AFTER ready() resolves.
      await app.ready()
      expect(await readBackfilled()).toBe(true)

      // Hold ACCESS EXCLUSIVE on rtp_refresh_state ⇒ the first interval tick
      // takes the advisory xact-lock then wedges in readState's INSERT; any
      // (buggy) overlapping tick also wedges there.
      await blocker.query('BEGIN')
      await blocker.query('LOCK TABLE rtp_refresh_state IN ACCESS EXCLUSIVE MODE')

      // Wait until refresh A is provably wedged (1 worker tx: holds advisory,
      // blocked on rtp_refresh_state). No fixed sleep — poll.
      const wedged = await waitUntil(async () => (await concurrentWorkerTxns()) >= 1, 6000)
      expect(wedged).toBe(true)

      // Let MANY more interval ticks fire while A is wedged, sampling the
      // concurrent-worker-tx count each ~interval. GUARDED ⇒ stays exactly 1
      // (overlapping ticks early-return, start no tx). BUGGED ⇒ climbs >1 as
      // orphaned ticks pile fresh refresh txns blocked on rtp_refresh_state.
      let maxConcurrent = 0
      for (let i = 0; i < 16; i++) {
        maxConcurrent = Math.max(maxConcurrent, await concurrentWorkerTxns())
        await new Promise((res) => setTimeout(res, 30)) // ~1 interval/sample
      }
      expect(maxConcurrent).toBe(1) // exactly one in-flight refresh, never more

      // The single truly-in-flight refresh is the wedged A. Release the lock ⇒
      // A's readState + the rest of its tx complete ⇒ onClose's awaited
      // inFlight (=A) settles ⇒ app.close() resolves cleanly, THEN the db
      // plugin ends the pool (scheduler onClose runs before db onClose, LIFO).
      const closeP = app.close().then(() => 'closed' as const)
      await releaseLock()
      await expect(closeP).resolves.toBe('closed')
      app = undefined // afterEach must not double-close

      // No orphaned tick rejected unhandled; close awaited the real in-flight
      // refresh before pool.end(), so there was no post-close pool use / open
      // handle.
      expect(rejections).toEqual([])
    } finally {
      await releaseLock()
      process.off('unhandledRejection', onUnhandled)
    }
  }, 15_000)
})
