import { randomUUID } from 'node:crypto'
import { type SQL, and, eq, inArray, sql } from 'drizzle-orm'
import { type RtpWindowSlices, sliceRtpWindow } from '../lib/rtp-window.js'
import type { ActionRecord, ActionStatus, ActionType } from '../models/action.js'
import type { Db } from './client.js'
import { actions } from './schema.js'

export interface ActionInsert {
  actionId: string
  userId: string
  currency: string
  actionType: ActionType
  amount: bigint | null
  game: string
  gameId: string
  finished: boolean | null
  originalActionId?: string | null
  status: ActionStatus
  errorCode?: number | null
  // true → generate a fresh tx_id; false → tx_id stays null.
  applyTx: boolean
}

function rowToActionRecord(r: typeof actions.$inferSelect): ActionRecord {
  return {
    actionId: r.actionId,
    userId: r.userId,
    currency: r.currency,
    actionType: r.actionType,
    amount: r.amount,
    game: r.game,
    gameId: r.gameId,
    finished: r.finished,
    originalActionId: r.originalActionId,
    status: r.status,
    errorCode: r.errorCode,
    txId: r.txId,
    createdAt: r.createdAt,
  }
}

// Q4 classifier: fetch every stored row for the incoming action_ids in one
// indexed SELECT (actions.action_id is the PK).
export async function findActionsByIds(db: Db, actionIds: string[]): Promise<ActionRecord[]> {
  if (actionIds.length === 0) return []
  const rows = await db.select().from(actions).where(inArray(actions.actionId, actionIds))
  return rows.map(rowToActionRecord)
}

// b5-redux (Q3 OPEN-1 / Q4 OPEN-4): pre_rollback_pending rows whose
// originalActionId ∈ actionIds, SCOPE-MATCHED to (userId, currency). Serves
// BOTH the bet/win noop check (originalActionId == bet/win action_id) AND the
// rollback D30-item-3 check (originalActionId == rollback original_action_id).
// One indexed SELECT (actions_original_action_id_idx).
export async function findPendingPreRollbacksForActionIds(
  db: Db,
  actionIds: string[],
  userId: string,
  currency: string,
): Promise<ActionRecord[]> {
  if (actionIds.length === 0) return []
  const rows = await db
    .select()
    .from(actions)
    .where(
      and(
        eq(actions.status, 'pre_rollback_pending'),
        eq(actions.userId, userId),
        eq(actions.currency, currency),
        inArray(actions.originalActionId, actionIds),
      ),
    )
  return rows.map(rowToActionRecord)
}

// b5-redux (D29): the ONLY state transition rollback-apply performs. The
// `status='applied'` guard makes the transition idempotent and single-
// direction (a row can only go applied→rolled_back, once). Empty-input
// early-return; the SERVICE also guards the call site (BUG-8 — a vi.fn() mock
// does not replicate this early-return, so unit tests assert "not called").
export async function markRolledBack(db: Db, actionIds: string[]): Promise<void> {
  if (actionIds.length === 0) return
  await db
    .update(actions)
    .set({ status: 'rolled_back' })
    .where(and(inArray(actions.actionId, actionIds), eq(actions.status, 'applied')))
}

export async function insertActions(db: Db, rows: ActionInsert[]): Promise<ActionRecord[]> {
  if (rows.length === 0) return []
  const toInsert = rows.map((r) => ({
    actionId: r.actionId,
    userId: r.userId,
    currency: r.currency,
    actionType: r.actionType,
    amount: r.amount,
    game: r.game,
    gameId: r.gameId,
    finished: r.finished,
    originalActionId: r.originalActionId ?? null,
    status: r.status,
    errorCode: r.errorCode ?? null,
    txId: r.applyTx ? randomUUID() : null,
  }))
  const inserted = await db.insert(actions).values(toInsert).returning()
  return inserted.map(rowToActionRecord)
}

// ───────────────────────── RTP reporting (phase e — D44) ─────────────────────
//
// Per D44 sub-decision 14 these live in the actions table repository (the RTP
// aggregate reads `actions`), NOT a new rtp.repository.ts — one-file-per-table
// per the authoritative CLAUDE.md layout.

export interface RtpUserRow {
  user_id: string
  currency: string
  rounds: bigint
  total_bet: bigint
  total_win: bigint
  // null ONLY when the denominator (Σ applied bets) is 0 (D44 sub-decision 6).
  rtp: number | null
  rolled_back_bet_total: bigint
  rolled_back_win_total: bigint
}

