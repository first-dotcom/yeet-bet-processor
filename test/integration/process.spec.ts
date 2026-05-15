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
