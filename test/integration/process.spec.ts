import { and, eq } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { makeDb } from '../../src/db/client.js'
import { accounts, actions } from '../../src/db/schema.js'
import { buildApp } from '../../src/server.js'
import { resetDbForTest, testDatabaseUrl } from '../fixtures/db-reset.js'
import { signRequestBody, signedRequest } from '../fixtures/hmac.js'

const TEST_DB_URL = testDatabaseUrl()
const TEST_SECRET = 'b3-redux-test-secret'

const ACC_USER = '8|USDT|USD'
const ACC_CURR = 'USD'
const START_BAL = 74322001n

// Scenario C/E canonical values.
const GAME = 'acceptance:test'
const GAME_ID = '1761032910245540510' // opaque string, NOT a uuid
const C_ACTION_ID = '3b42f070-dab5-4d6c-8bc6-7241b68f00bd'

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

const normalizeTxIds = (body: string) =>
  body.replace(new RegExp(`"tx_id":"${UUID_RE}"`, 'g'), '"tx_id":"<UUID>"')

const dbCtx = () => makeDb({ connectionString: TEST_DB_URL })

// ───────────────── acceptance A — auth (no DB) ────────────────────────────

describe('process_acceptance_A_auth', () => {
  beforeEach(async () => {
    app = await buildApp({ secret: TEST_SECRET, logger: false })
  })
  afterEach(async () => {
    await app.close()
  })

  test('acceptance_A__missing_authorization_returns_403_empty_body', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/aggregator/takehome/process',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ user_id: ACC_USER, currency: ACC_CURR }),
    })
    expect(res.statusCode).toBe(403)
    expect(res.body).toBe('')
  })
})

// ───────────────── acceptance B/C/E (canonical seed) ──────────────────────

describe('process_acceptance_canonical', () => {
  beforeEach(async () => {
    await resetDbForTest({
      databaseUrl: TEST_DB_URL,
      accountsToSeed: [{ userId: ACC_USER, currency: ACC_CURR, balance: START_BAL }],
    })
    app = await buildApp({ secret: TEST_SECRET, db: { databaseUrl: TEST_DB_URL }, logger: false })
  })
  afterEach(async () => {
    await app.close()
  })

  test('acceptance_B__balance_lookup_no_actions', async () => {
    const { rawBody, authHeader } = sign({ user_id: ACC_USER, currency: ACC_CURR })
    const res = await post(rawBody, authHeader)
    expect(res.statusCode).toBe(200)
    expect(res.body).toBe('{"balance":74322001}')
  })

  test('acceptance_C__single_bet_finished__exact_wire_bytes', async () => {
    const { rawBody, authHeader } = sign({
      user_id: ACC_USER,
      currency: ACC_CURR,
      game: GAME,
      game_id: GAME_ID,
      finished: true,
      actions: [{ action: 'bet', amount: 100, action_id: C_ACTION_ID }],
    })
    const res = await post(rawBody, authHeader)
    expect(res.statusCode).toBe(200)
    expect(normalizeTxIds(res.body)).toBe(
      `{"game_id":"${GAME_ID}","transactions":[{"action_id":"${C_ACTION_ID}","tx_id":"<UUID>"}],"balance":74321901}`,
    )

    const ctx = dbCtx()
    try {
      const accRows = await ctx.db
        .select()
        .from(accounts)
        .where(and(eq(accounts.userId, ACC_USER), eq(accounts.currency, ACC_CURR)))
      expect(accRows[0]?.balance).toBe(74321901n)
      const actRows = await ctx.db.select().from(actions).where(eq(actions.actionId, C_ACTION_ID))
      expect(actRows[0]?.status).toBe('applied')
      expect(actRows[0]?.actionType).toBe('bet')
      expect(actRows[0]?.txId).not.toBeNull()
      expect(actRows[0]?.amount).toBe(100n)
      expect(actRows[0]?.game).toBe(GAME)
      expect(actRows[0]?.gameId).toBe(GAME_ID)
      expect(actRows[0]?.finished).toBe(true)
      expect(actRows[0]?.originalActionId).toBeNull()
      expect(actRows[0]?.errorCode).toBeNull()
    } finally {
      await ctx.pool.end()
    }
  })

  test('acceptance_E__bet_exceeds_balance__400_code_100_no_transactions', async () => {
    const { rawBody, authHeader } = sign({
      user_id: ACC_USER,
      currency: ACC_CURR,
      game: GAME,
      game_id: GAME_ID,
      finished: true,
      actions: [{ action: 'bet', amount: 74322202, action_id: C_ACTION_ID }],
    })
    const res = await post(rawBody, authHeader)
    expect(res.statusCode).toBe(400)
    expect(res.body).toBe(
      '{"code":100,"message":"Player has not enough funds to process an action"}',
    )

    const ctx = dbCtx()
    try {
      const accRows = await ctx.db
        .select()
        .from(accounts)
        .where(and(eq(accounts.userId, ACC_USER), eq(accounts.currency, ACC_CURR)))
      expect(accRows[0]?.balance).toBe(START_BAL)
      const actRows = await ctx.db.select().from(actions).where(eq(actions.actionId, C_ACTION_ID))
      expect(actRows[0]?.status).toBe('rejected')
      expect(actRows[0]?.errorCode).toBe(100)
      expect(actRows[0]?.txId).toBeNull()
    } finally {
      await ctx.pool.end()
    }
  })
})

// ───────────────── scenario H — cross-request idempotency ─────────────────

describe('process_scenario_H_idempotency', () => {
  beforeEach(async () => {
    await resetDbForTest({
      databaseUrl: TEST_DB_URL,
      accountsToSeed: [{ userId: ACC_USER, currency: ACC_CURR, balance: START_BAL }],
    })
    app = await buildApp({ secret: TEST_SECRET, db: { databaseUrl: TEST_DB_URL }, logger: false })
  })
  afterEach(async () => {
    await app.close()
  })

  test('acceptance_H__replay_returns_original_tx_id__sibling_new_applies', async () => {
    const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const env = {
      user_id: ACC_USER,
      currency: ACC_CURR,
      game: GAME,
      game_id: GAME_ID,
      finished: true,
    }

    const r1 = sign({ ...env, actions: [{ action: 'bet', amount: 100, action_id: A }] })
    const res1 = await post(r1.rawBody, r1.authHeader)
    expect(res1.statusCode).toBe(200)
    const txA = res1.json().transactions[0].tx_id as string
    expect(txA).toMatch(new RegExp(`^${UUID_RE}$`))
    expect(res1.json().balance).toBe(74321901)

    const r2 = sign({
      ...env,
      actions: [
        { action: 'bet', amount: 100, action_id: A },
        { action: 'bet', amount: 50, action_id: B },
      ],
    })
    const res2 = await post(r2.rawBody, r2.authHeader)
    expect(res2.statusCode).toBe(200)
    const body2 = res2.json()
    // A echoes its original tx_id; B is fresh. Order preserved.
    expect(body2.transactions[0].action_id).toBe(A)
    expect(body2.transactions[0].tx_id).toBe(txA)
    expect(body2.transactions[1].action_id).toBe(B)
    expect(body2.transactions[1].tx_id).not.toBe(txA)
    expect(body2.transactions[1].tx_id).toMatch(new RegExp(`^${UUID_RE}$`))
    // Only B (NEW) debits: 74321901 - 50.
    expect(body2.balance).toBe(74321851)

    const ctx = dbCtx()
    try {
      const rowA = await ctx.db.select().from(actions).where(eq(actions.actionId, A))
      expect(rowA[0]?.txId).toBe(txA) // UNCHANGED from r1
      const rowB = await ctx.db.select().from(actions).where(eq(actions.actionId, B))
      expect(rowB[0]?.status).toBe('applied')
      expect(rowB[0]?.amount).toBe(50n)
    } finally {
      await ctx.pool.end()
    }
  })
})

// ───────────────── idempotency edge cases ─────────────────────────────────

describe('process_idempotency_edges', () => {
  const U = `idem-${Date.now()}`
  const env = { user_id: U, currency: 'USD', game: GAME, game_id: GAME_ID, finished: false }

  beforeEach(async () => {
    await resetDbForTest({
      databaseUrl: TEST_DB_URL,
      accountsToSeed: [{ userId: U, currency: 'USD', balance: 1000n }],
    })
    app = await buildApp({ secret: TEST_SECRET, db: { databaseUrl: TEST_DB_URL }, logger: false })
  })
  afterEach(async () => {
    await app.close()
  })

  test('bet_replay_no_balance_change', async () => {
    const A = 'a1111111-1111-4111-8111-111111111111'
    const r = sign({ ...env, actions: [{ action: 'bet', amount: 100, action_id: A }] })
    const res1 = await post(r.rawBody, r.authHeader)
    expect(res1.statusCode).toBe(200)
    const txA = res1.json().transactions[0].tx_id
    expect(res1.json().balance).toBe(900)

    const res2 = await post(r.rawBody, r.authHeader)
    expect(res2.statusCode).toBe(200)
    expect(res2.json().transactions[0].tx_id).toBe(txA)
    expect(res2.json().balance).toBe(900) // NOT 800 — replay contributes 0

    const ctx = dbCtx()
    try {
      const rows = await ctx.db.select().from(actions).where(eq(actions.actionId, A))
      expect(rows).toHaveLength(1)
      const acc = await ctx.db
        .select()
        .from(accounts)
        .where(and(eq(accounts.userId, U), eq(accounts.currency, 'USD')))
      expect(acc[0]?.balance).toBe(900n)
    } finally {
      await ctx.pool.end()
    }
  })

  test('bet_replay_payload_mismatch_returns_422_code_200', async () => {
    const A = 'a2222222-2222-4222-8222-222222222222'
    const r1 = sign({ ...env, actions: [{ action: 'bet', amount: 100, action_id: A }] })
    expect((await post(r1.rawBody, r1.authHeader)).statusCode).toBe(200)

    const r2 = sign({ ...env, actions: [{ action: 'bet', amount: 200, action_id: A }] })
    const res2 = await post(r2.rawBody, r2.authHeader)
    expect(res2.statusCode).toBe(422)
    expect(res2.body).toBe('{"code":200,"message":"Idempotency conflict on action_id"}')

    const ctx = dbCtx()
    try {
      const rows = await ctx.db.select().from(actions).where(eq(actions.actionId, A))
      expect(rows).toHaveLength(1)
      expect(rows[0]?.amount).toBe(100n) // original untouched
      const acc = await ctx.db
        .select()
        .from(accounts)
        .where(and(eq(accounts.userId, U), eq(accounts.currency, 'USD')))
      expect(acc[0]?.balance).toBe(900n) // only the first bet applied
    } finally {
      await ctx.pool.end()
    }
  })

  test('all_replays_all_applied_returns_200_balance_unchanged', async () => {
    const A = 'a3333333-3333-4333-8333-333333333333'
    const B = 'a4444444-4444-4444-8444-444444444444'
    const r = sign({
      ...env,
      actions: [
        { action: 'bet', amount: 100, action_id: A },
        { action: 'bet', amount: 50, action_id: B },
      ],
    })
    const res1 = await post(r.rawBody, r.authHeader)
    expect(res1.statusCode).toBe(200)
    expect(res1.json().balance).toBe(850)
    const txs1 = res1.json().transactions

    const res2 = await post(r.rawBody, r.authHeader)
    expect(res2.statusCode).toBe(200)
    expect(res2.json().balance).toBe(850) // unchanged
    expect(res2.json().transactions).toEqual(txs1) // same tx_ids echoed

    const ctx = dbCtx()
    try {
      const rows = await ctx.db
        .select()
        .from(actions)
        .where(and(eq(actions.userId, U), eq(actions.currency, 'USD')))
      expect(rows).toHaveLength(2)
    } finally {
      await ctx.pool.end()
    }
  })

  test('replay_of_rejected_returns_cached_rejection', async () => {
    const A = 'a5555555-5555-4555-8555-555555555555'
    // amount > balance 1000 → rejected and persisted.
    const r = sign({ ...env, actions: [{ action: 'bet', amount: 5000, action_id: A }] })
    const res1 = await post(r.rawBody, r.authHeader)
    expect(res1.statusCode).toBe(400)
    expect(res1.body).toBe(
      '{"code":100,"message":"Player has not enough funds to process an action"}',
    )

    const res2 = await post(r.rawBody, r.authHeader)
    expect(res2.statusCode).toBe(400)
    expect(res2.body).toBe(
      '{"code":100,"message":"Player has not enough funds to process an action"}',
    )

    const ctx = dbCtx()
    try {
      const rows = await ctx.db.select().from(actions).where(eq(actions.actionId, A))
      expect(rows).toHaveLength(1)
      expect(rows[0]?.status).toBe('rejected')
      expect(rows[0]?.errorCode).toBe(100)
      const acc = await ctx.db
        .select()
        .from(accounts)
        .where(and(eq(accounts.userId, U), eq(accounts.currency, 'USD')))
      expect(acc[0]?.balance).toBe(1000n)
    } finally {
      await ctx.pool.end()
    }
  })
})

// ───────────────── validation matrix (Ajv → 400) ──────────────────────────

