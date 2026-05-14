import type { FastifyPluginAsync } from 'fastify'

export const processRoute: FastifyPluginAsync = async (fastify, _opts) => {
  fastify.post('/aggregator/takehome/process', async () => ({ balance: 0 }))
}
