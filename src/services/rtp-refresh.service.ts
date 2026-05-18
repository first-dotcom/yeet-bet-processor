import { sql } from 'drizzle-orm'
// The 6 RTP metric columns are single-sourced in actions.repository.ts
// (the rollup exists ONLY to equal the raw RTP aggregate, so the FILTER list is
// compile-shared, not duplicated). The worker is a service and MAY import from
// db/*.repository.ts per the layer rules. The fragments use bare column
// refs; the recompute below leaves `actions` UNALIASED so they resolve
// unambiguously (only the staged-key table is aliased).
import { RTP_METRIC_COLS_CASINO, RTP_METRIC_COLS_USER } from '../db/actions.repository.js'
import type { Db } from '../db/client.js'

// ───────────────────────────────────────────────────────────────────────────
// RTP scheduled-rollup worker (single-writer).
//
// Maintains `rtp_user_bucket` + `rtp_casino_bucket` so the slow full-window
// RTP aggregates become O(buckets). The read path can fall back to the raw
// aggregate, so the worker must be independently correct.
//
// MODEL — recompute-per-affected-(user,currency,bucket), idempotent UPSERT that
// OVERWRITES (not adds). Rationale:
//  - `rounds` = COUNT(DISTINCT game_id) is mathematically non-additive →
//    recompute is mandatory for it anyway.
//  - Extending recompute to the cheap SUMs too is idempotent: worker re-runs,
//    overlapping windows, crash recovery and cross-bucket-rollback corrections
//    never corrupt totals (the row is fully replaced from ground truth).
//  - Eliminates the same-window-vs-cross-window rollback double-count bug
//    class an additive "rollback correction join" is prone to.
// The affected-key SET is bounded by the refresh window (small per tick);
// recompute scope = exactly the affected (user,currency,UTC-hour) cells, never
// the whole table. If a future benchmark shows recompute is too slow that is a
// documented escalation — do NOT preemptively build a refcount optimization.
//
// UTC bucketing is EXPLICIT (never rely on the session TimeZone) and the
// granularity is the UTC HOUR-START instant:
//   bucket = date_trunc('hour', created_at AT TIME ZONE 'UTC')
//              AT TIME ZONE 'UTC'                       [a timestamptz]
// `markRolledBack` only flips status, never created_at, so a rolled-back
// bet/win still buckets on its ORIGINAL hour — that is why a cross-bucket
// rollback must re-touch the (already rolled-up) target bucket.
//
// CRITICAL CONSISTENCY CONTRACT (reconciliation gate — no DB constraint
// catches a misaligned write): this UTC-hour-start expression MUST be
// byte-consistent with what the read-path slice helper emits and the overlay
// compares. It is single-sourced as hourBucket below and reused at all four
// bucket-deriving sites so the four cannot drift (mirrors the
// RTP_METRIC_COLS_* single-source discipline). See schema.ts → the pinned
// "CRITICAL CONSISTENCY CONTRACT" comment.
//
// Service layer: pure-ish, takes `db: Db` + opts, NO Fastify import. All SQL
// is set-based (no JS row loop, no N+1 target lookup). Money via SQL SUM.
// ───────────────────────────────────────────────────────────────────────────

// Single-sourced UTC-hour-start bucket expression. Reused verbatim at all four
// bucket-deriving sites (stage source (a), stage source (b), the user
// recompute, the casino recompute) so they cannot drift — the reconciliation
// gate (schema.ts contract) requires this to be byte-identical to the
// read-path slice-helper bound emission and the overlay comparison. The inner
// `AT TIME ZONE 'UTC'` converts the tstz column to the naive UTC wall clock,
// `date_trunc('hour', …)` floors to the hour, and the outer `AT TIME ZONE
// 'UTC'` converts the naive UTC instant back to a `timestamptz`. `col` is the
// timestamptz column ref (SQL fragment) to bucket.
const hourBucket = (col: ReturnType<typeof sql>): ReturnType<typeof sql> =>
  sql`date_trunc('hour', ${col} AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`