describe('process_validation_matrix', () => {
  const U = `val-${Date.now()}`

  beforeEach(async () => {
    await resetDbForTest({
      databaseUrl: TEST_DB_URL,
      accountsToSeed: [{ userId: U, currency: 'USD', balance: 1000n }],
    })
    app = await buildApp({ secret: TEST_SECRET, db: { databaseUrl: TEST_DB_URL }, logger: false })
  })
  afterEach(async () => {
    await app.close()
  })

  const bet = { action: 'bet', amount: 1, action_id: C_ACTION_ID }
  const fullEnv = { user_id: U, currency: 'USD', game: GAME, game_id: GAME_ID, finished: true }

  const expect400 = async (body: object) => {
    const { rawBody, authHeader } = sign(body)
    expect((await post(rawBody, authHeader)).statusCode).toBe(400)
  }

  test('envelope_missing_user_id', () => expect400({ currency: 'USD' }))
  test('envelope_missing_currency', () => expect400({ user_id: U }))
  test('envelope_missing_game_when_actions_present', () =>
    expect400({ user_id: U, currency: 'USD', game_id: GAME_ID, finished: true, actions: [bet] }))
  test('envelope_missing_game_id_when_actions_present', () =>
    expect400({ user_id: U, currency: 'USD', game: GAME, finished: true, actions: [bet] }))
  // D39 INVERSION: b3-redux wrongly required `finished` when actions present;
  // spec scenarios D/F/G/H omit it. Now LEGAL (was 400). Recorded change.
  test('envelope_missing_finished_when_actions_present_is_legal', async () => {
    const { rawBody, authHeader } = sign({
      user_id: U,
      currency: 'USD',
      game: GAME,
      game_id: GAME_ID,
      actions: [bet],
    })
    const res = await post(rawBody, authHeader)
    expect(res.statusCode).toBe(200)
    expect(res.json().balance).toBe(999)
  })
  test('action_missing_amount', () =>
    expect400({ ...fullEnv, actions: [{ action: 'bet', action_id: C_ACTION_ID }] }))
  test('action_amount_zero', () =>
    expect400({ ...fullEnv, actions: [{ action: 'bet', amount: 0, action_id: C_ACTION_ID }] }))
  test('action_amount_negative', () =>
    expect400({ ...fullEnv, actions: [{ action: 'bet', amount: -1, action_id: C_ACTION_ID }] }))
  test('action_missing_action_id', () =>
    expect400({ ...fullEnv, actions: [{ action: 'bet', amount: 1 }] }))
  test('action_id_not_uuid', () =>
    expect400({ ...fullEnv, actions: [{ action: 'bet', amount: 1, action_id: 'not-a-uuid' }] }))
  test('action_extra_field', () =>
    expect400({
      ...fullEnv,
      actions: [{ action: 'bet', amount: 1, action_id: C_ACTION_ID, sneaky: true }],
    }))
  test('envelope_extra_field', () => expect400({ ...fullEnv, actions: [bet], surprise: 'x' }))
  test('unknown_action_type', () =>
    expect400({ ...fullEnv, actions: [{ action: 'spin', amount: 1, action_id: C_ACTION_ID }] }))
  test('per_action_game_id_is_rejected', () =>
    expect400({
      ...fullEnv,
      actions: [{ action: 'bet', amount: 1, action_id: C_ACTION_ID, game_id: GAME_ID }],
    }))
  // Locked: empty actions array is a client error (minItems:1), NOT a balance
  // lookup — supersedes the contradictory prompt L bullet.
  test('actions_array_empty_returns_400', () => expect400({ ...fullEnv, actions: [] }))

  test('bet_amount_exceeds_max_safe_integer_returns_400', async () => {
    const huge = '99999999999999999999'
    const rawBody = JSON.stringify({
      ...fullEnv,
      actions: [{ action: 'bet', amount: 1, action_id: C_ACTION_ID }],
    }).replace('"amount":1', `"amount":${huge}`)
    const authHeader = signRequestBody(rawBody, TEST_SECRET)
    expect((await post(rawBody, authHeader)).statusCode).toBe(400)
  })

  test('batch_sum_overflows_max_safe_integer_rejected_code_204', async () => {
    const half = Math.floor(Number.MAX_SAFE_INTEGER / 2) + 1
    const a = 'f1111111-1111-4111-8111-111111111111'
    const b = 'f2222222-2222-4222-8222-222222222222'
    const { rawBody, authHeader } = sign({
      ...fullEnv,
      actions: [
        { action: 'bet', amount: half, action_id: a },
        { action: 'bet', amount: half, action_id: b },
      ],
    })
    const res = await post(rawBody, authHeader)
    expect(res.statusCode).toBe(400)
    expect(res.body).toBe(
      '{"code":204,"message":"Sum or resulting balance exceeds MAX_SAFE_INTEGER"}',
    )

    const ctx = dbCtx()
    try {
      const rows = await ctx.db
        .select()
        .from(actions)
        .where(and(eq(actions.userId, U), eq(actions.currency, 'USD')))
      expect(rows).toHaveLength(0)
    } finally {
      await ctx.pool.end()
    }
  })

  test('within_request_duplicate_action_id_returns_422_code_200', async () => {
    const dup = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
    const { rawBody, authHeader } = sign({
      ...fullEnv,
      actions: [
        { action: 'bet', amount: 1, action_id: dup },
        { action: 'bet', amount: 1, action_id: dup },
      ],
    })
    const res = await post(rawBody, authHeader)
    expect(res.statusCode).toBe(422)
    expect(res.json()).toEqual({ code: 200, message: 'Duplicate action_id in request' })
    const ctx = dbCtx()
    try {
      const rows = await ctx.db.select().from(actions).where(eq(actions.actionId, dup))
      expect(rows).toHaveLength(0)
    } finally {
      await ctx.pool.end()
    }
  })
})

// ───────────────── Pass 1 / Pass 2 funding ────────────────────────────────

describe('process_funding', () => {
  let U: string
  const mkEnv = () => ({
    user_id: U,
    currency: 'USD',
    game: GAME,
    game_id: GAME_ID,
    finished: true,
  })

  beforeEach(async () => {
    U = `fund-${Date.now()}-${Math.floor(Math.random() * 1e6)}`
    await resetDbForTest({
      databaseUrl: TEST_DB_URL,
      accountsToSeed: [{ userId: U, currency: 'USD', balance: 50n }],
    })
    app = await buildApp({ secret: TEST_SECRET, db: { databaseUrl: TEST_DB_URL }, logger: false })
  })
  afterEach(async () => {
    await app.close()
  })

  test('single_bet_exceeds_balance_rejected', async () => {
    const { rawBody, authHeader } = sign({
      ...mkEnv(),
      actions: [{ action: 'bet', amount: 100, action_id: C_ACTION_ID }],
    })
    const res = await post(rawBody, authHeader)
    expect(res.statusCode).toBe(400)
    expect(res.body).toBe(
      '{"code":100,"message":"Player has not enough funds to process an action"}',
    )
    const ctx = dbCtx()
    try {
      const rows = await ctx.db.select().from(actions).where(eq(actions.actionId, C_ACTION_ID))
      expect(rows[0]?.status).toBe('rejected')
    } finally {
      await ctx.pool.end()
    }
  })

  test('multi_bet_sum_exceeds_balance_rejects_all', async () => {
    const a = '11111111-1111-4111-8111-111111111111'
    const b = '22222222-2222-4222-8222-222222222222'
    const { rawBody, authHeader } = sign({
      ...mkEnv(),
      actions: [
        { action: 'bet', amount: 30, action_id: a },
        { action: 'bet', amount: 25, action_id: b },
      ],
    })
    const res = await post(rawBody, authHeader)
    expect(res.statusCode).toBe(400)
    const ctx = dbCtx()
    try {
      const rows = await ctx.db
        .select()
        .from(actions)
        .where(and(eq(actions.userId, U), eq(actions.currency, 'USD')))
      expect(rows).toHaveLength(2)
      expect(rows.every((r) => r.status === 'rejected' && r.errorCode === 100)).toBe(true)
      const acc = await ctx.db
        .select()
        .from(accounts)
        .where(and(eq(accounts.userId, U), eq(accounts.currency, 'USD')))
      expect(acc[0]?.balance).toBe(50n)
    } finally {
      await ctx.pool.end()
    }
  })

  test('multi_bet_sum_within_balance_applies_all', async () => {
    const a = '33333333-3333-4333-8333-333333333333'
    const b = '44444444-4444-4444-8444-444444444444'
    const { rawBody, authHeader } = sign({
      ...mkEnv(),
      actions: [
        { action: 'bet', amount: 20, action_id: a },
        { action: 'bet', amount: 25, action_id: b },
      ],
    })
    const res = await post(rawBody, authHeader)
    expect(res.statusCode).toBe(200)
    expect(res.json().balance).toBe(5)
  })
})

// ───────────────── account not found ──────────────────────────────────────

describe('process_account_not_found', () => {
  beforeEach(async () => {
    await resetDbForTest({ databaseUrl: TEST_DB_URL, accountsToSeed: [] })
    app = await buildApp({ secret: TEST_SECRET, db: { databaseUrl: TEST_DB_URL }, logger: false })
  })
  afterEach(async () => {
    await app.close()
  })

  test('bet_to_unknown_user_returns_404_code_103_no_rows', async () => {
    const ghost = '90000000-0000-4000-8000-000000000001'
    const { rawBody, authHeader } = sign({
      user_id: `nobody-${Date.now()}`,
      currency: 'USD',
      game: GAME,
      game_id: GAME_ID,
      finished: true,
      actions: [{ action: 'bet', amount: 1, action_id: ghost }],
    })
    const res = await post(rawBody, authHeader)
    expect(res.statusCode).toBe(404)
    expect(res.json()).toEqual({ code: 103, message: 'Account not found' })
    const ctx = dbCtx()
    try {
      const rows = await ctx.db.select().from(actions).where(eq(actions.actionId, ghost))
      expect(rows).toHaveLength(0)
    } finally {
      await ctx.pool.end()
    }
  })
})

// ───────────────── envelope behaviour ─────────────────────────────────────

describe('process_envelope_behaviour', () => {
  const U = `env-${Date.now()}`
  beforeEach(async () => {
    await resetDbForTest({
      databaseUrl: TEST_DB_URL,
      accountsToSeed: [{ userId: U, currency: 'USD', balance: 1234n }],
    })
    app = await buildApp({ secret: TEST_SECRET, db: { databaseUrl: TEST_DB_URL }, logger: false })
  })
  afterEach(async () => {
    await app.close()
  })

  test('balance_lookup_with_envelope_fields_ignored', async () => {
    const { rawBody, authHeader } = sign({
      user_id: U,
      currency: 'USD',
      game: GAME,
      game_id: GAME_ID,
      finished: true,
    })
    const res = await post(rawBody, authHeader)
    expect(res.statusCode).toBe(200)
    expect(res.body).toBe('{"balance":1234}') // game_id NOT echoed on lookup
  })
})

// ───────────────── concurrency ────────────────────────────────────────────

describe('process_concurrency', () => {
  let U: string
  beforeEach(async () => {
    U = `cc-${Date.now()}-${Math.floor(Math.random() * 1e6)}`
    await resetDbForTest({
      databaseUrl: TEST_DB_URL,
      accountsToSeed: [{ userId: U, currency: 'USD', balance: 500n }],
    })
    app = await buildApp({ secret: TEST_SECRET, db: { databaseUrl: TEST_DB_URL }, logger: false })
  })
  afterEach(async () => {
    await app.close()
  })

  test('parallel_bets_unique_action_ids_no_double_spend', async () => {
    const reqs = Array.from({ length: 10 }, (_, i) =>
      sign({
        user_id: U,
        currency: 'USD',
        game: GAME,
        game_id: GAME_ID,
        finished: true,
        actions: [
          {
            action: 'bet',
            amount: 50,
            action_id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
          },
        ],
      }),
    )
    const responses = await Promise.all(reqs.map((r) => post(r.rawBody, r.authHeader)))
    expect(responses.every((r) => r.statusCode === 200)).toBe(true)

    const ctx = dbCtx()
    try {
      const acc = await ctx.db
        .select()
        .from(accounts)
        .where(and(eq(accounts.userId, U), eq(accounts.currency, 'USD')))
      expect(acc[0]?.balance).toBe(0n)
      expect(acc[0]?.balance).toBeGreaterThanOrEqual(0n)
      const rows = await ctx.db
        .select()
        .from(actions)
        .where(and(eq(actions.userId, U), eq(actions.currency, 'USD')))
      expect(rows).toHaveLength(10)
      expect(rows.every((r) => r.status === 'applied' && r.txId !== null)).toBe(true)
      expect(new Set(rows.map((r) => r.txId)).size).toBe(10)
    } finally {
      await ctx.pool.end()
    }
  })

  test('parallel_replays_same_action_id_serialize_to_one_row', async () => {
    const A = '0a000000-0000-4000-8000-00000000000a'
    const r = sign({
      user_id: U,
      currency: 'USD',
      game: GAME,
      game_id: GAME_ID,
      finished: true,
      actions: [{ action: 'bet', amount: 50, action_id: A }],
    })
    const responses = await Promise.all(
      Array.from({ length: 10 }, () => post(r.rawBody, r.authHeader)),
    )
    // Same account ⇒ the FOR UPDATE lock serialises: 1 insert, 9 replay-echoes,
    // all 200 with the SAME tx_id (no 23505 — that is cross-account only).
    expect(responses.every((res) => res.statusCode === 200)).toBe(true)
    const txIds = new Set(responses.map((res) => res.json().transactions[0].tx_id))
    expect(txIds.size).toBe(1)

    const ctx = dbCtx()
    try {
      const rows = await ctx.db.select().from(actions).where(eq(actions.actionId, A))
      expect(rows).toHaveLength(1)
      const acc = await ctx.db
        .select()
        .from(accounts)
        .where(and(eq(accounts.userId, U), eq(accounts.currency, 'USD')))
      expect(acc[0]?.balance).toBe(450n) // debited exactly once
    } finally {
      await ctx.pool.end()
    }
  })
})

// ───────────────── cross-account same action_id (Q4 race) ─────────────────

