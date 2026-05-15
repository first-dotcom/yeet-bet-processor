// audit-1 FIX 1 (CRITICAL): uppercase/mixed-case UUID action_id /
// original_action_id must be normalized to lowercase at the route boundary
// (PG canonicalizes the uuid type to lowercase; un-normalized client casing →
// in-memory classifier-map miss → HTTP 500, and silent rollback
// mis-resolution as pre_rollback_pending).
import { eq } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { makeDb } from '../../src/db/client.js'
import { actions } from '../../src/db/schema.js'
import { buildApp } from '../../src/server.js'
import { resetDbForTest, testDatabaseUrl } from '../fixtures/db-reset.js'
import { signedRequest } from '../fixtures/hmac.js'

const TEST_DB_URL = testDatabaseUrl()
const TEST_SECRET = 'audit1-fixes-test-secret'
const GAME = 'acceptance:test'
const GAME_ID = '1761032910245540510'
const UUID_RE = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'

let app: FastifyInstance
const sign = (body: object) => signedRequest(body, TEST_SECRET)
const post = (rawBody: string, authHeader: string) =>
  app.inject({
    method: 'POST',
    url: '/aggregator/takehome/process',
    headers: { 'content-type': 'application/json', authorization: authHeader },
    payload: rawBody,
  })
const dbCtx = () => makeDb({ connectionString: TEST_DB_URL })

describe('uuid_case_normalization', () => {
  let U: string
  const env = () => ({ user_id: U, currency: 'USD', game: GAME, game_id: GAME_ID, finished: true })
  beforeEach(async () => {
    U = `audit1-${Date.now()}-${Math.floor(Math.random() * 1e6)}`
    await resetDbForTest({
      databaseUrl: TEST_DB_URL,
      accountsToSeed: [{ userId: U, currency: 'USD', balance: 1000n }],
    })
    app = await buildApp({ secret: TEST_SECRET, db: { databaseUrl: TEST_DB_URL }, logger: false })
  })
  afterEach(async () => {
    await app.close()
  })

  test('uppercase_action_id_bet_succeeds', async () => {
    const UPPER = 'AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE'
    const r = sign({ ...env(), actions: [{ action: 'bet', amount: 100, action_id: UPPER }] })
    const res = await post(r.rawBody, r.authHeader)
    expect(res.statusCode).toBe(200)
    const tx = res.json().transactions[0]
    expect(tx.action_id).toBe(UPPER.toLowerCase())
    expect(tx.tx_id).toMatch(new RegExp(`^${UUID_RE}$`))
    expect(res.json().balance).toBe(900)

    const ctx = dbCtx()
    try {
      const rows = await ctx.db
        .select()
        .from(actions)
        .where(eq(actions.actionId, UPPER.toLowerCase()))
      expect(rows[0]?.status).toBe('applied')
      expect(rows[0]?.amount).toBe(100n)
    } finally {
      await ctx.pool.end()
    }
  })

  test('mixed_case_action_id_bet_succeeds', async () => {
    const MIXED = 'AaAaAaAa-bBbB-4cCc-8dDd-EeEeEeEeEeEe'
    const r = sign({ ...env(), actions: [{ action: 'bet', amount: 100, action_id: MIXED }] })
    const res = await post(r.rawBody, r.authHeader)
    expect(res.statusCode).toBe(200)
    expect(res.json().transactions[0].action_id).toBe(MIXED.toLowerCase())
    expect(res.json().balance).toBe(900)
  })

  test('uppercase_original_action_id_rollback_reverses_lowercase_target', async () => {
    // The silent-money-corruption case: a stored lowercase bet, rolled back by
    // a request whose original_action_id is the SAME uuid in uppercase. Must
    // reverse the bet (target → rolled_back), NOT record a pre_rollback_pending.
    const TARGET = 'dddddddd-1111-4222-8333-444444444444'
    const RBK = 'eeeeeeee-5555-4666-8777-888888888888'

    const bet = sign({ ...env(), actions: [{ action: 'bet', amount: 100, action_id: TARGET }] })
    const betRes = await post(bet.rawBody, bet.authHeader)
    expect(betRes.statusCode).toBe(200)
    expect(betRes.json().balance).toBe(900)

    const rb = sign({
      ...env(),
      actions: [{ action: 'rollback', action_id: RBK, original_action_id: TARGET.toUpperCase() }],
    })
    const rbRes = await post(rb.rawBody, rb.authHeader)
    expect(rbRes.statusCode).toBe(200)
    expect(rbRes.json().balance).toBe(1000) // bet credited back

    const ctx = dbCtx()
    try {
      const target = await ctx.db.select().from(actions).where(eq(actions.actionId, TARGET))
      expect(target[0]?.status).toBe('rolled_back')
      const rollback = await ctx.db.select().from(actions).where(eq(actions.actionId, RBK))
      expect(rollback[0]?.status).toBe('applied')
      expect(rollback[0]?.status).not.toBe('pre_rollback_pending')
      expect(rollback[0]?.originalActionId).toBe(TARGET) // stored lowercase
    } finally {
      await ctx.pool.end()
    }
  })

  test('uppercase_action_id_idempotency_replay_uses_same_tx_id', async () => {
    const UPPER = 'FFFFFFFF-1111-4222-8333-444444444444'
    const r1 = sign({ ...env(), actions: [{ action: 'bet', amount: 100, action_id: UPPER }] })
    const res1 = await post(r1.rawBody, r1.authHeader)
    expect(res1.statusCode).toBe(200)
    const tx1 = res1.json().transactions[0].tx_id as string

    const r2 = sign({ ...env(), actions: [{ action: 'bet', amount: 100, action_id: UPPER }] })
    const res2 = await post(r2.rawBody, r2.authHeader)
    expect(res2.statusCode).toBe(200)
    expect(res2.json().transactions[0].tx_id).toBe(tx1)
    expect(res2.json().balance).toBe(900) // replay does not double-debit
  })

  test('mixed_case_idempotency_treated_as_same_id', async () => {
    const UPPER = 'CCCCCCCC-9999-4aaa-8bbb-cccccccccccc'
    const r1 = sign({ ...env(), actions: [{ action: 'bet', amount: 100, action_id: UPPER }] })
    const res1 = await post(r1.rawBody, r1.authHeader)
    expect(res1.statusCode).toBe(200)
    const tx1 = res1.json().transactions[0].tx_id as string

    // Same UUID, all-lowercase this time — must be the SAME idempotency key.
    const r2 = sign({
      ...env(),
      actions: [{ action: 'bet', amount: 100, action_id: UPPER.toLowerCase() }],
    })
    const res2 = await post(r2.rawBody, r2.authHeader)
    expect(res2.statusCode).toBe(200)
    expect(res2.json().transactions[0].tx_id).toBe(tx1)
    expect(res2.json().balance).toBe(900)
  })
})
