import { beforeEach, describe, expect, test, vi } from 'vitest'

vi.mock('../../../src/db/accounts.repository.js')
vi.mock('../../../src/db/actions.repository.js')

import * as accountsRepo from '../../../src/db/accounts.repository.js'
import type { ActionInsert } from '../../../src/db/actions.repository.js'
import * as actionsRepo from '../../../src/db/actions.repository.js'
import type { Db } from '../../../src/db/client.js'
import type { ActionRecord, EnvelopeContext } from '../../../src/models/action.js'
import { processActions } from '../../../src/services/wallet.service.js'

// processActions only touches db.transaction; the repo helpers are mocked, so
// the fake tx is an opaque object passed straight through.
const fakeDb = {
  transaction: <T>(cb: (tx: unknown) => Promise<T>): Promise<T> => cb({}),
} as unknown as Db

const env: EnvelopeContext = {
  userId: 'u',
  currency: 'USD',
  game: 'prov:game',
  gameId: 'round-1',
  finished: true,
}

const bet = (actionId: string, amount: bigint) => ({
  action: 'bet' as const,
  amount,
  action_id: actionId,
})

const storedBet = (over: Partial<ActionRecord>): ActionRecord => ({
  actionId: 'a1',
  userId: 'u',
  currency: 'USD',
  actionType: 'bet',
  amount: 100n,
  game: 'prov:game',
  gameId: 'round-1',
  finished: true,
  originalActionId: null,
  status: 'applied',
  errorCode: null,
  txId: 'orig-tx',
  createdAt: new Date(),
  ...over,
})

let txCounter = 0

beforeEach(() => {
  vi.clearAllMocks()
  txCounter = 0
  vi.mocked(accountsRepo.findForUpdate).mockResolvedValue({
    userId: 'u',
    currency: 'USD',
    balance: 1000n,
  })
  vi.mocked(accountsRepo.updateBalance).mockResolvedValue(undefined)
  vi.mocked(actionsRepo.findActionsByIds).mockResolvedValue([])
  vi.mocked(actionsRepo.insertActions).mockImplementation(
    async (_db: Db, rows: ActionInsert[]): Promise<ActionRecord[]> =>
      rows.map((r) => ({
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
        txId: r.applyTx ? `tx-${++txCounter}` : null,
        createdAt: new Date(),
      })),
  )
  vi.mocked(actionsRepo.findPendingPreRollbacksForActionIds).mockResolvedValue([])
  vi.mocked(actionsRepo.markRolledBack).mockResolvedValue(undefined)
})

describe('wallet_service_classifier', () => {
  test('classifier_returns_new_for_unknown_action_id', async () => {
    const res = await processActions(fakeDb, { envelope: env, actions: [bet('a1', 100n)] })
    expect(res.kind).toBe('success')
    if (res.kind !== 'success') return
    expect(res.balance).toBe(900n)
    expect(res.transactions[0]?.status).toBe('applied')
    expect(actionsRepo.insertActions).toHaveBeenCalledTimes(1)
  })

  test('classifier_returns_replay_for_matching_stored_action', async () => {
    vi.mocked(actionsRepo.findActionsByIds).mockResolvedValue([
      storedBet({ actionId: 'a1', amount: 100n, txId: 'orig-tx', status: 'applied' }),
    ])
    const res = await processActions(fakeDb, { envelope: env, actions: [bet('a1', 100n)] })
    expect(res.kind).toBe('success')
    if (res.kind !== 'success') return
    expect(res.balance).toBe(1000n) // unchanged — replay contributes 0
    expect(res.transactions).toEqual([{ action_id: 'a1', tx_id: 'orig-tx', status: 'applied' }])
    expect(actionsRepo.insertActions).not.toHaveBeenCalled()
    expect(accountsRepo.updateBalance).not.toHaveBeenCalled()
  })

  test('classifier_returns_mismatch_for_payload_divergence', async () => {
    vi.mocked(actionsRepo.findActionsByIds).mockResolvedValue([
      storedBet({ actionId: 'a1', amount: 100n }),
    ])
    const res = await processActions(fakeDb, { envelope: env, actions: [bet('a1', 200n)] })
    expect(res.kind).toBe('idempotency_conflict')
    expect(actionsRepo.insertActions).not.toHaveBeenCalled()
    expect(accountsRepo.updateBalance).not.toHaveBeenCalled()
  })

  test('payload_identity_excludes_envelope_fields', async () => {
    // Stored row differs in game/gameId/finished but identical money tuple →
    // still a replay (NOT a mismatch).
    vi.mocked(actionsRepo.findActionsByIds).mockResolvedValue([
      storedBet({
        actionId: 'a1',
        amount: 100n,
        game: 'other:game',
        gameId: 'other-round',
        finished: false,
        txId: 'orig-tx',
      }),
    ])
    const res = await processActions(fakeDb, { envelope: env, actions: [bet('a1', 100n)] })
    expect(res.kind).toBe('success')
    if (res.kind !== 'success') return
    expect(res.transactions[0]?.tx_id).toBe('orig-tx')
    expect(actionsRepo.insertActions).not.toHaveBeenCalled()
  })
})