describe('process_cross_account_action_id', () => {
  const A = `acctA-${Date.now()}`
  const B = `acctB-${Date.now()}`
  const SHARED = '0b000000-0000-4000-8000-00000000000b'

  beforeEach(async () => {
    await resetDbForTest({
      databaseUrl: TEST_DB_URL,
      accountsToSeed: [
        { userId: A, currency: 'USD', balance: 1000n },
        { userId: B, currency: 'USD', balance: 1000n },
      ],
    })
    app = await buildApp({ secret: TEST_SECRET, db: { databaseUrl: TEST_DB_URL }, logger: false })
  })
  afterEach(async () => {
    await app.close()
  })

  test('same_action_id_two_accounts_one_wins_one_conflicts', async () => {
    const mk = (user: string) =>
      sign({
        user_id: user,
        currency: 'USD',
        game: GAME,
        game_id: GAME_ID,
        finished: true,
        actions: [{ action: 'bet', amount: 10, action_id: SHARED }],
      })
    const rA = mk(A)
    const rB = mk(B)
    const [resA, resB] = await Promise.all([
      post(rA.rawBody, rA.authHeader),
      post(rB.rawBody, rB.authHeader),
    ])
    const codes = [resA.statusCode, resB.statusCode].sort()
    // Deterministic: exactly one 200 (winner), one 422 (loser — via the
    // cross-account 23505 race OR the payload-identity mismatch path).
    expect(codes).toEqual([200, 422])

    const ctx = dbCtx()
    try {
      const rows = await ctx.db.select().from(actions).where(eq(actions.actionId, SHARED))
      expect(rows).toHaveLength(1)
      const winner = rows[0]?.userId
      expect([A, B]).toContain(winner)
      const loser = winner === A ? B : A
      const loserRows = await ctx.db
        .select()
        .from(actions)
        .where(and(eq(actions.userId, loser), eq(actions.currency, 'USD')))
      expect(loserRows).toHaveLength(0)
    } finally {
      await ctx.pool.end()
    }
  })
})

// ═════════════════════════ b4-redux: win action ══════════════════════════

// ───────────────── acceptance D + F (canonical seed) ─────────────────────

describe('process_acceptance_D_F', () => {
  beforeEach(async () => {
    await resetDbForTest({
      databaseUrl: TEST_DB_URL,
      accountsToSeed: [{ userId: ACC_USER, currency: ACC_CURR, balance: START_BAL }],
    })
    app = await buildApp({ secret: TEST_SECRET, db: { databaseUrl: TEST_DB_URL }, logger: false })
  })
  afterEach(async () => {
    await app.close()
  })

  test('acceptance_D__bet_100_plus_win_250_in_one_call', async () => {
    // D23 drift: spec states final 74322051, but 74322001 − 100 + 250 = 74322151.
    // We assert the math-correct value; the spec final is a transcription error
    // (D23). Scenario D's body omits `finished` — the schema must accept it.
    const D_BET = '7c8affbf-53fd-4fcc-b1ca-18118c5dd287'
    const D_WIN = '86441c7a-560e-4501-b829-110af6a1b956'
    const D_GAME_ID = '1761032910488163506'
    const { rawBody, authHeader } = sign({
      user_id: ACC_USER,
      currency: ACC_CURR,
      game: 'acceptance:test',
      game_id: D_GAME_ID,
      actions: [
        { action: 'bet', amount: 100, action_id: D_BET },
        { action: 'win', amount: 250, action_id: D_WIN },
      ],
    })
    const res = await post(rawBody, authHeader)
    expect(res.statusCode).toBe(200)
    expect(normalizeTxIds(res.body)).toBe(
      `{"game_id":"${D_GAME_ID}","transactions":[{"action_id":"${D_BET}","tx_id":"<UUID>"},{"action_id":"${D_WIN}","tx_id":"<UUID>"}],"balance":74322151}`,
    )

    const ctx = dbCtx()
    try {
      const accRows = await ctx.db
        .select()
        .from(accounts)
        .where(and(eq(accounts.userId, ACC_USER), eq(accounts.currency, ACC_CURR)))
      expect(accRows[0]?.balance).toBe(74322151n)
      const b = await ctx.db.select().from(actions).where(eq(actions.actionId, D_BET))
      const w = await ctx.db.select().from(actions).where(eq(actions.actionId, D_WIN))
      expect(b[0]?.actionType).toBe('bet')
      expect(b[0]?.status).toBe('applied')
      expect(b[0]?.finished).toBeNull() // omitted at envelope → persisted null
      expect(w[0]?.actionType).toBe('win')
      expect(w[0]?.status).toBe('applied')
      expect(w[0]?.txId).not.toBeNull()
    } finally {
      await ctx.pool.end()
    }
  })

  test('acceptance_F__bet_100_then_win_700_separate_calls', async () => {
    // D23 drift: spec states final 74322801, but 74322001 − 100 + 700 = 74322601.
    // Math-correct asserted (D23 transcription error). game_id is reused across
    // the two requests (scenario F demonstrates cross-request game_id reuse).
    const F_BET = 'fbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const F_WIN = 'fccccccc-cccc-4ccc-8ccc-cccccccccccc'
    const F_GAME_ID = 'F-1761032910'

    // req1: bet 100, `finished` omitted (scenario F-req1).
    const r1 = sign({
      user_id: ACC_USER,
      currency: ACC_CURR,
      game: 'acceptance:test',
      game_id: F_GAME_ID,
      actions: [{ action: 'bet', amount: 100, action_id: F_BET }],
    })
    const res1 = await post(r1.rawBody, r1.authHeader)
    expect(res1.statusCode).toBe(200)
    expect(normalizeTxIds(res1.body)).toBe(
      `{"game_id":"${F_GAME_ID}","transactions":[{"action_id":"${F_BET}","tx_id":"<UUID>"}],"balance":74321901}`,
    )

    // req2: win 700, finished:true present (exercises present + absent).
    const r2 = sign({
      user_id: ACC_USER,
      currency: ACC_CURR,
      game: 'acceptance:test',
      game_id: F_GAME_ID,
      finished: true,
      actions: [{ action: 'win', amount: 700, action_id: F_WIN }],
    })
    const res2 = await post(r2.rawBody, r2.authHeader)
    expect(res2.statusCode).toBe(200)
    expect(normalizeTxIds(res2.body)).toBe(
      `{"game_id":"${F_GAME_ID}","transactions":[{"action_id":"${F_WIN}","tx_id":"<UUID>"}],"balance":74322601}`,
    )

    const ctx = dbCtx()
    try {
      const accRows = await ctx.db
        .select()
        .from(accounts)
        .where(and(eq(accounts.userId, ACC_USER), eq(accounts.currency, ACC_CURR)))
      expect(accRows[0]?.balance).toBe(74322601n)
      const b = await ctx.db.select().from(actions).where(eq(actions.actionId, F_BET))
      const w = await ctx.db.select().from(actions).where(eq(actions.actionId, F_WIN))
      expect(b[0]?.finished).toBeNull()
      expect(w[0]?.finished).toBe(true)
      expect(w[0]?.actionType).toBe('win')
    } finally {
      await ctx.pool.end()
    }
  })
})

// ───────────────── win validation matrix (Ajv → 400) ──────────────────────

describe('process_win_validation_matrix', () => {
  const U = `winval-${Date.now()}`
  const env = { user_id: U, currency: 'USD', game: GAME, game_id: GAME_ID, finished: true }
  const WID = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa'

  beforeEach(async () => {
    await resetDbForTest({
      databaseUrl: TEST_DB_URL,
      accountsToSeed: [{ userId: U, currency: 'USD', balance: 1000n }],
    })
    app = await buildApp({ secret: TEST_SECRET, db: { databaseUrl: TEST_DB_URL }, logger: false })
  })
  afterEach(async () => {
    await app.close()
  })

  const expect400 = async (body: object) => {
    const { rawBody, authHeader } = sign(body)
    expect((await post(rawBody, authHeader)).statusCode).toBe(400)
  }

  test('win_action_missing_amount_returns_400', () =>
    expect400({ ...env, actions: [{ action: 'win', action_id: WID }] }))
  test('win_action_zero_amount_returns_400', () =>
    expect400({ ...env, actions: [{ action: 'win', amount: 0, action_id: WID }] }))
  test('win_action_negative_amount_returns_400', () =>
    expect400({ ...env, actions: [{ action: 'win', amount: -5, action_id: WID }] }))
  test('win_action_missing_action_id_returns_400', () =>
    expect400({ ...env, actions: [{ action: 'win', amount: 5 }] }))
  test('win_action_id_not_uuid_returns_400', () =>
    expect400({ ...env, actions: [{ action: 'win', amount: 5, action_id: 'nope' }] }))
  test('win_action_extra_field_returns_400', () =>
    expect400({ ...env, actions: [{ action: 'win', amount: 5, action_id: WID, x: 1 }] }))
  test('win_action_with_per_action_finished_returns_400', () =>
    expect400({ ...env, actions: [{ action: 'win', amount: 5, action_id: WID, finished: true }] }))
  test('win_action_with_per_action_game_id_returns_400', () =>
    expect400({
      ...env,
      actions: [{ action: 'win', amount: 5, action_id: WID, game_id: GAME_ID }],
    }))
  test('win_amount_exceeds_max_safe_integer_returns_400', async () => {
    const huge = '99999999999999999999'
    const rawBody = JSON.stringify({
      ...env,
      actions: [{ action: 'win', amount: 1, action_id: WID }],
    }).replace('"amount":1', `"amount":${huge}`)
    const authHeader = signRequestBody(rawBody, TEST_SECRET)
    expect((await post(rawBody, authHeader)).statusCode).toBe(400)
  })
  test('unknown_action_type_in_widened_union_returns_400', () =>
    expect400({ ...env, actions: [{ action: 'spin', amount: 5, action_id: WID }] }))
})

// ───────────────── win idempotency + cross-type collision ─────────────────

describe('process_win_idempotency_cross_type', () => {
  const U = `winidem-${Date.now()}`
  const env = { user_id: U, currency: 'USD', game: GAME, game_id: GAME_ID, finished: true }

  beforeEach(async () => {
    await resetDbForTest({
      databaseUrl: TEST_DB_URL,
      accountsToSeed: [{ userId: U, currency: 'USD', balance: 1000n }],
    })
    app = await buildApp({ secret: TEST_SECRET, db: { databaseUrl: TEST_DB_URL }, logger: false })
  })
  afterEach(async () => {
    await app.close()
  })

  test('win_replay_no_balance_change', async () => {
    const W = 'b1111111-1111-4111-8111-111111111111'
    const r = sign({ ...env, actions: [{ action: 'win', amount: 100, action_id: W }] })
    const res1 = await post(r.rawBody, r.authHeader)
    expect(res1.statusCode).toBe(200)
    const tx = res1.json().transactions[0].tx_id
    expect(res1.json().balance).toBe(1100)

    const res2 = await post(r.rawBody, r.authHeader)
    expect(res2.statusCode).toBe(200)
    expect(res2.json().transactions[0].tx_id).toBe(tx)
    expect(res2.json().balance).toBe(1100) // replay contributes 0

    const ctx = dbCtx()
    try {
      const rows = await ctx.db.select().from(actions).where(eq(actions.actionId, W))
      expect(rows).toHaveLength(1)
    } finally {
      await ctx.pool.end()
    }
  })

  test('win_replay_payload_mismatch_returns_422_code_200', async () => {
    const W = 'b2222222-2222-4222-8222-222222222222'
    const r1 = sign({ ...env, actions: [{ action: 'win', amount: 100, action_id: W }] })
    expect((await post(r1.rawBody, r1.authHeader)).statusCode).toBe(200)
    const r2 = sign({ ...env, actions: [{ action: 'win', amount: 200, action_id: W }] })
    const res = await post(r2.rawBody, r2.authHeader)
    expect(res.statusCode).toBe(422)
    expect(res.body).toBe('{"code":200,"message":"Idempotency conflict on action_id"}')
  })

  test('cross_type_same_action_id_stored_bet_replay_win', async () => {
    const X = 'b3333333-3333-4333-8333-333333333333'
    const r1 = sign({ ...env, actions: [{ action: 'bet', amount: 100, action_id: X }] })
    expect((await post(r1.rawBody, r1.authHeader)).statusCode).toBe(200)

    const r2 = sign({ ...env, actions: [{ action: 'win', amount: 100, action_id: X }] })
    const res = await post(r2.rawBody, r2.authHeader)
    expect(res.statusCode).toBe(422)
    expect(res.body).toBe('{"code":200,"message":"Idempotency conflict on action_id"}')

    const ctx = dbCtx()
    try {
      const rows = await ctx.db.select().from(actions).where(eq(actions.actionId, X))
      expect(rows).toHaveLength(1)
      expect(rows[0]?.actionType).toBe('bet') // unchanged
      const acc = await ctx.db
        .select()
        .from(accounts)
        .where(and(eq(accounts.userId, U), eq(accounts.currency, 'USD')))
      expect(acc[0]?.balance).toBe(900n) // only the original bet applied
    } finally {
      await ctx.pool.end()
    }
  })

  test('cross_type_same_action_id_stored_win_replay_bet', async () => {
    const X = 'b4444444-4444-4444-8444-444444444444'
    const r1 = sign({ ...env, actions: [{ action: 'win', amount: 100, action_id: X }] })
    expect((await post(r1.rawBody, r1.authHeader)).statusCode).toBe(200)

    const r2 = sign({ ...env, actions: [{ action: 'bet', amount: 100, action_id: X }] })
    const res = await post(r2.rawBody, r2.authHeader)
    expect(res.statusCode).toBe(422)
    expect(res.body).toBe('{"code":200,"message":"Idempotency conflict on action_id"}')

    const ctx = dbCtx()
    try {
      const rows = await ctx.db.select().from(actions).where(eq(actions.actionId, X))
      expect(rows).toHaveLength(1)
      expect(rows[0]?.actionType).toBe('win')
    } finally {
      await ctx.pool.end()
    }
  })
})

// ───────────────── Pass 2 edges E1–E5 (E6 = cross-type above) ─────────────

