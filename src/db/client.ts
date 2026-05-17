import { type NodePgDatabase, drizzle } from 'drizzle-orm/node-postgres'
import pg from 'pg'

export type Db = NodePgDatabase

export interface DbContext {
  db: Db
  pool: pg.Pool
}

export interface MakeDbOptions {
  connectionString: string
  max?: number
  min?: number
  // audit-1 FIX 3: bound pool-exhaustion + stuck-query latency cliffs (D19
  // p99 < 100ms). Defaulted here so standalone scripts (seed, migrate-test,
  // benchmark) get the protection too without each having to thread config.
  connectionTimeoutMillis?: number
  statementTimeoutMs?: number
  keepAlive?: boolean
  keepAliveInitialDelayMillis?: number
  maxLifetimeSeconds?: number
}

// Last-resort defaults: every makeDb caller (incl. scripts) is protected even
// when it does not thread config. The Fastify path passes explicit config
// values (which default to the same values in config.ts).
const DEFAULT_CONNECTION_TIMEOUT_MS = 5000
const DEFAULT_STATEMENT_TIMEOUT_MS = 5000
const DEFAULT_POOL_KEEPALIVE = true
const DEFAULT_POOL_KEEPALIVE_INITIAL_DELAY_MS = 10_000
const DEFAULT_POOL_MAX_LIFETIME_SECONDS = 1800

export function makeDb(opts: MakeDbOptions): DbContext {
  const pool = new pg.Pool({
    connectionString: opts.connectionString,
    ...(opts.max !== undefined ? { max: opts.max } : {}),
    ...(opts.min !== undefined ? { min: opts.min } : {}),
    connectionTimeoutMillis: opts.connectionTimeoutMillis ?? DEFAULT_CONNECTION_TIMEOUT_MS,
    // node-postgres applies statement_timeout per pooled connection.
    statement_timeout: opts.statementTimeoutMs ?? DEFAULT_STATEMENT_TIMEOUT_MS,
    // `?? DEFAULT` (nullish) so an explicit `false` disables keepAlive — only
    // an unset value falls back to the default.
    keepAlive: opts.keepAlive ?? DEFAULT_POOL_KEEPALIVE,
    keepAliveInitialDelayMillis:
      opts.keepAliveInitialDelayMillis ?? DEFAULT_POOL_KEEPALIVE_INITIAL_DELAY_MS,
    maxLifetimeSeconds: opts.maxLifetimeSeconds ?? DEFAULT_POOL_MAX_LIFETIME_SECONDS,
  })

  // audit-1 FIX 2 (HIGH): pg.Pool emits 'error' for idle pooled clients on
  // PG failover / restart / idle TCP reset. With NO listener, Node treats it
  // as an unhandled 'error' event and terminates the process — directly
  // contradicting the spec's "the system is never-ending" requirement. Log
  // and let the pool reap/replace the dead client; never exit or rethrow.
  // console.error is a deliberate, documented exception to the Pino-only
  // logging rule: makeDb is shared by the Fastify plugin AND standalone
  // scripts, so no structured logger is reachable at pool construction.
  pool.on('error', (err) => {
    console.error('[db] idle pool client error (pool will recover):', err)
  })

  const db: Db = drizzle(pool)
  return { db, pool }
}