describe('wallet_service_passes', () => {
  test('pass_1_excludes_replay_amounts', async () => {
    vi.mocked(accountsRepo.findForUpdate).mockResolvedValue({
      userId: 'u',
      currency: 'USD',
      balance: 150n,
    })
    vi.mocked(actionsRepo.findActionsByIds).mockResolvedValue([
      storedBet({ actionId: 'a1', amount: 100n, status: 'applied', txId: 'orig-tx' }),
    ])
    // Replay a1(100) + NEW a2(100). Without replay exclusion Σ=200 > 150 → would
    // reject; with exclusion Σ(NEW)=100 ≤ 150 → applies.
    const res = await processActions(fakeDb, {
      envelope: env,
      actions: [bet('a1', 100n), bet('a2', 100n)],
    })
    expect(res.kind).toBe('success')
    if (res.kind !== 'success') return
    expect(res.balance).toBe(50n) // 150 - 100 (only NEW debits)
    expect(actionsRepo.insertActions).toHaveBeenCalledTimes(1)
    const inserted = vi.mocked(actionsRepo.insertActions).mock.calls[0]?.[1]
    expect(inserted?.map((r) => r.actionId)).toEqual(['a2'])
  })

  test('pass_1_rejects_when_new_bets_exceed_balance', async () => {
    vi.mocked(accountsRepo.findForUpdate).mockResolvedValue({
      userId: 'u',
      currency: 'USD',
      balance: 50n,
    })
    const res = await processActions(fakeDb, { envelope: env, actions: [bet('a1', 100n)] })
    expect(res.kind).toBe('insufficient_funds')
    if (res.kind !== 'insufficient_funds') return
    expect(res.rejectedActions).toHaveLength(1)
    expect(res.rejectedActions[0]?.status).toBe('rejected')
    expect(accountsRepo.updateBalance).not.toHaveBeenCalled()
  })

  test('pass_2_floor_consistent_at_exact_balance', async () => {
    vi.mocked(accountsRepo.findForUpdate).mockResolvedValue({
      userId: 'u',
      currency: 'USD',
      balance: 100n,
    })
    const res = await processActions(fakeDb, {
      envelope: env,
      actions: [bet('a1', 60n), bet('a2', 40n)],
    })
    expect(res.kind).toBe('success')
    if (res.kind !== 'success') return
    expect(res.balance).toBe(0n)
  })

  test('pass_2_replays_contribute_zero_to_running_balance', async () => {
    vi.mocked(accountsRepo.findForUpdate).mockResolvedValue({
      userId: 'u',
      currency: 'USD',
      balance: 100n,
    })
    vi.mocked(actionsRepo.findActionsByIds).mockResolvedValue([
      storedBet({ actionId: 'a1', amount: 90n, status: 'applied', txId: 'orig-tx' }),
    ])
    // a1 replay (90, contributes 0) + a2 NEW 80. Σ(NEW)=80 ≤ 100 → balance 20.
    const res = await processActions(fakeDb, {
      envelope: env,
      actions: [bet('a1', 90n), bet('a2', 80n)],
    })
    expect(res.kind).toBe('success')
    if (res.kind !== 'success') return
    expect(res.balance).toBe(20n)
  })
})

