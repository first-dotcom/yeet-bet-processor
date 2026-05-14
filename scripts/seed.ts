import { config } from '../src/config.js'
import { makeDb } from '../src/db/client.js'
import { accounts } from '../src/db/schema.js'

const ACCEPTANCE_USER_ID = '8|USDT|USD'
const ACCEPTANCE_CURRENCY = 'USD'
const ACCEPTANCE_BALANCE = 74322001n

const { db, pool } = makeDb({ connectionString: config.DATABASE_URL })

try {
  await db
    .insert(accounts)
    .values({
      userId: ACCEPTANCE_USER_ID,
      currency: ACCEPTANCE_CURRENCY,
      balance: ACCEPTANCE_BALANCE,
    })
    .onConflictDoNothing()
  console.log(`seeded ${ACCEPTANCE_USER_ID}/${ACCEPTANCE_CURRENCY} = ${ACCEPTANCE_BALANCE}`)
} finally {
  await pool.end()
}
