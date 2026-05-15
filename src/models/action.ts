export type ActionStatus =
  | 'applied'
  | 'rejected'
  | 'rolled_back' // b5-redux
  | 'pre_rollback_pending' // b5-redux
  | 'noop_matched_pre_rollback' // b5-redux

export type ActionType = 'bet' | 'win' | 'rollback'

export interface BetAction {
  action: 'bet'
  amount: bigint
  action_id: string
}

// b3-redux: the Action union is just BetAction. b4-redux adds WinAction;
// b5-redux adds RollbackAction.
export type Action = BetAction

// Per-request envelope context (D38/Q2). game/game_id/finished are
// envelope-level fields denormalized onto every action row this request writes.
export interface EnvelopeContext {
  userId: string
  currency: string
  game: string
  gameId: string
  finished: boolean
}

export interface ActionRecord {
  actionId: string
  userId: string
  currency: string
  actionType: ActionType
  amount: bigint | null // nullable per Q3 (pre_rollback_pending rows, b5-redux)
  game: string
  gameId: string
  finished: boolean | null
  originalActionId: string | null // set on rollback rows only (b5-redux)
  status: ActionStatus
  errorCode: number | null
  txId: string | null
  createdAt: Date
}

export interface ActionResult {
  action_id: string
  tx_id: string | null
  status: ActionStatus
}

export type TxResult =
  | { kind: 'success'; balance: bigint; transactions: ActionResult[] }
  | { kind: 'partial_success'; balance: bigint; transactions: ActionResult[] } // b5-redux
  | { kind: 'insufficient_funds'; rejectedActions: ActionResult[] }
  | { kind: 'idempotency_conflict' }
  | { kind: 'account_not_found' }
