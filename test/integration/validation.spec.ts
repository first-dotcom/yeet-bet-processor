import type { FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { buildApp } from '../../src/server.js'
import { resetDbForTest, testDatabaseUrl } from '../fixtures/db-reset.js'
import { signedRequest } from '../fixtures/hmac.js'

const TEST_DB_URL = testDatabaseUrl()
const TEST_SECRET = 'validation-test-secret'
const GAME = 'acceptance:test'
const GAME_ID = '1761032910245540510'
const UUID = '3b42f070-dab5-4d6c-8bc6-7241b68f00bd'

let app: FastifyInstance

const sign = (body: object) => signedRequest(body, TEST_SECRET)
const post = (rawBody: string, authHeader: string) =>
  app.inject({
    method: 'POST',
    url: '/aggregator/takehome/process',
    headers: { 'content-type': 'application/json', authorization: authHeader },
    payload: rawBody,
  })

// ───────────── wrong-type inputs — pins coerceTypes:false (FIX 4) ─────────
//
// audit-3 FIX 4 (MEDIUM): src/server.ts sets Ajv `coerceTypes:false` — a
// money-safety-critical setting. With it OFF, `amount:"100"` (string) is a 400;
// if it were ever flipped ON, a string amount would coerce silently into the
// BigInt money path. These tests fail loud if the setting regresses.

describe('validation_wrong_type_inputs', () => {
  const U = `valtype-${Date.now()}`
  const fullEnv = { user_id: U, currency: 'USD', game: GAME, game_id: GAME_ID, finished: true }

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

  test('amount_as_string_returns_400', () =>
    expect400({
      ...fullEnv,
      actions: [{ action: 'bet', amount: '100', action_id: UUID }],
    }))

  test('currency_as_number_returns_400', () => expect400({ user_id: U, currency: 123 }))

  test('user_id_as_number_returns_400', () => expect400({ user_id: 8, currency: 'USD' }))

  test('action_id_as_number_returns_400', () =>
    expect400({
      ...fullEnv,
      actions: [{ action: 'bet', amount: 100, action_id: 12345 }],
    }))
})

// ───────────── actions array maxItems:100 (audit-3 FIX 10 / D42) ──────────
//
// FIX 10 (MEDIUM): `actions` had minItems:1 but NO upper bound, so a
// within-body-limit batch of thousands of actions ran in one transaction
// unbounded. D42 caps it at 100 (a generous casino-round burst; ~60KB ≤ the
// 65536 default body limit). Ajv rejects an over-cap array with the standard
// validation 400 envelope.

describe('validation_actions_max_items', () => {
  const U = `valmax-${Date.now()}`
  const fullEnv = { user_id: U, currency: 'USD', game: GAME, game_id: GAME_ID, finished: true }
  const bets = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      action: 'bet' as const,
      amount: 1,
      action_id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
    }))

  beforeEach(async () => {
    await resetDbForTest({
      databaseUrl: TEST_DB_URL,
      accountsToSeed: [{ userId: U, currency: 'USD', balance: 100_000n }],
    })
    app = await buildApp({ secret: TEST_SECRET, db: { databaseUrl: TEST_DB_URL }, logger: false })
  })
  afterEach(async () => {
    await app.close()
  })

  test('actions_array_at_max_items_succeeds', async () => {
    const { rawBody, authHeader } = sign({ ...fullEnv, actions: bets(100) })
    const res = await post(rawBody, authHeader)
    expect(res.statusCode).toBe(200)
    expect(res.json().balance).toBe(99_900) // 100_000 - 100×1
  })

  test('actions_array_over_max_items_returns_400', async () => {
    const { rawBody, authHeader } = sign({ ...fullEnv, actions: bets(101) })
    expect((await post(rawBody, authHeader)).statusCode).toBe(400)
  })

  test('actions_array_well_over_max_items_returns_400', async () => {
    const { rawBody, authHeader } = sign({ ...fullEnv, actions: bets(1000) })
    const res = await post(rawBody, authHeader)
    expect(res.statusCode).toBe(400) // schema rejects first — not 413 or 500
  })
})

// ───────────── L3/L4 — empty-string + null-body validation ────────────────
//
// audit-3 LOW cleanup. L3 pins the schema minLength:1 on user_id/currency.
// L4 covers a literal `null` JSON body (4 bytes, valid HMAC) — distinct from
// auth.spec.ts → empty_body (0 bytes → parses to {} → 400). `null` parses to
// null which matches neither envelope arm → 400.

describe('validation_empty_and_null_body', () => {
  const U = `valnull-${Date.now()}`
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

  test('empty_user_id_and_empty_currency_return_400', async () => {
    const emptyUser = sign({ user_id: '', currency: 'USD' })
    expect((await post(emptyUser.rawBody, emptyUser.authHeader)).statusCode).toBe(400)
    const emptyCurr = sign({ user_id: U, currency: '' })
    expect((await post(emptyCurr.rawBody, emptyCurr.authHeader)).statusCode).toBe(400)
  })

  test('literal_null_json_body_returns_400', async () => {
    const { rawBody, authHeader } = signedRequest('null', TEST_SECRET) // 4 raw bytes
    const res = await post(rawBody, authHeader)
    expect(res.statusCode).toBe(400)
  })
})

// ───────────── game / game_id maxLength caps (audit-4 L6) ─────────────────
//
// L6: game (maxLength:128) and game_id (maxLength:256) gained caps for parity
// with UserId(256)/Currency(16). game_id is denormalized onto every action
// row, so an unbounded value is a storage/abuse vector. These pin the bounds
// (over → 400) and the at-max boundary (exactly-max still routes normally).

describe('validation_game_field_maxlength', () => {
  const U = `valgame-${Date.now()}`
  const UUID2 = '7c8affbf-53fd-4fcc-b1ca-18118c5dd287'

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

  test('game_over_128_chars_returns_400', async () => {
    const { rawBody, authHeader } = sign({ user_id: U, currency: 'USD', game: 'x'.repeat(129) })
    expect((await post(rawBody, authHeader)).statusCode).toBe(400)
  })

  test('game_id_over_256_chars_returns_400', async () => {
    const { rawBody, authHeader } = sign({
      user_id: U,
      currency: 'USD',
      game: GAME,
      game_id: 'x'.repeat(257),
      actions: [{ action: 'bet', amount: 100, action_id: UUID }],
    })
    expect((await post(rawBody, authHeader)).statusCode).toBe(400)
  })

  test('game_at_128_and_game_id_at_256_routes_normally', async () => {
    const { rawBody, authHeader } = sign({
      user_id: U,
      currency: 'USD',
      game: 'x'.repeat(128),
      game_id: 'y'.repeat(256),
      actions: [{ action: 'bet', amount: 100, action_id: UUID2 }],
    })
    const res = await post(rawBody, authHeader)
    expect(res.statusCode).toBe(200) // at-max accepted — NOT 400
    expect(res.json().balance).toBe(900) // 1000 - 100
  })
})
