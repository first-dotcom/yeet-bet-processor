#!/usr/bin/env node
// scripts/runner.ts
//
// RTP game runner — spec §5.2 / decisions.md#D45 (phase f, sub-commit f1).
//
// Generates random rounds across users, drives /aggregator/takehome/process
// over HTTP (full stack incl. HMAC), then verifies RTP convergence against the
// /reports/rtp/* endpoints. NOT the spec-forbidden "always win 95%" rule — a
// 5-tier weighted-random slot model with realistic variance (D45 §2).
//
// Decoupled from src/config.ts on purpose: the runner is a pure-HTTP tool and
// must stay importable by the integration test without triggering DATABASE_URL
// config validation. The HMAC secret is read from process.env.HMAC_SECRET
// (default 'test', matching docker-compose) — never a CLI flag, so it never
// lands in argv / the process list.

import { createHash, randomInt } from 'node:crypto'
import { computeHmacHex } from '../src/lib/hmac.js'

// ============================================================
// PAYOUT MODEL (D45 §2 — 5-tier slot table)
// ============================================================

export type OutcomeLabel = 'loss' | 'small' | 'medium' | 'large' | 'jackpot'

export interface Outcome {
  label: OutcomeLabel
  multiplier: number
}

export interface PayoutTier {
  outcome: Outcome
  p: number
}

// LOCKED — D45 §2. Σp = 1.000, E[m] = 0.950, σ ≈ 2.179. Any edit here is a
// D45 change, not an implementation detail; the math unit tests fail loudly.
export const PAYOUT_TABLE: readonly PayoutTier[] = [
  { outcome: { label: 'loss', multiplier: 0 }, p: 0.6 },
  { outcome: { label: 'small', multiplier: 1 }, p: 0.3 },
  { outcome: { label: 'medium', multiplier: 5 }, p: 0.07 },
  { outcome: { label: 'large', multiplier: 8 }, p: 0.025 },
  { outcome: { label: 'jackpot', multiplier: 20 }, p: 0.005 },
]

export function payoutSumP(): number {
  return PAYOUT_TABLE.reduce((s, t) => s + t.p, 0)
}

export function payoutExpectedValue(): number {
  return PAYOUT_TABLE.reduce((s, t) => s + t.p * t.outcome.multiplier, 0)
}

export function payoutVariance(): number {
  const e = payoutExpectedValue()
  const e2 = PAYOUT_TABLE.reduce((s, t) => s + t.p * t.outcome.multiplier ** 2, 0)
  return e2 - e * e
}

export function payoutStddev(): number {
  return Math.sqrt(payoutVariance())
}

// Single source of truth for verification's CLT band. The math unit test
// asserts this rounds to the D45-locked 2.179.
export const PAYOUT_SIGMA = payoutStddev()

// Cumulative thresholds, computed once. selectOutcome walks these; the final
// bucket is a catch-all so float drift on the last threshold can't fall
// through (Σp is 0.999… / 1.000… in IEEE-754, never exactly 1).
const CUMULATIVE: readonly number[] = (() => {
  const acc: number[] = []
  let s = 0
  for (const t of PAYOUT_TABLE) {
    s += t.p
    acc.push(s)
  }
  return acc
})()

export function selectOutcome(rng: () => number): Outcome {
  const r = rng()
  for (let i = 0; i < CUMULATIVE.length - 1; i++) {
    if (r < CUMULATIVE[i]) return PAYOUT_TABLE[i].outcome
  }
  return PAYOUT_TABLE[PAYOUT_TABLE.length - 1].outcome
}

// ============================================================
// DETERMINISTIC PRNG (Mulberry32) + per-user stream derivation
// ============================================================

// Mulberry32: 32-bit state, fast, well-distributed, returns [0, 1). Chosen
// for a tiny exact-reproducible implementation (no platform Math.random
// dependence) — a pinned --seed makes a whole run replayable (D45 §1/§10).
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

// Each user gets an INDEPENDENT outcome stream derived from (masterSeed,
// userIndex) via a splitmix-style mix. This decouples a user's outcomes from
// inter-user scheduling, so the global RTP is fully deterministic for a given
// --seed regardless of --concurrency (self-check concern 5 / D45 §2).
export function deriveUserSeed(masterSeed: number, userIndex: number): number {
  let h = (masterSeed >>> 0) ^ Math.imul(userIndex + 1, 0x9e3779b1)
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b)
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35)
  return (h ^ (h >>> 16)) >>> 0
}