export type RtpCasinoRow = Omit<RtpUserRow, 'user_id'>

export interface FindRtpByUserArgs {
  fromDate: Date
  toDate: Date
  currency?: string
  userIds?: string[]
  cursor?: { userId: string; currency: string }
  limit: number
}

export interface FindRtpCasinoArgs {
  fromDate: Date
  toDate: Date
  currency?: string
}

// PG returns SUM(bigint) and COUNT() as `numeric`/`bigint` → the pg driver
// hands them back as strings (or null when no rows match a FILTER). COALESCE
// in SQL already collapses NULL→0 for the sum columns; this maps the string
// form to bigint at the repo boundary (D44 sub-decision 7 — mandatory cast).
function toBigInt(v: unknown): bigint {
  if (v === null || v === undefined) return 0n
  return BigInt(v as string | number | bigint)
}

// ── Shared RTP metric-column fragments (single source of truth) ──────────────
//
// The 6 stored RTP metric columns (total_bet, total_win, rounds,
// rolled_back_bet_total, rolled_back_win_total) are emitted IDENTICALLY by the
// raw RTP endpoint queries (findRtpByUser/findRtpCasino), the D46 scheduled
// rollup worker's recompute SELECT, and the worker's test oracle. The rollup
// exists ONLY to equal the raw aggregate, so this list MUST be single-sourced —
// a divergence is a correctness bug, not a future-test concern. These two
// fragments are the ONE definition; every consumer imports them.
//
// USER vs CASINO differ ONLY in the `rounds` DISTINCT key:
//   user   → COUNT(DISTINCT game_id)
//   casino → COUNT(DISTINCT (user_id, game_id))   (reuse-safe across users; D44 §8)
//
// NOT included here: the RTP-only `rtp` float8 ROUND/NULLIF expression — it is
// derived, not a stored rollup metric, and stays inline in the raw queries.
//
// Column refs are BARE (no table alias). Both the raw queries (`FROM actions`)
// and the worker recompute can consume these unchanged: the worker leaves
// `actions` unaliased and aliases ONLY the staged-key table, so the metric
// columns referenced here (amount, action_type, status, game_id, user_id) are
// unambiguous. Only the JOIN/GROUP-BY position columns need qualification at
// the call site — never these aggregate expressions.
export const RTP_METRIC_COLS_USER = sql`
  COALESCE(SUM(amount) FILTER (WHERE action_type = 'bet' AND status = 'applied'), 0) AS total_bet,
  COALESCE(SUM(amount) FILTER (WHERE action_type = 'win' AND status = 'applied'), 0) AS total_win,
  COUNT(DISTINCT game_id) FILTER (WHERE action_type = 'bet' AND status = 'applied') AS rounds,
  COALESCE(SUM(amount) FILTER (WHERE action_type = 'bet' AND status = 'rolled_back'), 0) AS rolled_back_bet_total,
  COALESCE(SUM(amount) FILTER (WHERE action_type = 'win' AND status = 'rolled_back'), 0) AS rolled_back_win_total
`

export const RTP_METRIC_COLS_CASINO = sql`
  COALESCE(SUM(amount) FILTER (WHERE action_type = 'bet' AND status = 'applied'), 0) AS total_bet,
  COALESCE(SUM(amount) FILTER (WHERE action_type = 'win' AND status = 'applied'), 0) AS total_win,
  COUNT(DISTINCT (user_id, game_id)) FILTER (WHERE action_type = 'bet' AND status = 'applied') AS rounds,
  COALESCE(SUM(amount) FILTER (WHERE action_type = 'bet' AND status = 'rolled_back'), 0) AS rolled_back_bet_total,
  COALESCE(SUM(amount) FILTER (WHERE action_type = 'win' AND status = 'rolled_back'), 0) AS rolled_back_win_total
`

function rowToRtpUserRow(r: Record<string, unknown>): RtpUserRow {
  return {
    user_id: String(r.user_id),
    currency: String(r.currency),
    rounds: toBigInt(r.rounds),
    total_bet: toBigInt(r.total_bet),
    total_win: toBigInt(r.total_win),
    // float8 → JS number | null. null is the genuine denominator-zero signal.
    rtp: r.rtp === null || r.rtp === undefined ? null : Number(r.rtp),
    rolled_back_bet_total: toBigInt(r.rolled_back_bet_total),
    rolled_back_win_total: toBigInt(r.rolled_back_win_total),
  }
}

