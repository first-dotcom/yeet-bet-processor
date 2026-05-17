// phase d 3/3 (D18) — property: a rollback is the exact inverse of its bet.
// For ANY bet amount, bet-then-rollback must leave the balance identical to
// the start (the core money invariant of the wallet round-trip). Exercises
// the full HTTP → HMAC → service → DB path, not a unit stub. Unique account
// per run ⇒ no cross-run interference (no per-run truncate needed).
import { randomUUID } from 'node:crypto'
import fc from 'fast-check'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { type DbContext, makeDb } from '../../src/db/client.js'
import { accounts } from '../../src/db/schema.js'
import { buildApp } from '../../src/server.js'
import { resetDbForTest, testDatabaseUrl } from '../fixtures/db-reset.js'
import { signedRequest } from '../fixtures/hmac.js'

const TEST_DB_URL = testDatabaseUrl()
const TEST_SECRET = 'prop-rollback-inverse-secret'
const START = 1_000_000_000n // ≫ any generated bet; stays < MAX_SAFE_INTEGER

let app: FastifyInstance
let seed: DbContext

beforeAll(async () => {
  await resetDbForTest({ databaseUrl: TEST_DB_URL, accountsToSeed: [] })
  app = await buildApp({ secret: TEST_SECRET, db: { databaseUrl: TEST_DB_URL }, logger: false })
  seed = makeDb({ connectionString: TEST_DB_URL })
})
afterAll(async () => {
  await app.close()
  await seed.pool.end()
})

const post = (rawBody: string, authHeader: string) =>
  app.inject({
    method: 'POST',
    url: '/aggregator/takehome/process',
    headers: { 'content-type': 'application/json', authorization: authHeader },
    payload: rawBody,
  })

describe('property: rollback inverts a bet (balance round-trips)', () => {
  test('bet then rollback restores the starting balance for any amount', async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 1_000_000 }), async (amount) => {
        const userId = `prop-rbinv-${randomUUID()}`
        await seed.db.insert(accounts).values({ userId, currency: 'USD', balance: START })
        const env = { user_id: userId, currency: 'USD', game: 'prop:rbinv', game_id: randomUUID() }
        const betId = randomUUID()

        const bet = signedRequest(
          { ...env, finished: true, actions: [{ action: 'bet', amount, action_id: betId }] },
          TEST_SECRET,
        )
        const betRes = await post(bet.rawBody, bet.authHeader)
        expect(betRes.statusCode).toBe(200)
        expect(betRes.json().balance).toBe(Number(START) - amount)

        const rb = signedRequest(
          {
            ...env,
            finished: true,
            actions: [{ action: 'rollback', action_id: randomUUID(), original_action_id: betId }],
          },
          TEST_SECRET,
        )
        const rbRes = await post(rb.rawBody, rb.authHeader)
        expect(rbRes.statusCode).toBe(200)

        const look = signedRequest({ user_id: userId, currency: 'USD' }, TEST_SECRET)
        const lookRes = await post(look.rawBody, look.authHeader)
        expect(lookRes.statusCode).toBe(200)
        // The invariant: bet (−amount) + rollback (+amount) ⇒ net zero.
        expect(lookRes.json().balance).toBe(Number(START))
      }),
      { seed: 0x524249, numRuns: 25, endOnFailure: true },
    )
  }, 60_000)
})
