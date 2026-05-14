import type { FastifyInstance } from 'fastify'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'vitest'
import { config } from '../../src/config.js'
import { makeDb } from '../../src/db/client.js'
import { accounts } from '../../src/db/schema.js'
import { buildApp } from '../../src/server.js'
import { signedRequest } from '../fixtures/hmac.js'

const TEST_SECRET = 'integration-test-secret'
const ACCEPTANCE_USER_ID = '8|USDT|USD'
const ACCEPTANCE_CURRENCY = 'USD'
const ACCEPTANCE_BALANCE = 74322001n

let app: FastifyInstance

beforeAll(async () => {
  // Ensure the acceptance account exists; idempotent.
  const { db, pool } = makeDb({ connectionString: config.DATABASE_URL })
  try {
    await db
      .insert(accounts)
      .values({
        userId: ACCEPTANCE_USER_ID,
        currency: ACCEPTANCE_CURRENCY,
        balance: ACCEPTANCE_BALANCE,
      })
      .onConflictDoUpdate({
        target: [accounts.userId, accounts.currency],
        set: { balance: ACCEPTANCE_BALANCE },
      })
  } finally {
    await pool.end()
  }
})

beforeEach(async () => {
  app = await buildApp({
    secret: TEST_SECRET,
    db: { databaseUrl: config.DATABASE_URL },
    logger: false,
  })
})

afterEach(async () => {
  await app.close()
})

afterAll(async () => {
  // Leave the acceptance account in place for the seed/runner scripts.
})

describe('balance_lookup', () => {
  test('acceptance_B__signed_lookup_for_seeded_account_returns_balance', async () => {
    const { rawBody, authHeader } = signedRequest(
      { user_id: ACCEPTANCE_USER_ID, currency: ACCEPTANCE_CURRENCY },
      TEST_SECRET,
    )
    const res = await app.inject({
      method: 'POST',
      url: '/aggregator/takehome/process',
      headers: { 'content-type': 'application/json', authorization: authHeader },
      payload: rawBody,
    })
    expect(res.statusCode).toBe(200)
    expect(res.body).toBe('{"balance":74322001}')
  })

  test('unknown_user_returns_404_with_code_103', async () => {
    const unknownUserId = `nobody-${Date.now()}`
    const { rawBody, authHeader } = signedRequest(
      { user_id: unknownUserId, currency: 'USD' },
      TEST_SECRET,
    )
    const res = await app.inject({
      method: 'POST',
      url: '/aggregator/takehome/process',
      headers: { 'content-type': 'application/json', authorization: authHeader },
      payload: rawBody,
    })
    expect(res.statusCode).toBe(404)
    expect(res.json()).toEqual({ code: 103, message: 'Account not found' })
  })

  test('known_user_wrong_currency_returns_404_with_code_103', async () => {
    const { rawBody, authHeader } = signedRequest(
      { user_id: ACCEPTANCE_USER_ID, currency: 'EUR' },
      TEST_SECRET,
    )
    const res = await app.inject({
      method: 'POST',
      url: '/aggregator/takehome/process',
      headers: { 'content-type': 'application/json', authorization: authHeader },
      payload: rawBody,
    })
    expect(res.statusCode).toBe(404)
    expect(res.json()).toEqual({ code: 103, message: 'Account not found' })
  })

  test('missing_currency_returns_400_validation_error', async () => {
    const { rawBody, authHeader } = signedRequest({ user_id: ACCEPTANCE_USER_ID }, TEST_SECRET)
    const res = await app.inject({
      method: 'POST',
      url: '/aggregator/takehome/process',
      headers: { 'content-type': 'application/json', authorization: authHeader },
      payload: rawBody,
    })
    expect(res.statusCode).toBe(400)
  })

  test('extra_field_in_body_returns_400_validation_error', async () => {
    const { rawBody, authHeader } = signedRequest(
      {
        user_id: ACCEPTANCE_USER_ID,
        currency: ACCEPTANCE_CURRENCY,
        unexpected_field: 'should_be_rejected',
      },
      TEST_SECRET,
    )
    const res = await app.inject({
      method: 'POST',
      url: '/aggregator/takehome/process',
      headers: { 'content-type': 'application/json', authorization: authHeader },
      payload: rawBody,
    })
    expect(res.statusCode).toBe(400)
  })
})
