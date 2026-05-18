#!/usr/bin/env node
// scripts/seed-bench.ts
//
// Bulk-inserts time-distributed `actions` for the RTP benchmark scenarios.
// Self-seeds parent accounts FK-safe, ~1 distinct game_id per round,
// created_at spread evenly across a configurable day-span
// (≤ RTP_MAX_RANGE_DAYS), a realistic status mix so the `actions_rtp_idx`
// partial predicate actually prunes, all CHECK constraints satisfied.
//
// DELIBERATELY bypasses the wallet service (no /process, no balance math) —
// this seed exists ONLY to give the RTP queries a realistic row population
// and query plan. Wallet/balance CORRECTNESS is covered by the test suite
// and the game runner; it is explicitly NOT this script's job.
//
// Status mix per round (exact, cycled by a round counter):
//   0–69  (70%)  applied bet + applied win        → counts to rounds/total_*
//   70–79 (10%)  applied bet, then bet rolled_back + a rollback row
//                                                  → rolled_back_bet_total
//   80–89 (10%)  applied bet + win rolled_back + a rollback row
//                                                  → rolled_back_win_total
//   90–94 (5%)   rejected bet                      → pruned by partial index
//   95–97 (3%)   pre_rollback_pending rollback row → pruned (amount NULL)
//   98–99 (2%)   noop_matched_pre_rollback bet     → pruned
//
// Amounts are fixed (bet 100 / win 190) — RTP *numbers* are irrelevant here
// (wallet bypassed); only the row shape / index selectivity / plan matter.

import 'dotenv/config'
import { randomUUID } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { type Db, makeDb } from '../src/db/client.js'
import { accounts, actions } from '../src/db/schema.js'

const ACCEPTANCE_USER_ID = '8|USDT|USD'
const ACCEPTANCE_CURRENCY = 'USD'
const ACCEPTANCE_BALANCE = 74322001n

const CURRENCY = 'USD'
const BALANCE = 1_000_000n
const CHUNK = 1000
const BET_AMOUNT = 100n
const WIN_AMOUNT = 190n
// RTP windows are capped at RTP_MAX_RANGE_DAYS (default 90). A spread
// wider than the cap would seed rows the RTP endpoint can never query in one
// call, so clamp here.
const MAX_DAY_SPREAD = 90

// Rollup-priming poll cadence + ceiling. The worker self-heals on its next
// scheduled tick (RTP_REFRESH_INTERVAL_MS, default 60s) then chunk-backfills
// the just-seeded history; 10 min comfortably covers a 2M-row backfill on dev
// hardware. On timeout we FAIL LOUD (exit 1) rather than silently extend —
// the operator decides (worker not running? interval too long? DB slow?).
const PRIME_POLL_INTERVAL_MS = 5_000
const PRIME_TIMEOUT_MS = 600_000
// Matches schema.ts rtp_refresh_state.cutoff DEFAULT and the read-path raw-
// fallback epoch (actions.repository.ts new Date(0)). cutoff is NOT NULL, so
// "reset the high-water mark" == set it back to this sentinel (not NULL).
const ROLLUP_CUTOFF_EPOCH = '1970-01-01 00:00:00+00'

interface BenchConfig {
  users: number
  rounds: number
  daySpread: number
  fresh: boolean
}

function requirePositiveInt(flag: string, raw: string | undefined): number {
  const n = Number(raw)
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error(`${flag} must be a positive integer, got: ${raw}`)
  }
  return n
}

function parseArgs(argv: string[]): BenchConfig {
  if (argv.includes('--help')) {
    process.stdout.write(
      'Usage: npm run seed:bench -- [--users N] [--rounds N] [--day-spread N] [--fresh]\n',
    )
    process.exit(0)
  }
  const cfg: BenchConfig = { users: 1000, rounds: 1000, daySpread: 30, fresh: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const next = () => argv[++i]
    switch (a) {
      case '--users':
        cfg.users = requirePositiveInt('--users', next())
        break
      case '--rounds':
        cfg.rounds = requirePositiveInt('--rounds', next())
        break
      case '--day-spread':
        cfg.daySpread = requirePositiveInt('--day-spread', next())
        break
      case '--fresh':
        cfg.fresh = true
        break
      default:
        throw new Error(`unknown argument: ${a}`)
    }
  }
  if (cfg.daySpread > MAX_DAY_SPREAD) {
    throw new Error(`--day-spread ${cfg.daySpread} exceeds RTP_MAX_RANGE_DAYS (${MAX_DAY_SPREAD})`)
  }
  return cfg
}

type ActionRow = typeof actions.$inferInsert

