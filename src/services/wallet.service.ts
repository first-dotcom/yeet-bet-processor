import { findAccount, findForUpdate, updateBalance } from '../db/accounts.repository.js'
import { type ActionInsert, findActionsByIds, insertActions } from '../db/actions.repository.js'
import type { Db } from '../db/client.js'
import type {
  Action,
  ActionRecord,
  ActionResult,
  ActionStatus,
  EnvelopeContext,
  TxResult,
} from '../models/action.js'
import { AccountNotFoundError, ErrorCode } from '../models/errors.js'

export async function getBalance(db: Db, userId: string, currency: string): Promise<bigint> {
  const account = await findAccount(db, userId, currency)
  if (!account) throw new AccountNotFoundError()
  return account.balance
}

export interface ProcessActionsParams {
  envelope: EnvelopeContext
  actions: Action[]
}

type Verdict =
  | { kind: 'new'; action: Action }
  | { kind: 'replay'; action: Action; stored: ActionRecord }
  | { kind: 'mismatch' }

function toActionResult(row: ActionRecord): ActionResult {
  return { action_id: row.actionId, tx_id: row.txId, status: row.status }
}

function indexByActionId(rows: ActionRecord[]): Map<string, ActionRecord> {
  return new Map(rows.map((r) => [r.actionId, r]))
}

// Q4: the cross-account 23505/actions_pkey race is the ONLY in-tx failure we
// translate. Postgres has already aborted the tx (nothing committed), so
// atomicity is preserved for free — we just surface the spec-defined conflict.
function isUniqueViolationOnActionsPk(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false
  const e = err as { code?: unknown; constraint?: unknown }
  return e.code === '23505' && e.constraint === 'actions_pkey'
}

export async function processActions(db: Db, params: ProcessActionsParams): Promise<TxResult> {
  const { envelope, actions } = params

  // baseInsert captures the per-request envelope; every row this request writes
  // is denormalized with game/game_id/finished (Q2/D38).
  const baseInsert = (
    action: Action,
    status: ActionStatus,
    applyTx: boolean,
    errorCode: number | null = null,
  ): ActionInsert => ({
    actionId: action.action_id,
    userId: envelope.userId,
    currency: envelope.currency,
    actionType: action.action,
    amount: action.amount,
    game: envelope.game,
    gameId: envelope.gameId,
    finished: envelope.finished,
    status,
    errorCode,
    applyTx,
  })

  try {
    return await db.transaction(async (tx) => {
      const account = await findForUpdate(tx, envelope.userId, envelope.currency)
      if (!account) return { kind: 'account_not_found' as const }
      const preBatchBalance = account.balance

      // Classifier — one indexed SELECT over the incoming action_ids.
      const storedRows = await findActionsByIds(
        tx,
        actions.map((a) => a.action_id),
      )
      const storedMap = indexByActionId(storedRows)

      const verdicts: Verdict[] = actions.map((a) => {
        const stored = storedMap.get(a.action_id)
        if (!stored) return { kind: 'new', action: a }
        // Payload-identity tuple (D38/Q4): user_id, currency, action_type,
        // amount, original_action_id. Envelope fields (game/game_id/finished)
        // are audit metadata, excluded. bet has no original_action_id → null.
        const idMatches =
          stored.userId === envelope.userId &&
          stored.currency === envelope.currency &&
          stored.actionType === a.action &&
          stored.amount === a.amount &&
          stored.originalActionId === null
        return idMatches ? { kind: 'replay', action: a, stored } : { kind: 'mismatch' }
      })

      // Any PAYLOAD_MISMATCH → whole batch aborts, nothing persisted.
      if (verdicts.some((v) => v.kind === 'mismatch')) {
        return { kind: 'idempotency_conflict' as const }
      }

      const replays = verdicts.filter(
        (v): v is Extract<Verdict, { kind: 'replay' }> => v.kind === 'replay',
      )
      const news = verdicts.filter((v): v is Extract<Verdict, { kind: 'new' }> => v.kind === 'new')

      // C4 row 4: all-REPLAY and every stored row 'rejected' → return the
      // cached rejection (D8). For b3-redux the only rejection is code 100.
      if (
        news.length === 0 &&
        replays.length === verdicts.length &&
        replays.every((v) => v.stored.status === 'rejected')
      ) {
        return {
          kind: 'insufficient_funds' as const,
          rejectedActions: replays.map((v) => toActionResult(v.stored)),
        }
      }

      // PASS 1 — funding gate. Σ amount over NEW bets vs preBatchBalance.
      // Replays contribute 0 (their original debit is already in the balance).
      // (b3-redux: every NEW action is a bet; b4/b5-redux refine this sum.)
      const totalBet = news.reduce((sum, v) => sum + v.action.amount, 0n)

      const rejectAllNew = async (): Promise<TxResult> => {
        const rows = await insertActions(
          tx,
          news.map((v) => baseInsert(v.action, 'rejected', false, ErrorCode.INSUFFICIENT_FUNDS)),
        )
        return { kind: 'insufficient_funds' as const, rejectedActions: rows.map(toActionResult) }
      }

      if (totalBet > preBatchBalance) return rejectAllNew()

      // PASS 2 — in request order, atomic, non-negative running floor. In
      // b3-redux (bets only) Pass 1 already guarantees running ≥ 0; the floor
      // is structurally required for b4/b5-redux mixed-batch composition.
      let running = preBatchBalance
      let pass2Failed = false
      for (const v of verdicts) {
        if (v.kind !== 'new') continue // replays contribute 0
        running -= v.action.amount
        if (running < 0n) {
          pass2Failed = true
          break
        }
      }
      if (pass2Failed) return rejectAllNew()

      // Persist NEW rows only; echo REPLAY rows verbatim.
      const insertedRows =
        news.length > 0
          ? await insertActions(
              tx,
              news.map((v) => baseInsert(v.action, 'applied', true)),
            )
          : []
      if (running !== preBatchBalance) {
        await updateBalance(tx, envelope.userId, envelope.currency, running)
      }

      const insertedMap = indexByActionId(insertedRows)

      const transactions = verdicts.map((v) => {
        if (v.kind === 'replay') return toActionResult(v.stored)
        if (v.kind === 'mismatch') {
          // Unreachable: any mismatch returns idempotency_conflict above. The
          // guard keeps the verdict union exhaustive for the type checker.
          throw new Error('internal: mismatch verdict survived the conflict guard')
        }
        const inserted = insertedMap.get(v.action.action_id)
        if (!inserted) throw new Error('internal: NEW action missing from inserted set')
        return toActionResult(inserted)
      })

      return { kind: 'success' as const, balance: running, transactions }
    })
  } catch (err) {
    if (isUniqueViolationOnActionsPk(err)) return { kind: 'idempotency_conflict' as const }
    throw err
  }
}
