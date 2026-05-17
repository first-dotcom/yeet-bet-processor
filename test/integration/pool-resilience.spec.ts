// phase d 1/3 (pre-audit MEDIUM 2 + tracked backlog): prove the pg pool
// degrades gracefully under the realistic failure modes the "never-ending
// system" requirement implies. Each test builds its OWN short-lived makeDb
// pool against db_test and ends it in `finally`, so nothing interferes with
// the shared suite (pid-targeted termination only touches this pool's own
// backends; the exhaustion pool is max:1 and self-contained).
//
// NOT vitest-tested (operational concerns — require network / orchestrator
// fault injection, documented in the d1 retro instead):
//  - DB temporarily unreachable then restored (needs docker compose control).
//  - Half-open TCP through a NAT/firewall idle drop (needs L3 fault injection;
//    the keepAlive *wiring* is proven by the options-passthrough test below).
import { describe, expect, test } from 'vitest'
import { makeDb } from '../../src/db/client.js'
import { testDatabaseUrl } from '../fixtures/db-reset.js'

const TEST_DB_URL = testDatabaseUrl()
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

// pg-pool stores the resolved config on `pool.options`; it is not on the
// public @types/pg `Pool` surface, so read it through a narrow cast (house
// style — same `as` boundary discipline as the repository's result casts).
interface PoolLifetimeOptions {
  maxLifetimeSeconds: number
  keepAlive: boolean
  keepAliveInitialDelayMillis: number
}
const lifetimeOptions = (pool: unknown): PoolLifetimeOptions =>
  (pool as { options: PoolLifetimeOptions }).options

describe('db_pool_resilience', () => {
  test('configured lifecycle options + last-resort defaults reach the pg pool', async () => {
    // Explicit opts (the path the Fastify plugin uses to thread env config).
    const explicit = makeDb({
      connectionString: TEST_DB_URL,
      maxLifetimeSeconds: 1234,
      keepAlive: false,
      keepAliveInitialDelayMillis: 222,
    })
    try {
      const o = lifetimeOptions(explicit.pool)
      expect(o.maxLifetimeSeconds).toBe(1234)
      // `?? DEFAULT` is nullish — an explicit `false` must survive, not flip on.
      expect(o.keepAlive).toBe(false)
      expect(o.keepAliveInitialDelayMillis).toBe(222)
    } finally {
      await explicit.pool.end()
    }

    // No opts (the path standalone scripts take) → last-resort defaults.
    const def = makeDb({ connectionString: TEST_DB_URL })
    try {
      const o = lifetimeOptions(def.pool)
      expect(o.maxLifetimeSeconds).toBe(1800)
      expect(o.keepAlive).toBe(true)
      expect(o.keepAliveInitialDelayMillis).toBe(10_000)
    } finally {
      await def.pool.end()
    }
  })

  test('pool exhaustion: extra acquire times out, then recovers after a release', async () => {
    const ctx = makeDb({
      connectionString: TEST_DB_URL,
      max: 1,
      connectionTimeoutMillis: 400,
    })
    try {
      const c1 = await ctx.pool.connect()
      try {
        // max=1 and c1 is held ⇒ the second acquire has no client and must
        // reject once connectionTimeoutMillis elapses (pg-pool throws
        // "timeout exceeded when trying to connect").
        await expect(ctx.pool.connect()).rejects.toThrow(/timeout/i)
      } finally {
        c1.release()
      }
      // The slot is free again ⇒ a fresh acquire succeeds (pool recovered).
      const c2 = await ctx.pool.connect()
      const r = await c2.query('SELECT 1 AS ok')
      expect(r.rows[0]?.ok).toBe(1)
      c2.release()
    } finally {
      await ctx.pool.end()
    }
  })

  test('a terminated backend does not crash the process and the pool recovers', async () => {
    const ctx = makeDb({ connectionString: TEST_DB_URL, max: 2 })
    const admin = makeDb({ connectionString: TEST_DB_URL, max: 1 })
    try {
      const c = await ctx.pool.connect()
      const pid = (await c.query('SELECT pg_backend_pid() AS pid')).rows[0]?.pid as number
      c.release() // back to the pool, now idle

      // Kill that backend from an independent connection. The idle pooled
      // client's socket resets → pg-pool re-emits 'error' on the Pool. WITHOUT
      // makeDb's pool.on('error') handler (audit-1 FIX 2) Node would treat it
      // as an unhandled 'error' and terminate the process; the handler logs +
      // lets pg-pool reap the dead client. This test surviving + the recovery
      // query succeeding IS the proof the handler holds.
      await admin.pool.query('SELECT pg_terminate_backend($1)', [pid])

      let ok = false
      for (let i = 0; i < 40 && !ok; i++) {
        try {
          const r = await ctx.pool.query('SELECT 1 AS ok')
          ok = r.rows[0]?.ok === 1
        } catch {
          // A query may land on the not-yet-reaped dead client and reject
          // once; the pool then discards it. Retry until a fresh client
          // serves the query.
          await sleep(50)
        }
      }
      expect(ok).toBe(true)
    } finally {
      await ctx.pool.end()
      await admin.pool.end()
    }
  })

  test('maxLifetimeSeconds recycles a pooled connection (shipped recycle option)', async () => {
    // 1s lifetime so the recycle is observable within the test; the shipped
    // default is 1800s — same mechanism, different constant.
    const ctx = makeDb({
      connectionString: TEST_DB_URL,
      max: 1,
      maxLifetimeSeconds: 1,
    })
    try {
      const c1 = await ctx.pool.connect()
      const pid1 = (await c1.query('SELECT pg_backend_pid() AS pid')).rows[0]?.pid as number
      c1.release()

      // Exceed the 1s lifetime while idle ⇒ pg-pool retires the connection.
      await sleep(1500)

      const c2 = await ctx.pool.connect()
      const pid2 = (await c2.query('SELECT pg_backend_pid() AS pid')).rows[0]?.pid as number
      c2.release()

      // A different backend pid proves the original connection was recycled,
      // not reused.
      expect(pid2).not.toBe(pid1)
    } finally {
      await ctx.pool.end()
    }
  }, 10_000)
})