// One round (one distinct game_id) → 1–3 action rows per the status mix above.
function buildRoundRows(
  userId: string,
  userIndex: number,
  round: number,
  bucket: number,
  createdAt: Date,
): ActionRow[] {
  const gameId = `g-${userIndex}-${round}`
  const base = {
    userId,
    currency: CURRENCY,
    game: 'bench:slot',
    gameId,
    createdAt,
  } as const

  const betId = randomUUID()
  const bet = (status: ActionRow['status']): ActionRow => ({
    ...base,
    actionId: betId,
    actionType: 'bet',
    amount: BET_AMOUNT,
    finished: true,
    status,
    txId: status === 'rejected' ? null : randomUUID(),
    errorCode: status === 'rejected' ? 100 : null,
  })
  const win = (status: ActionRow['status']): ActionRow => ({
    ...base,
    actionId: randomUUID(),
    actionType: 'win',
    amount: WIN_AMOUNT,
    finished: true,
    status,
    txId: randomUUID(),
  })
  // Rollback rows: action_type='rollback' (pruned by the partial index — that
  // is the point, exercise the predicate), original_action_id set so
  // chk_rollback_has_original_action_id passes, amount NULL (allowed).
  const rollback = (status: ActionRow['status'], originalActionId: string): ActionRow => ({
    ...base,
    actionId: randomUUID(),
    actionType: 'rollback',
    amount: null,
    finished: null,
    originalActionId,
    status,
    txId: status === 'rejected' ? null : randomUUID(),
  })

  if (bucket < 70) return [bet('applied'), win('applied')]
  if (bucket < 80) return [bet('rolled_back'), rollback('applied', betId)]
  if (bucket < 90) {
    const w = win('rolled_back')
    return [bet('applied'), w, rollback('applied', w.actionId)]
  }
  if (bucket < 95) return [bet('rejected')]
  if (bucket < 98) return [rollback('pre_rollback_pending', randomUUID())]
  return [bet('noop_matched_pre_rollback')]
}