// ============================================================
// DETERMINISTIC IDS (decoupled from the outcome PRNG — D45 §2)
// ============================================================

// RFC-4122-shaped v4 UUID derived by hashing the key (NOT drawn from the
// outcome PRNG, so id generation never perturbs the outcome stream). Unique
// per (seed,userId,round,position); collision space is 122 bits.
export function deterministicUuid(key: string): string {
  const h = createHash('sha256').update(key).digest()
  const b = Buffer.from(h.subarray(0, 16))
  b[6] = (b[6] & 0x0f) | 0x40
  b[8] = (b[8] & 0x3f) | 0x80
  const x = b.toString('hex')
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20, 32)}`
}

// Opaque per-round game_id (D6/D44 §8 — rounds = COUNT(DISTINCT game_id)).
// Deterministic, unique, human-readable; not a UUID (game_id is opaque text).
export function gameIdFor(seed: number, userIndex: number, round: number): string {
  return `r-${seed}-${userIndex}-${round}`
}

// ============================================================
// HMAC + REQUEST CONSTRUCTION
// ============================================================

export function signAuthHeader(secret: string, rawBody: string): string {
  return `HMAC-SHA256 ${computeHmacHex(secret, Buffer.from(rawBody, 'utf8'))}`
}

interface ProcessBody {
  user_id: string
  currency: string
  game: string
  game_id: string
  finished: true
  actions: Array<{ action: 'bet' | 'win'; action_id: string; amount: number }>
}

export function buildRoundBody(
  cfg: Pick<RunnerConfig, 'currency' | 'bet' | 'seed'>,
  userId: string,
  userIndex: number,
  round: number,
  outcome: Outcome,
): ProcessBody {
  const gameId = gameIdFor(cfg.seed, userIndex, round)
  const actions: ProcessBody['actions'] = [
    {
      action: 'bet',
      action_id: deterministicUuid(`${cfg.seed}|${userId}|${round}|bet`),
      amount: cfg.bet,
    },
  ]
  // Loss = bet only (matches acceptance C). Win = bet+win same call (matches
  // acceptance D). win amount = m × bet, always an integer ≥ 1 (D45 §2).
  if (outcome.multiplier > 0) {
    actions.push({
      action: 'win',
      action_id: deterministicUuid(`${cfg.seed}|${userId}|${round}|win`),
      amount: cfg.bet * outcome.multiplier,
    })
  }
  return {
    user_id: userId,
    currency: cfg.currency,
    game: 'runner:slot',
    game_id: gameId,
    finished: true,
    actions,
  }
}

// ============================================================
// STATS HELPERS (verification — D45 §4)
// ============================================================

export function mean(xs: number[]): number {
  if (xs.length === 0) return Number.NaN
  return xs.reduce((s, x) => s + x, 0) / xs.length
}

// Population standard deviation: sqrt(mean of squared deviations).
export function stddev(xs: number[]): number {
  if (xs.length === 0) return Number.NaN
  const m = mean(xs)
  return Math.sqrt(xs.reduce((s, x) => s + (x - m) ** 2, 0) / xs.length)
}

// Linear-interpolation quantile on an already-sorted ascending array.
export function quantile(sortedAsc: number[], q: number): number {
  const n = sortedAsc.length
  if (n === 0) return Number.NaN
  if (n === 1) return sortedAsc[0]
  const pos = q * (n - 1)
  const lo = Math.floor(pos)
  const hi = Math.ceil(pos)
  if (lo === hi) return sortedAsc[lo]
  return sortedAsc[lo] + (pos - lo) * (sortedAsc[hi] - sortedAsc[lo])
}

// ============================================================
// CONFIG + CLI
// ============================================================

export interface RunnerConfig {
  baseUrl: string
  secret: string
  users: number
  roundsPerUser: number
  concurrency: number
  currency: string
  bet: number
  seed: number
  quiet: boolean
}

const USAGE = `RTP game runner (spec §5.2 / decisions.md#D45)

Usage: npm run runner -- [options]

  --users N             users to drive            (default 1000)
  --rounds-per-user N   rounds each user plays     (default 1000)
  --concurrency N       parallel users; rounds are serial within a user
                        (default = DATABASE_POOL_MAX env or 20)
  --base-url URL        API base                   (default http://localhost:3000)
  --currency S          currency                   (default USD)
  --bet N               fixed stake per round      (default 100)
  --seed N              PRNG seed; pin for a reproducible run
                        (default: entropy-seeded, logged)
  --help                show this help

The HMAC secret is read from the HMAC_SECRET env var (default "test").
Run \`npm run seed\` first so the driven accounts (seed-user-1..N) exist.`

function envInt(name: string, fallback: number): number {
  const raw = process.env[name]
  if (raw === undefined) return fallback
  const n = Number(raw)
  return Number.isInteger(n) && n > 0 ? n : fallback
}

function requirePositiveInt(flag: string, raw: string | undefined): number {
  const n = Number(raw)
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error(`${flag} must be a positive integer, got: ${raw}`)
  }
  return n
}

export function parseArgs(argv: string[]): RunnerConfig {
  const cfg: RunnerConfig = {
    baseUrl: process.env.BASE_URL ?? 'http://localhost:3000',
    secret: process.env.HMAC_SECRET ?? 'test',
    users: 1000,
    roundsPerUser: 1000,
    concurrency: envInt('DATABASE_POOL_MAX', 20),
    currency: 'USD',
    bet: 100,
    seed: randomInt(1, 2 ** 31),
    quiet: false,
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const next = () => argv[++i]
    switch (a) {
      case '--help':
        process.stdout.write(`${USAGE}\n`)
        process.exit(0)
        break
      case '--users':
        cfg.users = requirePositiveInt('--users', next())
        break
      case '--rounds-per-user':
        cfg.roundsPerUser = requirePositiveInt('--rounds-per-user', next())
        break
      case '--concurrency':
        cfg.concurrency = requirePositiveInt('--concurrency', next())
        break
      case '--bet':
        cfg.bet = requirePositiveInt('--bet', next())
        break
      case '--seed':
        cfg.seed = requirePositiveInt('--seed', next())
        break
      case '--base-url': {
        const v = next()
        if (!v) throw new Error('--base-url requires a value')
        cfg.baseUrl = v.replace(/\/+$/, '')
        break
      }
      case '--currency': {
        const v = next()
        if (!v) throw new Error('--currency requires a value')
        cfg.currency = v
        break
      }
      default:
        throw new Error(`unknown argument: ${a}`)
    }
  }
  return cfg
}

// ============================================================
// BOUNDED-CONCURRENCY POOL
// ============================================================

async function withConcurrency(
  tasks: Array<() => Promise<void>>,
  concurrency: number,
): Promise<void> {
  let i = 0
  const workers = Array.from({ length: Math.min(concurrency, tasks.length) }, async () => {
    while (true) {
      const idx = i++
      if (idx >= tasks.length) return
      await tasks[idx]()
    }
  })
  await Promise.all(workers)
}

// ============================================================
// HTTP
// ============================================================

export class RunnerError extends Error {}

async function postJson(cfg: RunnerConfig, path: string, body: object): Promise<Response> {
  const raw = JSON.stringify(body)
  return fetch(`${cfg.baseUrl}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: signAuthHeader(cfg.secret, raw),
    },
    body: raw,
  })
}

function userIdFor(userIndex: number): string {
  // Parity with scripts/seed.ts (`seed-user-{i}`, 1-indexed).
  return `seed-user-${userIndex}`
}

// D44 §2 `user_ids` schema cap. The runner queries the per-user RTP endpoint
// in `user_ids`-filtered batches of exactly this size so it rides the fast
// (~1.4 ms) indexed path and bypasses the D46 rollup/overlay entirely
// (D46 §3). Pure + exported so the chunking is unit-testable.
export const USER_IDS_BATCH_MAX = 100

export function chunkUserIds(userIds: string[], size: number): string[][] {
  const batches: string[][] = []
  for (let i = 0; i < userIds.length; i += size) {
    batches.push(userIds.slice(i, i + size))
  }
  return batches
}

// ============================================================
// PRE-FLIGHT (D45 §3 — abort if any driven account is unseeded)
// ============================================================

async function preflight(cfg: RunnerConfig, log: (m: string) => void): Promise<void> {
  log(`[runner] pre-flight: checking ${cfg.users} accounts...`)
  const missing: string[] = []
  const tasks = Array.from({ length: cfg.users }, (_, k) => async () => {
    const userId = userIdFor(k + 1)
    const res = await postJson(cfg, '/aggregator/takehome/process', {
      user_id: userId,
      currency: cfg.currency,
    })
    if (res.status !== 200) missing.push(userId)
    // Drain the body so the socket is released promptly.
    await res.text()
  })
  await withConcurrency(tasks, cfg.concurrency)
  if (missing.length > 0) {
    const shown = missing.slice(0, 10).join(', ')
    const more = missing.length > 10 ? ` (+${missing.length - 10} more)` : ''
    throw new RunnerError(
      `pre-flight failed: ${missing.length} account(s) not seeded: ${shown}${more}. Run \`npm run seed\` first.`,
    )
  }
  log('[runner] pre-flight: ok')
}