// Fixed advisory-lock key. xact-scoped (pg_try_advisory_xact_lock) so it
// auto-releases at tx end — crash-safe, no manual unlock. Distinct integer so
// it never collides with another subsystem's advisory lock.
export const RTP_REFRESH_ADVISORY_LOCK_KEY = 0x52545031 // "RTP1"

// Default safety margin (ms) subtracted (with statementTimeoutMs) from now()
// to form the cutoff. Lags the cutoff behind real time so the uuid-PK
// commit-visibility skew cannot leave a committed-but-then-visible row above
// the cutoff. The boot-time `margin > 0` assertion lives in server.ts;
// here we just accept it via opts.
export const DEFAULT_SAFETY_MARGIN_MS = 1000

// Backfill chunk size, in DAYS of created_at advanced per committed chunk.
// This is the per-statement SCAN bound only — NOT the rollup bucket (the
// rollup buckets by UTC hour, see hourBucket; the chunk unit may stay
// day-sized because it merely bounds how much of `actions` one recompute
// statement scans). Backfill recomputes ~all history; a single full-history
// aggregate risks the 5s pooled statement_timeout (makeDb). We instead walk
// created_at forward one CHUNK_DAYS-wide window at a time, recomputing+
// UPSERTing each window's affected keys, then advancing the cutoff. The
// recompute is idempotent so chunk boundaries are safe (a row straddling two
// chunks is recomputed from ALL its bucket's actions in whichever chunk first
// touches that (user,cur,bucket); a later chunk touching the same bucket
// simply re-derives the same ground-truth value — overwrite, not add). A
// single full-history `SELECT … ORDER BY` is forbidden. 7 days keeps each
// window's row count well under any 5s aggregate even at billions of rows
// once `actions` is monthly-partitioned.
const BACKFILL_CHUNK_DAYS = 7

export interface RefreshOptions {
  // Advisory-lock key override (tests inject a private key to simulate
  // contention). Defaults to RTP_REFRESH_ADVISORY_LOCK_KEY.
  advisoryLockKey?: number
  // The pooled statement_timeout (ms). Subtracted from now() to lag the
  // cutoff. Pass the same value makeDb was constructed with. Default 5000.
  statementTimeoutMs?: number
  // Extra cutoff lag (ms) on top of statementTimeoutMs. Default
  // DEFAULT_SAFETY_MARGIN_MS.
  safetyMarginMs?: number
  // Backfill mode: ignore the stored cutoff and roll up ALL history from the
  // beginning of time, chunked by created_at (BACKFILL_CHUNK_DAYS-wide).
  backfill?: boolean
}

export interface RefreshResult {
  // true ⇒ another writer holds the advisory lock; nothing was done, cutoff
  // unchanged, rowsProcessed/affected* all 0.
  skipped: boolean
  // Count of `actions` rows in the processed window (the work the recompute
  // scanned to derive the affected set). 0 when skipped or a no-op tick.
  rowsProcessed: number
  // Number of (user_id, currency, UTC-hour bucket) cells recomputed +
  // upserted into rtp_user_bucket this run.
  affectedUserBuckets: number
  // Number of (currency, UTC-hour bucket) cells recomputed + upserted into
  // rtp_casino_bucket this run.
  affectedCasinoBuckets: number
  // The cutoff before this run (the prior high-water mark).
  cutoffOld: Date
  // The cutoff after this run (now − statementTimeoutMs − safetyMarginMs, or
  // == cutoffOld on a no-op / skip).
  cutoffNew: Date
  // Wall-clock time the refresh-state row was last stamped (now() at commit).
  lastRefreshAt: Date
}

// Drizzle's tx callback receives a NodePgDatabase-shaped handle; the project
// pins the raw-SQL execute result to {rows} at the boundary (actions.repository
// pattern). One narrow alias keeps every tx.execute call consistent.
type Tx = Parameters<Parameters<Db['transaction']>[0]>[0]
async function rows(tx: Tx, q: ReturnType<typeof sql>): Promise<Record<string, unknown>[]> {
  const r = (await tx.execute(q)) as { rows: Record<string, unknown>[] }
  return r.rows
}
// null/undefined → 0, mirroring actions.repository.ts `toBigInt`'s guard
// (PG returns NULL for COUNT/SUM over an empty set; parity + defensiveness).
// Real values keep current Number(...) coercion.
function num(v: unknown): number {
  if (v === null || v === undefined) return 0
  return Number(v as string | number)
}

