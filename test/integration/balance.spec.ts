import type { FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { buildApp } from '../../src/server.js'
import { resetDbForTest, testDatabaseUrl } from '../fixtures/db-reset.js'
import { signedRequest } from '../fixtures/hmac.js'

const TEST_DB_URL = testDatabaseUrl()
const TEST_SECRET = 'integration-test-secret'
const ACCEPTANCE_USER_ID = '8|USDT|USD'
const ACCEPTANCE_CURRENCY = 'USD'
const ACCEPTANCE_BALANCE = 74322001n

let app: FastifyInstance

const sign = (body: object) => signedRequest(body, TEST_SECRET)

const post = (rawBody: string, authHeader: string) =>
  app.inject({
    method: 'POST',
    url: '/aggregator/takehome/process',
    headers: { 'content-type': 'application/json', authorization: authHeader },
    payload: rawBody,
  })

// ───────────────── acceptance scenario B (canonical seed) ─────────────────

describe('balance_lookup_acceptance', () => {
  beforeEach(async () => {
    await resetDbForTest({
      databaseUrl: TEST_DB_URL,
      accountsToSeed: [
        { userId: ACCEPTANCE_USER_ID, currency: ACCEPTANCE_CURRENCY, balance: ACCEPTANCE_BALANCE },
      ],
    })
    app = await buildApp({
      secret: TEST_SECRET,
      db: { databaseUrl: TEST_DB_URL },
      logger: false,
    })
  })

  afterEach(async () => {
    await app.close()
  })

  test('acceptance_B__signed_lookup_for_seeded_account_returns_balance', async () => {
    const { rawBody, authHeader } = sign({
      user_id: ACCEPTANCE_USER_ID,
      currency: ACCEPTANCE_CURRENCY,
    })
    const res = await post(rawBody, authHeader)
    expect(res.statusCode).toBe(200)
    expect(res.body).toBe('{"balance":74322001}')
  })
})

// ───────────────── unknown user (no seed needed) ──────────────────────────

describe('balance_unknown_user', () => {
  beforeEach(async () => {
    await resetDbForTest({ databaseUrl: TEST_DB_URL, accountsToSeed: [] })
    app = await buildApp({
      secret: TEST_SECRET,
      db: { databaseUrl: TEST_DB_URL },
      logger: false,
    })
  })

  afterEach(async () => {
    await app.close()
  })

  test('unknown_user_returns_422_with_code_103', async () => {
    const unknownUserId = `nobody-${Date.now()}`
    const { rawBody, authHeader } = sign({ user_id: unknownUserId, currency: 'USD' })
    const res = await post(rawBody, authHeader)
    expect(res.statusCode).toBe(422)
    expect(res.json()).toEqual({ code: 103, message: 'Account not found' })
  })
})

// ───────────────── composite PK insurance (B.4) — isolated user ───────────
//
// Same user_id is registered for one currency only; a lookup with a different
// currency must miss the composite PK and return 404. D3 makes (user_id,
// currency) the PK; this test pins the case-sensitive composite behavior.

describe('composite_pk_insurance', () => {
  const TEST_USER = `composite-pk-${Date.now()}`

  beforeEach(async () => {
    await resetDbForTest({
      databaseUrl: TEST_DB_URL,
      accountsToSeed: [{ userId: TEST_USER, currency: 'USD', balance: 1000n }],
    })
    app = await buildApp({
      secret: TEST_SECRET,
      db: { databaseUrl: TEST_DB_URL },
      logger: false,
    })
  })

  afterEach(async () => {
    await app.close()
  })

  test('same_user_different_currency_returns_422', async () => {
    const { rawBody, authHeader } = sign({ user_id: TEST_USER, currency: 'EUR' })
    const res = await post(rawBody, authHeader)
    expect(res.statusCode).toBe(422)
    expect(res.json()).toEqual({ code: 103, message: 'Account not found' })
  })
})

// ───────────────── body-shape validation (Ajv → 400) — isolated user ──────

describe('balance_validation', () => {
  const TEST_USER = `validation-balance-${Date.now()}`

  beforeEach(async () => {
    await resetDbForTest({
      databaseUrl: TEST_DB_URL,
      accountsToSeed: [{ userId: TEST_USER, currency: 'USD', balance: 1000n }],
    })
    app = await buildApp({
      secret: TEST_SECRET,
      db: { databaseUrl: TEST_DB_URL },
      logger: false,
    })
  })

  afterEach(async () => {
    await app.close()
  })

  test('missing_currency_returns_400_validation_error', async () => {
    const { rawBody, authHeader } = sign({ user_id: TEST_USER })
    const res = await post(rawBody, authHeader)
    expect(res.statusCode).toBe(400)
  })

  test('extra_field_in_body_returns_400_validation_error', async () => {
    const { rawBody, authHeader } = sign({
      user_id: TEST_USER,
      currency: 'USD',
      unexpected_field: 'should_be_rejected',
    })
    const res = await post(rawBody, authHeader)
    expect(res.statusCode).toBe(400)
  })
})