// ── D46 RTP scheduled-rollup READ overlay ────────────────────────────────────
//
// The D46 worker rolls every settled `actions` row (created_at <= cutoff) into
// per-(user,currency,UTC-hour-bucket) rows in rtp_*_bucket, recompute-
// overwriting each cell to EXACTLY the raw aggregate of that bucket's actions.
// The slow full-window read paths (per-user *unfiltered* + casino) answer a
// query by combining the cheap rollup interior + raw overlays for the ≤2
// partial edge buckets + the post-cutoff recency tail (sliceRtpWindow — pure,
// lib/). The
// per-user *with-user_ids* path is the 1.4 ms indexed seek (D46 §3) and is
// LEFT UNCHANGED. A master switch on `backfilled` makes the overlay opt-in:
// until the worker's initial backfill completes, every read falls back to the
// original raw query (current behavior — preserves all existing tests, which
// never run the worker so backfilled stays false).
//
// LAYERING: the rtp_refresh_state read + slice computation live HERE in the
// repository, not the service. Rationale: rtp + slicing are SQL/data concerns
// (rtp MUST be computed in SQL, never JS — locked pattern); pushing them into
// the service would leak DB-shaped state (cutoff/backfilled) and per-slice SQL
// assembly upward and fatten the thin service. The service is UNCHANGED.

// Singleton refresh-state read — PURE READ on the RTP hot path (the exact path
// D46 exists to make fast): no write. The id=1 row is seeded by the migration
// (0003_rtp_rollup.sql), re-seeded by resetDbForTest, and defensively upserted
// by the worker (rtp-refresh.service.ts readState — that worker-side upsert
// stays). A read-path INSERT here would put a write on every unfiltered RTP
// request for no benefit.
export async function getRtpRefreshState(db: Db): Promise<{ cutoff: Date; backfilled: boolean }> {
  const r = (await db.execute(
    sql`SELECT cutoff, backfilled FROM rtp_refresh_state WHERE id = 1`,
  )) as { rows: Record<string, unknown>[] }
  const row = r.rows[0]
  if (row === undefined) {
    // Defensive: unreachable — migration seeds id=1, worker upserts it; default
    // forces the safe raw fallback (epoch cutoff + backfilled=false ⇒ the read
    // path takes the existing raw query, never serves a stale rollup).
    return { cutoff: new Date(0), backfilled: false }
  }
  return { cutoff: new Date(row.cutoff as string), backfilled: row.backfilled === true }
}

// Build the raw per-slice partial-contribution subquery over `actions` for one
// instant range [from,to). Emits one row per (user_id,currency)[/(currency)]
// with the 6 metric columns named identically to the rollup columns so the
// UNION ALL aligns. `extra` carries the optional currency / keyset push-down
// (index use; correctness is enforced by the OUTER ORDER/LIMIT/cursor).
function rawSliceSql(
  range: { from: Date; to: Date },
  metricCols: SQL,
  groupCols: SQL,
  extra: SQL[],
): SQL {
  const conds = [
    sql`created_at >= ${range.from}`,
    sql`created_at < ${range.to}`,
    sql`status IN ('applied', 'rolled_back')`,
    sql`action_type IN ('bet', 'win')`,
    ...extra,
  ]
  return sql`
    SELECT ${groupCols}, ${metricCols}
    FROM actions
    WHERE ${sql.join(conds, sql` AND `)}
    GROUP BY ${groupCols}
  `
}

