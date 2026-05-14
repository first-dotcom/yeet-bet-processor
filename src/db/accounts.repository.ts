import { and, eq } from 'drizzle-orm'
import type { Account } from '../models/account.js'
import type { Db } from './client.js'
import { accounts } from './schema.js'

export async function findAccount(
  db: Db,
  userId: string,
  currency: string,
): Promise<Account | null> {
  const rows = await db
    .select()
    .from(accounts)
    .where(and(eq(accounts.userId, userId), eq(accounts.currency, currency)))
    .limit(1)
  const row = rows[0]
  if (!row) return null
  return { userId: row.userId, currency: row.currency, balance: row.balance }
}
