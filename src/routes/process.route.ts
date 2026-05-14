import type { FastifyPluginAsync } from 'fastify'
import { BalanceLookupRequest } from '../schemas/process.js'
import { getBalance } from '../services/wallet.service.js'

export const processRoute: FastifyPluginAsync = async (fastify) => {
  fastify.post<{ Body: BalanceLookupRequest }>(
    '/aggregator/takehome/process',
    { schema: { body: BalanceLookupRequest } },
    async (req) => {
      const { user_id, currency } = req.body
      const balance = await getBalance(fastify.db, user_id, currency)
      return { balance }
    },
  )
}
