import { randomUUID } from 'node:crypto'
import { inArray } from 'drizzle-orm'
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
