// audit-3 FIX 9 (MEDIUM): the request body-size limit (config
// REQUEST_BODY_LIMIT_BYTES, wired via buildApp({bodyLimit})) had no boundary
// test. Fastify enforces bodyLimit during the raw-body read — BEFORE the
// application/json HMAC content-type parser runs — so an over-limit request is
// rejected with 413 (FST_ERR_CTP_BODY_TOO_LARGE) and the HMAC verifier never
// executes. These pin at-limit (routes normally) vs over-limit (413).
import type { FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { buildApp } from '../../src/server.js'
import { resetDbForTest, testDatabaseUrl } from '../fixtures/db-reset.js'
import { signRequestBody } from '../fixtures/hmac.js'

const TEST_DB_URL = testDatabaseUrl()
const TEST_SECRET = 'limits-test-secret'
const LIMIT = 1024

const LIMIT_USER = 'limuser'

// Build a balance-lookup body of EXACTLY `bytes` length by padding the
// optional, unbounded `game_id` (UserId maxLength:256 / Currency maxLength:16
// forbid padding those; BalanceLookupEnvelope tolerates+ignores game_id). All
// ASCII → 1 byte/char, so body length is linear in the pad size.
function bodyOfExactBytes(bytes: number): string {
  const make = (gid: string) =>
    JSON.stringify({ user_id: LIMIT_USER, currency: 'USD', game_id: gid })
  const fixed = Buffer.byteLength(make('')) // body length with empty game_id
  const padLen = bytes - fixed
  if (padLen < 1) throw new Error(`target ${bytes} below minimum ${fixed + 1}`)
  const rawBody = make('x'.repeat(padLen))
  if (Buffer.byteLength(rawBody) !== bytes) {
    throw new Error(`got ${Buffer.byteLength(rawBody)} bytes, wanted ${bytes}`)
  }
  return rawBody
}

let app: FastifyInstance

const post = (rawBody: string, authHeader: string) =>
  app.inject({
    method: 'POST',
    url: '/aggregator/takehome/process',
    headers: { 'content-type': 'application/json', authorization: authHeader },
    payload: rawBody,
  })

describe('request_body_limit_boundary', () => {
  const atLimitBody = bodyOfExactBytes(LIMIT)

  beforeEach(async () => {
    await resetDbForTest({
      databaseUrl: TEST_DB_URL,
      accountsToSeed: [{ userId: LIMIT_USER, currency: 'USD', balance: 4242n }],
    })
    app = await buildApp({
      secret: TEST_SECRET,
      db: { databaseUrl: TEST_DB_URL },
      logger: false,
      bodyLimit: LIMIT,
    })
  })
  afterEach(async () => {
    await app.close()
  })

  test('body_at_limit_succeeds', async () => {
    const auth = signRequestBody(atLimitBody, TEST_SECRET)
    const res = await post(atLimitBody, auth)
    expect(res.statusCode).not.toBe(413)
    expect(res.statusCode).toBe(200)
  })

  test('body_over_limit_returns_413', async () => {
    const overBody = bodyOfExactBytes(LIMIT + 1)
    const auth = signRequestBody(overBody, TEST_SECRET)
    const res = await post(overBody, auth)
    // Fastify rejects the oversized body before the HMAC parser runs.
    expect(res.statusCode).toBe(413)
  })

  test('body_exactly_at_limit_with_valid_hmac_routes_normally', async () => {
    const auth = signRequestBody(atLimitBody, TEST_SECRET)
    const res = await post(atLimitBody, auth)
    // HMAC ran (signature valid) and the route resolved the seeded balance.
    expect(res.statusCode).toBe(200)
    expect(res.body).toBe('{"balance":4242}')
  })
})
