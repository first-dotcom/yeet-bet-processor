import { findAccount, findForUpdate, updateBalance } from '../db/accounts.repository.js'
import {
  type ActionInsert,
  findActionsByIds,
  findPendingPreRollbacksForActionIds,
  insertActions,
  markRolledBack,
} from '../db/actions.repository.js'
import type { Db } from '../db/client.js'
import type {
  Action,
  ActionRecord,
  ActionResult,
  ActionStatus,
  ActionType,
  EnvelopeContext,
  TxResult,
} from '../models/action.js'
import { AccountNotFoundError, ErrorCode } from '../models/errors.js'

const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER)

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

// Effective target view used by the rollback state machine. Sourced from a
// committed row OR overlaid by an earlier in-batch action/transition.
interface TargetView {
  actionType: ActionType
  amount: bigint | null
  userId: string
  currency: string
  status: ActionStatus
}

// Rollback state machine classification. Balance-independent — depends only on
// the target view + pending claims, never on balance.
type RollbackClass =
  | {
      kind: 'applied'
      delta: bigint
      targetAmount: bigint
      targetActionId: string
      targetView: TargetView
    }
  | { kind: 'pre_pending' }
  | { kind: 'reject'; code: 201 | 202 }

// Per-NEW-action plan produced by the in-order resolution walk.
interface NewPlan {
  index: number
  action: Action
  status: ActionStatus
  errorCode: number | null
  applyTx: boolean
  derivedAmount: bigint | null // rollback applied → target amount; else null
  delta: bigint // balance contribution; 0 for replay/noop/pending/reject
  targetActionId?: string // applied rollback → mark this row rolled_back
}

// Internal tx-callback outcome. Every terminal TxResult kind passes straight
// through; the `committed` intermediate carries the persisted state to the
// post-commit transactions builder. Splitting it this way keeps the
// transactions-array assertions OUTSIDE the tx — a post-commit throw can no
// longer roll back the audit/rejection rows, so idempotency-replay history is
// preserved.
interface TxCommitted {
  kind: 'committed'
  balance: bigint
  anyNewRejected: boolean
  verdicts: Verdict[]
  insertedRows: ActionRecord[]
}
type TxOutcome = TxResult | TxCommitted

function toActionResult(row: ActionRecord): ActionResult {
  return { action_id: row.actionId, tx_id: row.txId, status: row.status }
}

function indexByActionId(rows: ActionRecord[]): Map<string, ActionRecord> {
  return new Map(rows.map((r) => [r.actionId, r]))
}

// The cross-account 23505/actions_pkey race is the ONLY in-tx failure we
// translate. Postgres has already aborted the tx (nothing committed).
function isUniqueViolationOnActionsPk(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false
  const e = err as { code?: unknown; constraint?: unknown }
  return e.code === '23505' && e.constraint === 'actions_pkey'
}

// Canonical check order: not-found → scope(202) → type(201) →
// status≠applied(202) → apply. Order prevents a cross-account state oracle.
function classifyRollback(
  originalActionId: string,
  env: EnvelopeContext,
  resolveTarget: (oid: string) => TargetView | undefined,
  hasPendingClaim: (oid: string) => boolean,
): RollbackClass {
  const t = resolveTarget(originalActionId)
  if (!t) {
    // A pending claim on this id means an earlier in-batch/committed rollback
    // already pre-rolled it back; a second rollback of the same id is rejected.
    if (hasPendingClaim(originalActionId)) return { kind: 'reject', code: 202 }
    return { kind: 'pre_pending' }
  }
  if (t.userId !== env.userId || t.currency !== env.currency) return { kind: 'reject', code: 202 }
  if (t.actionType === 'rollback') return { kind: 'reject', code: 201 }
  if (t.status !== 'applied') return { kind: 'reject', code: 202 }
  // applied bet/win — amount is non-null (CHECK chk_action_amount_when_bet_win).
  const targetAmount = t.amount as bigint
  const delta = t.actionType === 'bet' ? targetAmount : -targetAmount
  return { kind: 'applied', delta, targetAmount, targetActionId: originalActionId, targetView: t }
}