// Stage the affected (user_id, currency, UTC-hour bucket) keys into a TEMP
// TABLE for the created_at window. BOUND CONTRACT: the window is
// half-open `(lo, hi]` — lower bound EXCLUSIVE (`created_at > lo`), upper
// bound INCLUSIVE (`created_at <= hi`). The incremental caller passes
// (cutoff, newCutoff]; the backfill caller seeds lo = minTs−1ms so the very
// first row (created_at > lo) is included.
// Two sources, UNION'd:
//  (a) every actions row born in the window — its own (user,cur,bucket);
//  (b) every rollback row born in the window, joined to its TARGET — the
//      target's (user,cur,bucket), because the target may live in an earlier
//      already-rolled-up bucket that now needs its bet/win reclassified as
//      rolled_back (the cross-bucket rollback case).
// `bucket` is the UTC-hour-start instant (hourBucket — the reconciliation-gate
// single source). Set-based; no per-row JS, no N+1 target lookup.
// Self-idempotent within a tx: the leading DROP IF EXISTS (consolidates
// temp-table lifetime here so the multi-chunk backfill loop no longer needs an
// external DROP) lets the chunked backfill re-CREATE per chunk; ON COMMIT DROP
// scopes it to this tx.
async function stageAffectedKeys(tx: Tx, lo: Date, hi: Date): Promise<number> {
  const loIso = lo.toISOString()
  const loCond = sql`a.created_at > ${loIso}::timestamptz`
  const loCondRb = sql`rb.created_at > ${loIso}::timestamptz`
  await tx.execute(sql`DROP TABLE IF EXISTS _rtp_affected`)
  await tx.execute(sql`
    CREATE TEMP TABLE _rtp_affected (
      user_id text NOT NULL,
      currency text NOT NULL,
      bucket timestamptz NOT NULL,
      PRIMARY KEY (user_id, currency, bucket)
    ) ON COMMIT DROP
  `)
  await tx.execute(sql`
    INSERT INTO _rtp_affected (user_id, currency, bucket)
    SELECT user_id, currency, bucket FROM (
      SELECT a.user_id, a.currency, ${hourBucket(sql`a.created_at`)} AS bucket
      FROM actions a
      WHERE ${loCond} AND a.created_at <= ${hi.toISOString()}::timestamptz
      UNION
      SELECT tgt.user_id, tgt.currency, ${hourBucket(sql`tgt.created_at`)} AS bucket
      FROM actions rb
      JOIN actions tgt ON tgt.action_id = rb.original_action_id
      WHERE rb.action_type = 'rollback'
        AND ${loCondRb} AND rb.created_at <= ${hi.toISOString()}::timestamptz
    ) keys
    ON CONFLICT (user_id, currency, bucket) DO NOTHING
  `)
  const r = await rows(tx, sql`SELECT COUNT(*)::int AS n FROM _rtp_affected`)
  return num(r[0]?.n)
}