// ============================================================
// RUN LOOP
// ============================================================

async function runAllUsers(
  cfg: RunnerConfig,
  log: (m: string) => void,
): Promise<{ from: string; to: string }> {
  const totalRounds = cfg.users * cfg.roundsPerUser
  log(
    `[runner] running ${totalRounds} rounds across ${cfg.users} users (concurrency ${cfg.concurrency})...`,
  )
  let done = 0
  let nextMark = Math.max(1, Math.floor(totalRounds / 10))
  const startedAt = Date.now()

  const tasks = Array.from({ length: cfg.users }, (_, k) => async () => {
    const userIndex = k + 1
    const userId = userIdFor(userIndex)
    const rng = mulberry32(deriveUserSeed(cfg.seed, userIndex))
    for (let round = 1; round <= cfg.roundsPerUser; round++) {
      const outcome = selectOutcome(rng)
      const body = buildRoundBody(cfg, userId, userIndex, round, outcome)
      const res = await postJson(cfg, '/aggregator/takehome/process', body)
      if (res.status !== 200) {
        const snippet = (await res.text()).slice(0, 200)
        throw new RunnerError(
          `process returned ${res.status} for ${userId} round ${round}: ${snippet}`,
        )
      }
      await res.text()
      done++
      if (done >= nextMark) {
        const pct = Math.floor((done / totalRounds) * 100)
        const elapsed = ((Date.now() - startedAt) / 1000).toFixed(0)
        log(`[runner] progress: ${done} / ${totalRounds} (${pct}%) elapsed ${elapsed}s`)
        nextMark += Math.max(1, Math.floor(totalRounds / 10))
      }
    }
  })

  // ±1s pad absorbs runner-host vs DB-host clock skew; the half-open
  // [from, to) window stays well inside RTP_MAX_RANGE_DAYS (D45 §4).
  const from = new Date(Date.now() - 1000).toISOString()
  await withConcurrency(tasks, cfg.concurrency)
  const to = new Date(Date.now() + 1000).toISOString()
  return { from, to }
}

