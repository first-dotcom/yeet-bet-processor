import type { FastifyPluginAsync } from 'fastify'
import type { Action } from '../models/action.js'
import {
  AccountNotFoundError,
  AmountSumOverflowError,
  DuplicateActionIdError,
  IdempotencyConflictError,
  InsufficientFundsError,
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
      // missing game/game_id/finished matches neither arm → 400 before here.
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

      // D34: per-action amounts are ≤ MAX_SAFE_INTEGER (Ajv), but their SUM can
      // exceed it. Guard before BigInt math reaches the service.
      let totalBet = 0n
      for (const a of actions) totalBet += BigInt(a.amount)
      if (totalBet > MAX_SAFE) throw new AmountSumOverflowError()

      const internal: Action[] = actions.map((a) => ({
        action: 'bet',
        amount: BigInt(a.amount),
        action_id: a.action_id,
      }))

      const result = await processActions(fastify.db, {
        envelope: { userId: user_id, currency, game, gameId: game_id, finished },
        actions: internal,
      })

      if (result.kind === 'account_not_found') throw new AccountNotFoundError()
      if (result.kind === 'idempotency_conflict') throw new IdempotencyConflictError()
      if (result.kind === 'insufficient_funds') {
        throw new InsufficientFundsError(result.rejectedActions)
      }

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