describe('process_pass2_edges', () => {
  let U: string
  const seed = async (balance: bigint) => {
    U = `e-${Date.now()}-${Math.floor(Math.random() * 1e6)}`
    await resetDbForTest({
      databaseUrl: TEST_DB_URL,
      accountsToSeed: [{ userId: U, currency: 'USD', balance }],
    })
    app = await buildApp({ secret: TEST_SECRET, db: { databaseUrl: TEST_DB_URL }, logger: false })
  }
  const env = () => ({ user_id: U, currency: 'USD', game: GAME, game_id: GAME_ID, finished: true })
  afterEach(async () => {
    await app.close()
  })

  test('E1_pass_2_floor_exactly_zero_succeeds', async () => {
    await seed(100n)
    const r = sign({
      ...env(),
      actions: [
        { action: 'bet', amount: 100, action_id: 'e1000000-0000-4000-8000-000000000001' },
        { action: 'win', amount: 100, action_id: 'e1000000-0000-4000-8000-000000000002' },
      ],
    })
    const res = await post(r.rawBody, r.authHeader)
    expect(res.statusCode).toBe(200) // bet drives running to exactly 0 (NOT < 0)
    expect(res.json().balance).toBe(100)
  })

  test('E2_win_on_zero_balance_pure_credit', async () => {
    await seed(0n)
    const r = sign({
      ...env(),
      actions: [{ action: 'win', amount: 100, action_id: 'e2000000-0000-4000-8000-000000000001' }],
    })
    const res = await post(r.rawBody, r.authHeader)
    expect(res.statusCode).toBe(200)
    expect(res.json().balance).toBe(100) // D22 — standalone credit
  })

  test('E3_net_zero_mixed_batch', async () => {
    await seed(100n)
    const r = sign({
      ...env(),
      actions: [
        { action: 'win', amount: 100, action_id: 'e3000000-0000-4000-8000-000000000001' },
        { action: 'bet', amount: 100, action_id: 'e3000000-0000-4000-8000-000000000002' },
      ],
    })
    const res = await post(r.rawBody, r.authHeader)
    expect(res.statusCode).toBe(200)
    expect(res.json().balance).toBe(100)
  })

  test('E4_balance_overflow_returns_400_code_204_exact_bytes', async () => {
    await seed(BigInt(Number.MAX_SAFE_INTEGER)) // 9007199254740991
    const OVF = 'e4000000-0000-4000-8000-000000000001'
    const r = sign({
      ...env(),
      actions: [{ action: 'win', amount: 1, action_id: OVF }],
    })
    const res = await post(r.rawBody, r.authHeader)
    expect(res.statusCode).toBe(400)
    expect(res.body).toBe(
      '{"code":204,"message":"Sum or resulting balance exceeds MAX_SAFE_INTEGER"}',
    )
    const ctx = dbCtx()
    try {
      // Pre-write guard: nothing persisted, account NOT poisoned.
      const rows = await ctx.db.select().from(actions).where(eq(actions.actionId, OVF))
      expect(rows).toHaveLength(0)
      const acc = await ctx.db
        .select()
        .from(accounts)
        .where(and(eq(accounts.userId, U), eq(accounts.currency, 'USD')))
      expect(acc[0]?.balance).toBe(BigInt(Number.MAX_SAFE_INTEGER)) // unchanged
    } finally {
      await ctx.pool.end()
    }
  })

  test('E5_rejected_win_replay_returns_cached_rejection', async () => {
    await seed(50n)
    const B = 'e5000000-0000-4000-8000-000000000001'
    const W = 'e5000000-0000-4000-8000-000000000002'
    // bet 1000 > balance 50 → whole batch rejected/100 (win is a batch sibling).
    const r = sign({
      ...env(),
      actions: [
        { action: 'bet', amount: 1000, action_id: B },
        { action: 'win', amount: 50, action_id: W },
      ],
    })
    const res1 = await post(r.rawBody, r.authHeader)
    expect(res1.statusCode).toBe(400)
    expect(res1.body).toBe(
      '{"code":100,"message":"Player has not enough funds to process an action"}',
    )
    // Replay → all-REPLAY all-rejected → cached rejection (C4 row 4).
    const res2 = await post(r.rawBody, r.authHeader)
    expect(res2.statusCode).toBe(400)
    expect(res2.body).toBe(
      '{"code":100,"message":"Player has not enough funds to process an action"}',
    )
    const ctx = dbCtx()
    try {
      const rows = await ctx.db
        .select()
        .from(actions)
        .where(and(eq(actions.userId, U), eq(actions.currency, 'USD')))
      expect(rows).toHaveLength(2) // not 4 — replay inserts nothing
      expect(rows.every((x) => x.status === 'rejected' && x.errorCode === 100)).toBe(true)
      const w = rows.find((x) => x.actionId === W)
      expect(w?.actionType).toBe('win') // a win CAN be 'rejected' as a sibling
    } finally {
      await ctx.pool.end()
    }
  })
})

// ───────────────── win / mixed for unknown user ───────────────────────────

describe('process_win_unknown_user', () => {
  beforeEach(async () => {
    await resetDbForTest({ databaseUrl: TEST_DB_URL, accountsToSeed: [] })
    app = await buildApp({ secret: TEST_SECRET, db: { databaseUrl: TEST_DB_URL }, logger: false })
  })
  afterEach(async () => {
    await app.close()
  })

  test('win_for_unknown_user_returns_404_code_103', async () => {
    const r = sign({
      user_id: `nobody-${Date.now()}`,
      currency: 'USD',
      game: GAME,
      game_id: GAME_ID,
      finished: true,
      actions: [{ action: 'win', amount: 10, action_id: 'c1000000-0000-4000-8000-000000000001' }],
    })
    const res = await post(r.rawBody, r.authHeader)
    expect(res.statusCode).toBe(404)
    expect(res.json()).toEqual({ code: 103, message: 'Account not found' })
  })

  test('mixed_bet_win_for_unknown_user_returns_404_code_103', async () => {
    const r = sign({
      user_id: `nobody2-${Date.now()}`,
      currency: 'USD',
      game: GAME,
      game_id: GAME_ID,
      finished: true,
      actions: [
        { action: 'bet', amount: 10, action_id: 'c2000000-0000-4000-8000-000000000001' },
        { action: 'win', amount: 10, action_id: 'c2000000-0000-4000-8000-000000000002' },
      ],
    })
    const res = await post(r.rawBody, r.authHeader)
    expect(res.statusCode).toBe(404)
    expect(res.json()).toEqual({ code: 103, message: 'Account not found' })
  })
})

// ───────────────── `finished` semantics (HINT, not STATE) ─────────────────

describe('process_finished_semantics', () => {
  const U = `fin-${Date.now()}`
  const base = { user_id: U, currency: 'USD', game: GAME, game_id: GAME_ID }

  beforeEach(async () => {
    await resetDbForTest({
      databaseUrl: TEST_DB_URL,
      accountsToSeed: [{ userId: U, currency: 'USD', balance: 1000n }],
    })
    app = await buildApp({ secret: TEST_SECRET, db: { databaseUrl: TEST_DB_URL }, logger: false })
  })
  afterEach(async () => {
    await app.close()
  })

  test('finished_true_does_not_block_subsequent_actions', async () => {
    const A = 'd1000000-0000-4000-8000-000000000001'
    const B = 'd1000000-0000-4000-8000-000000000002'
    const r1 = sign({
      ...base,
      finished: true,
      actions: [{ action: 'bet', amount: 10, action_id: A }],
    })
    expect((await post(r1.rawBody, r1.authHeader)).statusCode).toBe(200)
    // Next request omits finished — must still apply (finished is a hint, not
    // a terminal state; the wallet trusts the provider's action sequence).
    const r2 = sign({ ...base, actions: [{ action: 'bet', amount: 10, action_id: B }] })
    const res2 = await post(r2.rawBody, r2.authHeader)
    expect(res2.statusCode).toBe(200)
    expect(res2.json().balance).toBe(980)
  })

  test('finished_true_persisted', async () => {
    const A = 'd2000000-0000-4000-8000-000000000001'
    const r = sign({
      ...base,
      finished: true,
      actions: [{ action: 'bet', amount: 1, action_id: A }],
    })
    await post(r.rawBody, r.authHeader)
    const ctx = dbCtx()
    try {
      const rows = await ctx.db.select().from(actions).where(eq(actions.actionId, A))
      expect(rows[0]?.finished).toBe(true)
    } finally {
      await ctx.pool.end()
    }
  })

  test('finished_false_persisted', async () => {
    const A = 'd3000000-0000-4000-8000-000000000001'
    const r = sign({
      ...base,
      finished: false,
      actions: [{ action: 'bet', amount: 1, action_id: A }],
    })
    await post(r.rawBody, r.authHeader)
    const ctx = dbCtx()
    try {
      const rows = await ctx.db.select().from(actions).where(eq(actions.actionId, A))
      expect(rows[0]?.finished).toBe(false)
    } finally {
      await ctx.pool.end()
    }
  })

  test('finished_absent_persisted_null', async () => {
    const A = 'd4000000-0000-4000-8000-000000000001'
    const r = sign({ ...base, actions: [{ action: 'bet', amount: 1, action_id: A }] })
    await post(r.rawBody, r.authHeader)
    const ctx = dbCtx()
    try {
      const rows = await ctx.db.select().from(actions).where(eq(actions.actionId, A))
      expect(rows[0]?.finished).toBeNull()
    } finally {
      await ctx.pool.end()
    }
  })
})

// ───────────────── concurrency H1–H6 (correctness, no timing) ─────────────

