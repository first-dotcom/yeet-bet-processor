// audit-4 M2: the consolidated setErrorHandler used to fall through to
// `reply.send(err)` for any non-DomainError / non-403, echoing err.message.
// Raw pg errors (constraint/table names) and the post-commit
// internal-invariant guards ("internal: …") would reach the client. The
// handler now scrubs 5xx/unknown messages to a generic constant while leaving
// the 4xx Fastify-default passthrough (BUG-9-class) and the DomainError
// {code,message} branch untouched.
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
    expect(body.message).toBe('Internal Server Error')
    expect(body.statusCode).toBe(500)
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

    expect(res.statusCode).toBe(404)
    expect(res.json()).toEqual({ code: 103, message: 'Account not found' })
  })
})