async function main(): Promise<void> {
  const cfg = parseArgs(process.argv.slice(2))
  const { db, pool } = makeDb({ connectionString: requireDbUrl() })
  const startedAt = Date.now()
  let accountRows = 0
  let actionRows = 0

  try {
    if (cfg.fresh) {
      await db.execute(sql`TRUNCATE TABLE actions, accounts`)
      process.stdout.write('--fresh: truncated actions, accounts\n')
    }

    // 1. Accounts FIRST (composite FK actions→accounts). Acceptance account
    //    upserted so the acceptance scenarios still pass after seed:bench.
    await db
      .insert(accounts)
      .values({
        userId: ACCEPTANCE_USER_ID,
        currency: ACCEPTANCE_CURRENCY,
        balance: ACCEPTANCE_BALANCE,
      })
      .onConflictDoNothing()
    for (let start = 1; start <= cfg.users; start += CHUNK) {
      const end = Math.min(start + CHUNK - 1, cfg.users)
      const rows = []
      for (let i = start; i <= end; i++) {
        rows.push({ userId: `seed-user-${i}`, currency: CURRENCY, balance: BALANCE })
      }
      const res = await db
        .insert(accounts)
        .values(rows)
        .onConflictDoNothing()
        .returning({ userId: accounts.userId })
      accountRows += res.length
    }
    process.stdout.write(`accounts: ${accountRows} inserted (existing skipped)\n`)

    // 2. Actions, time-spread evenly across [now - daySpread, now).
    const spanMs = cfg.daySpread * 86_400_000
    const windowStart = Date.now() - spanMs
    const totalRounds = cfg.users * cfg.rounds
    let globalRound = 0
    let buffer: ActionRow[] = []

    const flush = async () => {
      if (buffer.length === 0) return
      await db.insert(actions).values(buffer)
      actionRows += buffer.length
      buffer = []
    }

    for (let u = 1; u <= cfg.users; u++) {
      const userId = `seed-user-${u}`
      for (let r = 1; r <= cfg.rounds; r++) {
        // Even spread → realistic actions_rtp_idx range scan (not a clump).
        const createdAt = new Date(windowStart + Math.floor((globalRound / totalRounds) * spanMs))
        const bucket = globalRound % 100
        for (const row of buildRoundRows(userId, u, r, bucket, createdAt)) {
          buffer.push(row)
          if (buffer.length >= CHUNK) await flush()
        }
        globalRound++
        if (globalRound % 100_000 === 0) {
          const pct = ((globalRound / totalRounds) * 100).toFixed(0)
          const el = ((Date.now() - startedAt) / 1000).toFixed(0)
          process.stdout.write(
            `actions: ${globalRound}/${totalRounds} rounds (${pct}%) ${actionRows} rows ${el}s\n`,
          )
        }
      }
    }
    await flush()

    const ms = Date.now() - startedAt
    process.stdout.write('--- seed:bench summary ---\n')
    process.stdout.write(`users:        ${cfg.users}\n`)
    process.stdout.write(`rounds/user:  ${cfg.rounds}\n`)
    process.stdout.write(`total rounds: ${totalRounds}\n`)
    process.stdout.write(`action rows:  ${actionRows}\n`)
    process.stdout.write(
      `day-spread:   ${cfg.daySpread} (window ${new Date(windowStart).toISOString()} → now)\n`,
    )
    process.stdout.write(`duration:     ${ms}ms (${(ms / 1000).toFixed(1)}s)\n`)
    process.stdout.write(ms < 300_000 ? 'D19: < 5min target MET\n' : 'D19: > 5min — see retro\n')

    // 3. Prime the RTP rollup against the data we just bulk-inserted.
    //
    // The rollup is populated by a ONE-TIME boot backfill gated on
    // rtp_refresh_state.backfilled; after that only a forward-moving
    // incremental tick runs. seed:bench inserts rows with HISTORICAL
    // created_at directly into `actions` (bypassing /process), all behind a
    // cutoff the app's boot backfill already set against an empty table — so
    // the incremental tick never aggregates them and RTP reads fall back to
    // raw scans (p99 seconds, not ms). Reset the rollup state to a clean
    // pre-backfill slate: the worker's next tick observes backfilled=false
    // and self-heals via the chunked backfill path (see
    // rtp-refresh.service.ts). cutoff is NOT NULL (schema default epoch), so
    // reset it to that epoch sentinel — semantically "no high-water mark",
    // the same value the read-path raw fallback and the service tests use.
    await primeRollup(db, startedAt)
  } finally {
    await pool.end()
  }
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

// Reset the rollup to a clean pre-backfill slate, wait for the app worker to
// observe it and self-heal (chunked backfill), then ANALYZE so the planner
// has real stats for the overlay's interior scan. Mirrors the server.ts boot
// path (refreshRtpRollup backfill → ANALYZE rollup tables) — the boot
// backfill ran against an empty table, so ANALYZE here is what makes the
// freshly-populated rollup actually FAST (without it the planner uses
// empty-table stats and the overlay can still read slow; see server.ts).
async function primeRollup(db: Db, seedStartedAt: number): Promise<void> {
  process.stdout.write('Resetting RTP rollup state for fresh backfill against seeded data...\n')
  await db.execute(
    sql`UPDATE rtp_refresh_state SET backfilled = false, cutoff = ${ROLLUP_CUTOFF_EPOCH}::timestamptz, last_refresh_at = NULL WHERE id = 1`,
  )
  await db.execute(sql`TRUNCATE rtp_user_bucket, rtp_casino_bucket`)

  process.stdout.write(
    'Waiting for worker to complete backfill (this may take up to ~10 min for 2M rows)...\n',
  )
  const primeStartedAt = Date.now()
  for (;;) {
    const r = (await db.execute(sql`SELECT backfilled FROM rtp_refresh_state WHERE id = 1`)) as {
      rows: { backfilled: boolean }[]
    }
    if (r.rows[0]?.backfilled === true) break
    if (Date.now() - primeStartedAt > PRIME_TIMEOUT_MS) {
      throw new Error(
        `rollup backfill not observed within ${PRIME_TIMEOUT_MS / 1000}s — is the app worker running (docker compose: app healthy)? Check RTP_REFRESH_INTERVAL_MS and the app logs.`,
      )
    }
    await sleep(PRIME_POLL_INTERVAL_MS)
  }

  // Planner stats: the boot backfill ran on an empty table, so reltuples is
  // stale until ANALYZE. Worker-owned, small tables; fast + safe.
  await db.execute(sql`ANALYZE rtp_user_bucket`)
  await db.execute(sql`ANALYZE rtp_casino_bucket`)

  const uc = (await db.execute(sql`SELECT count(*)::int AS n FROM rtp_user_bucket`)) as {
    rows: { n: number }[]
  }
  const cc = (await db.execute(sql`SELECT count(*)::int AS n FROM rtp_casino_bucket`)) as {
    rows: { n: number }[]
  }
  const backfillMs = Date.now() - primeStartedAt
  const totalMs = Date.now() - seedStartedAt
  process.stdout.write('--- rollup priming summary ---\n')
  process.stdout.write(`user buckets:   ${uc.rows[0]?.n ?? 0}\n`)
  process.stdout.write(`casino buckets: ${cc.rows[0]?.n ?? 0}\n`)
  process.stdout.write(`backfill wait:  ${backfillMs}ms (${(backfillMs / 1000).toFixed(1)}s)\n`)
  process.stdout.write(`total elapsed:  ${totalMs}ms (${(totalMs / 1000).toFixed(1)}s)\n`)
  process.stdout.write('rollup primed: RTP reads now served from the overlay\n')
}

// DATABASE_URL is read directly (not via the strict config.ts) so seed:bench
// stays a standalone tool — parity with the runner's env decoupling. seed.ts
// imports config.ts; here a single env read keeps the script self-contained
// and avoids requiring HMAC_SECRET (irrelevant to a bulk DB seed).
function requireDbUrl(): string {
  const url = process.env.DATABASE_URL
  if (!url) {
    throw new Error('DATABASE_URL is not set (e.g. postgres://yeet:yeet@localhost:5433/yeet)')
  }
  return url
}

main().catch((err) => {
  process.stderr.write(`[seed:bench] fatal: ${err instanceof Error ? err.message : String(err)}\n`)
  process.exit(1)
})