// Single-pass FILTERed aggregate (D44 sub-decision 7/13). The rtp NUMERATOR is
// COALESCE'd to 0 (NOT raw SUM): a user with applied bets but zero applied
// wins must yield rtp = 0.0, while NULLIF on the DENOMINATOR yields the spec's
// null ONLY when there are no applied bets. (The D44 §7 snippet omitted the
// numerator COALESCE; without it "bets, no wins" would wrongly return null —
// adjustment recorded in the sub-commit-1 retro.)
//
// Used for: (a) the user_ids indexed path (UNCHANGED — D46 §3), and (b) the
// backfilled=false raw fallback (master switch — preserves current behavior).
function rawRtpByUserQuery(args: FindRtpByUserArgs): SQL {
  const conds = [
    sql`created_at >= ${args.fromDate}`,
    sql`created_at < ${args.toDate}`,
    sql`status IN ('applied', 'rolled_back')`,
    sql`action_type IN ('bet', 'win')`,
  ]
  if (args.currency !== undefined) conds.push(sql`currency = ${args.currency}`)
  if (args.userIds && args.userIds.length > 0) {
    // drizzle's `sql` template expands a JS array into comma-separated bound
    // params — `ANY(($1,$2))` then fails PG 42809 ("requires array on right
    // side"). Use the idiomatic `inArray` helper (same as `findActionsByIds`);
    // it emits `"actions"."user_id" in ($1, $2)`, valid against `FROM actions`.
    conds.push(inArray(actions.userId, args.userIds))
  }
  if (args.cursor) {
    // Keyset (D44 sub-decision 10): row-value comparison on the (user_id,
    // currency) GROUP BY tuple — stable, duplicate/skip-safe.
    conds.push(sql`(user_id, currency) > (${args.cursor.userId}, ${args.cursor.currency})`)
  }
  return sql`
    SELECT
      user_id,
      currency,
      ${RTP_METRIC_COLS_USER},
      ROUND(
        COALESCE(SUM(amount) FILTER (WHERE action_type = 'win' AND status = 'applied'), 0)
        / NULLIF(SUM(amount) FILTER (WHERE action_type = 'bet' AND status = 'applied'), 0),
        4
      )::float8 AS rtp
    FROM actions
    WHERE ${sql.join(conds, sql` AND `)}
    GROUP BY user_id, currency
    ORDER BY user_id, currency
    LIMIT ${args.limit}
  `
}

// Shared overlay combine-query builder (single-sources the combine contract the
// same way RTP_METRIC_COLS_* single-sources the metric columns). The per-user
// *unfiltered* and casino overlay bodies are ~95% identical — same
// sliceRtpWindow tiling, same `parts: SQL[]` accumulation, same interior
// subquery shape, same raw-range loop, same `parts.length === 0` guard, same
// outer SUM(...) + ROUND(COALESCE/NULLIF)::float8 aggregate. They diverge ONLY
// in: the GROUP BY columns, the rollup table, the metric-column fragment, and
// pagination (per-user keyset ORDER BY + LIMIT vs casino ORDER BY, no LIMIT).
// This helper takes exactly those four axes and emits SQL byte-identical to the
// two original hand-written bodies (proven by the byte-equal-to-raw-oracle
// integration tests staying green). Per D44 §14 RTP SQL stays in THIS file —
// no new rtp.repository.ts / rtp-overlay.ts module.
//
// `pushdownConds` is the ONE definition of the currency/keyset push-down per
// call: it is fed BOTH to the interior rollup subquery AND every raw slice. The
// predicates are on user_id/currency, whose column names are identical in the
// rollup tables and `actions`, so a single array is correct in both — the
// interior no longer hand-rebuilds the same predicates inline.
function buildRtpOverlayQuery(spec: {
  rollupTable: SQL
  groupBySql: SQL
  metricCols: SQL
  slices: RtpWindowSlices
  pushdownConds: SQL[]
  paginate: SQL // outer ORDER BY (+ optional LIMIT); empty SQL for none
}): SQL | null {
  const parts: SQL[] = []
  const i = spec.slices.interior
  if (i) {
    // Interior reads the rollup keyed by `bucket` (UTC hour-start timestamptz).
    // The A3 slice helper returns `interior.start`/`.end` as exact UTC
    // bucket-aligned Date instants that are byte-identical to the worker's
    // `bucket` writes (the reconciliation gate — see rtp-window.ts /
    // rtp-refresh.service.ts hourBucket). Bind them as `timestamptz` the SAME
    // parameterized way the raw edge/recency slices bind range.from/.to (no
    // string interpolation) and emit the half-open `bucket >= start AND
    // bucket < end` so the interior reconciles with the edges/recency with
    // zero boundary double-count or drop.
    const conds = [sql`bucket >= ${i.start}`, sql`bucket < ${i.end}`, ...spec.pushdownConds]
    parts.push(sql`
      SELECT ${spec.groupBySql},
        total_bet, total_win, rounds, rolled_back_bet_total, rolled_back_win_total
      FROM ${spec.rollupTable}
      WHERE ${sql.join(conds, sql` AND `)}
    `)
  }
  for (const r of rawRanges(spec.slices)) {
    parts.push(rawSliceSql(r, spec.metricCols, spec.groupBySql, spec.pushdownConds))
  }

  // Defensive/unreachable for a validated `from < to` window: validateTimeRange
  // (code 206) rejects empty/invalid ranges upstream, and sliceRtpWindow is
  // total for any from < to (≥1 non-null slice — proven by the tiling oracle),
  // so `parts` is never empty here. Kept for total-function safety.
  if (parts.length === 0) return null

  // The keyset cursor is pushed into EVERY slice subquery (pushdownConds), so
  // every contributing row is already filtered to `(user_id,currency) >
  // cursor`. GROUP BY preserves the exact tuple, so no redundant outer
  // predicate is needed (and a post-GROUP-BY WHERE would be invalid SQL). The
  // outer ORDER BY (+ LIMIT) provides the keyset-stable page (D44 §10).
  return sql`
    SELECT
      ${spec.groupBySql},
      SUM(total_bet) AS total_bet,
      SUM(total_win) AS total_win,
      SUM(rounds) AS rounds,
      SUM(rolled_back_bet_total) AS rolled_back_bet_total,
      SUM(rolled_back_win_total) AS rolled_back_win_total,
      ROUND(COALESCE(SUM(total_win), 0) / NULLIF(SUM(total_bet), 0), 4)::float8 AS rtp
    FROM ( ${sql.join(parts, sql` UNION ALL `)} ) parts
    GROUP BY ${spec.groupBySql}
    ${spec.paginate}
  `
}

