import type { FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { buildApp } from '../../src/server.js'
import { resetDbForTest, testDatabaseUrl } from '../fixtures/db-reset.js'
import { signRequestBody, signedRequest } from '../fixtures/hmac.js'

const TEST_DB_URL = testDatabaseUrl()
const TEST_SECRET = 'routing-test-secret'

let app: FastifyInstance

const sign = (body: object) => signedRequest(body, TEST_SECRET)

// ───────────────── HTTP method / endpoint discovery ───────────────────────

describe('http_method_and_routing', () => {
  beforeEach(async () => {
    await resetDbForTest({ databaseUrl: TEST_DB_URL, accountsToSeed: [] })
    app = await buildApp({ secret: TEST_SECRET, db: { databaseUrl: TEST_DB_URL }, logger: false })
  })
  afterEach(async () => {
    await app.close()
  })

  test('http_method_get_on_process_endpoint_returns_404_or_405', async () => {
    const res = await app.inject({ method: 'GET', url: '/aggregator/takehome/process' })
    expect([404, 405]).toContain(res.statusCode)
  })

  test('health_endpoint_returns_200', async () => {
    const res = await app.inject({ method: 'GET', url: '/health' })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ status: 'ok' })
  })

  test('nonexistent_route_returns_404', async () => {
    const res = await app.inject({ method: 'POST', url: '/does-not-exist' })
    expect(res.statusCode).toBe(404)
  })
})

// ───────────────── content-type handling (D24/D35) ────────────────────────

describe('content_type_handling', () => {
  beforeEach(async () => {
    await resetDbForTest({ databaseUrl: TEST_DB_URL, accountsToSeed: [] })
    app = await buildApp({ secret: TEST_SECRET, db: { databaseUrl: TEST_DB_URL }, logger: false })
  })
  afterEach(async () => {
    await app.close()
  })

  test('content_type_application_xml_returns_415_code_205', async () => {
    const rawBody = JSON.stringify({ user_id: 'whatever', currency: 'USD' })
    const authHeader = signRequestBody(rawBody, TEST_SECRET)
    const res = await app.inject({
      method: 'POST',
      url: '/aggregator/takehome/process',
      headers: { 'content-type': 'application/xml', authorization: authHeader },
      payload: rawBody,
    })
    expect(res.statusCode).toBe(415)
    expect(res.body).toBe('{"code":205,"message":"Unsupported Media Type"}')
  })

  test('content_type_missing_returns_415_code_205', async () => {
    const rawBody = JSON.stringify({ user_id: 'whatever', currency: 'USD' })
    const authHeader = signRequestBody(rawBody, TEST_SECRET)
    const res = await app.inject({
      method: 'POST',
      url: '/aggregator/takehome/process',
      headers: { authorization: authHeader },
      payload: rawBody,
    })
    expect(res.statusCode).toBe(415)
    expect(res.body).toBe('{"code":205,"message":"Unsupported Media Type"}')
  })

  test('content_type_text_plain_returns_415_code_205', async () => {
    const rawBody = 'not json at all'
    const authHeader = signRequestBody(rawBody, TEST_SECRET)
    const res = await app.inject({
      method: 'POST',
      url: '/aggregator/takehome/process',
      headers: { 'content-type': 'text/plain', authorization: authHeader },
      payload: rawBody,
    })
    expect(res.statusCode).toBe(415)
    expect(res.body).toBe('{"code":205,"message":"Unsupported Media Type"}')
  })

  // D24: prove the request is rejected BEFORE the HMAC verifier runs.
  test('content_type_unknown_no_hmac_bypass', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/aggregator/takehome/process',
      headers: {
        'content-type': 'text/plain',
        authorization: `HMAC-SHA256 ${'0'.repeat(64)}`,
      },
      payload: 'arbitrary bytes that would never sign-match',
    })
    expect(res.statusCode).toBe(415)
    expect(res.body).toBe('{"code":205,"message":"Unsupported Media Type"}')
    expect(res.statusCode).not.toBe(403)
  })
})

// ───────────────── currency case sensitivity (D3) ─────────────────────────

describe('currency_case_sensitivity', () => {
  const TEST_USER = `case-${Date.now()}`

  beforeEach(async () => {
    await resetDbForTest({
      databaseUrl: TEST_DB_URL,
      accountsToSeed: [{ userId: TEST_USER, currency: 'USD', balance: 1000n }],
    })
    app = await buildApp({ secret: TEST_SECRET, db: { databaseUrl: TEST_DB_URL }, logger: false })
  })
  afterEach(async () => {
    await app.close()
  })

  test('currency_case_lowercase_returns_404', async () => {
    const { rawBody, authHeader } = sign({ user_id: TEST_USER, currency: 'usd' })
    const res = await app.inject({
      method: 'POST',
      url: '/aggregator/takehome/process',
      headers: { 'content-type': 'application/json', authorization: authHeader },
      payload: rawBody,
    })
    expect(res.statusCode).toBe(404)
    expect(res.json()).toEqual({ code: 103, message: 'Account not found' })
  })

  test('currency_case_uppercase_seed_returns_balance', async () => {
    const { rawBody, authHeader } = sign({ user_id: TEST_USER, currency: 'USD' })
    const res = await app.inject({
      method: 'POST',
      url: '/aggregator/takehome/process',
      headers: { 'content-type': 'application/json', authorization: authHeader },
      payload: rawBody,
    })
    expect(res.statusCode).toBe(200)
    expect(res.body).toBe('{"balance":1000}')
  })
})
