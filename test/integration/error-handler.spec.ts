// audit-4 M2: the consolidated setErrorHandler used to fall through to
// `reply.send(err)` for any non-DomainError / non-403, echoing err.message.
// Raw pg errors (constraint/table names) and the post-commit
// internal-invariant guards ("internal: …") would reach the client. The
// handler scrubs 5xx/unknown messages to a generic constant. Phase d 2/3
// (D47) CLOSED BUG-9: every non-domain, non-403 error is now normalized to
// the SAME { code, message } envelope (code = HTTP status); the 5xx scrub is
// preserved, only its envelope SHAPE changed ({statusCode,error,message} →
// {code,message}). The DomainError {code,message} branch is unchanged.
//
// Triggering a non-domain 5xx from outside is otherwise impossible (the only
// raw-pg path, 23505/actions_pkey, is caught and mapped to a DomainError, and
// the post-commit guards protect an internal invariant). We use Option D: a
// test-only route registered on the built app that throws a synthetic error
// shaped like the real leak vectors. The global fp-wrapped error handler
// applies to routes added before `ready()` (inject auto-readies).
import type { FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { buildApp } from '../../src/server.js'

const TEST_SECRET = 'errhandler-test-secret'

let app: FastifyInstance

describe('unexpected_5xx_message_scrub', () => {
  beforeEach(async () => {
    app = await buildApp({ secret: TEST_SECRET, logger: false })
  })
  afterEach(async () => {
    await app.close()
  })

  test('unexpected_5xx_does_not_leak_error_message', async () => {
    app.get('/__audit_boom', async () => {
      throw new Error(
        'internal: duplicate key violates unique constraint "actions_pkey"; pg detail leak',
      )
    })
    const res = await app.inject({ method: 'GET', url: '/__audit_boom' })

    expect(res.statusCode).toBe(500)
    const body = res.json()
    // BUG-9-closed shape: { code, message }, NOT Fastify {statusCode,error,…}.
    expect(body).toEqual({ code: 500, message: 'Internal Server Error' })
    expect(body.statusCode).toBeUndefined()
    // No PG / internal detail leakage patterns anywhere in the response.
    expect(res.body).not.toContain('internal:')
    expect(res.body).not.toContain('constraint')
    expect(res.body).not.toContain('actions_')
    expect(res.body).not.toContain('pg detail')
  })

  test('domain_error_branch_still_precedes_the_5xx_scrub', async () => {
    // Regression guard for the new branch ordering: a DomainError must still
    // produce {code,message} at its mapped status, not the scrubbed 500.
    app.get('/__audit_domain', async () => {
      const { AccountNotFoundError } = await import('../../src/models/errors.js')
      throw new AccountNotFoundError()
    })
    const res = await app.inject({ method: 'GET', url: '/__audit_domain' })

    // phase d 2/3 (D47): AccountNotFoundError remapped 404 → 422 (the 404
    // route-miss envelope collision is gone; 422 = unprocessable entity).
    expect(res.statusCode).toBe(422)
    expect(res.json()).toEqual({ code: 103, message: 'Account not found' })
  })
})

// phase d 2/3 (D47) — BUG-9 closed: non-domain errors now share the
// { code, message } envelope (code = HTTP status, NOT a new ErrorCode).
describe('bug9_envelope_normalization', () => {
  beforeEach(async () => {
    app = await buildApp({ secret: TEST_SECRET, logger: false })
  })
  afterEach(async () => {
    await app.close()
  })

  test('route_miss_returns_code_message_envelope_not_fastify_default', async () => {
    const res = await app.inject({ method: 'POST', url: '/no-such-route' })
    expect(res.statusCode).toBe(404)
    expect(res.json()).toEqual({ code: 404, message: 'Route not found' })
    expect(res.body).not.toContain('statusCode')
    expect(res.body).not.toContain('"error"')
  })

  test('non_domain_4xx_is_normalized_with_status_as_synthetic_code', async () => {
    // A raw Error & {statusCode} (the shape InvalidCursorError / the
    // invalid-JSON parser / body-limit produce) → { code:<status>, message }.
    app.get('/__bug9_4xx', async () => {
      throw Object.assign(new Error('bad client input'), { statusCode: 400 })
    })
    const res = await app.inject({ method: 'GET', url: '/__bug9_4xx' })
    expect(res.statusCode).toBe(400)
    expect(res.json()).toEqual({ code: 400, message: 'bad client input' })
  })
})
