// phase d 3/3 (D18) — property: the Stripe-pattern idempotency core. For ANY
// bet amount and ANY replay count, re-submitting the SAME signed request must
// return the SAME tx_id and debit the balance EXACTLY ONCE (the cached result
// is echoed verbatim — D8/D40 — never re-evaluated). Hard to enumerate by
// example (amount × replay-count); a real defect here is a double-charge.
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
const TEST_SECRET = 'prop-idempotency-secret'
const START = 1_000_000_000n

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

describe('property: idempotent replay (same tx_id, debited once)', () => {
  test('re-submitting an identical bet K times never double-charges', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 1_000_000 }),
        fc.integer({ min: 2, max: 5 }),
        async (amount, replays) => {
          const userId = `prop-idem-${randomUUID()}`
          await seed.db.insert(accounts).values({ userId, currency: 'USD', balance: START })
          const { rawBody, authHeader } = signedRequest(
            {
              user_id: userId,
              currency: 'USD',
              game: 'prop:idem',
              game_id: randomUUID(),
              finished: true,
              actions: [{ action: 'bet', amount, action_id: randomUUID() }],
            },
            TEST_SECRET,
          )

          const first = await post(rawBody, authHeader)
          expect(first.statusCode).toBe(200)
          const tx0 = first.json().transactions[0].tx_id as string
          const expectedBalance = Number(START) - amount
          expect(first.json().balance).toBe(expectedBalance)

          for (let i = 0; i < replays; i++) {
            const again = await post(rawBody, authHeader)
            expect(again.statusCode).toBe(200)
            // Same cached tx_id, and the balance never moves again — the
            // single debit is NOT repeated on replay.
            expect(again.json().transactions[0].tx_id).toBe(tx0)
            expect(again.json().balance).toBe(expectedBalance)
          }
        },
      ),
      { seed: 0x1d3e17, numRuns: 25, endOnFailure: true },
    )
  }, 60_000)
})
