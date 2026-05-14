import type { FastifyPluginAsync } from 'fastify'

export const healthRoute: FastifyPluginAsync = async (fastify, _opts) => {
  fastify.get('/health', async () => ({ status: 'ok' }))
}
