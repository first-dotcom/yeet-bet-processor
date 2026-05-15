import type { FastifyPluginAsync } from 'fastify'
import type { Action } from '../models/action.js'
import {
  AccountNotFoundError,
  AmountSumOverflowError,
  DuplicateActionIdError,
  IdempotencyConflictError,
  InsufficientFundsError,
  OriginalNotRollbackableError,
  RollbackOfRollbackError,
} from '../models/errors.js'
import { ProcessRequest } from '../schemas/process.js'
import { getBalance, processActions } from '../services/wallet.service.js'

const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER)

export const processRoute: FastifyPluginAsync = async (fastify) => {
  fastify.post<{ Body: ProcessRequest }>(
    '/aggregator/takehome/process',
    { schema: { body: ProcessRequest } },
    async (req) => {
      const body = req.body

      // No `actions` key ⇒ balance lookup (envelope fields tolerated+ignored).
      // The schema's two disjoint arms guarantee: a request with `actions` but
      // missing game/game_id matches neither arm → 400 before here (finished is
      // optional per D39).
      if (!('actions' in body)) {
        const balance = await getBalance(fastify.db, body.user_id, body.currency)
        return { balance }
      }

      const { user_id, currency, game, game_id, finished, actions } = body

      // D20: within-request duplicate action_id rejected at the route layer
      // (HTTP 422 / code 200) — distinct from cross-request replay, which the
      // service treats idempotently.
      if (actions.length > 1) {
        const seen = new Set<string>()
        for (const a of actions) {
          if (seen.has(a.action_id)) throw new DuplicateActionIdError()
          seen.add(a.action_id)
        }
      }

      // D34/D39: per-action amounts are ≤ MAX_SAFE_INTEGER (Ajv), but a per-type
      // SUM can exceed it. Guard per-type before BigInt math reaches the service.
      let totalBet = 0n
      let totalWin = 0n
      for (const a of actions) {
        if (a.action === 'bet') totalBet += BigInt(a.amount)
        else if (a.action === 'win') totalWin += BigInt(a.amount)
      }
      if (totalBet > MAX_SAFE || totalWin > MAX_SAFE) throw new AmountSumOverflowError()

      // FIX 1 (audit-1, CRITICAL): the Uuid wire schema accepts uppercase hex
      // (RFC 4122 §3 mandates receivers accept it), but Postgres canonicalizes
      // the `uuid` type to lowercase. The service keys its in-memory classifier
      // maps (byActionId / inBatchTargets / insertedMap / pending claims) by the
      // raw client string, so un-normalized casing → lookup miss → HTTP 500 and
      // silent rollback mis-resolution (uppercase original_action_id targeting a
      // stored lowercase action recorded as pre_rollback_pending). Normalize
      // here, the single wire→internal chokepoint, so every downstream lookup,
      // comparison, and stored row uses the same canonical lowercase form.
      const internal: Action[] = actions.map((a) =>
        a.action === 'bet'
          ? {
              action: 'bet' as const,
              amount: BigInt(a.amount),
              action_id: a.action_id.toLowerCase(),
            }
          : a.action === 'win'
            ? {
                action: 'win' as const,
                amount: BigInt(a.amount),
                action_id: a.action_id.toLowerCase(),
              }
            : {
                action: 'rollback' as const,
                action_id: a.action_id.toLowerCase(),
                original_action_id: a.original_action_id.toLowerCase(),
              },
      )

      const result = await processActions(fastify.db, {
        envelope: { userId: user_id, currency, game, gameId: game_id, finished },
        actions: internal,
      })

      if (result.kind === 'account_not_found') throw new AccountNotFoundError()
      if (result.kind === 'idempotency_conflict') throw new IdempotencyConflictError()
      if (result.kind === 'insufficient_funds') {
        throw new InsufficientFundsError(result.rejectedActions)
      }
      // C4 row 4b/4c: every NEW row rejected with a rollback-domain code (or a
      // cached all-rejected replay) → 422, no transactions.
      if (result.kind === 'rollback_rejected') {
        throw result.code === 201
          ? new RollbackOfRollbackError()
          : new OriginalNotRollbackableError()
      }
      // D39: the service detects a resulting balance outside the safe-integer
      // range BEFORE it writes (a pre-write guard — a post-success route check
      // would persist an unrenderable balance and poison the account). It
      // signals via this kind; nothing was persisted. → deterministic 400/204.
      if (result.kind === 'balance_overflow') throw new AmountSumOverflowError()

      // success | partial_success → 200 with the spec wire shape. Field order
      // game_id → transactions → balance is locked (exact-bytes test). balance
      // is a bigint; the app-wide reply serializer renders it as a JSON number.
      return {
        game_id,
        transactions: result.transactions.map((t) => ({
          action_id: t.action_id,
          tx_id: t.tx_id,
        })),
        balance: result.balance,
      }
    },
  )
}
