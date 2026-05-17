import type { FastifyPluginAsync } from 'fastify'
import fp from 'fastify-plugin'
import type pg from 'pg'
import { type Db, makeDb } from '../db/client.js'

export interface DbPluginOptions {
  databaseUrl: string
  poolMax?: number
  poolMin?: number
  poolConnectionTimeoutMs?: number
  poolStatementTimeoutMs?: number
  poolKeepAlive?: boolean
  poolKeepAliveInitialDelayMs?: number
  poolMaxLifetimeSeconds?: number
}

declare module 'fastify' {
  interface FastifyInstance {
    db: Db
    pool: pg.Pool
  }
}

const dbPlugin: FastifyPluginAsync<DbPluginOptions> = async (fastify, opts) => {
  const { db, pool } = makeDb({
    connectionString: opts.databaseUrl,
    ...(opts.poolMax !== undefined ? { max: opts.poolMax } : {}),
    ...(opts.poolMin !== undefined ? { min: opts.poolMin } : {}),
    ...(opts.poolConnectionTimeoutMs !== undefined
      ? { connectionTimeoutMillis: opts.poolConnectionTimeoutMs }
      : {}),
    ...(opts.poolStatementTimeoutMs !== undefined
      ? { statementTimeoutMs: opts.poolStatementTimeoutMs }
      : {}),
    ...(opts.poolKeepAlive !== undefined ? { keepAlive: opts.poolKeepAlive } : {}),
    ...(opts.poolKeepAliveInitialDelayMs !== undefined
      ? { keepAliveInitialDelayMillis: opts.poolKeepAliveInitialDelayMs }
      : {}),
    ...(opts.poolMaxLifetimeSeconds !== undefined
      ? { maxLifetimeSeconds: opts.poolMaxLifetimeSeconds }
      : {}),
  })
  await pool.query('SELECT 1')
  fastify.decorate('db', db)
  fastify.decorate('pool', pool)
  fastify.addHook('onClose', async () => {
    await pool.end()
  })
}

export default fp(dbPlugin, { name: 'db' })