describe('process_concurrency_win', () => {
  let U: string
  const env = () => ({ user_id: U, currency: 'USD', game: GAME, game_id: GAME_ID, finished: true })
  const seed = async (balance: bigint) => {
    U = `ccw-${Date.now()}-${Math.floor(Math.random() * 1e6)}`
    await resetDbForTest({
      databaseUrl: TEST_DB_URL,
      accountsToSeed: [{ userId: U, currency: 'USD', balance }],
    })
    app = await buildApp({ secret: TEST_SECRET, db: { databaseUrl: TEST_DB_URL }, logger: false })
  }
  afterEach(async () => {
    await app.close()
  })

  test('H1_parallel_wins_same_account_all_credit_correctly', async () => {
    await seed(1000n)
    const reqs = Array.from({ length: 10 }, (_, i) =>
      sign({
        ...env(),
        actions: [
          {
            action: 'win',
            amount: 50,
            action_id: `10000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
          },
        ],
      }),
    )
    const responses = await Promise.all(reqs.map((r) => post(r.rawBody, r.authHeader)))
    expect(responses.every((r) => r.statusCode === 200)).toBe(true)
    const ctx = dbCtx()
    try {
      const acc = await ctx.db
        .select()
        .from(accounts)
        .where(and(eq(accounts.userId, U), eq(accounts.currency, 'USD')))
      expect(acc[0]?.balance).toBe(1500n)
      const rows = await ctx.db
        .select()
        .from(actions)
        .where(and(eq(actions.userId, U), eq(actions.currency, 'USD')))
      expect(rows).toHaveLength(10)
      expect(rows.every((r) => r.status === 'applied')).toBe(true)
      expect(new Set(rows.map((r) => r.txId)).size).toBe(10)
    } finally {
      await ctx.pool.end()
    }
  })

  test('H2_parallel_mixed_bet_win_batches_atomic', async () => {
    await seed(1000n)
    const reqs = Array.from({ length: 10 }, (_, i) =>
      sign({
        ...env(),
        actions: [
          {
            action: 'bet',
            amount: 50,
            action_id: `20000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
          },
          {
            action: 'win',
            amount: 50,
            action_id: `21000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
          },
        ],
      }),
    )
    const responses = await Promise.all(reqs.map((r) => post(r.rawBody, r.authHeader)))
    expect(responses.every((r) => r.statusCode === 200)).toBe(true)
    const ctx = dbCtx()
    try {
      const acc = await ctx.db
        .select()
        .from(accounts)
        .where(and(eq(accounts.userId, U), eq(accounts.currency, 'USD')))
      expect(acc[0]?.balance).toBe(1000n) // net zero per batch
      const rows = await ctx.db
        .select()
        .from(actions)
        .where(and(eq(actions.userId, U), eq(actions.currency, 'USD')))
      expect(rows).toHaveLength(20)
      expect(rows.every((r) => r.status === 'applied')).toBe(true)
    } finally {
      await ctx.pool.end()
    }
  })

  test('H3_parallel_replay_same_action_id_win_single_row', async () => {
    await seed(1000n)
    const W = '30000000-0000-4000-8000-00000000000a'
    const r = sign({ ...env(), actions: [{ action: 'win', amount: 50, action_id: W }] })
    const responses = await Promise.all(
      Array.from({ length: 10 }, () => post(r.rawBody, r.authHeader)),
    )
    expect(responses.every((res) => res.statusCode === 200)).toBe(true)
    expect(new Set(responses.map((res) => res.json().transactions[0].tx_id)).size).toBe(1)
    const ctx = dbCtx()
    try {
      const rows = await ctx.db.select().from(actions).where(eq(actions.actionId, W))
      expect(rows).toHaveLength(1)
      const acc = await ctx.db
        .select()
        .from(accounts)
        .where(and(eq(accounts.userId, U), eq(accounts.currency, 'USD')))
      expect(acc[0]?.balance).toBe(1050n) // credited exactly once
    } finally {
      await ctx.pool.end()
    }
  })

  test('H4_cross_account_same_action_id_win_race', async () => {
    const A = `h4a-${Date.now()}`
    const B = `h4b-${Date.now()}`
    await resetDbForTest({
      databaseUrl: TEST_DB_URL,
      accountsToSeed: [
        { userId: A, currency: 'USD', balance: 1000n },
        { userId: B, currency: 'USD', balance: 1000n },
      ],
    })
    app = await buildApp({ secret: TEST_SECRET, db: { databaseUrl: TEST_DB_URL }, logger: false })
    const SH = '40000000-0000-4000-8000-00000000000b'
    const mk = (u: string) =>
      sign({
        user_id: u,
        currency: 'USD',
        game: GAME,
        game_id: GAME_ID,
        finished: true,
        actions: [{ action: 'win', amount: 25, action_id: SH }],
      })
    const rA = mk(A)
    const rB = mk(B)
    const [resA, resB] = await Promise.all([
      post(rA.rawBody, rA.authHeader),
      post(rB.rawBody, rB.authHeader),
    ])
    expect([resA.statusCode, resB.statusCode].sort()).toEqual([200, 422])
    const ctx = dbCtx()
    try {
      const rows = await ctx.db.select().from(actions).where(eq(actions.actionId, SH))
      expect(rows).toHaveLength(1)
    } finally {
      await ctx.pool.end()
    }
  })

  test('H5_parallel_bet_and_win_same_account_serialize', async () => {
    await seed(1000n)
    const betR = sign({
      ...env(),
      actions: [{ action: 'bet', amount: 100, action_id: '50000000-0000-4000-8000-00000000000a' }],
    })
    const winR = sign({
      ...env(),
      actions: [{ action: 'win', amount: 200, action_id: '50000000-0000-4000-8000-00000000000b' }],
    })
    const [r1, r2] = await Promise.all([
      post(betR.rawBody, betR.authHeader),
      post(winR.rawBody, winR.authHeader),
    ])
    expect(r1.statusCode).toBe(200)
    expect(r2.statusCode).toBe(200)
    const ctx = dbCtx()
    try {
      const acc = await ctx.db
        .select()
        .from(accounts)
        .where(and(eq(accounts.userId, U), eq(accounts.currency, 'USD')))
      expect(acc[0]?.balance).toBe(1100n) // 1000 - 100 + 200, FOR UPDATE serialised
    } finally {
      await ctx.pool.end()
    }
  })

  test('H6_stress_50_parallel_mixed_batches_same_account', async () => {
    await seed(5000n)
    const reqs = Array.from({ length: 50 }, (_, i) =>
      sign({
        ...env(),
        actions: [
          {
            action: 'bet',
            amount: 20,
            action_id: `60000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
          },
          {
            action: 'win',
            amount: 20,
            action_id: `61000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
          },
        ],
      }),
    )
    const responses = await Promise.all(reqs.map((r) => post(r.rawBody, r.authHeader)))
    expect(responses.every((r) => r.statusCode === 200)).toBe(true)
    const ctx = dbCtx()
    try {
      const acc = await ctx.db
        .select()
        .from(accounts)
        .where(and(eq(accounts.userId, U), eq(accounts.currency, 'USD')))
      expect(acc[0]?.balance).toBe(5000n) // net zero ×50
      const rows = await ctx.db
        .select()
        .from(actions)
        .where(and(eq(actions.userId, U), eq(actions.currency, 'USD')))
      expect(rows).toHaveLength(100)
      expect(new Set(rows.map((r) => r.actionId)).size).toBe(100)
    } finally {
      await ctx.pool.end()
    }
  }, 20000)
})

// ═════════════════════════ b5-redux: rollback ════════════════════════════

describe('process_acceptance_G_I_J', () => {
  beforeEach(async () => {
    await resetDbForTest({
      databaseUrl: TEST_DB_URL,
      accountsToSeed: [{ userId: ACC_USER, currency: ACC_CURR, balance: START_BAL }],
    })
    app = await buildApp({ secret: TEST_SECRET, db: { databaseUrl: TEST_DB_URL }, logger: false })
  })
  afterEach(async () => {
    await app.close()
  })

  test('acceptance_G__bet_then_rollback_balance_restored', async () => {
    const G_BET = '4dbcbf1d-bcf6-43e9-9a62-7d3c0f3c6486'
    const G_RB = 'c9a9c3a7-e9e8-4f5a-9fdf-1d8a377d1b8f'
    const G_GID = '1761034000123456789'
    const r1 = sign({
      user_id: ACC_USER,
      currency: ACC_CURR,
      game: 'acceptance:test',
      game_id: G_GID,
      actions: [{ action: 'bet', action_id: G_BET, amount: 100 }],
    })
    const res1 = await post(r1.rawBody, r1.authHeader)
    expect(res1.statusCode).toBe(200)
    expect(normalizeTxIds(res1.body)).toBe(
      `{"game_id":"${G_GID}","transactions":[{"action_id":"${G_BET}","tx_id":"<UUID>"}],"balance":74321901}`,
    )

    const r2 = sign({
      user_id: ACC_USER,
      currency: ACC_CURR,
      game: 'acceptance:test',
      game_id: G_GID,
      finished: true,
      actions: [{ action: 'rollback', action_id: G_RB, original_action_id: G_BET }],
    })
    const res2 = await post(r2.rawBody, r2.authHeader)
    expect(res2.statusCode).toBe(200)
    expect(normalizeTxIds(res2.body)).toBe(
      `{"game_id":"${G_GID}","transactions":[{"action_id":"${G_RB}","tx_id":"<UUID>"}],"balance":74322001}`,
    )

    const ctx = dbCtx()
    try {
      const b = await ctx.db.select().from(actions).where(eq(actions.actionId, G_BET))
      const rb = await ctx.db.select().from(actions).where(eq(actions.actionId, G_RB))
      expect(b[0]?.status).toBe('rolled_back')
      expect(rb[0]?.status).toBe('applied')
      expect(rb[0]?.actionType).toBe('rollback')
      expect(rb[0]?.amount).toBe(100n)
      expect(rb[0]?.originalActionId).toBe(G_BET)
      expect(rb[0]?.txId).not.toBeNull()
      const acc = await ctx.db
        .select()
        .from(accounts)
        .where(and(eq(accounts.userId, ACC_USER), eq(accounts.currency, ACC_CURR)))
      expect(acc[0]?.balance).toBe(74322001n)
    } finally {
      await ctx.pool.end()
    }
  })

  test('acceptance_I__pre_rollback_then_bet_noops', async () => {
    const I_RB = '65d57850-5ee3-418b-b1b0-b4975242efcf'
    const I_TGT = '27710aca-60f9-4259-a9bb-26f75cd05917'
    const I_GID = '1761032915476894301'
    const env = {
      user_id: ACC_USER,
      currency: ACC_CURR,
      game: 'acceptance:test',
      game_id: I_GID,
      finished: true,
    }

    const r1 = sign({
      ...env,
      actions: [{ action: 'rollback', action_id: I_RB, original_action_id: I_TGT }],
    })
    const res1 = await post(r1.rawBody, r1.authHeader)
    expect(res1.statusCode).toBe(200)
    expect(res1.json().balance).toBe(74322001)
    expect(res1.json().transactions[0].action_id).toBe(I_RB)
    expect(res1.json().transactions[0].tx_id).toMatch(new RegExp(`^${UUID_RE}$`))

    const r2 = sign({ ...env, actions: [{ action: 'bet', action_id: I_TGT, amount: 100 }] })
    const res2 = await post(r2.rawBody, r2.authHeader)
    expect(res2.statusCode).toBe(200)
    expect(res2.json().balance).toBe(74322001)
    expect(res2.json().transactions[0].action_id).toBe(I_TGT)
    expect(res2.json().transactions[0].tx_id).toMatch(new RegExp(`^${UUID_RE}$`))

    const ctx = dbCtx()
    try {
      const rb = await ctx.db.select().from(actions).where(eq(actions.actionId, I_RB))
      const bt = await ctx.db.select().from(actions).where(eq(actions.actionId, I_TGT))
      expect(rb[0]?.status).toBe('pre_rollback_pending')
      expect(rb[0]?.amount).toBeNull()
      expect(rb[0]?.originalActionId).toBe(I_TGT)
      expect(rb[0]?.txId).not.toBeNull()
      expect(bt[0]?.status).toBe('noop_matched_pre_rollback')
      expect(bt[0]?.amount).toBe(100n)
      expect(bt[0]?.originalActionId).toBeNull()
      expect(bt[0]?.txId).not.toBeNull()
    } finally {
      await ctx.pool.end()
    }
  })

  test('acceptance_J__two_pre_rollbacks_then_bet_win_both_noop', async () => {
    const J_RB1 = '12af93e7-f208-46f1-9399-4c1668fdd675'
    const J_RB2 = '85762689-2ab3-40d6-a7cd-e3babb53ae06'
    const J_BET = 'a2fd2ce9-5184-48b6-bdde-f6ba05d32e01'
    const J_WIN = '7e4ad25b-b2c2-4eb7-b38e-63e7ddcdab52'
    const J_GID = '1761032916227566632'
    const env = {
      user_id: ACC_USER,
      currency: ACC_CURR,
      game: 'acceptance:test',
      game_id: J_GID,
      finished: true,
    }

    const r1 = sign({
      ...env,
      actions: [
        { action: 'rollback', action_id: J_RB1, original_action_id: J_BET },
        { action: 'rollback', action_id: J_RB2, original_action_id: J_WIN },
      ],
    })
    const res1 = await post(r1.rawBody, r1.authHeader)
    expect(res1.statusCode).toBe(200)
    expect(res1.json().balance).toBe(74322001)
    expect(res1.json().transactions.map((t: { action_id: string }) => t.action_id)).toEqual([
      J_RB1,
      J_RB2,
    ])
    for (const t of res1.json().transactions) {
      expect(t.tx_id).toMatch(new RegExp(`^${UUID_RE}$`))
    }

    const r2 = sign({
      ...env,
      actions: [
        { action: 'bet', action_id: J_BET, amount: 100 },
        { action: 'win', action_id: J_WIN, amount: 200 },
      ],
    })
    const res2 = await post(r2.rawBody, r2.authHeader)
    expect(res2.statusCode).toBe(200)
    expect(res2.json().balance).toBe(74322001)
    for (const t of res2.json().transactions) {
      expect(t.tx_id).toMatch(new RegExp(`^${UUID_RE}$`))
    }

    const ctx = dbCtx()
    try {
      const rows = await ctx.db
        .select()
        .from(actions)
        .where(and(eq(actions.userId, ACC_USER), eq(actions.currency, ACC_CURR)))
      const byId = new Map(rows.map((r) => [r.actionId, r]))
      expect(byId.get(J_RB1)?.status).toBe('pre_rollback_pending')
      expect(byId.get(J_RB2)?.status).toBe('pre_rollback_pending')
      expect(byId.get(J_BET)?.status).toBe('noop_matched_pre_rollback')
      expect(byId.get(J_WIN)?.status).toBe('noop_matched_pre_rollback')
      expect(byId.get(J_WIN)?.amount).toBe(200n)
    } finally {
      await ctx.pool.end()
    }
  })
})

describe('process_rollback_state_machine', () => {
  let U: string
  const env = () => ({ user_id: U, currency: 'USD', game: GAME, game_id: GAME_ID, finished: true })
  beforeEach(async () => {
    U = `rb-${Date.now()}-${Math.floor(Math.random() * 1e6)}`
    await resetDbForTest({
      databaseUrl: TEST_DB_URL,
      accountsToSeed: [{ userId: U, currency: 'USD', balance: 1000n }],
    })
    app = await buildApp({ secret: TEST_SECRET, db: { databaseUrl: TEST_DB_URL }, logger: false })
  })
  afterEach(async () => {
    await app.close()
  })

  const apply = async (action: object) => {
    const r = sign({ ...env(), actions: [action] })
    return post(r.rawBody, r.authHeader)
  }
  const RB = (n: number) => `aabbccdd-0000-4000-8000-${String(n).padStart(12, '0')}`
  const TG = (n: number) => `aabbccdd-1111-4111-8111-${String(n).padStart(12, '0')}`

  test('B1_rollback_of_applied_bet_credits', async () => {
    expect((await apply({ action: 'bet', action_id: TG(1), amount: 100 })).statusCode).toBe(200)
    const res = await apply({ action: 'rollback', action_id: RB(1), original_action_id: TG(1) })
    expect(res.statusCode).toBe(200)
    expect(res.json().balance).toBe(1000)
  })

  test('B2_rollback_of_applied_win_debits', async () => {
    expect((await apply({ action: 'win', action_id: TG(2), amount: 200 })).statusCode).toBe(200)
    const res = await apply({ action: 'rollback', action_id: RB(2), original_action_id: TG(2) })
    expect(res.statusCode).toBe(200)
    expect(res.json().balance).toBe(1000)
  })

  test('B3_rollback_of_rollback_returns_422_code_201', async () => {
    expect((await apply({ action: 'bet', action_id: TG(3), amount: 100 })).statusCode).toBe(200)
    expect(
      (await apply({ action: 'rollback', action_id: RB(3), original_action_id: TG(3) })).statusCode,
    ).toBe(200)
    const res = await apply({ action: 'rollback', action_id: RB(31), original_action_id: RB(3) })
    expect(res.statusCode).toBe(422)
    expect(res.body).toBe('{"code":201,"message":"Cannot roll back a rollback action"}')
  })

  test('B4_rollback_of_rejected_target_returns_422_code_202', async () => {
    expect((await apply({ action: 'bet', action_id: TG(4), amount: 5000 })).statusCode).toBe(400)
    const res = await apply({ action: 'rollback', action_id: RB(4), original_action_id: TG(4) })
    expect(res.statusCode).toBe(422)
    expect(res.body).toBe(
      '{"code":202,"message":"Original action is not in a rollback-able state"}',
    )
  })

  test('B5_rollback_of_rolled_back_target_returns_422_code_202', async () => {
    expect((await apply({ action: 'bet', action_id: TG(5), amount: 100 })).statusCode).toBe(200)
    expect(
      (await apply({ action: 'rollback', action_id: RB(5), original_action_id: TG(5) })).statusCode,
    ).toBe(200)
    const res = await apply({ action: 'rollback', action_id: RB(51), original_action_id: TG(5) })
    expect(res.statusCode).toBe(422)
    expect(res.json()).toEqual({
      code: 202,
      message: 'Original action is not in a rollback-able state',
    })
  })

  test('B6_rollback_of_pre_rollback_pending_target_returns_422_code_202', async () => {
    expect(
      (await apply({ action: 'rollback', action_id: RB(6), original_action_id: TG(6) })).statusCode,
    ).toBe(200)
    const res = await apply({ action: 'rollback', action_id: RB(61), original_action_id: TG(6) })
    expect(res.statusCode).toBe(422)
    expect(res.json().code).toBe(202)
  })

  test('B7_rollback_of_noop_matched_target_returns_422_code_202', async () => {
    expect(
      (await apply({ action: 'rollback', action_id: RB(7), original_action_id: TG(7) })).statusCode,
    ).toBe(200)
    expect((await apply({ action: 'bet', action_id: TG(7), amount: 10 })).statusCode).toBe(200)
    const res = await apply({ action: 'rollback', action_id: RB(71), original_action_id: TG(7) })
    expect(res.statusCode).toBe(422)
    expect(res.json().code).toBe(202)
  })

  test('B8_rollback_unknown_target_persists_pre_pending_with_tx_id', async () => {
    const res = await apply({ action: 'rollback', action_id: RB(8), original_action_id: TG(8) })
    expect(res.statusCode).toBe(200)
    expect(res.json().balance).toBe(1000)
    expect(res.json().transactions[0].tx_id).toMatch(new RegExp(`^${UUID_RE}$`))
    const ctx = dbCtx()
    try {
      const rows = await ctx.db
        .select()
        .from(actions)
        .where(eq(actions.actionId, RB(8)))
      expect(rows[0]?.status).toBe('pre_rollback_pending')
      expect(rows[0]?.txId).not.toBeNull()
    } finally {
      await ctx.pool.end()
    }
  })
})

describe('process_rollback_cross_scope', () => {
  const UA = `csa-${Date.now()}`
  const UB = `csb-${Date.now()}`
  beforeEach(async () => {
    await resetDbForTest({
      databaseUrl: TEST_DB_URL,
      accountsToSeed: [
        { userId: UA, currency: 'USD', balance: 1000n },
        { userId: UA, currency: 'EUR', balance: 1000n },
        { userId: UB, currency: 'USD', balance: 1000n },
      ],
    })
    app = await buildApp({ secret: TEST_SECRET, db: { databaseUrl: TEST_DB_URL }, logger: false })
  })
  afterEach(async () => {
    await app.close()
  })
  const TGT = '0c000000-0000-4000-8000-00000000000c'
  const RBK = '0c000000-1111-4111-8111-00000000000c'

  test('C1_rollback_cross_user_returns_422_code_202', async () => {
    const a = sign({
      user_id: UA,
      currency: 'USD',
      game: GAME,
      game_id: GAME_ID,
      finished: true,
      actions: [{ action: 'bet', action_id: TGT, amount: 100 }],
    })
    expect((await post(a.rawBody, a.authHeader)).statusCode).toBe(200)
    const b = sign({
      user_id: UB,
      currency: 'USD',
      game: GAME,
      game_id: GAME_ID,
      finished: true,
      actions: [{ action: 'rollback', action_id: RBK, original_action_id: TGT }],
    })
    const res = await post(b.rawBody, b.authHeader)
    expect(res.statusCode).toBe(422)
    expect(res.json().code).toBe(202)
  })

  test('C2_rollback_cross_currency_returns_422_code_202', async () => {
    const a = sign({
      user_id: UA,
      currency: 'USD',
      game: GAME,
      game_id: GAME_ID,
      finished: true,
      actions: [{ action: 'bet', action_id: TGT, amount: 100 }],
    })
    expect((await post(a.rawBody, a.authHeader)).statusCode).toBe(200)
    const b = sign({
      user_id: UA,
      currency: 'EUR',
      game: GAME,
      game_id: GAME_ID,
      finished: true,
      actions: [{ action: 'rollback', action_id: RBK, original_action_id: TGT }],
    })
    const res = await post(b.rawBody, b.authHeader)
    expect(res.statusCode).toBe(422)
    expect(res.json().code).toBe(202)
  })

  test('C3_pre_rollback_cross_scope_does_not_noop_foreign_bet', async () => {
    const SHARED = '0c000000-2222-4222-8222-00000000000c'
    const pa = sign({
      user_id: UA,
      currency: 'USD',
      game: GAME,
      game_id: GAME_ID,
      finished: true,
      actions: [{ action: 'rollback', action_id: RBK, original_action_id: SHARED }],
    })
    expect((await post(pa.rawBody, pa.authHeader)).statusCode).toBe(200)
    const bb = sign({
      user_id: UB,
      currency: 'USD',
      game: GAME,
      game_id: GAME_ID,
      finished: true,
      actions: [{ action: 'bet', action_id: SHARED, amount: 100 }],
    })
    const res = await post(bb.rawBody, bb.authHeader)
    expect(res.statusCode).toBe(200)
    expect(res.json().balance).toBe(900)
    const ctx = dbCtx()
    try {
      const rows = await ctx.db.select().from(actions).where(eq(actions.actionId, SHARED))
      expect(rows[0]?.status).toBe('applied')
      expect(rows[0]?.userId).toBe(UB)
    } finally {
      await ctx.pool.end()
    }
  })
})

describe('process_pre_rollback', () => {
  let U: string
  const env = () => ({ user_id: U, currency: 'USD', game: GAME, game_id: GAME_ID, finished: true })
  beforeEach(async () => {
    U = `pre-${Date.now()}-${Math.floor(Math.random() * 1e6)}`
    await resetDbForTest({
      databaseUrl: TEST_DB_URL,
      accountsToSeed: [{ userId: U, currency: 'USD', balance: 1000n }],
    })
    app = await buildApp({ secret: TEST_SECRET, db: { databaseUrl: TEST_DB_URL }, logger: false })
  })
  afterEach(async () => {
    await app.close()
  })
  const apply = async (action: object) => {
    const r = sign({ ...env(), actions: [action] })
    return post(r.rawBody, r.authHeader)
  }
  const RB = (n: number) => `bbccddee-0000-4000-8000-${String(n).padStart(12, '0')}`
  const TG = (n: number) => `bbccddee-1111-4111-8111-${String(n).padStart(12, '0')}`

  test('D1_pre_rollback_persists_with_tx_id_no_balance_change', async () => {
    const res = await apply({ action: 'rollback', action_id: RB(1), original_action_id: TG(1) })
    expect(res.statusCode).toBe(200)
    expect(res.json().balance).toBe(1000)
    expect(res.json().transactions[0].tx_id).toMatch(new RegExp(`^${UUID_RE}$`))
  })

  test('D2_pre_rollback_then_matching_bet_noops_with_tx_id', async () => {
    expect(
      (await apply({ action: 'rollback', action_id: RB(2), original_action_id: TG(2) })).statusCode,
    ).toBe(200)
    const res = await apply({ action: 'bet', action_id: TG(2), amount: 100 })
    expect(res.statusCode).toBe(200)
    expect(res.json().balance).toBe(1000)
    expect(res.json().transactions[0].tx_id).toMatch(new RegExp(`^${UUID_RE}$`))
    const ctx = dbCtx()
    try {
      const rows = await ctx.db
        .select()
        .from(actions)
        .where(eq(actions.actionId, TG(2)))
      expect(rows[0]?.status).toBe('noop_matched_pre_rollback')
      expect(rows[0]?.txId).not.toBeNull()
    } finally {
      await ctx.pool.end()
    }
  })

  test('D3_pre_rollback_then_matching_win_noops_with_tx_id', async () => {
    expect(
      (await apply({ action: 'rollback', action_id: RB(3), original_action_id: TG(3) })).statusCode,
    ).toBe(200)
    const res = await apply({ action: 'win', action_id: TG(3), amount: 100 })
    expect(res.statusCode).toBe(200)
    expect(res.json().balance).toBe(1000)
  })

  test('D4_double_pre_rollback_same_target_second_rejects_202', async () => {
    expect(
      (await apply({ action: 'rollback', action_id: RB(4), original_action_id: TG(4) })).statusCode,
    ).toBe(200)
    const res = await apply({ action: 'rollback', action_id: RB(41), original_action_id: TG(4) })
    expect(res.statusCode).toBe(422)
    expect(res.json().code).toBe(202)
  })

  test('D5_pre_rollback_replay_returns_same_pre_pending_tx_id', async () => {
    const r = sign({
      ...env(),
      actions: [{ action: 'rollback', action_id: RB(5), original_action_id: TG(5) }],
    })
    const res1 = await post(r.rawBody, r.authHeader)
    expect(res1.statusCode).toBe(200)
    const tx = res1.json().transactions[0].tx_id
    const res2 = await post(r.rawBody, r.authHeader)
    expect(res2.statusCode).toBe(200)
    expect(res2.json().transactions[0].tx_id).toBe(tx)
    const ctx = dbCtx()
    try {
      const rows = await ctx.db
        .select()
        .from(actions)
        .where(eq(actions.actionId, RB(5)))
      expect(rows).toHaveLength(1)
      expect(rows[0]?.status).toBe('pre_rollback_pending')
    } finally {
      await ctx.pool.end()
    }
  })
})

describe('process_rollback_g1_in_batch', () => {
  let U: string
  const env = () => ({ user_id: U, currency: 'USD', game: GAME, game_id: GAME_ID, finished: true })
  beforeEach(async () => {
    U = `g1-${Date.now()}-${Math.floor(Math.random() * 1e6)}`
    await resetDbForTest({
      databaseUrl: TEST_DB_URL,
      accountsToSeed: [{ userId: U, currency: 'USD', balance: 1000n }],
    })
    app = await buildApp({ secret: TEST_SECRET, db: { databaseUrl: TEST_DB_URL }, logger: false })
  })
  afterEach(async () => {
    await app.close()
  })
  const send = async (acts: object[]) => {
    const r = sign({ ...env(), actions: acts })
    return post(r.rawBody, r.authHeader)
  }
  const A = (s: string) => `cc000000-0000-4000-8000-00000000${Buffer.from(s).toString('hex')}`

  test('E1_in_batch_bet_then_rollback_of_sibling_succeeds', async () => {
    const res = await send([
      { action: 'bet', action_id: A('a1'), amount: 100 },
      { action: 'rollback', action_id: A('a2'), original_action_id: A('a1') },
    ])
    expect(res.statusCode).toBe(200)
    expect(res.json().balance).toBe(1000)
    const ctx = dbCtx()
    try {
      const b = await ctx.db
        .select()
        .from(actions)
        .where(eq(actions.actionId, A('a1')))
      expect(b[0]?.status).toBe('rolled_back')
    } finally {
      await ctx.pool.end()
    }
  })

  test('E2_in_batch_win_then_rollback_of_sibling_succeeds', async () => {
    const res = await send([
      { action: 'win', action_id: A('b1'), amount: 200 },
      { action: 'rollback', action_id: A('b2'), original_action_id: A('b1') },
    ])
    expect(res.statusCode).toBe(200)
    expect(res.json().balance).toBe(1000)
  })

  test('E3_in_batch_rollback_before_target_then_bet_X_noops', async () => {
    const res = await send([
      { action: 'rollback', action_id: A('c2'), original_action_id: A('c1') },
      { action: 'bet', action_id: A('c1'), amount: 100 },
    ])
    expect(res.statusCode).toBe(200)
    expect(res.json().balance).toBe(1000)
    const ctx = dbCtx()
    try {
      const rb = await ctx.db
        .select()
        .from(actions)
        .where(eq(actions.actionId, A('c2')))
      const bt = await ctx.db
        .select()
        .from(actions)
        .where(eq(actions.actionId, A('c1')))
      expect(rb[0]?.status).toBe('pre_rollback_pending')
      expect(bt[0]?.status).toBe('noop_matched_pre_rollback')
    } finally {
      await ctx.pool.end()
    }
  })

  test('E4_in_batch_double_pre_rollback_same_target_second_rejects_202', async () => {
    const res = await send([
      { action: 'rollback', action_id: A('d1'), original_action_id: A('d0') },
      { action: 'rollback', action_id: A('d2'), original_action_id: A('d0') },
    ])
    expect(res.statusCode).toBe(200)
    const ctx = dbCtx()
    try {
      const r1 = await ctx.db
        .select()
        .from(actions)
        .where(eq(actions.actionId, A('d1')))
      const r2 = await ctx.db
        .select()
        .from(actions)
        .where(eq(actions.actionId, A('d2')))
      expect(r1[0]?.status).toBe('pre_rollback_pending')
      expect(r2[0]?.status).toBe('rejected')
      expect(r2[0]?.errorCode).toBe(202)
      expect(r2[0]?.txId).toBeNull()
    } finally {
      await ctx.pool.end()
    }
  })

  test('E5_in_batch_two_rollbacks_same_applied_target_second_rejects_202', async () => {
    const r1 = sign({ ...env(), actions: [{ action: 'bet', action_id: A('e0'), amount: 100 }] })
    expect((await post(r1.rawBody, r1.authHeader)).statusCode).toBe(200)
    const res = await send([
      { action: 'rollback', action_id: A('e1'), original_action_id: A('e0') },
      { action: 'rollback', action_id: A('e2'), original_action_id: A('e0') },
    ])
    expect(res.statusCode).toBe(200)
    const ctx = dbCtx()
    try {
      const x1 = await ctx.db
        .select()
        .from(actions)
        .where(eq(actions.actionId, A('e1')))
      const x2 = await ctx.db
        .select()
        .from(actions)
        .where(eq(actions.actionId, A('e2')))
      expect(x1[0]?.status).toBe('applied')
      expect(x2[0]?.errorCode).toBe(202)
      const acc = await ctx.db
        .select()
        .from(accounts)
        .where(and(eq(accounts.userId, U), eq(accounts.currency, 'USD')))
      expect(acc[0]?.balance).toBe(1000n)
    } finally {
      await ctx.pool.end()
    }
  })
})

describe('process_rollback_floor_funding', () => {
  let U: string
  const env = () => ({ user_id: U, currency: 'USD', game: GAME, game_id: GAME_ID, finished: true })
  const seed = async (b: bigint) => {
    U = `rf-${Date.now()}-${Math.floor(Math.random() * 1e6)}`
    await resetDbForTest({
      databaseUrl: TEST_DB_URL,
      accountsToSeed: [{ userId: U, currency: 'USD', balance: b }],
    })
    app = await buildApp({ secret: TEST_SECRET, db: { databaseUrl: TEST_DB_URL }, logger: false })
  }
  afterEach(async () => {
    await app.close()
  })
  const A = (s: string) => `dd000000-0000-4000-8000-00000000${Buffer.from(s).toString('hex')}`

  test('F1_rollback_of_win_within_balance_succeeds', async () => {
    await seed(50n)
    const wr = sign({ ...env(), actions: [{ action: 'win', action_id: A('w1'), amount: 100 }] })
    expect((await post(wr.rawBody, wr.authHeader)).statusCode).toBe(200)
    const rb = sign({
      ...env(),
      actions: [{ action: 'rollback', action_id: A('r1'), original_action_id: A('w1') }],
    })
    const res = await post(rb.rawBody, rb.authHeader)
    expect(res.statusCode).toBe(200)
    expect(res.json().balance).toBe(50)
  })

  test('F1b_rollback_of_win_insufficient_rejects_code_100', async () => {
    await seed(1000n)
    const wr = sign({ ...env(), actions: [{ action: 'win', action_id: A('w2'), amount: 5000 }] })
    expect((await post(wr.rawBody, wr.authHeader)).statusCode).toBe(200)
    const sp = sign({ ...env(), actions: [{ action: 'bet', action_id: A('s2'), amount: 5500 }] })
    expect((await post(sp.rawBody, sp.authHeader)).statusCode).toBe(200)
    const rb = sign({
      ...env(),
      actions: [{ action: 'rollback', action_id: A('r2'), original_action_id: A('w2') }],
    })
    const res = await post(rb.rawBody, rb.authHeader)
    expect(res.statusCode).toBe(400)
    expect(res.body).toBe(
      '{"code":100,"message":"Player has not enough funds to process an action"}',
    )
    const ctx = dbCtx()
    try {
      const w = await ctx.db
        .select()
        .from(actions)
        .where(eq(actions.actionId, A('w2')))
      expect(w[0]?.status).toBe('applied')
    } finally {
      await ctx.pool.end()
    }
  })

  test('F2_bet_then_rollback_of_win_trips_pass2_floor', async () => {
    await seed(1000n)
    const wr = sign({ ...env(), actions: [{ action: 'win', action_id: A('w3'), amount: 200 }] })
    expect((await post(wr.rawBody, wr.authHeader)).statusCode).toBe(200)
    const r = sign({
      ...env(),
      actions: [
        { action: 'bet', action_id: A('b3'), amount: 1200 },
        { action: 'rollback', action_id: A('r3'), original_action_id: A('w3') },
      ],
    })
    const res = await post(r.rawBody, r.authHeader)
    expect(res.statusCode).toBe(400)
    expect(res.json().code).toBe(100)
  })

  test('F3_pure_rollback_of_win_passes_pass1_trips_pass2', async () => {
    await seed(1000n)
    const wr = sign({ ...env(), actions: [{ action: 'win', action_id: A('w4'), amount: 9000 }] })
    expect((await post(wr.rawBody, wr.authHeader)).statusCode).toBe(200)
    const sp = sign({ ...env(), actions: [{ action: 'bet', action_id: A('s4'), amount: 9500 }] })
    expect((await post(sp.rawBody, sp.authHeader)).statusCode).toBe(200)
    const rb = sign({
      ...env(),
      actions: [{ action: 'rollback', action_id: A('r4'), original_action_id: A('w4') }],
    })
    const res = await post(rb.rawBody, rb.authHeader)
    expect(res.statusCode).toBe(400)
    expect(res.json().code).toBe(100)
  })

  test('F4_in_batch_rollback_credit_does_not_fund_sibling_bet', async () => {
    await seed(100n)
    const br = sign({ ...env(), actions: [{ action: 'bet', action_id: A('b5'), amount: 50 }] })
    expect((await post(br.rawBody, br.authHeader)).statusCode).toBe(200)
    const r = sign({
      ...env(),
      actions: [
        { action: 'rollback', action_id: A('r5'), original_action_id: A('b5') },
        { action: 'bet', action_id: A('b6'), amount: 120 },
      ],
    })
    const res = await post(r.rawBody, r.authHeader)
    expect(res.statusCode).toBe(400)
    expect(res.json().code).toBe(100)
    const ctx = dbCtx()
    try {
      const acc = await ctx.db
        .select()
        .from(accounts)
        .where(and(eq(accounts.userId, U), eq(accounts.currency, 'USD')))
      expect(acc[0]?.balance).toBe(50n)
      const b5 = await ctx.db
        .select()
        .from(actions)
        .where(eq(actions.actionId, A('b5')))
      expect(b5[0]?.status).toBe('applied')
    } finally {
      await ctx.pool.end()
    }
  })

  test('F5_pure_rollback_batch_credits_only', async () => {
    await seed(1000n)
    const b1 = sign({ ...env(), actions: [{ action: 'bet', action_id: A('p1'), amount: 100 }] })
    const b2 = sign({ ...env(), actions: [{ action: 'bet', action_id: A('p2'), amount: 200 }] })
    expect((await post(b1.rawBody, b1.authHeader)).statusCode).toBe(200)
    expect((await post(b2.rawBody, b2.authHeader)).statusCode).toBe(200)
    const rbk = sign({
      ...env(),
      actions: [
        { action: 'rollback', action_id: A('q1'), original_action_id: A('p1') },
        { action: 'rollback', action_id: A('q2'), original_action_id: A('p2') },
      ],
    })
    const res = await post(rbk.rawBody, rbk.authHeader)
    expect(res.statusCode).toBe(200)
    expect(res.json().balance).toBe(1000)
  })

  test('F6_mixed_bet_rollback_pass1_only_counts_new_bets', async () => {
    await seed(150n)
    const b1 = sign({ ...env(), actions: [{ action: 'bet', action_id: A('m0'), amount: 100 }] })
    expect((await post(b1.rawBody, b1.authHeader)).statusCode).toBe(200)
    const r = sign({
      ...env(),
      actions: [
        { action: 'rollback', action_id: A('m1'), original_action_id: A('m0') },
        { action: 'bet', action_id: A('m2'), amount: 100 },
      ],
    })
    const res = await post(r.rawBody, r.authHeader)
    expect(res.statusCode).toBe(400)
    expect(res.json().code).toBe(100)
  })

  test('F7_rollback_of_bet_credit_overflows_max_safe_returns_400_code_204', async () => {
    const MAX = BigInt(Number.MAX_SAFE_INTEGER)
    await seed(2n)
    const setup = sign({ ...env(), actions: [{ action: 'bet', action_id: A('o5'), amount: 2 }] })
    expect((await post(setup.rawBody, setup.authHeader)).statusCode).toBe(200)
    const topUp = sign({
      ...env(),
      actions: [{ action: 'win', action_id: A('o6'), amount: Number(MAX) }],
    })
    expect((await post(topUp.rawBody, topUp.authHeader)).statusCode).toBe(200)
    const rbk = sign({
      ...env(),
      actions: [{ action: 'rollback', action_id: A('o7'), original_action_id: A('o5') }],
    })
    const res = await post(rbk.rawBody, rbk.authHeader)
    expect(res.statusCode).toBe(400)
    expect(res.body).toBe(
      '{"code":204,"message":"Sum or resulting balance exceeds MAX_SAFE_INTEGER"}',
    )
    const ctx = dbCtx()
    try {
      const rows = await ctx.db
        .select()
        .from(actions)
        .where(eq(actions.actionId, A('o7')))
      expect(rows).toHaveLength(0)
      const acc = await ctx.db
        .select()
        .from(accounts)
        .where(and(eq(accounts.userId, U), eq(accounts.currency, 'USD')))
      expect(acc[0]?.balance).toBe(MAX)
    } finally {
      await ctx.pool.end()
    }
  })
})

describe('process_rollback_idempotency', () => {
  let U: string
  const env = () => ({ user_id: U, currency: 'USD', game: GAME, game_id: GAME_ID, finished: true })
  beforeEach(async () => {
    U = `ri-${Date.now()}-${Math.floor(Math.random() * 1e6)}`
    await resetDbForTest({
      databaseUrl: TEST_DB_URL,
      accountsToSeed: [{ userId: U, currency: 'USD', balance: 1000n }],
    })
    app = await buildApp({ secret: TEST_SECRET, db: { databaseUrl: TEST_DB_URL }, logger: false })
  })
  afterEach(async () => {
    await app.close()
  })
  const A = (s: string) => `ee000000-0000-4000-8000-00000000${Buffer.from(s).toString('hex')}`

  test('G1_rollback_replay_returns_original_tx_id_target_rolled_back_once', async () => {
    const br = sign({ ...env(), actions: [{ action: 'bet', action_id: A('b1'), amount: 100 }] })
    expect((await post(br.rawBody, br.authHeader)).statusCode).toBe(200)
    const rb = sign({
      ...env(),
      actions: [{ action: 'rollback', action_id: A('r1'), original_action_id: A('b1') }],
    })
    const res1 = await post(rb.rawBody, rb.authHeader)
    expect(res1.statusCode).toBe(200)
    expect(res1.json().balance).toBe(1000)
    const tx = res1.json().transactions[0].tx_id
    const res2 = await post(rb.rawBody, rb.authHeader)
    expect(res2.statusCode).toBe(200)
    expect(res2.json().transactions[0].tx_id).toBe(tx)
    expect(res2.json().balance).toBe(1000)
    const ctx = dbCtx()
    try {
      const rows = await ctx.db
        .select()
        .from(actions)
        .where(eq(actions.actionId, A('r1')))
      expect(rows).toHaveLength(1)
      const b = await ctx.db
        .select()
        .from(actions)
        .where(eq(actions.actionId, A('b1')))
      expect(b[0]?.status).toBe('rolled_back')
    } finally {
      await ctx.pool.end()
    }
  })

  test('G2_rollback_replay_different_original_action_id_422_code_200', async () => {
    const br = sign({ ...env(), actions: [{ action: 'bet', action_id: A('b2'), amount: 100 }] })
    expect((await post(br.rawBody, br.authHeader)).statusCode).toBe(200)
    const r1 = sign({
      ...env(),
      actions: [{ action: 'rollback', action_id: A('r2'), original_action_id: A('b2') }],
    })
    expect((await post(r1.rawBody, r1.authHeader)).statusCode).toBe(200)
    const r2 = sign({
      ...env(),
      actions: [{ action: 'rollback', action_id: A('r2'), original_action_id: A('zz') }],
    })
    const res = await post(r2.rawBody, r2.authHeader)
    expect(res.statusCode).toBe(422)
    expect(res.body).toBe('{"code":200,"message":"Idempotency conflict on action_id"}')
  })

  test('G3_cross_type_stored_bet_replay_rollback_422_code_200', async () => {
    const br = sign({ ...env(), actions: [{ action: 'bet', action_id: A('x3'), amount: 100 }] })
    expect((await post(br.rawBody, br.authHeader)).statusCode).toBe(200)
    const rr = sign({
      ...env(),
      actions: [{ action: 'rollback', action_id: A('x3'), original_action_id: A('zz') }],
    })
    const res = await post(rr.rawBody, rr.authHeader)
    expect(res.statusCode).toBe(422)
    expect(res.json().code).toBe(200)
  })

  test('G4_cross_type_stored_rollback_replay_bet_422_code_200', async () => {
    const rr = sign({
      ...env(),
      actions: [{ action: 'rollback', action_id: A('x4'), original_action_id: A('zz') }],
    })
    expect((await post(rr.rawBody, rr.authHeader)).statusCode).toBe(200)
    const br = sign({ ...env(), actions: [{ action: 'bet', action_id: A('x4'), amount: 100 }] })
    const res = await post(br.rawBody, br.authHeader)
    expect(res.statusCode).toBe(422)
    expect(res.json().code).toBe(200)
  })

  test('G5_rollback_replay_after_pre_pending_echoes_not_re_evaluates', async () => {
    const rr = sign({
      ...env(),
      actions: [{ action: 'rollback', action_id: A('x5'), original_action_id: A('t5') }],
    })
    const r1 = await post(rr.rawBody, rr.authHeader)
    const tx = r1.json().transactions[0].tx_id
    const br = sign({ ...env(), actions: [{ action: 'bet', action_id: A('t5'), amount: 10 }] })
    expect((await post(br.rawBody, br.authHeader)).statusCode).toBe(200)
    const r2 = await post(rr.rawBody, rr.authHeader)
    expect(r2.statusCode).toBe(200)
    expect(r2.json().transactions[0].tx_id).toBe(tx)
    const ctx = dbCtx()
    try {
      const rows = await ctx.db
        .select()
        .from(actions)
        .where(eq(actions.actionId, A('x5')))
      expect(rows[0]?.status).toBe('pre_rollback_pending')
    } finally {
      await ctx.pool.end()
    }
  })
})

describe('process_rollback_concurrency', () => {
  afterEach(async () => {
    await app.close()
  })

  test('H1_parallel_rollbacks_same_account_serialize', async () => {
    const U = `rch1-${Date.now()}`
    await resetDbForTest({
      databaseUrl: TEST_DB_URL,
      accountsToSeed: [{ userId: U, currency: 'USD', balance: 1000n }],
    })
    app = await buildApp({ secret: TEST_SECRET, db: { databaseUrl: TEST_DB_URL }, logger: false })
    const e = { user_id: U, currency: 'USD', game: GAME, game_id: GAME_ID, finished: true }
    for (let i = 0; i < 10; i++) {
      const r = sign({
        ...e,
        actions: [
          {
            action: 'bet',
            amount: 10,
            action_id: `70000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
          },
        ],
      })
      expect((await post(r.rawBody, r.authHeader)).statusCode).toBe(200)
    }
    const reqs = Array.from({ length: 10 }, (_, i) =>
      sign({
        ...e,
        actions: [
          {
            action: 'rollback',
            action_id: `71000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
            original_action_id: `70000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
          },
        ],
      }),
    )
    const responses = await Promise.all(reqs.map((r) => post(r.rawBody, r.authHeader)))
    expect(responses.every((r) => r.statusCode === 200)).toBe(true)
    const ctx = dbCtx()
    try {
      const acc = await ctx.db
        .select()
        .from(accounts)
        .where(and(eq(accounts.userId, U), eq(accounts.currency, 'USD')))
      expect(acc[0]?.balance).toBe(1000n)
    } finally {
      await ctx.pool.end()
    }
  }, 20000)

  test('H2_cross_account_same_rollback_action_id_one_wins_one_422', async () => {
    const X = `rch2a-${Date.now()}`
    const Y = `rch2b-${Date.now()}`
    await resetDbForTest({
      databaseUrl: TEST_DB_URL,
      accountsToSeed: [
        { userId: X, currency: 'USD', balance: 1000n },
        { userId: Y, currency: 'USD', balance: 1000n },
      ],
    })
    app = await buildApp({ secret: TEST_SECRET, db: { databaseUrl: TEST_DB_URL }, logger: false })
    const SH = '72000000-0000-4000-8000-00000000000b'
    const mk = (u: string) =>
      sign({
        user_id: u,
        currency: 'USD',
        game: GAME,
        game_id: GAME_ID,
        finished: true,
        actions: [
          {
            action: 'rollback',
            action_id: SH,
            original_action_id: '72000000-0000-4000-8000-00000000000c',
          },
        ],
      })
    const rX = mk(X)
    const rY = mk(Y)
    const [resX, resY] = await Promise.all([
      post(rX.rawBody, rX.authHeader),
      post(rY.rawBody, rY.authHeader),
    ])
    expect([resX.statusCode, resY.statusCode].sort()).toEqual([200, 422])
    const ctx = dbCtx()
    try {
      const rows = await ctx.db.select().from(actions).where(eq(actions.actionId, SH))
      expect(rows).toHaveLength(1)
    } finally {
      await ctx.pool.end()
    }
  })

  test('H3_parallel_rollback_and_bet_same_action_id_one_wins', async () => {
    const U = `rch3-${Date.now()}`
    await resetDbForTest({
      databaseUrl: TEST_DB_URL,
      accountsToSeed: [{ userId: U, currency: 'USD', balance: 1000n }],
    })
    app = await buildApp({ secret: TEST_SECRET, db: { databaseUrl: TEST_DB_URL }, logger: false })
    const e = { user_id: U, currency: 'USD', game: GAME, game_id: GAME_ID, finished: true }
    const SH = '73000000-0000-4000-8000-00000000000a'
    const betR = sign({ ...e, actions: [{ action: 'bet', action_id: SH, amount: 50 }] })
    const rbR = sign({
      ...e,
      actions: [
        {
          action: 'rollback',
          action_id: '73000000-1111-4111-8111-00000000000a',
          original_action_id: SH,
        },
      ],
    })
    const [r1, r2] = await Promise.all([
      post(betR.rawBody, betR.authHeader),
      post(rbR.rawBody, rbR.authHeader),
    ])
    expect(r1.statusCode).toBe(200)
    expect(r2.statusCode).toBe(200)
    const ctx = dbCtx()
    try {
      const bt = await ctx.db.select().from(actions).where(eq(actions.actionId, SH))
      expect(bt).toHaveLength(1)
      // FOR UPDATE serialises into two consistent outcomes: bet-then-rollback
      // (the rollback finds the committed bet and reverses it → 'rolled_back')
      // OR rollback-then-bet (pre-rollback claims SH → bet 'noop_matched_pre_
      // rollback'). 'applied' is never a stable end-state — a racing rollback
      // always reverses a just-applied bet. Balance nets to 1000 either way.
      expect(['rolled_back', 'noop_matched_pre_rollback']).toContain(bt[0]?.status)
      const acc = await ctx.db
        .select()
        .from(accounts)
        .where(and(eq(accounts.userId, U), eq(accounts.currency, 'USD')))
      expect(acc[0]?.balance).toBe(1000n)
    } finally {
      await ctx.pool.end()
    }
  })
})