// ============================================================
// VERIFICATION (D45 §4 — exact invariants + soft band)
// ============================================================

interface RtpUserItem {
  user_id: string
  currency: string
  rounds: number
  total_bet: number
  total_win: number
  rtp: number | null
}

export interface VerificationResult {
  pass: boolean
  failures: string[]
  drivenUsers: number
  returnedUsers: number
  roundsPerUser: number
  globalRtp: number
  perUserMean: number
  perUserStd: number
  expectedStdBand: [number, number]
  quartiles: { q1: number; median: number; q3: number }
  outliers: Array<{ userId: string; rtp: number; rounds: number }>
  window: { from: string; to: string }
}

async function jsonOrThrow(res: Response, what: string): Promise<unknown> {
  if (res.status !== 200) {
    throw new RunnerError(`${what} returned ${res.status}: ${(await res.text()).slice(0, 200)}`)
  }
  return res.json()
}

async function fetchCasinoRtp(
  cfg: RunnerConfig,
  window: { from: string; to: string },
): Promise<number> {
  const body = { from: window.from, to: window.to, currency: cfg.currency }
  const data = (await jsonOrThrow(
    await postJson(cfg, '/reports/rtp/casino', body),
    '/reports/rtp/casino',
  )) as { items: Array<{ currency: string; rtp: number | null }> }
  const row = data.items.find((r) => r.currency === cfg.currency)
  if (!row) throw new RunnerError('casino RTP returned no row for the run currency')
  // rtp is null only when applied-bet sum is 0 — impossible here (every round
  // bets), so a null means a real defect.
  if (row.rtp === null) throw new RunnerError('casino RTP is null (no applied bets in window)')
  return row.rtp
}

