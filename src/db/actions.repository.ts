import { randomUUID } from 'node:crypto'
import { and, eq, inArray, sql } from 'drizzle-orm'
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

// Single-pass FILTERed aggregate (D44 sub-decision 7/13). The rtp NUMERATOR is
// COALESCE'd to 0 (NOT raw SUM): a user with applied bets but zero applied
// wins must yield rtp = 0.0, while NULLIF on the DENOMINATOR yields the spec's
// null ONLY when there are no applied bets. (The D44 §7 snippet omitted the
// numerator COALESCE; without it "bets, no wins" would wrongly return null —
// adjustment recorded in the sub-commit-1 retro.)
export async function findRtpByUser(db: Db, args: FindRtpByUserArgs): Promise<RtpUserRow[]> {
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
  const whereSql = sql.join(conds, sql` AND `)

  const query = sql`
    SELECT
      user_id,
      currency,
      COUNT(DISTINCT game_id) FILTER (WHERE action_type = 'bet' AND status = 'applied') AS rounds,
      COALESCE(SUM(amount) FILTER (WHERE action_type = 'bet' AND status = 'applied'), 0) AS total_bet,
      COALESCE(SUM(amount) FILTER (WHERE action_type = 'win' AND status = 'applied'), 0) AS total_win,
      ROUND(
        COALESCE(SUM(amount) FILTER (WHERE action_type = 'win' AND status = 'applied'), 0)
        / NULLIF(SUM(amount) FILTER (WHERE action_type = 'bet' AND status = 'applied'), 0),
        4
      )::float8 AS rtp,
      COALESCE(SUM(amount) FILTER (WHERE action_type = 'bet' AND status = 'rolled_back'), 0) AS rolled_back_bet_total,
      COALESCE(SUM(amount) FILTER (WHERE action_type = 'win' AND status = 'rolled_back'), 0) AS rolled_back_win_total
    FROM actions
    WHERE ${whereSql}
    GROUP BY user_id, currency
    ORDER BY user_id, currency
    LIMIT ${args.limit}
  `
  const result = (await db.execute(query)) as { rows: Record<string, unknown>[] }
  return result.rows.map(rowToRtpUserRow)
}

// Casino-wide: GROUP BY currency only; rounds = COUNT(DISTINCT (user_id,
// game_id)) — reuse-safe across users, equals Σ per-user rounds (D44
// sub-decision 8). No user_ids / cursor / limit (one row per currency).
export async function findRtpCasino(db: Db, args: FindRtpCasinoArgs): Promise<RtpCasinoRow[]> {
  const conds = [
    sql`created_at >= ${args.fromDate}`,
    sql`created_at < ${args.toDate}`,
    sql`status IN ('applied', 'rolled_back')`,
    sql`action_type IN ('bet', 'win')`,
  ]
  if (args.currency !== undefined) conds.push(sql`currency = ${args.currency}`)
  const whereSql = sql.join(conds, sql` AND `)

  const query = sql`
    SELECT
      currency,
      COUNT(DISTINCT (user_id, game_id)) FILTER (WHERE action_type = 'bet' AND status = 'applied') AS rounds,
      COALESCE(SUM(amount) FILTER (WHERE action_type = 'bet' AND status = 'applied'), 0) AS total_bet,
      COALESCE(SUM(amount) FILTER (WHERE action_type = 'win' AND status = 'applied'), 0) AS total_win,
      ROUND(
        COALESCE(SUM(amount) FILTER (WHERE action_type = 'win' AND status = 'applied'), 0)
        / NULLIF(SUM(amount) FILTER (WHERE action_type = 'bet' AND status = 'applied'), 0),
        4
      )::float8 AS rtp,
      COALESCE(SUM(amount) FILTER (WHERE action_type = 'bet' AND status = 'rolled_back'), 0) AS rolled_back_bet_total,
      COALESCE(SUM(amount) FILTER (WHERE action_type = 'win' AND status = 'rolled_back'), 0) AS rolled_back_win_total
    FROM actions
    WHERE ${whereSql}
    GROUP BY currency
    ORDER BY currency
  `
  const result = (await db.execute(query)) as { rows: Record<string, unknown>[] }
  return result.rows.map((r) => {
    const { user_id: _omit, ...rest } = rowToRtpUserRow({ ...r, user_id: '' })
    return rest
  })
}
