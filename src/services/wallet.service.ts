import { findAccount } from '../db/accounts.repository.js'
import type { Db } from '../db/client.js'
import { AccountNotFoundError } from '../models/errors.js'

export async function getBalance(db: Db, userId: string, currency: string): Promise<bigint> {
  const account = await findAccount(db, userId, currency)
  if (!account) throw new AccountNotFoundError()
  return account.balance
}
