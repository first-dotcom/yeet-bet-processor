#!/usr/bin/env node
// scripts/seed-bench.ts
//
// Bulk-inserts time-distributed `actions` for the RTP benchmark scenarios
// (decisions.md#D45 §6). Self-seeds parent accounts FK-safe, ~1 distinct
// game_id per round, created_at spread evenly across a configurable day-span
// (≤ RTP_MAX_RANGE_DAYS), a realistic status mix so the `actions_rtp_idx`
// partial predicate actually prunes, all CHECK constraints satisfied.
//
// DELIBERATELY bypasses the wallet service (no /process, no balance math) —
// this seed exists ONLY to give the RTP queries a realistic row population
// and query plan. Wallet/balance CORRECTNESS is covered by the test suite
// (385 tests) and the f1 game runner; it is explicitly NOT this script's job.
//
// Status mix per round (exact, cycled by a round counter — D45 §6):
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
import { makeDb } from '../src/db/client.js'
import { accounts, actions } from '../src/db/schema.js'

const ACCEPTANCE_USER_ID = '8|USDT|USD'
const ACCEPTANCE_CURRENCY = 'USD'
const ACCEPTANCE_BALANCE = 74322001n

const CURRENCY = 'USD'
const BALANCE = 1_000_000n
const CHUNK = 1000
const BET_AMOUNT = 100n
const WIN_AMOUNT = 190n
// D44 §4 — RTP windows are capped at RTP_MAX_RANGE_DAYS (default 90). A spread
// wider than the cap would seed rows the RTP endpoint can never query in one
// call, so clamp here.
const MAX_DAY_SPREAD = 90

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

// One round (one distinct game_id) → 1–3 action rows per the D45 §6 mix.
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
  } finally {
    await pool.end()
  }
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