// Recompute every staged (user,cur,bucket) cell from ALL its actions and
// overwrite the rollup rows. Two single set-based statements (user then
// casino), each driven by joining `actions` to the staged key set. Returns
// affected counts. The JOIN match-condition buckets `actions.created_at` with
// the SAME hourBucket expression that staged the key (both sides hour-trunc
// consistently — the reconciliation-gate single source). The HAVING is a
// predicate on `actions` (status/action_type only — bucket-agnostic). It
// mirrors the raw query's row predicate so a (user,cur,bucket) tuple with
// only excluded-status rows never materializes as an all-zero rollup row the
// raw query would correctly omit.
async function recomputeStaged(tx: Tx): Promise<{ userDays: number; casinoDays: number }> {
  // `actions` is left UNALIASED so the shared RTP_METRIC_COLS_* fragments
  // (bare column refs) resolve unambiguously; only the staged-key table is
  // aliased (k / d). The JOIN + GROUP BY positional columns are explicitly
  // `actions.`/`k.`/`d.`-qualified because user_id/currency exist in BOTH
  // sides — the metric aggregate columns (amount/action_type/status/game_id)
  // exist only in `actions`, so the fragment needs no qualification.
  const userUpsert = await rows(
    tx,
    sql`
      INSERT INTO rtp_user_bucket
        (user_id, currency, bucket, total_bet, total_win, rounds, rolled_back_bet_total, rolled_back_win_total)
      SELECT
        k.user_id, k.currency, k.bucket,
        ${RTP_METRIC_COLS_USER}
      FROM _rtp_affected k
      JOIN actions
        ON actions.user_id = k.user_id
       AND actions.currency = k.currency
       AND ${hourBucket(sql`actions.created_at`)} = k.bucket
      GROUP BY k.user_id, k.currency, k.bucket
      HAVING COUNT(*) FILTER (
        WHERE actions.status IN ('applied', 'rolled_back')
          AND actions.action_type IN ('bet', 'win')
      ) > 0
      ON CONFLICT (user_id, currency, bucket) DO UPDATE SET
        total_bet = EXCLUDED.total_bet,
        total_win = EXCLUDED.total_win,
        rounds = EXCLUDED.rounds,
        rolled_back_bet_total = EXCLUDED.rolled_back_bet_total,
        rolled_back_win_total = EXCLUDED.rolled_back_win_total
      RETURNING 1
    `,
  )

  const casinoUpsert = await rows(
    tx,
    sql`
      INSERT INTO rtp_casino_bucket
        (currency, bucket, total_bet, total_win, rounds, rolled_back_bet_total, rolled_back_win_total)
      SELECT
        d.currency, d.bucket,
        ${RTP_METRIC_COLS_CASINO}
      FROM (SELECT DISTINCT currency, bucket FROM _rtp_affected) d
      JOIN actions
        ON actions.currency = d.currency
       AND ${hourBucket(sql`actions.created_at`)} = d.bucket
      GROUP BY d.currency, d.bucket
      HAVING COUNT(*) FILTER (
        WHERE actions.status IN ('applied', 'rolled_back')
          AND actions.action_type IN ('bet', 'win')
      ) > 0
      ON CONFLICT (currency, bucket) DO UPDATE SET
        total_bet = EXCLUDED.total_bet,
        total_win = EXCLUDED.total_win,
        rounds = EXCLUDED.rounds,
        rolled_back_bet_total = EXCLUDED.rolled_back_bet_total,
        rolled_back_win_total = EXCLUDED.rolled_back_win_total
      RETURNING 1
    `,
  )
  return { userDays: userUpsert.length, casinoDays: casinoUpsert.length }
}

const SKIPPED = (cutoff: Date, lastRefreshAt: Date): RefreshResult => ({
  skipped: true,
  rowsProcessed: 0,
  affectedUserBuckets: 0,
  affectedCasinoBuckets: 0,
  cutoffOld: cutoff,
  cutoffNew: cutoff,
  lastRefreshAt,
})

// Read the singleton state defensively — do NOT assume the migration seed row
// exists: INSERT … ON CONFLICT DO NOTHING then SELECT.
async function readState(
  tx: Tx,
): Promise<{ cutoff: Date; backfilled: boolean; lastRefreshAt: Date | null }> {
  await tx.execute(sql`INSERT INTO rtp_refresh_state (id) VALUES (1) ON CONFLICT (id) DO NOTHING`)
  const r = await rows(
    tx,
    sql`SELECT cutoff, backfilled, last_refresh_at FROM rtp_refresh_state WHERE id = 1`,
  )
  const row = r[0]
  if (row === undefined) {
    // Unreachable in practice (we just upserted id=1) — defensive narrowing.
    throw new Error('rtp_refresh_state row missing after upsert')
  }
  return {
    cutoff: new Date(row.cutoff as string),
    backfilled: row.backfilled === true,
    lastRefreshAt: row.last_refresh_at ? new Date(row.last_refresh_at as string) : null,
  }
}