export async function processActions(db: Db, params: ProcessActionsParams): Promise<TxResult> {
  const { envelope, actions } = params

  // baseInsert generalized for rollback: rollback rows carry NO client
  // amount — applied rollback persists the TARGET's amount, all other rollback
  // rows persist NULL; original_action_id is set on rollback rows only. game/
  // game_id/finished are envelope-level.
  const baseInsert = (
    plan: NewPlan,
    statusOverride?: ActionStatus,
    errorOverride?: number | null,
    applyTxOverride?: boolean,
  ): ActionInsert => {
    const a = plan.action
    const status = statusOverride ?? plan.status
    const isRollback = a.action === 'rollback'
    // rollback rows carry NO client amount: applied rollback persists the
    // TARGET's amount (plan.derivedAmount), every other rollback row persists
    // NULL. bet/win rows persist the client amount.
    let amount: bigint | null
    if (!isRollback) {
      amount = (a as { amount: bigint }).amount
    } else if (status === 'applied') {
      amount = plan.derivedAmount
    } else {
      amount = null
    }
    return {
      actionId: a.action_id,
      userId: envelope.userId,
      currency: envelope.currency,
      actionType: a.action,
      amount,
      game: envelope.game,
      gameId: envelope.gameId,
      finished: envelope.finished ?? null,
      originalActionId: isRollback
        ? (a as { original_action_id: string }).original_action_id
        : null,
      status,
      errorCode: errorOverride !== undefined ? errorOverride : plan.errorCode,
      applyTx: applyTxOverride !== undefined ? applyTxOverride : plan.applyTx,
    }
  }

  let outcome: TxOutcome
  try {
    outcome = await db.transaction(async (tx): Promise<TxOutcome> => {
      const account = await findForUpdate(tx, envelope.userId, envelope.currency)
      if (!account) return { kind: 'account_not_found' as const }
      const preBatchBalance = account.balance

      const rollbackOriginalIds = actions
        .filter((a): a is Extract<Action, { action: 'rollback' }> => a.action === 'rollback')
        .map((a) => a.original_action_id)

      // Lookup A: one widened SELECT — classifier rows (incoming
      // action_ids) ∪ rollback target rows (original_action_ids).
      const lookupAIds = [...new Set([...actions.map((a) => a.action_id), ...rollbackOriginalIds])]
      const byActionId = indexByActionId(await findActionsByIds(tx, lookupAIds))

      // Lookup B: scope-filtered committed pre_rollback_pending
      // rows whose originalActionId ∈ (bet/win action_ids ∪ rollback originals).
      const betWinIncomingIds = actions
        .filter((a) => a.action === 'bet' || a.action === 'win')
        .map((a) => a.action_id)
      const pendingRows = await findPendingPreRollbacksForActionIds(
        tx,
        [...new Set([...betWinIncomingIds, ...rollbackOriginalIds])],
        envelope.userId,
        envelope.currency,
      )
      const committedPendingOriginalIds = new Set(
        pendingRows.map((r) => r.originalActionId).filter((x): x is string => x !== null),
      )

      // Pre-pass classifier (action-type-discriminated identity tuple).
      const verdicts: Verdict[] = actions.map((a) => {
        const stored = byActionId.get(a.action_id)
        if (!stored) return { kind: 'new', action: a }
        const idMatches =
          stored.userId === envelope.userId &&
          stored.currency === envelope.currency &&
          stored.actionType === a.action &&
          (a.action === 'rollback'
            ? stored.originalActionId === a.original_action_id
            : stored.amount === a.amount && stored.originalActionId === null)
        return idMatches ? { kind: 'replay', action: a, stored } : { kind: 'mismatch' }
      })
      if (verdicts.some((v) => v.kind === 'mismatch')) {
        return { kind: 'idempotency_conflict' as const }
      }

      const replays = verdicts.filter(
        (v): v is Extract<Verdict, { kind: 'replay' }> => v.kind === 'replay',
      )
      const newVerdicts = verdicts
        .map((v, i) => ({ v, i }))
        .filter((x): x is { v: Extract<Verdict, { kind: 'new' }>; i: number } => x.v.kind === 'new')

      // Maps a cached/first rejected errorCode to the matching TxResult kind.
      const rejectionResult = (code: number, rejectedActions: ActionResult[]): TxResult => {
        if (
          code === ErrorCode.ROLLBACK_OF_ROLLBACK ||
          code === ErrorCode.ORIGINAL_NOT_ROLLBACKABLE
        ) {
          return { kind: 'rollback_rejected', code: code as 201 | 202, rejectedActions }
        }
        return { kind: 'insufficient_funds', rejectedActions }
      }

      // All-REPLAY and every stored row 'rejected' → cached rejection echoing
      // the original code (100 or 201/202). The
      // `replays.length === verdicts.length` clause is implied by
      // `newVerdicts.length === 0` here (the mismatch guard above already
      // returned, so verdicts = news ∪ replays) — kept explicit/defensive.
      if (
        newVerdicts.length === 0 &&
        replays.length === verdicts.length &&
        replays.every((v) => v.stored.status === 'rejected')
      ) {
        return rejectionResult(
          replays[0]?.stored.errorCode ?? ErrorCode.INSUFFICIENT_FUNDS,
          replays.map((v) => toActionResult(v.stored)),
        )
      }

      // ───── Resolution walk (in request order, balance-INDEPENDENT) ─────
      const inBatchTargets = new Map<string, TargetView>()
      const inBatchPendingClaims = new Set<string>()
      const resolveTarget = (oid: string): TargetView | undefined => {
        const overlaid = inBatchTargets.get(oid)
        if (overlaid) return overlaid
        const c = byActionId.get(oid)
        return c
          ? {
              actionType: c.actionType,
              amount: c.amount,
              userId: c.userId,
              currency: c.currency,
              status: c.status,
            }
          : undefined
      }
      const hasPendingClaim = (oid: string): boolean =>
        committedPendingOriginalIds.has(oid) || inBatchPendingClaims.has(oid)

      const plans: NewPlan[] = []
      for (const { v, i } of newVerdicts) {
        const a = v.action
        if (a.action === 'bet' || a.action === 'win') {
          const matched = hasPendingClaim(a.action_id)
          if (matched) {
            plans.push({
              index: i,
              action: a,
              status: 'noop_matched_pre_rollback',
              errorCode: null,
              // applyTx:true so the row is assigned a fresh tx_id at insert —
              // spec scenarios I/J show non-null tx_ids on the wire and the
              // classifier echoes the stored tx_id on replay, so it must be
              // deterministic from insert time.
              applyTx: true,
              derivedAmount: null,
              delta: 0n,
            })
          } else {
            const delta = a.action === 'bet' ? -a.amount : a.amount
            plans.push({
              index: i,
              action: a,
              status: 'applied',
              errorCode: null,
              applyTx: true,
              derivedAmount: null,
              delta,
            })
            inBatchTargets.set(a.action_id, {
              actionType: a.action,
              amount: a.amount,
              userId: envelope.userId,
              currency: envelope.currency,
              status: 'applied',
            })
          }
        } else {
          const cls = classifyRollback(
            a.original_action_id,
            envelope,
            resolveTarget,
            hasPendingClaim,
          )
          if (cls.kind === 'applied') {
            // classifyRollback already resolved + snapshotted the target;
            // reuse it. No second resolve, no dead guard — targetView is
            // non-null by construction on the applied branch.
            inBatchTargets.set(cls.targetActionId, {
              ...cls.targetView,
              status: 'rolled_back',
            })
            // An applied rollback is itself a rollback row. Register its OWN
            // action_id as an in-batch target so a sibling
            // rollback-of-this-rollback later in the same batch resolves it as
            // actionType='rollback' → classifyRollback returns 201 (no
            // undo the undo), instead of silently recording it as a
            // pre_rollback_pending.
            inBatchTargets.set(a.action_id, {
              actionType: 'rollback',
              amount: cls.targetAmount,
              userId: envelope.userId,
              currency: envelope.currency,
              status: 'applied',
            })
            plans.push({
              index: i,
              action: a,
              status: 'applied',
              errorCode: null,
              applyTx: true,
              derivedAmount: cls.targetAmount,
              delta: cls.delta,
              targetActionId: cls.targetActionId,
            })
          } else if (cls.kind === 'pre_pending') {
            inBatchPendingClaims.add(a.original_action_id)
            plans.push({
              index: i,
              action: a,
              status: 'pre_rollback_pending',
              errorCode: null,
              // applyTx:true so the row gets a fresh tx_id at insert (the
              // wire shows non-null tx_ids; replay must echo it
              // deterministically).
              applyTx: true,
              derivedAmount: null,
              delta: 0n,
            })
          } else {
            plans.push({
              index: i,
              action: a,
              status: 'rejected',
              errorCode: cls.code,
              applyTx: false, // rejected rows have no tx_id
              derivedAmount: null,
              delta: 0n,
            })
          }
        }
      }

      // Pass 1 — funding gate. Σ amount over NEW *applied bets* only.
      // noop bets, replay bets, wins, rollbacks all contribute 0.
      const totalBet = plans.reduce(
        (s, p) =>
          p.action.action === 'bet' && p.status === 'applied'
            ? s + (p.action as { amount: bigint }).amount
            : s,
        0n,
      )

      // rejectAllNew: flatten NEW → rejected/100, EXCEPT matched-noop
      // rows which persist as noop_matched_pre_rollback (a non-event cannot be
      // rejected for insufficient funds).
      const rejectAllNew = async (): Promise<TxResult> => {
        const rows = await insertActions(
          tx,
          plans.map((p) =>
            p.status === 'noop_matched_pre_rollback'
              ? baseInsert(p)
              : baseInsert(p, 'rejected', ErrorCode.INSUFFICIENT_FUNDS, false),
          ),
        )
        return {
          kind: 'insufficient_funds' as const,
          rejectedActions: rows.filter((r) => r.status === 'rejected').map(toActionResult),
        }
      }

      if (totalBet > preBatchBalance) return rejectAllNew()

      // Pass 2 — in request order, non-negative running floor. Rollback-of-win
      // debits can trip it; rollback-of-bet credits cannot.
      let running = preBatchBalance
      const planByIndex = new Map(plans.map((p) => [p.index, p]))
      for (let i = 0; i < verdicts.length; i++) {
        const p = planByIndex.get(i)
        if (!p) continue // replay → 0
        running += p.delta
        if (running < 0n) return rejectAllNew()
      }

      // Balance-range guard — BEFORE any write. Reachable via a
      // rollback-of-bet credit. Nothing persisted.
      if (running > MAX_SAFE) return { kind: 'balance_overflow' as const }

      // Persist NEW rows in request order; THEN flip targets rolled_back (so a
      // same-batch sibling bet exists as 'applied' before the WHERE-guarded
      // transition runs). `plans` is already index-ascending (built from
      // newVerdicts = verdicts.map((v,i)=>...).filter(...)); the sort is
      // defensive — it preserves the invariant if that build site ever moves.
      const orderedPlans = [...plans].sort((x, y) => x.index - y.index)
      const insertedRows =
        orderedPlans.length > 0
          ? await insertActions(
              tx,
              orderedPlans.map((p) => baseInsert(p)),
            )
          : []
      const targetIds = orderedPlans
        .map((p) => p.targetActionId)
        .filter((x): x is string => x !== undefined)
      if (targetIds.length > 0) await markRolledBack(tx, targetIds)
      if (running !== preBatchBalance) {
        await updateBalance(tx, envelope.userId, envelope.currency, running)
      }

      const anyNewNonRejected = plans.some((p) => p.status !== 'rejected')
      const anyNewRejected = plans.some((p) => p.status === 'rejected')
      const anyReplayNonRejected = replays.some((v) => v.stored.status !== 'rejected')

      // Every NEW row rejected (201/202), nothing else surviving →
      // route throws the FIRST rejected row's code (request order).
      if (!anyNewNonRejected && !anyReplayNonRejected && anyNewRejected) {
        const first = orderedPlans.find((p) => p.status === 'rejected')
        return rejectionResult(
          first?.errorCode ?? ErrorCode.ORIGINAL_NOT_ROLLBACKABLE,
          insertedRows.filter((r) => r.status === 'rejected').map(toActionResult),
        )
      }

      // Hand the persisted state to the post-commit builder. The
      // transactions-array construction (with its internal-invariant
      // assertions) runs OUTSIDE the tx so a defensive throw cannot roll back
      // the audit/rejection rows already inserted above (preserves
      // idempotency-replay history).
      return {
        kind: 'committed' as const,
        balance: running,
        anyNewRejected,
        verdicts,
        insertedRows,
      }
    })
  } catch (err) {
    if (isUniqueViolationOnActionsPk(err)) return { kind: 'idempotency_conflict' as const }
    throw err
  }

  if (outcome.kind !== 'committed') return outcome

  // Post-commit (tx already durably committed): build the response
  // transactions in request order. A throw here surfaces as a 500 WITHOUT
  // rolling back the committed rows — the assertions flag a real internal bug
  // while keeping idempotency-replay history intact.
  const insertedMap = indexByActionId(outcome.insertedRows)
  const transactions = outcome.verdicts.map((v) => {
    if (v.kind === 'replay') return toActionResult(v.stored)
    if (v.kind !== 'new') {
      // Unreachable: mismatch verdicts are short-circuited inside the tx by
      // the conflict guard before persistence. Narrowed by elimination.
      throw new Error('internal: non-new/replay verdict reached post-commit map')
    }
    const inserted = insertedMap.get(v.action.action_id)
    if (!inserted) throw new Error('internal: NEW action missing from inserted set')
    return toActionResult(inserted)
  })

  // partial_success ≡ success on the wire; rejected rows already carry
  // tx_id:null (applyTx:false) — the implicit per-row failure signal.
  return {
    kind: outcome.anyNewRejected ? ('partial_success' as const) : ('success' as const),
    balance: outcome.balance,
    transactions,
  }
}