describe('wallet_service_replay_envelope', () => {
  test('all_replay_all_rejected_returns_cached_rejection_no_inserts', async () => {
    vi.mocked(actionsRepo.findActionsByIds).mockResolvedValue([
      storedBet({ actionId: 'a1', amount: 100n, status: 'rejected', errorCode: 100, txId: null }),
    ])
    const res = await processActions(fakeDb, { envelope: env, actions: [bet('a1', 100n)] })
    expect(res.kind).toBe('insufficient_funds')
    if (res.kind !== 'insufficient_funds') return
    expect(res.rejectedActions).toEqual([{ action_id: 'a1', tx_id: null, status: 'rejected' }])
    expect(actionsRepo.insertActions).not.toHaveBeenCalled()
    expect(accountsRepo.updateBalance).not.toHaveBeenCalled()
  })

  test('new_plus_replay_inserts_only_new_echoes_replay_in_order', async () => {
    vi.mocked(actionsRepo.findActionsByIds).mockResolvedValue([
      storedBet({ actionId: 'a1', amount: 100n, status: 'applied', txId: 'orig-tx' }),
    ])
    const res = await processActions(fakeDb, {
      envelope: env,
      actions: [bet('a1', 100n), bet('a2', 50n)],
    })
    expect(res.kind).toBe('success')
    if (res.kind !== 'success') return
    expect(res.balance).toBe(950n) // 1000 - 50 (only NEW a2)
    expect(res.transactions[0]).toEqual({ action_id: 'a1', tx_id: 'orig-tx', status: 'applied' })
    expect(res.transactions[1]?.action_id).toBe('a2')
    expect(res.transactions[1]?.status).toBe('applied')
    const inserted = vi.mocked(actionsRepo.insertActions).mock.calls[0]?.[1]
    expect(inserted?.map((r) => r.actionId)).toEqual(['a2'])
  })
})

describe('wallet_service_failure_paths', () => {
  test('account_not_found_when_findForUpdate_null', async () => {
    vi.mocked(accountsRepo.findForUpdate).mockResolvedValue(null)
    const res = await processActions(fakeDb, { envelope: env, actions: [bet('a1', 100n)] })
    expect(res.kind).toBe('account_not_found')
  })

  test('cross_account_23505_maps_to_idempotency_conflict', async () => {
    vi.mocked(actionsRepo.insertActions).mockRejectedValue(
      Object.assign(new Error('duplicate key'), {
        code: '23505',
        constraint: 'actions_pkey',
      }),
    )
    const res = await processActions(fakeDb, { envelope: env, actions: [bet('a1', 100n)] })
    expect(res.kind).toBe('idempotency_conflict')
  })

  test('non_pk_unique_violation_rethrows', async () => {
    vi.mocked(actionsRepo.insertActions).mockRejectedValue(
      Object.assign(new Error('other'), { code: '23505', constraint: 'some_other_constraint' }),
    )
    await expect(
      processActions(fakeDb, { envelope: env, actions: [bet('a1', 100n)] }),
    ).rejects.toThrow('other')
  })
})

const win = (actionId: string, amount: bigint) => ({
  action: 'win' as const,
  amount,
  action_id: actionId,
})

describe('wallet_service_win', () => {
  test('win_credits_balance', async () => {
    const res = await processActions(fakeDb, { envelope: env, actions: [win('w1', 100n)] })
    expect(res.kind).toBe('success')
    if (res.kind !== 'success') return
    expect(res.balance).toBe(1100n) // 1000 + 100
  })

  test('pass_1_excludes_win_from_funding_gate', async () => {
    vi.mocked(accountsRepo.findForUpdate).mockResolvedValue({
      userId: 'u',
      currency: 'USD',
      balance: 50n,
    })
    // Σ NEW bets = 100 > 50 → reject; the win's 1000 credit does NOT raise the
    // gate (D21 amended — wins never extend wager capacity).
    const res = await processActions(fakeDb, {
      envelope: env,
      actions: [bet('b1', 100n), win('w1', 1000n)],
    })
    expect(res.kind).toBe('insufficient_funds')
    expect(accountsRepo.updateBalance).not.toHaveBeenCalled()
  })

  test('pass_2_win_credits_before_later_bet', async () => {
    vi.mocked(accountsRepo.findForUpdate).mockResolvedValue({
      userId: 'u',
      currency: 'USD',
      balance: 100n,
    })
    // Pass1 Σbet=100 ≤ 100 ✓; Pass2: win→150, bet→50.
    const res = await processActions(fakeDb, {
      envelope: env,
      actions: [win('w1', 50n), bet('b1', 100n)],
    })
    expect(res.kind).toBe('success')
    if (res.kind !== 'success') return
    expect(res.balance).toBe(50n)
  })

  test('balance_overflow_returns_kind_and_writes_nothing', async () => {
    vi.mocked(accountsRepo.findForUpdate).mockResolvedValue({
      userId: 'u',
      currency: 'USD',
      balance: BigInt(Number.MAX_SAFE_INTEGER),
    })
    const res = await processActions(fakeDb, { envelope: env, actions: [win('w1', 1n)] })
    expect(res.kind).toBe('balance_overflow')
    // Pre-write guard — apply path never inserted/updated.
    expect(actionsRepo.insertActions).not.toHaveBeenCalled()
    expect(accountsRepo.updateBalance).not.toHaveBeenCalled()
  })

  test('cross_type_stored_bet_replay_win_is_mismatch', async () => {
    vi.mocked(actionsRepo.findActionsByIds).mockResolvedValue([
      storedBet({ actionId: 'x1', actionType: 'bet', amount: 100n }),
    ])
    const res = await processActions(fakeDb, { envelope: env, actions: [win('x1', 100n)] })
    expect(res.kind).toBe('idempotency_conflict')
    expect(actionsRepo.insertActions).not.toHaveBeenCalled()
  })
})