/**
 * Refresh the RTP UTC-hour-bucket rollup. One Postgres transaction holds the
 * xact-scoped advisory lock + every read + write on a single connection (the
 * lock auto-releases at tx end — crash-safe single-writer guarantee).
 */
export async function refreshRtpRollup(db: Db, opts: RefreshOptions = {}): Promise<RefreshResult> {
  const lockKey = opts.advisoryLockKey ?? RTP_REFRESH_ADVISORY_LOCK_KEY
  const statementTimeoutMs = opts.statementTimeoutMs ?? 5000
  const safetyMarginMs = opts.safetyMarginMs ?? DEFAULT_SAFETY_MARGIN_MS
  const lagMs = statementTimeoutMs + safetyMarginMs

  return db.transaction(async (tx) => {
    // 1+2. Single-writer guard. xact-scoped: if another instance/tick holds
    // it, try_advisory returns false → bail without touching anything (the
    // lock we did NOT acquire needs no release; the tx just ends).
    const lockRows = await rows(tx, sql`SELECT pg_try_advisory_xact_lock(${lockKey}) AS locked`)
    if (lockRows[0]?.locked !== true) {
      const st = await readState(tx)
      // Keep the SKIPPED `lastRefreshAt` on the DB clock for consistency with
      // the non-skip paths (which use SQL now()) — fall back to DB now()
      // rather than JS `new Date()` when state was never stamped.
      // Informational only (the skip path writes nothing).
      let lastRefreshAt = st.lastRefreshAt
      if (lastRefreshAt === null) {
        const nr = await rows(tx, sql`SELECT now() AS now_ts`)
        lastRefreshAt = new Date(nr[0]?.now_ts as string)
      }
      return SKIPPED(st.cutoff, lastRefreshAt)
    }

    // 3. Defensive singleton read.
    const { cutoff, backfilled } = await readState(tx)

    // Self-heal: when persisted state says the rollup was never backfilled —
    // or was reset (e.g. a bulk import that bypassed the /process write path,
    // `npm run seed:bench`) — promote ANY refresh to the chunked backfill
    // path. The forward-only incremental window cannot retro-aggregate rows
    // inserted behind the cutoff, and an un-chunked whole-history incremental
    // scan would blow the pooled statement_timeout (which is exactly why the
    // chunked backfill path exists). server.ts's scheduled tick passes no
    // `backfill` flag, so without this the worker would never re-prime a
    // reset rollup. One-shot: the final UPDATE below re-sets backfilled=true,
    // so subsequent ticks return to the cheap incremental path.
    const effectiveBackfill = opts.backfill === true || !backfilled

    // 4. new_cutoff = now() − lagMs (computed in SQL so it is the DB clock,
    // consistent with created_at). This lag closes the uuid-PK
    // commit-visibility skew.
    // ASSUMPTION — PG `now()` is transaction-START time, constant for the
    // whole tx. So `now_ts` read here is byte-identical to the value the later
    // `last_refresh_at = now()` UPDATE persists; the returned `lastRefreshAt`
    // therefore equals the stored row. Do NOT swap to `clock_timestamp()`
    // (wall-clock, advances mid-tx) — it would desync the returned value from
    // the persisted one.
    const ncRows = await rows(
      tx,
      sql`SELECT (now() - (${lagMs}::text || ' milliseconds')::interval) AS new_cutoff, now() AS now_ts`,
    )
    const ncRow = ncRows[0]
    if (ncRow === undefined) throw new Error('now()/new_cutoff query returned no row')
    const newCutoff = new Date(ncRow.new_cutoff as string)
    const nowTs = new Date(ncRow.now_ts as string)

    // 5. No new fully-settled rows since the last cutoff (and not a backfill):
    // nothing to do. Still stamp last_refresh_at so liveness is observable.
    if (!effectiveBackfill && newCutoff.getTime() <= cutoff.getTime()) {
      await tx.execute(sql`UPDATE rtp_refresh_state SET last_refresh_at = now() WHERE id = 1`)
      return {
        skipped: false,
        rowsProcessed: 0,
        affectedUserBuckets: 0,
        affectedCasinoBuckets: 0,
        cutoffOld: cutoff,
        cutoffNew: cutoff,
        lastRefreshAt: nowTs,
      }
    }

    let rowsProcessed = 0
    let affectedUserBuckets = 0
    let affectedCasinoBuckets = 0

    if (effectiveBackfill) {
      // Backfill: walk created_at forward in BACKFILL_CHUNK_DAYS-wide windows
      // from the earliest action (treat the prior cutoff as epoch) up to
      // newCutoff, recomputing+UPSERTing each window's affected keys. No
      // single full-history aggregate (5s statement_timeout). Idempotent
      // recompute ⇒ chunk boundaries are safe (a bucket spanning two chunks
      // is re-derived from ground truth, overwrite not add).
      const minRows = await rows(
        tx,
        sql`SELECT MIN(created_at) AS min_ts FROM actions WHERE created_at <= ${newCutoff.toISOString()}::timestamptz`,
      )
      const minRaw = minRows[0]?.min_ts
      if (minRaw) {
        const minTsMs = new Date(minRaw as string).getTime()
        const newCutoffMs = newCutoff.getTime()
        const chunkMs = BACKFILL_CHUNK_DAYS * 86_400_000
        // Lower bound is EXCLUSIVE in stageAffectedKeys (created_at > lo); seed
        // it strictly before the first row so that row is included. The
        // Date↔ms round-trip + the −1ms seed lose sub-ms precision, but that is
        // safe (NOT an off-by-one): chunk windows only gate which staged keys
        // get recomputed, and the recompute re-derives each (user,cur,bucket)
        // from ALL that bucket's actions — bucket-aligned (UTC hour), never
        // created_at-precise — so a sub-ms boundary shift cannot drop or
        // double a row.
        let loMs = minTsMs - 1
        while (loMs < newCutoffMs) {
          const nextMs = loMs + chunkMs
          const hiMs = nextMs < newCutoffMs ? nextMs : newCutoffMs
          const lo = new Date(loMs)
          const hi = new Date(hiMs)
          const staged = await stageAffectedKeys(tx, lo, hi)
          if (staged > 0) {
            const rec = await recomputeStaged(tx)
            affectedUserBuckets += rec.userDays
            affectedCasinoBuckets += rec.casinoDays
          }
          // No external DROP — stageAffectedKeys' leading DROP IF EXISTS
          // re-CREATEs the temp table on the next chunk (self-idempotent).
          if (hiMs === newCutoffMs) break
          loMs = hiMs
        }
      }
      // rowsProcessed for backfill = total settled rows rolled up.
      const cnt = await rows(
        tx,
        sql`SELECT COUNT(*)::int AS n FROM actions WHERE created_at <= ${newCutoff.toISOString()}::timestamptz`,
      )
      rowsProcessed = num(cnt[0]?.n)
    } else {
      // Incremental: one window (cutoff, newCutoff].
      const cntRows = await rows(
        tx,
        sql`SELECT COUNT(*)::int AS n FROM actions WHERE created_at > ${cutoff.toISOString()}::timestamptz AND created_at <= ${newCutoff.toISOString()}::timestamptz`,
      )
      rowsProcessed = num(cntRows[0]?.n)
      const staged = await stageAffectedKeys(tx, cutoff, newCutoff)
      if (staged > 0) {
        const rec = await recomputeStaged(tx)
        affectedUserBuckets = rec.userDays
        affectedCasinoBuckets = rec.casinoDays
      }
    }

    // 9. Advance the high-water mark + stamp liveness.
    await tx.execute(
      sql`UPDATE rtp_refresh_state SET cutoff = ${newCutoff.toISOString()}::timestamptz, last_refresh_at = now(), backfilled = (backfilled OR ${effectiveBackfill}) WHERE id = 1`,
    )

    return {
      skipped: false,
      rowsProcessed,
      affectedUserBuckets,
      affectedCasinoBuckets,
      cutoffOld: cutoff,
      cutoffNew: newCutoff,
      lastRefreshAt: nowTs,
    }
  })
}
