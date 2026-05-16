import { Writable } from 'node:stream'
import type { FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { buildApp } from '../../src/server.js'
import { signRequestBody, signedRequest } from '../fixtures/hmac.js'

const TEST_SECRET = 'super-secret-value-DO-NOT-LOG'

let app: FastifyInstance

beforeEach(async () => {
  app = await buildApp({ secret: TEST_SECRET, logger: false })
})

afterEach(async () => {
  await app.close()
})

describe('hmac_authentication', () => {
  test('acceptance_A__missing_authorization_returns_403', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/aggregator/takehome/process',
      headers: { 'content-type': 'application/json' },
      payload: '{}',
    })
    expect(res.statusCode).toBe(403)
    expect(res.body).toBe('')
  })

  test('wrong_scheme_bearer_returns_403', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/aggregator/takehome/process',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${'a'.repeat(64)}`,
      },
      payload: '{}',
    })
    expect(res.statusCode).toBe(403)
    expect(res.body).toBe('')
  })

  test('malformed_hex_returns_403', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/aggregator/takehome/process',
      headers: {
        'content-type': 'application/json',
        authorization: `HMAC-SHA256 ${'g'.repeat(64)}`,
      },
      payload: '{}',
    })
    expect(res.statusCode).toBe(403)
    expect(res.body).toBe('')
  })

  test('signature_of_different_secret_returns_403', async () => {
    const { rawBody } = signedRequest({ hello: 'world' }, TEST_SECRET)
    const wrongAuth = signRequestBody(rawBody, 'totally-different-secret')
    const res = await app.inject({
      method: 'POST',
      url: '/aggregator/takehome/process',
      headers: { 'content-type': 'application/json', authorization: wrongAuth },
      payload: rawBody,
    })
    expect(res.statusCode).toBe(403)
    expect(res.body).toBe('')
  })

  test('body_modified_after_signing_returns_403', async () => {
    const { rawBody, authHeader } = signedRequest({ hello: 'world' }, TEST_SECRET)
    const tamperedBody = `${rawBody.slice(0, -1)}!}`
    const res = await app.inject({
      method: 'POST',
      url: '/aggregator/takehome/process',
      headers: { 'content-type': 'application/json', authorization: authHeader },
      payload: tamperedBody,
    })
    expect(res.statusCode).toBe(403)
    expect(res.body).toBe('')
  })

  test('whitespace_difference_in_body_changes_sig_second_rejected', async () => {
    const compactBody = '{"foo":"bar"}'
    const spacedBody = '{"foo": "bar"}'
    const compactAuth = signRequestBody(compactBody, TEST_SECRET)

    const compactRes = await app.inject({
      method: 'POST',
      url: '/aggregator/takehome/process',
      headers: { 'content-type': 'application/json', authorization: compactAuth },
      payload: compactBody,
    })
    // HMAC passed for compact body; route schema then rejects the shape
    expect(compactRes.statusCode).not.toBe(403)
    expect(compactRes.statusCode).toBe(400)

    const spacedRes = await app.inject({
      method: 'POST',
      url: '/aggregator/takehome/process',
      headers: { 'content-type': 'application/json', authorization: compactAuth },
      payload: spacedBody,
    })
    // Spaced body's bytes differ → signature mismatch → HMAC rejects
    expect(spacedRes.statusCode).toBe(403)
    expect(spacedRes.body).toBe('')
  })

  test('sig_check_runs_before_json_parse__bad_sig_with_malformed_json_returns_403', async () => {
    const malformed = '{"oops":'
    const res = await app.inject({
      method: 'POST',
      url: '/aggregator/takehome/process',
      headers: {
        'content-type': 'application/json',
        authorization: `HMAC-SHA256 ${'a'.repeat(64)}`,
      },
      payload: malformed,
    })
    expect(res.statusCode).toBe(403)
    expect(res.body).toBe('')
  })

  test('sig_check_runs_before_json_parse__good_sig_with_malformed_json_returns_400', async () => {
    const malformed = '{"oops":'
    const auth = signRequestBody(malformed, TEST_SECRET)
    const res = await app.inject({
      method: 'POST',
      url: '/aggregator/takehome/process',
      headers: { 'content-type': 'application/json', authorization: auth },
      payload: malformed,
    })
    expect(res.statusCode).toBe(400)
  })

  test('valid_signature_reaches_route_past_hmac', async () => {
    const { rawBody, authHeader } = signedRequest({ hello: 'world' }, TEST_SECRET)
    const res = await app.inject({
      method: 'POST',
      url: '/aggregator/takehome/process',
      headers: { 'content-type': 'application/json', authorization: authHeader },
      payload: rawBody,
    })
    // HMAC succeeded → request reaches route, body schema rejects unknown shape
    expect(res.statusCode).toBe(400)
  })

  test('empty_body_with_valid_sig_of_empty_passes_hmac', async () => {
    const authHeader = signRequestBody('', TEST_SECRET)
    const res = await app.inject({
      method: 'POST',
      url: '/aggregator/takehome/process',
      headers: { 'content-type': 'application/json', authorization: authHeader },
      payload: '',
    })
    // Empty body parses to {} per HMAC plugin contract; route schema then rejects
    expect(res.statusCode).toBe(400)
  })

  test('secret_not_in_log_output', async () => {
    const captured: string[] = []
    const stream = new Writable({
      write(chunk, _enc, cb) {
        captured.push(chunk.toString('utf8'))
        cb()
      },
    })
    const captureApp = await buildApp({
      secret: TEST_SECRET,
      logger: { level: 'trace', stream },
    })
    try {
      await captureApp.inject({
        method: 'POST',
        url: '/aggregator/takehome/process',
        headers: {
          'content-type': 'application/json',
          authorization: `HMAC-SHA256 ${'a'.repeat(64)}`,
        },
        payload: '{}',
      })
      const { rawBody, authHeader } = signedRequest({ ok: 1 }, TEST_SECRET)
      await captureApp.inject({
        method: 'POST',
        url: '/aggregator/takehome/process',
        headers: { 'content-type': 'application/json', authorization: authHeader },
        payload: rawBody,
      })
      await captureApp.inject({ method: 'GET', url: '/health' })
    } finally {
      await captureApp.close()
    }
    const allLogs = captured.join('')
    expect(allLogs).not.toContain(TEST_SECRET)
  })

  test('secret_not_in_error_body', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/aggregator/takehome/process',
      headers: { 'content-type': 'application/json' },
      payload: '{}',
    })
    expect(res.statusCode).toBe(403)
    expect(res.body).toBe('')
    expect(res.body).not.toContain(TEST_SECRET)
  })
})

describe('health_endpoint', () => {
  test('health_unauthenticated_returns_200', async () => {
    const res = await app.inject({ method: 'GET', url: '/health' })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ status: 'ok' })
  })
})

// ───────────── N5/N6 — empty / absent digest after scheme (audit-3 NIT) ───
//
// Integration coverage for the empty-digest cases (unit hmac.spec.ts covers
// length/charset variants but not these at the HTTP boundary). Both → 403,
// empty body (the spec §3 / D-class auth exception — never {code,message}).

describe('hmac_empty_digest_cases', () => {
  test('scheme_space_empty_digest_returns_403', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/aggregator/takehome/process',
      headers: { 'content-type': 'application/json', authorization: 'HMAC-SHA256 ' },
      payload: '{}',
    })
    expect(res.statusCode).toBe(403)
    expect(res.body).toBe('')
  })

  test('scheme_only_no_space_returns_403', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/aggregator/takehome/process',
      headers: { 'content-type': 'application/json', authorization: 'HMAC-SHA256' },
      payload: '{}',
    })
    expect(res.statusCode).toBe(403)
    expect(res.body).toBe('')
  })
})