// Per-user RTP verification reads `/reports/rtp/users` in `user_ids`-filtered
// batches of ≤100 (D44 §2 cap), NOT by cursor-paging the unfiltered endpoint.
// D46 §3: the `user_ids`-filtered query is the fast (~1.4 ms) indexed path and
// is intentionally UNCHANGED by D46 — it bypasses the rollup/overlay machinery
// entirely, so the runner verifies correctly whether or not the rollup worker
// has run. Filters travel in the body on every request (D44 §10); the cursor
// is position-only, so each in-batch page re-echoes the same `user_ids`. A
// batch of ≤100 distinct users normally fits one page, but we still follow
// `next_cursor` defensively so a future limit/shape change can't silently
// truncate a batch. Chunks are disjoint user-id sets ⇒ no cross-batch dupes;
// order is not global but verify() is order-independent (D45 §4).
async function fetchAllUserRtp(
  cfg: RunnerConfig,
  window: { from: string; to: string },
): Promise<RtpUserItem[]> {
  const drivenUserIds = Array.from({ length: cfg.users }, (_, k) => userIdFor(k + 1))
  const batches = chunkUserIds(drivenUserIds, USER_IDS_BATCH_MAX)
  const rows: RtpUserItem[] = []
  for (const batch of batches) {
    let cursor: string | undefined
    // A ≤100-user batch needs ≤ ceil(100/limit) pages; +2 absorbs any future
    // limit/shape change. Per-batch guard mirrors the original termination
    // check (throws RunnerError rather than looping forever).
    const maxPages = Math.ceil(USER_IDS_BATCH_MAX / 100) + 2
    let terminated = false
    for (let page = 0; page < maxPages; page++) {
      const body: Record<string, unknown> = {
        from: window.from,
        to: window.to,
        currency: cfg.currency,
        user_ids: batch,
        limit: 100,
      }
      if (cursor) body.cursor = cursor
      const data = (await jsonOrThrow(
        await postJson(cfg, '/reports/rtp/users', body),
        '/reports/rtp/users',
      )) as { items: RtpUserItem[]; next_cursor: string | null }
      rows.push(...data.items)
      if (!data.next_cursor) {
        terminated = true
        break
      }
      cursor = data.next_cursor
    }
    if (!terminated) {
      throw new RunnerError(
        'user RTP pagination did not terminate within the expected page bound for a user_ids batch',
      )
    }
  }
  return rows
}

const RTP_TARGET = 0.95
const RTP_TOLERANCE = 0.01

export async function verify(
  cfg: RunnerConfig,
  window: { from: string; to: string },
): Promise<VerificationResult> {
  const globalRtp = await fetchCasinoRtp(cfg, window)
  const rows = await fetchAllUserRtp(cfg, window)

  const failures: string[] = []

  if (rows.length !== cfg.users) {
    failures.push(`returned-user-count ${rows.length} ≠ driven-user-count ${cfg.users}`)
  }
  const badRounds = rows.filter((r) => r.rounds !== cfg.roundsPerUser)
  if (badRounds.length > 0) {
    const e = badRounds[0]
    const more = badRounds.length > 1 ? ` (+${badRounds.length - 1} more)` : ''
    failures.push(
      `rounds mismatch: ${e.user_id} returned ${e.rounds} (expected ${cfg.roundsPerUser})${more}`,
    )
  }
  if (Math.abs(globalRtp - RTP_TARGET) > RTP_TOLERANCE) {
    failures.push(`global RTP ${globalRtp.toFixed(4)} outside ${RTP_TARGET}±${RTP_TOLERANCE}`)
  }

  const perUser = rows.map((r) =>
    r.rtp !== null ? r.rtp : r.total_bet > 0 ? r.total_win / r.total_bet : Number.NaN,
  )
  const perUserMean = mean(perUser)
  const perUserStd = stddev(perUser)
  const expectedStd = PAYOUT_SIGMA / Math.sqrt(cfg.roundsPerUser)
  const expectedStdBand: [number, number] = [expectedStd / 2, expectedStd * 2]
  if (rows.length > 0 && (perUserStd < expectedStdBand[0] || perUserStd > expectedStdBand[1])) {
    failures.push(
      `per-user RTP std ${perUserStd.toFixed(4)} outside CLT band ` +
        `[${expectedStdBand[0].toFixed(4)}, ${expectedStdBand[1].toFixed(4)}]`,
    )
  }

  const sorted = [...perUser].sort((a, b) => a - b)
  const quartiles = {
    q1: quantile(sorted, 0.25),
    median: quantile(sorted, 0.5),
    q3: quantile(sorted, 0.75),
  }

  // ±3σ_user outliers — FLAGGED, never failed (a wide per-user spread is
  // mathematically expected at small n; D45 §4).
  const threeSigma = 3 * expectedStd
  const outliers = rows
    .map((r, idx) => ({ userId: r.user_id, rtp: perUser[idx], rounds: r.rounds }))
    .filter((o) => Math.abs(o.rtp - RTP_TARGET) > threeSigma)

  return {
    pass: failures.length === 0,
    failures,
    drivenUsers: cfg.users,
    returnedUsers: rows.length,
    roundsPerUser: cfg.roundsPerUser,
    globalRtp,
    perUserMean,
    perUserStd,
    expectedStdBand,
    quartiles,
    outliers,
    window,
  }
}

