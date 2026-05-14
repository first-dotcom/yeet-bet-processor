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
}

export function makeDb(opts: MakeDbOptions): DbContext {
  const pool = new pg.Pool({
    connectionString: opts.connectionString,
    ...(opts.max !== undefined ? { max: opts.max } : {}),
    ...(opts.min !== undefined ? { min: opts.min } : {}),
  })
  const db: Db = drizzle(pool)
  return { db, pool }
}
