import { sql } from 'drizzle-orm'
import type { FastifyPluginAsync } from 'fastify'

export const readyRoute: FastifyPluginAsync = async (fastify, _opts) => {
  fastify.get('/ready', async (_req, reply) => {
    // buildApp can be called without a db (e.g. error-handler unit tests):
    // no DB configured ⇒ not ready by definition, never a crash.
    if (!fastify.hasDecorator('db')) {
      return reply.code(503).send({ status: 'not_ready' })
    }
    try {
      await fastify.db.execute(sql`SELECT 1`)
      return { status: 'ready' }
    } catch {
      return reply.code(503).send({ status: 'not_ready' })
    }
  })
}
