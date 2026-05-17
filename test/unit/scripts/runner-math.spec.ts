import { describe, expect, test } from 'vitest'
import {
  type Outcome,
  PAYOUT_SIGMA,
  PAYOUT_TABLE,
  USER_IDS_BATCH_MAX,
  chunkUserIds,
  deriveUserSeed,
  deterministicUuid,
  gameIdFor,
  mulberry32,
  parseArgs,
  payoutExpectedValue,
  payoutStddev,
  payoutSumP,
  payoutVariance,
  selectOutcome,
  signAuthHeader,
} from '../../../scripts/runner.js'

// Schema Uuid pattern (src/schemas/process.ts) — deterministic ids must match.
const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/

describe('payout table math (D45 §2 — locked)', () => {
  test('payout_table_probabilities_sum_to_one', () => {
    expect(payoutSumP()).toBeCloseTo(1, 12)
  })

  test('payout_table_expected_value_equals_0_95', () => {
    expect(payoutExpectedValue()).toBeCloseTo(0.95, 12)
  })

  test('payout_table_variance_is_4_7475', () => {
    expect(payoutVariance()).toBeCloseTo(4.7475, 9)
  })

  test('payout_table_sigma_rounds_to_2_179', () => {
    expect(Number(payoutStddev().toFixed(3))).toBe(2.179)
    expect(Number(PAYOUT_SIGMA.toFixed(3))).toBe(2.179)
  })

  test('payout_table_has_5_distinct_outcomes', () => {
    expect(PAYOUT_TABLE).toHaveLength(5)
    const labels = new Set(PAYOUT_TABLE.map((t) => t.outcome.label))
    expect(labels.size).toBe(5)
  })
})

describe('deterministic PRNG (Mulberry32)', () => {
  test('seeded_prng_produces_identical_sequence', () => {
    const a = mulberry32(123456)
    const b = mulberry32(123456)
    const seqA = Array.from({ length: 50 }, () => a())
    const seqB = Array.from({ length: 50 }, () => b())
    expect(seqA).toEqual(seqB)
  })

  test('different_seeds_produce_different_sequences', () => {
    const a = mulberry32(1)
    const b = mulberry32(2)
    expect(a()).not.toBe(b())
  })

  test('prng_values_are_in_unit_interval', () => {
    const r = mulberry32(42)
    for (let i = 0; i < 10000; i++) {
      const v = r()
      expect(v).toBeGreaterThanOrEqual(0)
      expect(v).toBeLessThan(1)
    }
  })

  test('derive_user_seed_is_deterministic_and_varies_by_index', () => {
    expect(deriveUserSeed(42, 7)).toBe(deriveUserSeed(42, 7))
    expect(deriveUserSeed(42, 7)).not.toBe(deriveUserSeed(42, 8))
    expect(deriveUserSeed(42, 7)).not.toBe(deriveUserSeed(43, 7))
  })
})

describe('outcome selector', () => {
  const label = (r: number): Outcome['label'] => selectOutcome(() => r).label

  test('outcome_selector_maps_known_rng_values_to_correct_tier', () => {
    // Cumulative thresholds: 0.6, 0.9, 0.97, 0.995, 1.0
    expect(label(0)).toBe('loss')
    expect(label(0.59)).toBe('loss')
    expect(label(0.6)).toBe('small')
    expect(label(0.89)).toBe('small')
    expect(label(0.9)).toBe('medium')
    expect(label(0.96)).toBe('medium')
    expect(label(0.97)).toBe('large')
    expect(label(0.994)).toBe('large')
    expect(label(0.995)).toBe('jackpot')
    expect(label(0.9999999)).toBe('jackpot')
  })

  test('outcome_selector_empirical_frequencies_match_table', () => {
    const rng = mulberry32(2026)
    const N = 200_000
    const counts: Record<string, number> = {}
    for (let i = 0; i < N; i++) {
      const l = selectOutcome(rng).label
      counts[l] = (counts[l] ?? 0) + 1
    }
    for (const t of PAYOUT_TABLE) {
      expect((counts[t.outcome.label] ?? 0) / N).toBeCloseTo(t.p, 2)
    }
  })

  test('outcome_selector_empirical_mean_converges_to_0_95', () => {
    const rng = mulberry32(7)
    const N = 500_000
    let sum = 0
    for (let i = 0; i < N; i++) sum += selectOutcome(rng).multiplier
    expect(sum / N).toBeCloseTo(0.95, 2)
  })
})

