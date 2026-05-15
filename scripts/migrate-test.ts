import 'dotenv/config'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { makeDb } from '../src/db/client.js'

const url = process.env.DATABASE_URL_TEST
if (!url) {
  process.stderr.write('DATABASE_URL_TEST is not set. Add it to .env (see .env.example).\n')
  process.exit(1)
}

const ctx = makeDb({ connectionString: url })
try {
  await migrate(ctx.db, { migrationsFolder: './drizzle/migrations' })
  console.log(`test DB migrated: ${url.replace(/:[^@/]*@/, ':***@')}`)
} finally {
  await ctx.pool.end()
}