describe('process_rollback_validation', () => {
  const U = `rv-${Date.now()}`
  const env = { user_id: U, currency: 'USD', game: GAME, game_id: GAME_ID, finished: true }
  const RID = 'aaaaaaaa-2222-4222-8222-aaaaaaaaaaaa'
  const OID = 'bbbbbbbb-3333-4333-8333-bbbbbbbbbbbb'
  beforeEach(async () => {
    await resetDbForTest({
      databaseUrl: TEST_DB_URL,
      accountsToSeed: [{ userId: U, currency: 'USD', balance: 1000n }],
    })
    app = await buildApp({ secret: TEST_SECRET, db: { databaseUrl: TEST_DB_URL }, logger: false })
  })
  afterEach(async () => {
    await app.close()
  })
  const expect400 = async (body: object) => {
    const { rawBody, authHeader } = sign(body)
    expect((await post(rawBody, authHeader)).statusCode).toBe(400)
  }

  test('I1_rollback_missing_action_id_returns_400', () =>
    expect400({ ...env, actions: [{ action: 'rollback', original_action_id: OID }] }))
  test('I2_rollback_missing_original_action_id_returns_400', () =>
    expect400({ ...env, actions: [{ action: 'rollback', action_id: RID }] }))
  test('I3_rollback_with_per_action_amount_returns_400', () =>
    expect400({
      ...env,
      actions: [{ action: 'rollback', action_id: RID, original_action_id: OID, amount: 1 }],
    }))
  test('I4_rollback_with_per_action_game_id_returns_400', () =>
    expect400({
      ...env,
      actions: [{ action: 'rollback', action_id: RID, original_action_id: OID, game_id: GAME_ID }],
    }))
  test('I5_rollback_with_per_action_finished_returns_400', () =>
    expect400({
      ...env,
      actions: [{ action: 'rollback', action_id: RID, original_action_id: OID, finished: true }],
    }))
  test('I6_rollback_action_id_not_uuid_returns_400', () =>
    expect400({
      ...env,
      actions: [{ action: 'rollback', action_id: 'nope', original_action_id: OID }],
    }))
  test('I7_rollback_original_action_id_not_uuid_returns_400', () =>
    expect400({
      ...env,
      actions: [{ action: 'rollback', action_id: RID, original_action_id: 'nope' }],
    }))
  test('I8_rollback_extra_field_returns_400', () =>
    expect400({
      ...env,
      actions: [{ action: 'rollback', action_id: RID, original_action_id: OID, x: 1 }],
    }))
})

