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
// audit-4 L6 capped game_id at maxLength:256, so a valid balance-lookup body
// padded via game_id tops out at ~fixed(51)+256 ≈ 307 bytes. LIMIT=256 keeps
// the padded body a VALID lookup (game_id ≤ 256) while still exercising the
// at-limit (200) vs over-limit (413) body-size boundary — the boundary
// behavior is value-independent; only the construction must respect the cap.
const LIMIT = 256

const LIMIT_USER = 'limuser'

// Build a balance-lookup body of EXACTLY `bytes` length by padding `game_id`
// (BalanceLookupEnvelope tolerates+ignores it; UserId/Currency are too tightly
// capped to pad). game_id is now bounded (L6, maxLength:256), so LIMIT must
// stay ≤ ~307 for the padded body to remain schema-valid. All ASCII → 1
// byte/char, so body length is linear in the pad size.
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

// ───────────── production body limit vs maxItems:100 (audit-4 M1) ─────────
//
// audit-4 M1: the validation.spec.ts maxItems tests run against Fastify's
// 1 MB DEFAULT bodyLimit (buildApp omits bodyLimit there), so a 1000-action
// (~79 KB) batch reaches the schema → maxItems:100 → 400. In PRODUCTION the
// entrypoint wires config.REQUEST_BODY_LIMIT_BYTES (default 65536), so the
// same body is rejected at 413 BEFORE the parser/HMAC/schema ever run — the
// order D42 originally claimed ("schema cap trips before 413") is
// body-size-dependent, not absolute. These pin the real production boundary.
//
// The 413 body is the Fastify-default envelope ({statusCode,error,message}),
// NOT {code,message} — a BUG-9-class envelope inconsistency, accepted today
// and deferred to phase d (see patterns.md "Structured-envelope discipline").

describe('production_body_limit_boundary', () => {
  const PROD_LIMIT = 65536 // matches config.ts REQUEST_BODY_LIMIT_BYTES default
  const ENV = {
    user_id: 'plimuser',
    currency: 'USD',
    game: 'acceptance:test',
    game_id: '1761032910245540510',
    finished: true,
  }
  const bets = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      action: 'bet' as const,
      amount: 1,
      action_id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
    }))

  beforeEach(async () => {
    app = await buildApp({ secret: TEST_SECRET, logger: false, bodyLimit: PROD_LIMIT })
  })
  afterEach(async () => {
    await app.close()
  })

  test('body_over_prod_limit_rejected_413_before_schema_and_hmac', async () => {
    const rawBody = JSON.stringify({ ...ENV, actions: bets(1000) })
    // Self-validating: the 1000-action batch must actually exceed the
    // production limit, else this test silently proves nothing.
    expect(Buffer.byteLength(rawBody)).toBeGreaterThan(PROD_LIMIT)

    // No Authorization header on purpose: a 413 (not 403) proves the
    // body-size guard runs BEFORE the HMAC content-type parser; a 400 would
    // mean the schema ran (it must not — the body is never parsed).
    const res = await app.inject({
      method: 'POST',
      url: '/aggregator/takehome/process',
      headers: { 'content-type': 'application/json' },
      payload: rawBody,
    })
    expect(res.statusCode).toBe(413)
    expect(res.statusCode).not.toBe(403) // HMAC never ran
    expect(res.statusCode).not.toBe(400) // schema never ran
    // Fastify-default envelope ({statusCode,code:'FST_ERR_…',error,message}),
    // NOT the project domain envelope ({code:<number>,message}). Distinguish
    // by: numeric `code` absent + Fastify's `statusCode`/`error` present.
    const body = res.json()
    expect(body).toHaveProperty('statusCode', 413)
    expect(body).toHaveProperty('error') // project {code,message} has no `error`
    expect(typeof body.code).not.toBe('number') // Fastify code is a string id
  })

  test('body_under_prod_limit_schema_gates_maxitems', async () => {
    const rawBody = JSON.stringify({ ...ENV, actions: bets(101) })
    // Self-validating: 101 minimal actions must fit under the production
    // limit so the body IS parsed and the schema (maxItems:100) is the gate.
    expect(Buffer.byteLength(rawBody)).toBeLessThan(PROD_LIMIT)

    const auth = signRequestBody(rawBody, TEST_SECRET)
    const res = await post(rawBody, auth)
    expect(res.statusCode).toBe(400) // schema maxItems:100 — NOT 413
    expect(res.statusCode).not.toBe(413)
  })
})
