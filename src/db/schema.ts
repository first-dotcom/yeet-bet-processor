import { bigint, pgTable, primaryKey, text } from 'drizzle-orm/pg-core'

export const accounts = pgTable(
  'accounts',
  {
    userId: text('user_id').notNull(),
    currency: text('currency').notNull(),
    balance: bigint('balance', { mode: 'bigint' }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.currency] })],
)
