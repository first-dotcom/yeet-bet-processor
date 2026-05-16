import type { FastifyInstance } from 'fastify'
import { afterEach, describe, expect, test } from 'vitest'
import { type RunnerConfig, runRunner } from '../../scripts/runner.js'
import { buildApp } from '../../src/server.js'
import { type SeedAccount, resetDbForTest, testDatabaseUrl } from '../fixtures/db-reset.js'

// Small-scale end-to-end: real Fastify server on an ephemeral port (the runner
// uses global fetch, so app.inject is not enough) + the real test DB. The
// runner core is invoked directly (no child_process) for speed/debuggability.
//
// D45 §10 / self-check concern 5: with a PINNED --seed the run is fully
// deterministic, so the ~4% chance-flake of an unseeded ±10% assertion is
// eliminated. The ±1% global gate is the PRODUCTION-scale gate (the default
// 1M-round run); at 2000 rounds (SE≈4.87%) it is not expected to hold and is
// deliberately NOT asserted here — structural invariants + determinism +
// a wide ±10% band are.

const TEST_DB_URL = testDatabaseUrl()
const TEST_SECRET = 'integration-test-secret'
const PINNED_SEED = 42
const ISO_OFFSET_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}:\d{2})$/

let app: FastifyInstance

function tenUsers(): SeedAccount[] {
  return Array.from({ length: 10 }, (_, k) => ({
    userId: `seed-user-${k + 1}`,
    currency: 'USD',
    balance: 1_000_000n,
  }))
}

async function boot(accounts: SeedAccount[]): Promise<string> {
  await resetDbForTest({ databaseUrl: TEST_DB_URL, accountsToSeed: accounts })
  app = await buildApp({ secret: TEST_SECRET, db: { databaseUrl: TEST_DB_URL }, logger: false })
  return app.listen({ host: '127.0.0.1', port: 0 })
}

function cfg(baseUrl: string, overrides: Partial<RunnerConfig> = {}): RunnerConfig {
  return {
    baseUrl,
    secret: TEST_SECRET,
    users: 10,
    roundsPerUser: 200,
    concurrency: 5,
    currency: 'USD',
    bet: 100,
    seed: PINNED_SEED,
    quiet: true,
    ...overrides,
  }
}

afterEach(async () => {
  if (app) await app.close()
})

describe('RTP game runner — small-scale end-to-end (D45 §10)', () => {
  test('runner_seed_pinned_passes_structural_invariants_and_emits_valid_window', async () => {
    const baseUrl = await boot(tenUsers())
    const r = await runRunner(cfg(baseUrl))

    // Exact invariants (D45 §4) — these MUST hold at any scale.
    expect(r.drivenUsers).toBe(10)
    expect(r.returnedUsers).toBe(10)
    expect(r.failures.some((f) => f.includes('returned-user-count'))).toBe(false)
    expect(r.failures.some((f) => f.startsWith('rounds mismatch'))).toBe(false)

    // Window is a valid half-open [from,to) with explicit-offset ISO (the RTP
    // endpoint would 400 otherwise, so a passing verify() already proves it;
    // assert explicitly for clarity).
    expect(r.window.from).toMatch(ISO_OFFSET_RE)
    expect(r.window.to).toMatch(ISO_OFFSET_RE)
    expect(new Date(r.window.from).getTime()).toBeLessThan(new Date(r.window.to).getTime())

    // Global RTP: deterministic for the pinned seed. seed=42 / 10×200 yields
    // totalWin=179200 / totalBet=200000 → SQL ROUND(...,4) = 0.896. Anchored
    // exactly (regression lock). |0.896−0.95|=0.054 is ~1.1σ at SE≈4.87% —
    // normal small-sample spread, inside the ±10% small-scale band but
    // (correctly) outside the production ±1% gate (see file header).
    expect(r.globalRtp).toBe(0.896)
    expect(Math.abs(r.globalRtp - 0.95)).toBeLessThanOrEqual(0.1)
    expect(Number.isFinite(r.perUserMean)).toBe(true)
    expect(r.perUserStd).toBeGreaterThan(0)
  })

  test('runner_is_deterministic_for_a_pinned_seed', async () => {
    const baseUrl1 = await boot(tenUsers())
    const r1 = await runRunner(cfg(baseUrl1))
    await app.close()

    // Fresh DB + fresh server so run 2 writes its own rows in its own window
    // (re-sending the same deterministic action_ids would otherwise replay
    // idempotently and fall outside the later window).
    const baseUrl2 = await boot(tenUsers())
    const r2 = await runRunner(cfg(baseUrl2))

    expect(r2.globalRtp).toBe(r1.globalRtp)
    expect(r2.perUserMean).toBe(r1.perUserMean)
    expect(r2.perUserStd).toBe(r1.perUserStd)
    expect(r2.quartiles).toEqual(r1.quartiles)
  })

  test('runner_aborts_when_driven_accounts_are_not_seeded', async () => {
    const baseUrl = await boot([]) // no accounts seeded
    await expect(runRunner(cfg(baseUrl))).rejects.toThrow(/not seeded/i)
  })

  test('runner_aborts_when_only_some_accounts_are_seeded', async () => {
    const baseUrl = await boot(tenUsers().slice(0, 4)) // only 4 of 10
    await expect(runRunner(cfg(baseUrl))).rejects.toThrow(/pre-flight failed: 6 account/i)
  })
})