describe('deterministic ids', () => {
  test('signAuthHeader_matches_spec_§8_known_vector', () => {
    // docs/yeet-task.txt §8 copyable HMAC reference.
    const body = '{"user_id":"8|USDT|USD","currency":"USD","game":"acceptance:test"}'
    expect(signAuthHeader('test', body)).toBe(
      'HMAC-SHA256 442c4cd8926008096225416b21f5a1862fbf4fc4e5224362e3b463e85a39f40a',
    )
  })

  test('deterministic_uuid_is_stable_and_schema_shaped', () => {
    const k = '42|seed-user-1|3|bet'
    expect(deterministicUuid(k)).toBe(deterministicUuid(k))
    expect(deterministicUuid(k)).toMatch(UUID_RE)
    expect(deterministicUuid('a')).not.toBe(deterministicUuid('b'))
    // v4 version nibble + RFC-4122 variant.
    const u = deterministicUuid(k)
    expect(u[14]).toBe('4')
    expect(['8', '9', 'a', 'b']).toContain(u[19].toLowerCase())
  })

  test('game_id_is_unique_per_round_and_deterministic', () => {
    expect(gameIdFor(42, 1, 1)).toBe(gameIdFor(42, 1, 1))
    const ids = new Set<string>()
    for (let u = 1; u <= 10; u++) {
      for (let r = 1; r <= 50; r++) ids.add(gameIdFor(42, u, r))
    }
    expect(ids.size).toBe(500)
  })
})

describe('user_ids batching (D44 §2 cap / D46 §3 — fast indexed path)', () => {
  test('batch_cap_is_the_d44_maxItems_100', () => {
    expect(USER_IDS_BATCH_MAX).toBe(100)
  })

  test('chunk_splits_into_at_most_100_per_batch', () => {
    const ids = Array.from({ length: 250 }, (_, k) => `seed-user-${k + 1}`)
    const batches = chunkUserIds(ids, USER_IDS_BATCH_MAX)
    expect(batches).toHaveLength(3)
    expect(batches[0]).toHaveLength(100)
    expect(batches[1]).toHaveLength(100)
    expect(batches[2]).toHaveLength(50)
    for (const b of batches) expect(b.length).toBeLessThanOrEqual(USER_IDS_BATCH_MAX)
  })

  test('chunk_is_lossless_disjoint_and_order_preserving', () => {
    const ids = Array.from({ length: 250 }, (_, k) => `seed-user-${k + 1}`)
    const flat = chunkUserIds(ids, USER_IDS_BATCH_MAX).flat()
    expect(flat).toEqual(ids)
    expect(new Set(flat).size).toBe(ids.length)
  })

  test('chunk_handles_exact_multiple_and_small_inputs', () => {
    expect(chunkUserIds([], 100)).toEqual([])
    expect(chunkUserIds(['a'], 100)).toEqual([['a']])
    const exact = Array.from({ length: 200 }, (_, k) => `u-${k}`)
    const b = chunkUserIds(exact, 100)
    expect(b).toHaveLength(2)
    expect(b.every((x) => x.length === 100)).toBe(true)
  })
})

describe('CLI arg parsing', () => {
  test('cli_arg_parser_defaults_correctly', () => {
    const c = parseArgs([])
    expect(c.users).toBe(1000)
    expect(c.roundsPerUser).toBe(1000)
    expect(c.bet).toBe(100)
    expect(c.currency).toBe('USD')
    expect(Number.isInteger(c.seed)).toBe(true)
    expect(c.seed).toBeGreaterThan(0)
    expect(c.concurrency).toBeGreaterThanOrEqual(1)
    expect(c.quiet).toBe(false)
  })

  test('cli_arg_parser_parses_flags', () => {
    const c = parseArgs([
      '--users',
      '7',
      '--rounds-per-user',
      '3',
      '--seed',
      '42',
      '--concurrency',
      '4',
      '--currency',
      'EUR',
      '--base-url',
      'http://example.com:1234/',
    ])
    expect(c.users).toBe(7)
    expect(c.roundsPerUser).toBe(3)
    expect(c.seed).toBe(42)
    expect(c.concurrency).toBe(4)
    expect(c.currency).toBe('EUR')
    expect(c.baseUrl).toBe('http://example.com:1234')
  })

  test('cli_arg_parser_rejects_invalid_concurrency', () => {
    expect(() => parseArgs(['--concurrency', '0'])).toThrow(/positive integer/)
  })

  test('cli_arg_parser_rejects_unknown_argument', () => {
    expect(() => parseArgs(['--nope'])).toThrow(/unknown argument/)
  })
})
