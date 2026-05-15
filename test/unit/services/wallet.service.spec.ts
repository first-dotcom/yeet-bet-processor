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
