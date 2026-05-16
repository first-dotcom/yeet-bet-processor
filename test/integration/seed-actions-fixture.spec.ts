import { describe, expect, test } from 'vitest'
import { makeDb } from '../../src/db/client.js'
import { resetDbForTest, testDatabaseUrl } from '../fixtures/db-reset.js'
import { seedActions } from '../fixtures/seedActions.js'

// Proves only the seedActions behaviors NOT already exercised by the RTP
// integration specs: the D44 §15 FK-safe pre-check + the in-process CHECK
// guards. (Auto-UUID, chunking, cross-user/currency are proven implicitly by
// the dozens of seeded rows across rtp-users/rtp-casino specs.)

const TEST_DB_URL = testDatabaseUrl()
const IN = new Date('2026-03-03T00:00:00Z')

describe('seed_actions_fixture', () => {
  test('fk_missing_parent_account_fails_fast_with_clear_message', async () => {
    await resetDbForTest({ databaseUrl: TEST_DB_URL, accountsToSeed: [] })
    await expect(
      seedActions(TEST_DB_URL, [
        {
          userId: 'ghost',
          currency: 'USD',
          actionType: 'bet',
          amount: 100n,
          gameId: 'g1',
          status: 'applied',
          createdAt: IN,
        },
      ]),
    ).rejects.toThrow(/missing parent accounts.*ghost\/USD/)
  })

  test('check_guard_bet_without_amount_throws_in_process', async () => {
    await resetDbForTest({
      databaseUrl: TEST_DB_URL,
      accountsToSeed: [{ userId: 'u1', currency: 'USD', balance: 1000n }],
    })
    await expect(
      seedActions(TEST_DB_URL, [
        {
          userId: 'u1',
          currency: 'USD',
          actionType: 'bet',
          amount: null,
          gameId: 'g1',
          status: 'applied',
          createdAt: IN,
        },
      ]),
    ).rejects.toThrow(/bet\/win row needs a non-null amount/)
  })

  test('auto_generates_uuid_action_id_and_inserts', async () => {
    await resetDbForTest({
      databaseUrl: TEST_DB_URL,
      accountsToSeed: [{ userId: 'u1', currency: 'USD', balance: 1000n }],
    })
    await seedActions(TEST_DB_URL, [
      {
        userId: 'u1',
        currency: 'USD',
        actionType: 'bet',
        amount: 100n,
        gameId: 'g1',
        status: 'applied',
        createdAt: IN,
      },
    ])
    const { pool } = makeDb({ connectionString: TEST_DB_URL })
    try {
      const r = await pool.query('SELECT action_id, tx_id FROM actions')
      expect(r.rows).toHaveLength(1)
      expect(r.rows[0].action_id).toMatch(/^[0-9a-f-]{36}$/)
      expect(r.rows[0].tx_id).not.toBeNull() // applied ⇒ non-null tx_id
    } finally {
      await pool.end()
    }
  })
})