const rollback = (actionId: string, originalActionId: string) => ({
  action: 'rollback' as const,
  action_id: actionId,
  original_action_id: originalActionId,
})

const storedRollback = (over: Partial<ActionRecord>): ActionRecord => ({
  actionId: 'r1',
  userId: 'u',
  currency: 'USD',
  actionType: 'rollback',
  amount: null,
  game: 'prov:game',
  gameId: 'round-1',
  finished: true,
  originalActionId: 'tgt',
  status: 'pre_rollback_pending',
  errorCode: null,
  txId: 'pending-tx',
  createdAt: new Date(),
  ...over,
})

describe('wallet_service_rollback', () => {
  beforeEach(() => {
    vi.mocked(actionsRepo.findPendingPreRollbacksForActionIds).mockResolvedValue([])
    vi.mocked(actionsRepo.markRolledBack).mockResolvedValue(undefined)
  })

  test('rollback_of_applied_bet_credits_target_amount', async () => {
    vi.mocked(actionsRepo.findActionsByIds).mockResolvedValue([
      storedBet({ actionId: 'b1', amount: 100n, status: 'applied', txId: 'btx' }),
    ])
    const res = await processActions(fakeDb, { envelope: env, actions: [rollback('rb1', 'b1')] })
    expect(res.kind).toBe('success')
    if (res.kind !== 'success') return
    expect(res.balance).toBe(1100n) // 1000 + 100 credit
    expect(actionsRepo.markRolledBack).toHaveBeenCalledWith(expect.anything(), ['b1'])
    const inserted = vi.mocked(actionsRepo.insertActions).mock.calls[0]?.[1]
    expect(inserted?.[0]?.status).toBe('applied')
    expect(inserted?.[0]?.actionType).toBe('rollback')
    expect(inserted?.[0]?.amount).toBe(100n) // target's amount (Q6)
    expect(inserted?.[0]?.originalActionId).toBe('b1')
    expect(inserted?.[0]?.applyTx).toBe(true)
  })

  test('rollback_of_applied_win_debits_target_amount', async () => {
    vi.mocked(actionsRepo.findActionsByIds).mockResolvedValue([
      storedBet({ actionId: 'w1', actionType: 'win', amount: 200n, status: 'applied' }),
    ])
    const res = await processActions(fakeDb, { envelope: env, actions: [rollback('rb1', 'w1')] })
    expect(res.kind).toBe('success')
    if (res.kind !== 'success') return
    expect(res.balance).toBe(800n) // 1000 - 200 debit
  })

  test('rollback_of_rollback_returns_rollback_rejected_201', async () => {
    vi.mocked(actionsRepo.findActionsByIds).mockResolvedValue([
      storedRollback({ actionId: 'r0', status: 'applied', actionType: 'rollback' }),
    ])
    const res = await processActions(fakeDb, { envelope: env, actions: [rollback('rb1', 'r0')] })
    expect(res.kind).toBe('rollback_rejected')
    if (res.kind !== 'rollback_rejected') return
    expect(res.code).toBe(201)
    expect(actionsRepo.markRolledBack).not.toHaveBeenCalled()
    expect(accountsRepo.updateBalance).not.toHaveBeenCalled()
  })

  test('rollback_of_rejected_target_returns_rollback_rejected_202', async () => {
    vi.mocked(actionsRepo.findActionsByIds).mockResolvedValue([
      storedBet({ actionId: 'b1', status: 'rejected', errorCode: 100, txId: null }),
    ])
    const res = await processActions(fakeDb, { envelope: env, actions: [rollback('rb1', 'b1')] })
    expect(res.kind).toBe('rollback_rejected')
    if (res.kind !== 'rollback_rejected') return
    expect(res.code).toBe(202)
  })

  test('rollback_of_rolled_back_target_returns_202', async () => {
    vi.mocked(actionsRepo.findActionsByIds).mockResolvedValue([
      storedBet({ actionId: 'b1', status: 'rolled_back' }),
    ])
    const res = await processActions(fakeDb, { envelope: env, actions: [rollback('rb1', 'b1')] })
    expect(res.kind).toBe('rollback_rejected')
    if (res.kind !== 'rollback_rejected') return
    expect(res.code).toBe(202)
  })

  test('rollback_cross_scope_returns_202_without_revealing_state', async () => {
    vi.mocked(actionsRepo.findActionsByIds).mockResolvedValue([
      storedBet({ actionId: 'b1', currency: 'EUR', status: 'applied' }),
    ])
    const res = await processActions(fakeDb, { envelope: env, actions: [rollback('rb1', 'b1')] })
    expect(res.kind).toBe('rollback_rejected')
    if (res.kind !== 'rollback_rejected') return
    expect(res.code).toBe(202)
  })

  test('rollback_unknown_target_persists_pre_pending_with_tx_id', async () => {
    const res = await processActions(fakeDb, { envelope: env, actions: [rollback('rb1', 'ghost')] })
    expect(res.kind).toBe('success')
    if (res.kind !== 'success') return
    expect(res.balance).toBe(1000n) // unchanged
    const inserted = vi.mocked(actionsRepo.insertActions).mock.calls[0]?.[1]
    expect(inserted?.[0]?.status).toBe('pre_rollback_pending')
    expect(inserted?.[0]?.amount).toBeNull()
    expect(inserted?.[0]?.originalActionId).toBe('ghost')
    expect(inserted?.[0]?.applyTx).toBe(true) // Q1 — fresh tx_id
    expect(accountsRepo.updateBalance).not.toHaveBeenCalled()
  })

  test('committed_pending_makes_matching_bet_noop_excluded_from_pass1', async () => {
    vi.mocked(accountsRepo.findForUpdate).mockResolvedValue({
      userId: 'u',
      currency: 'USD',
      balance: 50n,
    })
    vi.mocked(actionsRepo.findPendingPreRollbacksForActionIds).mockResolvedValue([
      storedRollback({ actionId: 'rb0', originalActionId: 'b1', status: 'pre_rollback_pending' }),
    ])
    // bet b1 100 > balance 50, but it MATCHES a committed pending → noop, NOT
    // counted in Pass 1 → batch succeeds, balance unchanged.
    const res = await processActions(fakeDb, { envelope: env, actions: [bet('b1', 100n)] })
    expect(res.kind).toBe('success')
    if (res.kind !== 'success') return
    expect(res.balance).toBe(50n)
    const inserted = vi.mocked(actionsRepo.insertActions).mock.calls[0]?.[1]
    expect(inserted?.[0]?.status).toBe('noop_matched_pre_rollback')
    expect(inserted?.[0]?.amount).toBe(100n) // real amount
    expect(inserted?.[0]?.originalActionId).toBeNull()
    expect(inserted?.[0]?.applyTx).toBe(true) // Q1
  })

  test('in_batch_bet_then_rollback_of_sibling_net_zero', async () => {
    vi.mocked(accountsRepo.findForUpdate).mockResolvedValue({
      userId: 'u',
      currency: 'USD',
      balance: 200n,
    })
    const res = await processActions(fakeDb, {
      envelope: env,
      actions: [bet('b1', 50n), rollback('rb1', 'b1')],
    })
    expect(res.kind).toBe('success')
    if (res.kind !== 'success') return
    expect(res.balance).toBe(200n) // -50 then +50
    expect(actionsRepo.markRolledBack).toHaveBeenCalledWith(expect.anything(), ['b1'])
  })

  test('in_batch_rollback_before_target_then_bet_X_noops', async () => {
    const res = await processActions(fakeDb, {
      envelope: env,
      actions: [rollback('rb1', 'x'), bet('x', 100n)],
    })
    expect(res.kind).toBe('success')
    if (res.kind !== 'success') return
    expect(res.balance).toBe(1000n) // rollback pre_pending, bet x noop
    const inserted = vi.mocked(actionsRepo.insertActions).mock.calls[0]?.[1]
    expect(inserted?.find((r) => r.actionId === 'rb1')?.status).toBe('pre_rollback_pending')
    expect(inserted?.find((r) => r.actionId === 'x')?.status).toBe('noop_matched_pre_rollback')
  })

  test('in_batch_double_pre_rollback_same_target_second_rejects_202', async () => {
    const res = await processActions(fakeDb, {
      envelope: env,
      actions: [rollback('rb1', 'x'), rollback('rb2', 'x')],
    })
    expect(res.kind).toBe('partial_success')
    if (res.kind !== 'partial_success') return
    const inserted = vi.mocked(actionsRepo.insertActions).mock.calls[0]?.[1]
    expect(inserted?.find((r) => r.actionId === 'rb1')?.status).toBe('pre_rollback_pending')
    const rb2 = inserted?.find((r) => r.actionId === 'rb2')
    expect(rb2?.status).toBe('rejected')
    expect(rb2?.errorCode).toBe(202)
  })

  test('in_batch_two_rollbacks_same_applied_target_second_rejects_202', async () => {
    vi.mocked(actionsRepo.findActionsByIds).mockResolvedValue([
      storedBet({ actionId: 'b1', amount: 100n, status: 'applied' }),
    ])
    const res = await processActions(fakeDb, {
      envelope: env,
      actions: [rollback('rb1', 'b1'), rollback('rb2', 'b1')],
    })
    expect(res.kind).toBe('partial_success')
    if (res.kind !== 'partial_success') return
    const inserted = vi.mocked(actionsRepo.insertActions).mock.calls[0]?.[1]
    expect(inserted?.find((r) => r.actionId === 'rb1')?.status).toBe('applied')
    expect(inserted?.find((r) => r.actionId === 'rb2')?.errorCode).toBe(202)
  })

  test('rollback_of_win_drives_balance_negative_rejects_batch', async () => {
    vi.mocked(accountsRepo.findForUpdate).mockResolvedValue({
      userId: 'u',
      currency: 'USD',
      balance: 50n,
    })
    vi.mocked(actionsRepo.findActionsByIds).mockResolvedValue([
      storedBet({ actionId: 'w1', actionType: 'win', amount: 100n, status: 'applied' }),
    ])
    const res = await processActions(fakeDb, { envelope: env, actions: [rollback('rb1', 'w1')] })
    expect(res.kind).toBe('insufficient_funds')
    expect(actionsRepo.markRolledBack).not.toHaveBeenCalled()
    expect(accountsRepo.updateBalance).not.toHaveBeenCalled()
  })

  test('pass1_rollback_credit_does_not_fund_sibling_bet', async () => {
    // balance 100, [rollback-of-bet(50) credit, bet 120]. In-order would be
    // 100+50-120=30≥0, but Pass 1 totalBet=120>100 → reject whole batch/100.
    vi.mocked(accountsRepo.findForUpdate).mockResolvedValue({
      userId: 'u',
      currency: 'USD',
      balance: 100n,
    })
    vi.mocked(actionsRepo.findActionsByIds).mockResolvedValue([
      storedBet({ actionId: 'b0', amount: 50n, status: 'applied' }),
    ])
    const res = await processActions(fakeDb, {
      envelope: env,
      actions: [rollback('rb1', 'b0'), bet('b1', 120n)],
    })
    expect(res.kind).toBe('insufficient_funds')
    expect(accountsRepo.updateBalance).not.toHaveBeenCalled()
  })

  test('d30_5_matched_noop_persists_even_when_sibling_bet_fails_funding', async () => {
    vi.mocked(accountsRepo.findForUpdate).mockResolvedValue({
      userId: 'u',
      currency: 'USD',
      balance: 50n,
    })
    vi.mocked(actionsRepo.findPendingPreRollbacksForActionIds).mockResolvedValue([
      storedRollback({ actionId: 'rb0', originalActionId: 'b1', status: 'pre_rollback_pending' }),
    ])
    // b1 matches a pending (noop, non-event); b2 100 > 50 → funding fail.
    const res = await processActions(fakeDb, {
      envelope: env,
      actions: [bet('b1', 10n), bet('b2', 100n)],
    })
    expect(res.kind).toBe('insufficient_funds')
    const inserted = vi.mocked(actionsRepo.insertActions).mock.calls[0]?.[1]
    const b1 = inserted?.find((r) => r.actionId === 'b1')
    const b2 = inserted?.find((r) => r.actionId === 'b2')
    expect(b1?.status).toBe('noop_matched_pre_rollback') // D30.5 — NOT flattened
    expect(b1?.applyTx).toBe(true)
    expect(b2?.status).toBe('rejected')
    expect(b2?.errorCode).toBe(100)
    expect(accountsRepo.updateBalance).not.toHaveBeenCalled()
  })

  test('rollback_of_bet_credit_overflow_returns_balance_overflow_nothing_persisted', async () => {
    vi.mocked(accountsRepo.findForUpdate).mockResolvedValue({
      userId: 'u',
      currency: 'USD',
      balance: BigInt(Number.MAX_SAFE_INTEGER),
    })
    vi.mocked(actionsRepo.findActionsByIds).mockResolvedValue([
      storedBet({ actionId: 'b1', amount: 1n, status: 'applied' }),
    ])
    const res = await processActions(fakeDb, { envelope: env, actions: [rollback('rb1', 'b1')] })
    expect(res.kind).toBe('balance_overflow')
    expect(actionsRepo.insertActions).not.toHaveBeenCalled()
    expect(actionsRepo.markRolledBack).not.toHaveBeenCalled()
    expect(accountsRepo.updateBalance).not.toHaveBeenCalled()
  })

  test('rollback_replay_echoes_stored_does_not_re_evaluate_target', async () => {
    // Stored rollback row is 'applied' with origtx. Replaying it must echo,
    // NOT run the state machine against the (now rolled_back) target.
    vi.mocked(actionsRepo.findActionsByIds).mockResolvedValue([
      storedRollback({
        actionId: 'rb1',
        originalActionId: 'b1',
        status: 'applied',
        amount: 100n,
        txId: 'orig-rb-tx',
      }),
    ])
    const res = await processActions(fakeDb, { envelope: env, actions: [rollback('rb1', 'b1')] })
    expect(res.kind).toBe('success')
    if (res.kind !== 'success') return
    expect(res.transactions[0]).toEqual({
      action_id: 'rb1',
      tx_id: 'orig-rb-tx',
      status: 'applied',
    })
    expect(actionsRepo.insertActions).not.toHaveBeenCalled()
    expect(actionsRepo.markRolledBack).not.toHaveBeenCalled()
    expect(accountsRepo.updateBalance).not.toHaveBeenCalled()
  })

  test('rollback_replay_different_original_action_id_is_mismatch', async () => {
    vi.mocked(actionsRepo.findActionsByIds).mockResolvedValue([
      storedRollback({ actionId: 'rb1', originalActionId: 'b1', status: 'applied' }),
    ])
    const res = await processActions(fakeDb, { envelope: env, actions: [rollback('rb1', 'DIFF')] })
    expect(res.kind).toBe('idempotency_conflict')
    expect(actionsRepo.insertActions).not.toHaveBeenCalled()
  })

  test('cross_type_stored_bet_replay_rollback_is_mismatch', async () => {
    vi.mocked(actionsRepo.findActionsByIds).mockResolvedValue([
      storedBet({ actionId: 'x1', actionType: 'bet', amount: 100n }),
    ])
    const res = await processActions(fakeDb, { envelope: env, actions: [rollback('x1', 'tgt')] })
    expect(res.kind).toBe('idempotency_conflict')
  })

  test('all_new_rollback_rejected_201_no_replay_returns_rollback_rejected', async () => {
    vi.mocked(actionsRepo.findActionsByIds).mockResolvedValue([
      storedRollback({ actionId: 'r0', status: 'applied', actionType: 'rollback' }),
    ])
    const res = await processActions(fakeDb, { envelope: env, actions: [rollback('rb1', 'r0')] })
    expect(res.kind).toBe('rollback_rejected')
    if (res.kind !== 'rollback_rejected') return
    expect(res.code).toBe(201)
    // audit row still inserted (idempotency), but applyTx:false → tx_id null
    const inserted = vi.mocked(actionsRepo.insertActions).mock.calls[0]?.[1]
    expect(inserted?.[0]?.status).toBe('rejected')
    expect(inserted?.[0]?.applyTx).toBe(false)
  })
})