export async function findRtpByUser(db: Db, args: FindRtpByUserArgs): Promise<RtpUserRow[]> {
  // Branch 1: user_ids filter present → the 1.4 ms indexed seek path. UNCHANGED
  // (D46 §3) — never touch this query.
  if (args.userIds && args.userIds.length > 0) {
    const result = (await db.execute(rawRtpByUserQuery(args))) as {
      rows: Record<string, unknown>[]
    }
    return result.rows.map(rowToRtpUserRow)
  }

  // Master switch: until the worker's initial backfill completes the rollup is
  // not authoritative — fall back to the original raw whole-window aggregate
  // (identical behavior; this is the path every existing test takes).
  const { cutoff, backfilled } = await getRtpRefreshState(db)
  if (!backfilled) {
    const result = (await db.execute(rawRtpByUserQuery(args))) as {
      rows: Record<string, unknown>[]
    }
    return result.rows.map(rowToRtpUserRow)
  }

  // Overlay path: combine rollup interior + raw edge/recency slices in ONE SQL
  // statement (buildRtpOverlayQuery — shared with findRtpCasino). Per-slice
  // partials are UNION ALL'd; the OUTER aggregate SUMs each metric across slices
  // and computes rtp IN SQL with the SAME ROUND/COALESCE/NULLIF semantics as the
  // raw query (byte-equal — each slice's total_win/total_bet IS the COALESCE'd
  // applied-win/bet sum; the rollup columns are NOT NULL default 0). Currency +
  // keyset are pushed into each slice (incl. the interior) for index use; the
  // OUTER ORDER/LIMIT/cursor is what guarantees correctness.
  //
  // ROUNDS NOTE: SUM(rounds) over interior buckets + per-range raw
  // COUNT(DISTINCT game_id) across edges/recency = Σ(per-segment
  // COUNT(DISTINCT game_id)), which equals the raw whole-window
  // COUNT(DISTINCT game_id) EXCEPT when a game_id is reused across a
  // bucket/segment boundary — the already-documented d1_cross_round_exploit
  // residual (D46 §2). Intended; NOT made cross-segment bit-exact.
  const slices = sliceRtpWindow(args.fromDate, args.toDate, cutoff)

  // ONE definition of the currency/keyset push-down — consumed by the interior
  // rollup subquery AND every raw slice (FIX #3: single-sourced predicates).
  const pushdownConds: SQL[] = []
  if (args.currency !== undefined) pushdownConds.push(sql`currency = ${args.currency}`)
  if (args.cursor) {
    pushdownConds.push(sql`(user_id, currency) > (${args.cursor.userId}, ${args.cursor.currency})`)
  }

  const query = buildRtpOverlayQuery({
    rollupTable: sql`rtp_user_bucket`,
    groupBySql: sql`user_id, currency`,
    metricCols: RTP_METRIC_COLS_USER,
    slices,
    pushdownConds,
    paginate: sql`ORDER BY user_id, currency
    LIMIT ${args.limit}`,
  })
  if (query === null) return [] // empty window ⇒ no slices ⇒ no rows

  const result = (await db.execute(query)) as { rows: Record<string, unknown>[] }
  return result.rows.map(rowToRtpUserRow)
}

