import { randomUUID } from 'node:crypto'
import { makeDb } from '../../src/db/client.js'
import { actions } from '../../src/db/schema.js'

// MINIMAL seedActions (D44 §15) — sub-commit 2 scope. Inserts `actions` rows
// with an EXPLICIT createdAt (the production insertActions path defaults
// now(), unusable for time-window tests). Sub-commit 4 polishes this to the
// full §15 contract (chunking already here; assertions/fixtures expanded).
//
// FK-safe: the caller MUST seed the parent (userId,currency) accounts first
// (resetDbForTest accountsToSeed) — the composite FK rejects orphans (fail
// fast). CHECK-satisfying: a light guard mirrors the three DB CHECKs so a
// malformed row fails in-process with a clear message, not an opaque 23514.

export interface SeedActionRow {
  actionId?: string
  userId: string
  currency: string
  actionType: 'bet' | 'win' | 'rollback'
  amount: bigint | null
  gameId: string
  game?: string
  finished?: boolean | null
  originalActionId?: string | null
  status:
    | 'applied'
    | 'rejected'
    | 'rolled_back'
    | 'pre_rollback_pending'
    | 'noop_matched_pre_rollback'
  errorCode?: number | null
  txId?: string | null
  createdAt: Date
}

const CHUNK = 1000

export async function seedActions(databaseUrl: string, rows: SeedActionRow[]): Promise<void> {
  const values = rows.map((r) => {
    // chk_action_amount_when_bet_win + chk_amount_non_negative
    if (r.actionType !== 'rollback' && r.amount === null) {
      throw new Error(`seedActions: bet/win row needs a non-null amount (${r.gameId})`)
    }
    if (r.amount !== null && r.amount < 0n) {
      throw new Error(`seedActions: amount must be >= 0 (${r.gameId})`)
    }
    // chk_rollback_has_original_action_id
    if (r.actionType === 'rollback' && !r.originalActionId) {
      throw new Error('seedActions: rollback row needs original_action_id')
    }
    return {
      actionId: r.actionId ?? randomUUID(),
      userId: r.userId,
      currency: r.currency,
      actionType: r.actionType,
      amount: r.amount,
      game: r.game ?? 'prov:game',
      gameId: r.gameId,
      finished: r.finished ?? null,
      originalActionId: r.originalActionId ?? null,
      status: r.status,
      errorCode: r.errorCode ?? null,
      // Mirrors D8/D40: only rejected rows carry a null tx_id.
      txId: r.txId ?? (r.status === 'rejected' ? null : randomUUID()),
      createdAt: r.createdAt,
    }
  })

  const { db, pool } = makeDb({ connectionString: databaseUrl })
  try {
    for (let i = 0; i < values.length; i += CHUNK) {
      await db.insert(actions).values(values.slice(i, i + CHUNK))
    }
  } finally {
    await pool.end()
  }
}
