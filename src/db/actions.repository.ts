import { randomUUID } from 'node:crypto'
import { and, eq, inArray } from 'drizzle-orm'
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