describe('process_rollback_envelope_c4', () => {
  let U: string
  const env = () => ({ user_id: U, currency: 'USD', game: GAME, game_id: GAME_ID, finished: true })
  beforeEach(async () => {
    U = `rc4-${Date.now()}-${Math.floor(Math.random() * 1e6)}`
    await resetDbForTest({
      databaseUrl: TEST_DB_URL,
      accountsToSeed: [{ userId: U, currency: 'USD', balance: 1000n }],
    })
    app = await buildApp({ secret: TEST_SECRET, db: { databaseUrl: TEST_DB_URL }, logger: false })
  })
  afterEach(async () => {
    await app.close()
  })
  const A = (s: string) => `ff000000-0000-4000-8000-00000000${Buffer.from(s).toString('hex')}`

  test('J1_all_new_rollback_rejected_201_returns_422_first_code', async () => {
    const b = sign({ ...env(), actions: [{ action: 'bet', action_id: A('b1'), amount: 10 }] })
    expect((await post(b.rawBody, b.authHeader)).statusCode).toBe(200)
    const rb = sign({
      ...env(),
      actions: [{ action: 'rollback', action_id: A('r1'), original_action_id: A('b1') }],
    })
    expect((await post(rb.rawBody, rb.authHeader)).statusCode).toBe(200)
    const rr = sign({
      ...env(),
      actions: [
        { action: 'rollback', action_id: A('z1'), original_action_id: A('r1') },
        { action: 'rollback', action_id: A('z2'), original_action_id: A('r1') },
      ],
    })
    const res = await post(rr.rawBody, rr.authHeader)
    expect(res.statusCode).toBe(422)
    expect(res.body).toBe('{"code":201,"message":"Cannot roll back a rollback action"}')
  })

  test('J2_all_new_rollback_rejected_202_returns_422_first_code', async () => {
    const bad = sign({ ...env(), actions: [{ action: 'bet', action_id: A('rj'), amount: 99999 }] })
    expect((await post(bad.rawBody, bad.authHeader)).statusCode).toBe(400)
    const rr2 = sign({
      ...env(),
      actions: [
        { action: 'rollback', action_id: A('y4'), original_action_id: A('rj') },
        { action: 'rollback', action_id: A('y5'), original_action_id: A('rj') },
      ],
    })
    const res = await post(rr2.rawBody, rr2.authHeader)
    expect(res.statusCode).toBe(422)
    expect(res.body).toBe(
      '{"code":202,"message":"Original action is not in a rollback-able state"}',
    )
  })

  test('J3_partial_success_rejected_row_has_tx_id_null', async () => {
    const b = sign({ ...env(), actions: [{ action: 'bet', action_id: A('p1'), amount: 100 }] })
    expect((await post(b.rawBody, b.authHeader)).statusCode).toBe(200)
    const rb1 = sign({
      ...env(),
      actions: [{ action: 'rollback', action_id: A('q1'), original_action_id: A('p1') }],
    })
    expect((await post(rb1.rawBody, rb1.authHeader)).statusCode).toBe(200)
    const mix = sign({
      ...env(),
      actions: [
        { action: 'bet', action_id: A('p2'), amount: 50 },
        { action: 'rollback', action_id: A('z9'), original_action_id: A('q1') },
      ],
    })
    const res = await post(mix.rawBody, mix.authHeader)
    expect(res.statusCode).toBe(200)
    const txs = res.json().transactions
    const applied = txs.find((t: { action_id: string }) => t.action_id === A('p2'))
    const rejected = txs.find((t: { action_id: string }) => t.action_id === A('z9'))
    expect(applied.tx_id).toMatch(new RegExp(`^${UUID_RE}$`))
    expect(rejected.tx_id).toBeNull()
  })
})

