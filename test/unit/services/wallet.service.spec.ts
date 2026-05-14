import { beforeEach, describe, expect, test, vi } from 'vitest'

vi.mock('../../../src/db/accounts.repository.js', () => ({
  findAccount: vi.fn(),
}))

import { findAccount } from '../../../src/db/accounts.repository.js'
import type { Db } from '../../../src/db/client.js'
import { AccountNotFoundError } from '../../../src/models/errors.js'
import { getBalance } from '../../../src/services/wallet.service.js'

const fakeDb = {} as Db
const mockFind = vi.mocked(findAccount)

beforeEach(() => {
  mockFind.mockReset()
})

describe('get_balance', () => {
  test('returns_balance_for_known_account', async () => {
    mockFind.mockResolvedValueOnce({ userId: '8|USDT|USD', currency: 'USD', balance: 74322001n })
    const balance = await getBalance(fakeDb, '8|USDT|USD', 'USD')
    expect(balance).toBe(74322001n)
    expect(mockFind).toHaveBeenCalledWith(fakeDb, '8|USDT|USD', 'USD')
  })

  test('throws_account_not_found_when_repo_returns_null', async () => {
    mockFind.mockResolvedValueOnce(null)
    await expect(getBalance(fakeDb, 'unknown', 'USD')).rejects.toBeInstanceOf(AccountNotFoundError)
  })

  test('account_not_found_carries_code_103_and_canonical_message', async () => {
    mockFind.mockResolvedValueOnce(null)
    try {
      await getBalance(fakeDb, 'unknown', 'USD')
      throw new Error('expected throw')
    } catch (err) {
      expect(err).toBeInstanceOf(AccountNotFoundError)
      const e = err as AccountNotFoundError
      expect(e.code).toBe(103)
      expect(e.message).toBe('Account not found')
    }
  })
})