// ============================================================
// CORE (importable by the integration test — no process.exit / no argv)
// ============================================================

export async function runRunner(cfg: RunnerConfig): Promise<VerificationResult> {
  const log = cfg.quiet ? () => {} : (m: string) => process.stdout.write(`${m}\n`)
  await preflight(cfg, log)
  const window = await runAllUsers(cfg, log)
  log(`[runner] window: ${window.from} to ${window.to}`)
  return verify(cfg, window)
}

function printSummary(r: VerificationResult): void {
  const w = process.stdout
  w.write('[runner] verification:\n')
  w.write(`  driven_users:        ${r.drivenUsers}\n`)
  w.write(
    `  returned_users:      ${r.returnedUsers} ${r.returnedUsers === r.drivenUsers ? '✓' : '✗'}\n`,
  )
  w.write(`  rounds_per_user:     ${r.roundsPerUser} (exact-match asserted)\n`)
  w.write(`  observed_global_rtp: ${r.globalRtp.toFixed(4)}\n`)
  w.write(`  tolerance:           ${RTP_TARGET}±${RTP_TOLERANCE}\n`)
  w.write(`  per_user_rtp_mean:   ${r.perUserMean.toFixed(4)}\n`)
  w.write(`  per_user_rtp_std:    ${r.perUserStd.toFixed(4)}\n`)
  w.write(
    `  expected_std_band:   [${r.expectedStdBand[0].toFixed(4)}, ${r.expectedStdBand[1].toFixed(4)}] (CLT)\n`,
  )
  w.write(
    `  quartiles:           q1=${r.quartiles.q1.toFixed(4)} median=${r.quartiles.median.toFixed(4)} q3=${r.quartiles.q3.toFixed(4)}\n`,
  )
  w.write(`  outliers_beyond_3σ:  ${r.outliers.length} user(s) [flagged, not failed]\n`)
  for (const o of r.outliers.slice(0, 5)) {
    w.write(`    - ${o.userId}: rtp=${o.rtp.toFixed(4)} (rounds=${o.rounds})\n`)
  }
  if (r.pass) {
    w.write('[runner] PASS — exit 0\n')
  } else {
    w.write('[runner] verification FAILED:\n')
    for (const f of r.failures) w.write(`  - ${f}\n`)
    w.write('[runner] FAIL — exit 1\n')
  }
}

async function main(): Promise<void> {
  const cfg = parseArgs(process.argv.slice(2))
  // seed is logged so an entropy-seeded run stays replayable (D45 §1/§3).
  process.stdout.write(`[runner] config: ${JSON.stringify({ ...cfg, secret: '<redacted>' })}\n`)
  const result = await runRunner(cfg)
  printSummary(result)
  process.exit(result.pass ? 0 : 1)
}

// Entrypoint guard: importing this module (the integration test) must NOT run
// main(). tsx sets process.argv[1] to this file when invoked directly.
const invokedDirectly =
  process.argv[1] !== undefined && /(?:^|[/\\])runner\.ts$/.test(process.argv[1])
if (invokedDirectly) {
  main().catch((err) => {
    process.stderr.write(`[runner] fatal: ${err instanceof Error ? err.message : String(err)}\n`)
    process.exit(1)
  })
}
