// phase d 2/3 (pre-audit LOW 4): /health is liveness-only (always 200,
// container HEALTHCHECK + boot gate — must NOT depend on the DB, else a
// transient DB blip makes the orchestrator kill a live process). /ready is the
// readiness probe and DOES check the DB (drain traffic when the DB is
// unreachable). This pins both contracts incl. the no-DB not-ready path.
import type { FastifyInstance } from 'fastify'
import { afterEach, describe, expect, test } from 'vitest'
import { buildApp } from '../../src/server.js'
import { resetDbForTest, testDatabaseUrl } from '../fixtures/db-reset.js'

const TEST_DB_URL = testDatabaseUrl()
const TEST_SECRET = 'health-ready-test-secret'

let app: FastifyInstance
afterEach(async () => {
  await app.close()
})

describe('health_liveness', () => {
  test('health_always_200_ok_no_db_required', async () => {
    // No db configured — liveness must still answer 200 (the whole point:
    // liveness is independent of the DB).
    app = await buildApp({ secret: TEST_SECRET, logger: false })
    const res = await app.inject({ method: 'GET', url: '/health' })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ status: 'ok' })
  })
})

describe('ready_readiness', () => {
  test('ready_503_not_ready_when_no_db_configured', async () => {
    app = await buildApp({ secret: TEST_SECRET, logger: false })
    const res = await app.inject({ method: 'GET', url: '/ready' })
    expect(res.statusCode).toBe(503)
    expect(res.json()).toEqual({ status: 'not_ready' })
  })

  test('ready_200_ready_when_db_reachable', async () => {
    await resetDbForTest({ databaseUrl: TEST_DB_URL, accountsToSeed: [] })
    app = await buildApp({ secret: TEST_SECRET, db: { databaseUrl: TEST_DB_URL }, logger: false })
    const res = await app.inject({ method: 'GET', url: '/ready' })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ status: 'ready' })
  })
})
