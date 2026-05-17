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

  test('bet_to_unknown_user_returns_422_code_103_no_rows', async () => {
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
    expect(res.statusCode).toBe(422)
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

  test('win_for_unknown_user_returns_422_code_103', async () => {
    const r = sign({
      user_id: `nobody-${Date.now()}`,
      currency: 'USD',
      game: GAME,
      game_id: GAME_ID,
      finished: true,
      actions: [{ action: 'win', amount: 10, action_id: 'c1000000-0000-4000-8000-000000000001' }],
    })
    const res = await post(r.rawBody, r.authHeader)
    expect(res.statusCode).toBe(422)
    expect(res.json()).toEqual({ code: 103, message: 'Account not found' })
  })

  test('mixed_bet_win_for_unknown_user_returns_422_code_103', async () => {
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
    expect(res.statusCode).toBe(422)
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

  test('K1_rollback_to_unknown_user_returns_422_code_103', async () => {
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
    expect(res.statusCode).toBe(422)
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

// ───────────────── D8 cached rejection vs CHANGED state ───────────────────
//
// audit-3 FIX 1 (HIGH): the Stripe-pattern invariant (D8) is "a replay returns
// the ORIGINAL rejection, never a fresh re-evaluation." Existing replay tests
// (replay_of_rejected, E5) replay against an UNCHANGED balance, so the cached
// path and a re-evaluation are indistinguishable. Here the underlying issue is
// fixed between attempts (a sibling win tops the account up) — a re-evaluation
// would now SUCCEED; the cache must still return 100.

describe('process_d8_cached_rejection_changed_state', () => {
  let U: string
  const env = () => ({ user_id: U, currency: 'USD', game: GAME, game_id: GAME_ID, finished: true })
  beforeEach(async () => {
    U = `d8-${Date.now()}-${Math.floor(Math.random() * 1e6)}`
    await resetDbForTest({
      databaseUrl: TEST_DB_URL,
      accountsToSeed: [{ userId: U, currency: 'USD', balance: 100n }],
    })
    app = await buildApp({ secret: TEST_SECRET, db: { databaseUrl: TEST_DB_URL }, logger: false })
  })
  afterEach(async () => {
    await app.close()
  })

  test('d8_cached_rejection_after_balance_topped_up_still_returns_100', async () => {
    const A = 'd8000000-0000-4000-8000-00000000000a'
    const W = 'd8000000-1111-4111-8111-00000000000b'

    // Step 1: bet 200 > balance 100 → rejected, cached.
    const betReq = sign({ ...env(), actions: [{ action: 'bet', amount: 200, action_id: A }] })
    const res1 = await post(betReq.rawBody, betReq.authHeader)
    expect(res1.statusCode).toBe(400)
    expect(res1.body).toBe(
      '{"code":100,"message":"Player has not enough funds to process an action"}',
    )

    // Step 2: win 500 (DIFFERENT action_id) → applied, balance 100 + 500 = 600.
    const winReq = sign({ ...env(), actions: [{ action: 'win', amount: 500, action_id: W }] })
    const res2 = await post(winReq.rawBody, winReq.authHeader)
    expect(res2.statusCode).toBe(200)
    expect(res2.json().balance).toBe(600)

    // Step 3: replay the ORIGINAL bet (same action_id, same payload, same HMAC).
    // A re-evaluation against the now-600 balance would APPLY (200 ≤ 600) and
    // return 200. D8 requires the cached rejection: still 400/100, exact bytes.
    const res3 = await post(betReq.rawBody, betReq.authHeader)
    expect(res3.statusCode).toBe(400)
    expect(res3.body).toBe(
      '{"code":100,"message":"Player has not enough funds to process an action"}',
    )

    const ctx = dbCtx()
    try {
      // Balance untouched by the replay (600, NOT 400).
      const acc = await ctx.db
        .select()
        .from(accounts)
        .where(and(eq(accounts.userId, U), eq(accounts.currency, 'USD')))
      expect(acc[0]?.balance).toBe(600n)
      // Exactly one row for A; the cached rejection, never re-applied.
      const rows = await ctx.db.select().from(actions).where(eq(actions.actionId, A))
      expect(rows).toHaveLength(1)
      expect(rows[0]?.status).toBe('rejected')
      expect(rows[0]?.errorCode).toBe(100)
      expect(rows[0]?.txId).toBeNull()
    } finally {
      await ctx.pool.end()
    }
  })
})

// ───────────────── code 204 — win-sum overflow branch ────────────────────
//
// audit-3 FIX 3 (MEDIUM): the route guard is `totalBet > MAX_SAFE ||
// totalWin > MAX_SAFE`. process_validation_matrix only exercises the bet
// branch. This covers the win OR-branch (each amount ≤ MAX_SAFE so Ajv passes;
// only the per-type SUM trips the guard → 204, no rows persisted).

describe('process_win_sum_overflow', () => {
  const U = `winovf-${Date.now()}`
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

  test('batch_win_sum_overflows_max_safe_integer_rejected_code_204', async () => {
    const half = Math.floor(Number.MAX_SAFE_INTEGER / 2) + 1 // ≤ MAX_SAFE each
    const a = 'fa111111-1111-4111-8111-111111111111'
    const b = 'fb222222-2222-4222-8222-222222222222'
    const { rawBody, authHeader } = sign({
      ...env,
      actions: [
        { action: 'win', amount: half, action_id: a },
        { action: 'win', amount: half, action_id: b },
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
      expect(rows).toHaveLength(0) // route-level guard: no audit trail
    } finally {
      await ctx.pool.end()
    }
  })
})

// ───────── in-batch rollback-of-a-sibling-rollback (audit-3 FIX 5) ────────
//
// FIX 5 (MEDIUM): a batch [rollback r1→b1(applied), rollback r2→r1]. r2's
// target is r1, a NEW rollback being inserted in THIS batch. D29 ("no undo the
// undo") requires r2 → 201. The resolution walk must register an applied
// rollback's OWN action_id as an in-batch target so a sibling rollback-of-the-
// rollback resolves it as actionType='rollback' → classifier 201. r1 still
// succeeds, so the batch is a partial_success (200): r1 applied (tx_id set),
// r2 rejected/201 (tx_id null — the OPEN-3 implicit signal, as in J3).

describe('process_in_batch_rollback_of_rollback', () => {
  let U: string
  const env = () => ({ user_id: U, currency: 'USD', game: GAME, game_id: GAME_ID, finished: true })
  beforeEach(async () => {
    U = `ibror-${Date.now()}-${Math.floor(Math.random() * 1e6)}`
    await resetDbForTest({
      databaseUrl: TEST_DB_URL,
      accountsToSeed: [{ userId: U, currency: 'USD', balance: 1000n }],
    })
    app = await buildApp({ secret: TEST_SECRET, db: { databaseUrl: TEST_DB_URL }, logger: false })
  })
  afterEach(async () => {
    await app.close()
  })

  test('in_batch_rollback_of_sibling_rollback_returns_201', async () => {
    const B1 = 'cafe0000-0000-4000-8000-00000000000b'
    const R1 = 'cafe1111-1111-4111-8111-000000000001'
    const R2 = 'cafe2222-2222-4222-8222-000000000002'

    // Step 1: bet 100 → applied, balance 900.
    const bet = sign({ ...env(), actions: [{ action: 'bet', action_id: B1, amount: 100 }] })
    expect((await post(bet.rawBody, bet.authHeader)).statusCode).toBe(200)

    // Step 2: [rollback R1→B1 (applies, balance→1000), rollback R2→R1 (201)].
    const batch = sign({
      ...env(),
      actions: [
        { action: 'rollback', action_id: R1, original_action_id: B1 },
        { action: 'rollback', action_id: R2, original_action_id: R1 },
      ],
    })
    const res = await post(batch.rawBody, batch.authHeader)

    // Partial success: r1 applied, r2 rejected/201. Balance reflects only r1.
    expect(res.statusCode).toBe(200)
    expect(res.json().balance).toBe(1000)
    const txs = res.json().transactions as { action_id: string; tx_id: string | null }[]
    const r1tx = txs.find((t) => t.action_id === R1)
    const r2tx = txs.find((t) => t.action_id === R2)
    expect(r1tx?.tx_id).toMatch(new RegExp(`^${UUID_RE}$`))
    expect(r2tx?.tx_id).toBeNull()

    const ctx = dbCtx()
    try {
      const b1 = await ctx.db.select().from(actions).where(eq(actions.actionId, B1))
      const r1 = await ctx.db.select().from(actions).where(eq(actions.actionId, R1))
      const r2 = await ctx.db.select().from(actions).where(eq(actions.actionId, R2))
      expect(b1[0]?.status).toBe('rolled_back')
      expect(r1[0]?.status).toBe('applied')
      expect(r2[0]?.status).toBe('rejected')
      expect(r2[0]?.errorCode).toBe(201)
      expect(r2[0]?.txId).toBeNull()
    } finally {
      await ctx.pool.end()
    }
  })
})

// ───────────────── D1 cross-round exploit — DOCUMENTED KNOWN GAP ──────────
//
// audit-3 FIX 7 — closes the CLAUDE.md requirement
//   "[ ] Cross-round exploit documented as known gap with failing test".
//
// THE GAP (decisions.md D1, Story 1 — spec-literal): rollback is per-action
// only. A provider can bet → rollback that bet → then WIN on the SAME game_id
// in separate requests; the user is credited for a round they never paid for.
// Our implementation accepts this by design (D1): the spec defines per-action
// rollback (§2.1) and is silent on cross-round reconciliation; adding a "win
// requires a surviving applied bet for this game_id" rule would break
// legitimate free-spin / bonus-credit / promotional flows (D1 alternatives
// rejected). In production a wallet-level reconciliation layer — OUTSIDE the
// aggregator's responsibility — would reject the unpaid win.
//
// This test encodes the SECURE behavior a reconciliation layer would enforce
// (the cross-round win is rejected). It is wrapped in `test.fails` because our
// spec-literal implementation does NOT enforce it: the assertion fails on
// purpose, and `test.fails` records that expected failure WITHOUT breaking the
// suite — a failing test that documents the known gap, exactly as the spec
// requirement asks. See README "Assumptions and limitations".

describe('process_d1_cross_round_known_gap', () => {
  let U: string
  const G1 = '1761034000999999999' // a single game_id reused across requests
  const env = () => ({ user_id: U, currency: 'USD', game: GAME, game_id: G1, finished: true })
  beforeEach(async () => {
    U = `d1cr-${Date.now()}-${Math.floor(Math.random() * 1e6)}`
    await resetDbForTest({
      databaseUrl: TEST_DB_URL,
      accountsToSeed: [{ userId: U, currency: 'USD', balance: 1000n }],
    })
    app = await buildApp({ secret: TEST_SECRET, db: { databaseUrl: TEST_DB_URL }, logger: false })
  })
  afterEach(async () => {
    await app.close()
  })

  // EXPECTED TO FAIL — documents the D1 cross-round exploit as a known gap.
  test.fails('d1_cross_round_exploit_documented_as_known_gap', async () => {
    const BET = 'd1c00000-0000-4000-8000-000000000001'
    const RBK = 'd1c01111-1111-4111-8111-000000000002'
    const WIN = 'd1c02222-2222-4222-8222-000000000003'

    // 1) bet 100 on game G1 → applied, balance 900.
    const b = sign({ ...env(), actions: [{ action: 'bet', action_id: BET, amount: 100 }] })
    expect((await post(b.rawBody, b.authHeader)).json().balance).toBe(900)

    // 2) rollback that bet (separate request) → applied, balance back to 1000.
    const rb = sign({
      ...env(),
      actions: [{ action: 'rollback', action_id: RBK, original_action_id: BET }],
    })
    expect((await post(rb.rawBody, rb.authHeader)).json().balance).toBe(1000)

    // 3) win 500 on the SAME game G1 (separate request). The round was never
    //    paid for (its only bet was rolled back). A reconciliation layer would
    //    REJECT this. Our spec-literal aggregator APPLIES it (balance 1500) —
    //    so the secure assertion below fails, and `test.fails` flips that
    //    expected failure to a documented pass.
    const w = sign({ ...env(), actions: [{ action: 'win', action_id: WIN, amount: 500 }] })
    const winRes = await post(w.rawBody, w.authHeader)

    // SECURE behavior (NOT implemented per D1): the unpaid cross-round win is
    // rejected. This assertion fails today — that failure IS the documentation.
    expect(winRes.statusCode).toBe(400)
  })
})

// ───────────── partial-success batch REPLAY (audit-3 FIX 8) ───────────────
//
// FIX 8 (MEDIUM): a partial-success batch (one applied + one rejected/201)
// replayed VERBATIM must echo each row's original tx_id (applied) or null
// (rejected), with NO balance change. Replay coverage previously existed only
// for all-applied (all_replays_all_applied) and all-rejected (E5).

describe('process_partial_success_replay', () => {
  let U: string
  const env = () => ({ user_id: U, currency: 'USD', game: GAME, game_id: GAME_ID, finished: true })
  const A = (s: string) => `ba000000-0000-4000-8000-00000000${Buffer.from(s).toString('hex')}`
  beforeEach(async () => {
    U = `psr-${Date.now()}-${Math.floor(Math.random() * 1e6)}`
    await resetDbForTest({
      databaseUrl: TEST_DB_URL,
      accountsToSeed: [{ userId: U, currency: 'USD', balance: 1000n }],
    })
    app = await buildApp({ secret: TEST_SECRET, db: { databaseUrl: TEST_DB_URL }, logger: false })
  })
  afterEach(async () => {
    await app.close()
  })

  test('partial_success_batch_replay_echoes_per_row_no_balance_change', async () => {
    // Setup (J3-shaped): bet p1 applied, rollback q1→p1 applied.
    const b = sign({ ...env(), actions: [{ action: 'bet', action_id: A('p1'), amount: 100 }] })
    expect((await post(b.rawBody, b.authHeader)).statusCode).toBe(200)
    const rb1 = sign({
      ...env(),
      actions: [{ action: 'rollback', action_id: A('q1'), original_action_id: A('p1') }],
    })
    expect((await post(rb1.rawBody, rb1.authHeader)).statusCode).toBe(200)

    // Partial-success batch: bet p2 applies (tx_id set); rollback z9 targets
    // q1 (an applied rollback) → rejected/201 (tx_id null). Balance 1000 - 50.
    const mix = sign({
      ...env(),
      actions: [
        { action: 'bet', action_id: A('p2'), amount: 50 },
        { action: 'rollback', action_id: A('z9'), original_action_id: A('q1') },
      ],
    })
    const res1 = await post(mix.rawBody, mix.authHeader)
    expect(res1.statusCode).toBe(200)
    const t1 = res1.json().transactions as { action_id: string; tx_id: string | null }[]
    const p2tx = t1.find((t) => t.action_id === A('p2'))?.tx_id
    const z9tx = t1.find((t) => t.action_id === A('z9'))?.tx_id
    expect(p2tx).toMatch(new RegExp(`^${UUID_RE}$`))
    expect(z9tx).toBeNull()
    expect(res1.json().balance).toBe(950)

    // REPLAY the exact same batch — verbatim payload + HMAC.
    const res2 = await post(mix.rawBody, mix.authHeader)
    expect(res2.statusCode).toBe(200)
    const t2 = res2.json().transactions as { action_id: string; tx_id: string | null }[]
    // Each row echoes its original outcome; balance unmoved.
    expect(t2.find((t) => t.action_id === A('p2'))?.tx_id).toBe(p2tx)
    expect(t2.find((t) => t.action_id === A('z9'))?.tx_id).toBeNull()
    expect(res2.json().balance).toBe(950)
    // Request order preserved.
    expect(t2.map((t) => t.action_id)).toEqual([A('p2'), A('z9')])

    const ctx = dbCtx()
    try {
      const p2 = await ctx.db
        .select()
        .from(actions)
        .where(eq(actions.actionId, A('p2')))
      const z9 = await ctx.db
        .select()
        .from(actions)
        .where(eq(actions.actionId, A('z9')))
      expect(p2).toHaveLength(1) // no duplicate row on replay
      expect(z9).toHaveLength(1)
      expect(p2[0]?.status).toBe('applied')
      expect(z9[0]?.status).toBe('rejected')
      expect(z9[0]?.errorCode).toBe(201)
      const acc = await ctx.db
        .select()
        .from(accounts)
        .where(and(eq(accounts.userId, U), eq(accounts.currency, 'USD')))
      expect(acc[0]?.balance).toBe(950n)
    } finally {
      await ctx.pool.end()
    }
  })
})

// ═══════════════ audit-3 LOW/NIT coverage cleanup (tests only) ════════════

// L1 — known user, UNKNOWN currency, on the /process (actions) path.
// Extends balance.spec.ts → same_user_different_currency (lookup-only) to the
// actions-present code path: findForUpdate misses the composite key → 103.
describe('process_l1_unknown_currency_actions', () => {
  const U = `l1-${Date.now()}`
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

  test('known_user_unknown_currency_with_actions_returns_422_code_103', async () => {
    const { rawBody, authHeader } = sign({
      user_id: U,
      currency: 'EUR', // account exists only for USD
      game: GAME,
      game_id: GAME_ID,
      finished: true,
      actions: [{ action: 'bet', amount: 100, action_id: '1e000000-0000-4000-8000-00000000000a' }],
    })
    const res = await post(rawBody, authHeader)
    expect(res.statusCode).toBe(422)
    expect(res.json()).toEqual({ code: 103, message: 'Account not found' })
  })
})

// L2 — CLARIFYING: same action_id sent sequentially to two currency accounts
// of the SAME user. action_id is a global PK (D7) and the classifier scopes
// the replay identity by (userId, currency), so the second request is NOT a
// replay — it is an idempotency conflict (422/200). The audit's "both succeed"
// framing was wrong; the test name records the real behavior.
describe('process_l2_cross_currency_same_action_id', () => {
  const U = `l2-${Date.now()}`
  const X = '12000000-0000-4000-8000-00000000000c'
  beforeEach(async () => {
    await resetDbForTest({
      databaseUrl: TEST_DB_URL,
      accountsToSeed: [
        { userId: U, currency: 'USD', balance: 1000n },
        { userId: U, currency: 'EUR', balance: 500n },
      ],
    })
    app = await buildApp({ secret: TEST_SECRET, db: { databaseUrl: TEST_DB_URL }, logger: false })
  })
  afterEach(async () => {
    await app.close()
  })

  test('same_user_two_currencies_same_action_id_second_is_idempotency_conflict', async () => {
    const mk = (currency: string) =>
      sign({
        user_id: U,
        currency,
        game: GAME,
        game_id: GAME_ID,
        finished: true,
        actions: [{ action: 'bet', amount: 100, action_id: X }],
      })
    const usd = mk('USD')
    const res1 = await post(usd.rawBody, usd.authHeader)
    expect(res1.statusCode).toBe(200)
    expect(res1.json().balance).toBe(900)

    const eur = mk('EUR')
    const res2 = await post(eur.rawBody, eur.authHeader)
    expect(res2.statusCode).toBe(422)
    expect(res2.json()).toEqual({ code: 200, message: 'Idempotency conflict on action_id' })

    const ctx = dbCtx()
    try {
      const rows = await ctx.db.select().from(actions).where(eq(actions.actionId, X))
      expect(rows).toHaveLength(1) // only the USD row; global PK
      expect(rows[0]?.currency).toBe('USD')
      const usdAcc = await ctx.db
        .select()
        .from(accounts)
        .where(and(eq(accounts.userId, U), eq(accounts.currency, 'USD')))
      const eurAcc = await ctx.db
        .select()
        .from(accounts)
        .where(and(eq(accounts.userId, U), eq(accounts.currency, 'EUR')))
      expect(usdAcc[0]?.balance).toBe(900n) // debited once
      expect(eurAcc[0]?.balance).toBe(500n) // untouched
    } finally {
      await ctx.pool.end()
    }
  })
})

// L5 — replay of a noop_matched_pre_rollback bet echoes its original tx_id.
describe('process_l5_noop_matched_replay', () => {
  const U = `l5-${Date.now()}`
  const env = { user_id: U, currency: 'USD', game: GAME, game_id: GAME_ID, finished: true }
  const X = '15000000-0000-4000-8000-00000000000a'
  const RB = '15000000-1111-4111-8111-00000000000b'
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

  test('noop_matched_pre_rollback_bet_replay_echoes_original_tx_id', async () => {
    // Pre-rollback for X (X not yet seen) → pre_rollback_pending.
    const pre = sign({
      ...env,
      actions: [{ action: 'rollback', action_id: RB, original_action_id: X }],
    })
    expect((await post(pre.rawBody, pre.authHeader)).statusCode).toBe(200)

    // bet X → matches the pending → noop_matched_pre_rollback, tx_id=T.
    const betReq = sign({ ...env, actions: [{ action: 'bet', amount: 100, action_id: X }] })
    const r1 = await post(betReq.rawBody, betReq.authHeader)
    expect(r1.statusCode).toBe(200)
    const T = r1.json().transactions[0].tx_id as string
    expect(T).toMatch(new RegExp(`^${UUID_RE}$`))
    expect(r1.json().balance).toBe(1000)

    // Replay the SAME bet → echoes T, balance unchanged.
    const r2 = await post(betReq.rawBody, betReq.authHeader)
    expect(r2.statusCode).toBe(200)
    expect(r2.json().transactions[0].tx_id).toBe(T)
    expect(r2.json().balance).toBe(1000)

    const ctx = dbCtx()
    try {
      const rows = await ctx.db.select().from(actions).where(eq(actions.actionId, X))
      expect(rows).toHaveLength(1)
      expect(rows[0]?.status).toBe('noop_matched_pre_rollback')
      expect(rows[0]?.txId).toBe(T)
    } finally {
      await ctx.pool.end()
    }
  })
})

// L6 — balance reaching EXACTLY MAX_SAFE_INTEGER succeeds (the boundary; one
// more would trip balance_overflow / 204).
describe('process_l6_balance_max_safe_boundary', () => {
  const U = `l6-${Date.now()}`
  const env = { user_id: U, currency: 'USD', game: GAME, game_id: GAME_ID, finished: true }
  const MAX = BigInt(Number.MAX_SAFE_INTEGER) // 9007199254740991
  beforeEach(async () => {
    await resetDbForTest({
      databaseUrl: TEST_DB_URL,
      accountsToSeed: [{ userId: U, currency: 'USD', balance: MAX - 100n }],
    })
    app = await buildApp({ secret: TEST_SECRET, db: { databaseUrl: TEST_DB_URL }, logger: false })
  })
  afterEach(async () => {
    await app.close()
  })

  test('win_to_exactly_max_safe_integer_succeeds_no_precision_loss', async () => {
    const W = '16000000-0000-4000-8000-00000000000a'
    const { rawBody, authHeader } = sign({
      ...env,
      actions: [{ action: 'win', amount: 100, action_id: W }],
    })
    const res = await post(rawBody, authHeader)
    expect(res.statusCode).toBe(200)
    expect(normalizeTxIds(res.body)).toBe(
      `{"game_id":"${GAME_ID}","transactions":[{"action_id":"${W}","tx_id":"<UUID>"}],"balance":9007199254740991}`,
    )
    expect(res.json().balance).toBe(Number.MAX_SAFE_INTEGER)

    const ctx = dbCtx()
    try {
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

// L7 — a bet on (user, USD) never reads or writes (user, EUR).
describe('process_l7_cross_currency_independence', () => {
  const U = `l7-${Date.now()}`
  beforeEach(async () => {
    await resetDbForTest({
      databaseUrl: TEST_DB_URL,
      accountsToSeed: [
        { userId: U, currency: 'USD', balance: 1000n },
        { userId: U, currency: 'EUR', balance: 500n },
      ],
    })
    app = await buildApp({ secret: TEST_SECRET, db: { databaseUrl: TEST_DB_URL }, logger: false })
  })
  afterEach(async () => {
    await app.close()
  })

  test('bet_on_usd_does_not_change_eur_balance', async () => {
    const { rawBody, authHeader } = sign({
      user_id: U,
      currency: 'USD',
      game: GAME,
      game_id: GAME_ID,
      finished: true,
      actions: [{ action: 'bet', amount: 100, action_id: '17000000-0000-4000-8000-00000000000a' }],
    })
    const res = await post(rawBody, authHeader)
    expect(res.statusCode).toBe(200)
    expect(res.json().balance).toBe(900)

    const ctx = dbCtx()
    try {
      const eur = await ctx.db
        .select()
        .from(accounts)
        .where(and(eq(accounts.userId, U), eq(accounts.currency, 'EUR')))
      expect(eur[0]?.balance).toBe(500n) // exactly unchanged
    } finally {
      await ctx.pool.end()
    }
  })
})

// N1 — "no undo the undo" extends to chains: rollback³ still 201.
describe('process_n1_rollback_chain_length_3', () => {
  const U = `n1-${Date.now()}`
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
  const one = async (action: object) => {
    const r = sign({ ...env, actions: [action] })
    return post(r.rawBody, r.authHeader)
  }
  // suffix must be 2 hex chars (Uuid pattern); 'b'/'c' are hex, avoid 'r'.
  const ID = (n: string) => `19000000-0000-4000-8000-0000000000${n}`

  test('rollback_of_rollback_of_rollback_returns_201', async () => {
    expect((await one({ action: 'bet', action_id: ID('b1'), amount: 100 })).statusCode).toBe(200)
    expect(
      (await one({ action: 'rollback', action_id: ID('c1'), original_action_id: ID('b1') }))
        .statusCode,
    ).toBe(200)
    const r2 = await one({ action: 'rollback', action_id: ID('c2'), original_action_id: ID('c1') })
    expect(r2.statusCode).toBe(422)
    expect(r2.json().code).toBe(201)
    // r3 targets r2 (a rejected rollback row) — type check still fires 201.
    const r3 = await one({ action: 'rollback', action_id: ID('c3'), original_action_id: ID('c2') })
    expect(r3.statusCode).toBe(422)
    expect(r3.body).toBe('{"code":201,"message":"Cannot roll back a rollback action"}')
  })
})

// N2 — 3× the same action_id in one batch (existing dedupe test uses 2×).
describe('process_n2_triple_duplicate_action_id', () => {
  const U = `n2-${Date.now()}`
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

  test('three_same_action_id_in_batch_returns_422_code_200', async () => {
    const dup = '12222222-2222-4222-8222-222222222222'
    const { rawBody, authHeader } = sign({
      user_id: U,
      currency: 'USD',
      game: GAME,
      game_id: GAME_ID,
      finished: true,
      actions: [
        { action: 'bet', amount: 1, action_id: dup },
        { action: 'bet', amount: 1, action_id: dup },
        { action: 'bet', amount: 1, action_id: dup },
      ],
    })
    const res = await post(rawBody, authHeader)
    expect(res.statusCode).toBe(422)
    expect(res.json()).toEqual({ code: 200, message: 'Duplicate action_id in request' })
  })
})

// N3 — same action_id+amount, DIFFERENT game_id → replay (D38: envelope
// fields excluded from the replay identity tuple). Integration variant of the
// existing unit test payload_identity_excludes_envelope_fields.
describe('process_n3_gameid_excluded_from_identity', () => {
  const U = `n3-${Date.now()}`
  const X = '13000000-0000-4000-8000-00000000000a'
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

  test('same_action_id_amount_different_game_id_is_replay_not_conflict', async () => {
    const mk = (gameId: string) =>
      sign({
        user_id: U,
        currency: 'USD',
        game: GAME,
        game_id: gameId,
        finished: true,
        actions: [{ action: 'bet', amount: 100, action_id: X }],
      })
    const g1 = mk('GAME-ONE')
    const r1 = await post(g1.rawBody, g1.authHeader)
    expect(r1.statusCode).toBe(200)
    const T = r1.json().transactions[0].tx_id as string
    expect(r1.json().balance).toBe(900)

    const g2 = mk('GAME-TWO') // different game_id, same action_id + amount
    const r2 = await post(g2.rawBody, g2.authHeader)
    expect(r2.statusCode).toBe(200) // replay, NOT 422/200 conflict
    expect(r2.json().transactions[0].tx_id).toBe(T) // original tx echoed
    expect(r2.json().balance).toBe(900) // no second debit
    expect(r2.json().game_id).toBe('GAME-TWO') // echoes the request's game_id

    const ctx = dbCtx()
    try {
      const rows = await ctx.db.select().from(actions).where(eq(actions.actionId, X))
      expect(rows).toHaveLength(1)
      expect(rows[0]?.gameId).toBe('GAME-ONE') // first request's value persisted
    } finally {
      await ctx.pool.end()
    }
  })
})