// Casino-wide: GROUP BY currency only; rounds = COUNT(DISTINCT (user_id,
// game_id)) — reuse-safe across users, equals Σ per-user rounds (D44
// sub-decision 8). No user_ids / cursor / limit (one row per currency).
function rawRtpCasinoQuery(args: FindRtpCasinoArgs): SQL {
  const conds = [
    sql`created_at >= ${args.fromDate}`,
    sql`created_at < ${args.toDate}`,
    sql`status IN ('applied', 'rolled_back')`,
    sql`action_type IN ('bet', 'win')`,
  ]
  if (args.currency !== undefined) conds.push(sql`currency = ${args.currency}`)
  return sql`
    SELECT
      currency,
      ${RTP_METRIC_COLS_CASINO},
      ROUND(
        COALESCE(SUM(amount) FILTER (WHERE action_type = 'win' AND status = 'applied'), 0)
        / NULLIF(SUM(amount) FILTER (WHERE action_type = 'bet' AND status = 'applied'), 0),
        4
      )::float8 AS rtp
    FROM actions
    WHERE ${sql.join(conds, sql` AND `)}
    GROUP BY currency
    ORDER BY currency
  `
}

export async function findRtpCasino(db: Db, args: FindRtpCasinoArgs): Promise<RtpCasinoRow[]> {
  const mapRow = (r: Record<string, unknown>): RtpCasinoRow => {
    const { user_id: _omit, ...rest } = rowToRtpUserRow({ ...r, user_id: '' })
    return rest
  }

  // Master switch (same as findRtpByUser): backfilled=false ⇒ raw fallback,
  // identical behavior (every existing test takes this path).
  const { cutoff, backfilled } = await getRtpRefreshState(db)
  if (!backfilled) {
    const result = (await db.execute(rawRtpCasinoQuery(args))) as {
      rows: Record<string, unknown>[]
    }
    return result.rows.map(mapRow)
  }

  // Overlay path (buildRtpOverlayQuery — shared with findRtpByUser). Casino
  // rounds = COUNT(DISTINCT (user_id,game_id)) per slice; SUM across slices = Σ
  // per-segment distinct, exact EXCEPT the documented cross-segment
  // game_id-reuse residual (D46 §2 — d1_cross_round_exploit), same as the
  // per-user note above. The rollup's rtp_casino_bucket.rounds is the worker's
  // COUNT(DISTINCT (user_id,game_id)) for that (currency,bucket).
  const slices = sliceRtpWindow(args.fromDate, args.toDate, cutoff)

  // ONE definition of the currency push-down — consumed by the interior rollup
  // subquery AND every raw slice (FIX #3). No cursor/limit for casino.
  const pushdownConds: SQL[] = args.currency !== undefined ? [sql`currency = ${args.currency}`] : []

  const query = buildRtpOverlayQuery({
    rollupTable: sql`rtp_casino_bucket`,
    groupBySql: sql`currency`,
    metricCols: RTP_METRIC_COLS_CASINO,
    slices,
    pushdownConds,
    paginate: sql`ORDER BY currency`,
  })
  if (query === null) return []

  const result = (await db.execute(query)) as { rows: Record<string, unknown>[] }
  return result.rows.map(mapRow)
}

// The three RAW instant-ranges (startEdge, endEdge, recency) in any order —
// each maps to one raw `actions` per-slice subquery. The interior BUCKET-range
// is handled separately (it reads rtp_*_bucket, not actions).
function rawRanges(s: RtpWindowSlices): Array<{ from: Date; to: Date }> {
  const out: Array<{ from: Date; to: Date }> = []
  if (s.startEdge) out.push(s.startEdge)
  if (s.endEdge) out.push(s.endEdge)
  if (s.recency) out.push(s.recency)
  return out
}