describe('process_rollback_misc', () => {
  afterEach(async () => {
    await app.close()
  })

  test('K1_rollback_to_unknown_user_returns_404_code_103', async () => {
    await resetDbForTest({ databaseUrl: TEST_DB_URL, accountsToSeed: [] })
    app = await buildApp({ secret: TEST_SECRET, db: { databaseUrl: TEST_DB_URL }, logger: false })
    const r = sign({
      user_id: `nobody-${Date.now()}`,
      currency: 'USD',
      game: GAME,
      game_id: GAME_ID,
      finished: true,
      actions: [
        {
          action: 'rollback',
          action_id: '88000000-0000-4000-8000-00000000000a',
          original_action_id: '88000000-1111-4111-8111-00000000000a',
        },
      ],
    })
    const res = await post(r.rawBody, r.authHeader)
    expect(res.statusCode).toBe(404)
    expect(res.json()).toEqual({ code: 103, message: 'Account not found' })
  })

  test('K2_rollback_with_finished_true_is_not_gated', async () => {
    const U = `rk2-${Date.now()}`
    await resetDbForTest({
      databaseUrl: TEST_DB_URL,
      accountsToSeed: [{ userId: U, currency: 'USD', balance: 1000n }],
    })
    app = await buildApp({ secret: TEST_SECRET, db: { databaseUrl: TEST_DB_URL }, logger: false })
    const e = { user_id: U, currency: 'USD', game: GAME, game_id: GAME_ID }
    const b = sign({
      ...e,
      finished: true,
      actions: [{ action: 'bet', action_id: '89000000-0000-4000-8000-00000000000a', amount: 100 }],
    })
    expect((await post(b.rawBody, b.authHeader)).statusCode).toBe(200)
    const rb = sign({
      ...e,
      finished: true,
      actions: [
        {
          action: 'rollback',
          action_id: '89000000-1111-4111-8111-00000000000a',
          original_action_id: '89000000-0000-4000-8000-00000000000a',
        },
      ],
    })
    const res = await post(rb.rawBody, rb.authHeader)
    expect(res.statusCode).toBe(200)
    expect(res.json().balance).toBe(1000)
  })
})

describe('process_mixed_three_type', () => {
  let U: string
  beforeEach(async () => {
    U = `m3-${Date.now()}-${Math.floor(Math.random() * 1e6)}`
    await resetDbForTest({
      databaseUrl: TEST_DB_URL,
      accountsToSeed: [{ userId: U, currency: 'USD', balance: 1000n }],
    })
    app = await buildApp({ secret: TEST_SECRET, db: { databaseUrl: TEST_DB_URL }, logger: false })
  })
  afterEach(async () => {
    await app.close()
  })
  const A = (s: string) => `ab000000-0000-4000-8000-00000000${Buffer.from(s).toString('hex')}`

  test('L1_mixed_bet_win_rollback_one_batch_applies_in_order', async () => {
    const e = { user_id: U, currency: 'USD', game: GAME, game_id: GAME_ID, finished: true }
    const seed = sign({ ...e, actions: [{ action: 'bet', action_id: A('s1'), amount: 100 }] })
    expect((await post(seed.rawBody, seed.authHeader)).statusCode).toBe(200)
    const r = sign({
      ...e,
      actions: [
        { action: 'bet', action_id: A('b1'), amount: 200 },
        { action: 'win', action_id: A('w1'), amount: 50 },
        { action: 'rollback', action_id: A('r1'), original_action_id: A('s1') },
      ],
    })
    const res = await post(r.rawBody, r.authHeader)
    expect(res.statusCode).toBe(200)
    expect(res.json().balance).toBe(850)
    const ctx = dbCtx()
    try {
      const s1 = await ctx.db
        .select()
        .from(actions)
        .where(eq(actions.actionId, A('s1')))
      expect(s1[0]?.status).toBe('rolled_back')
    } finally {
      await ctx.pool.end()
    }
  })
})
