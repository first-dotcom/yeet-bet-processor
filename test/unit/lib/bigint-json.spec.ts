// audit-3 FIX 6 (MEDIUM): the money-rendering boundary. stringifyWithBigInt is
// the single serializer that turns a BigInt balance into a JSON number at the
// response edge (D13). It was only exercised indirectly with small values
// (max asserted ≈ 74M). This locks the boundary behavior: bare number (never a
// string), no precision loss up to MAX_SAFE, and a RangeError throw beyond it
// (the pre-write D39 guard means a real response never reaches this throw).
import { describe, expect, test } from 'vitest'
import { stringifyWithBigInt } from '../../../src/lib/bigint-json.js'

const MAX = BigInt(Number.MAX_SAFE_INTEGER) // 9007199254740991

describe('stringify_with_bigint', () => {
  test('serializes_small_bigint_as_number_no_quotes', () => {
    expect(stringifyWithBigInt({ balance: 100n })).toBe('{"balance":100}')
  })

  test('serializes_zero_bigint_as_number', () => {
    expect(stringifyWithBigInt({ balance: 0n })).toBe('{"balance":0}')
  })

  test('serializes_max_safe_integer_bigint_as_number_no_precision_loss', () => {
    const out = stringifyWithBigInt({ balance: MAX })
    expect(out).toBe('{"balance":9007199254740991}')
    expect(out).toContain('9007199254740991') // exact digits, no rounding
  })

  test('serializes_at_max_safe_boundary_minus_one', () => {
    expect(stringifyWithBigInt({ balance: MAX - 1n })).toBe('{"balance":9007199254740990}')
  })

  test('throws_range_error_above_max_safe', () => {
    // Locked behavior: beyond the safe-integer range the replacer throws a
    // RangeError. D39's pre-write guard ensures a real success response can
    // never carry such a balance, so this throw is a defensive backstop.
    expect(() => stringifyWithBigInt({ balance: MAX + 1n })).toThrow(RangeError)
    expect(() => stringifyWithBigInt({ balance: -(MAX + 1n) })).toThrow(RangeError)
  })

  test('nested_bigint_in_response_shape', () => {
    const out = stringifyWithBigInt({
      balance: 74322001n,
      transactions: [{ action_id: 'x', tx_id: 'y' }],
    })
    expect(out).toBe('{"balance":74322001,"transactions":[{"action_id":"x","tx_id":"y"}]}')
    // round-trips to a real number, strings preserved
    const parsed = JSON.parse(out)
    expect(parsed.balance).toBe(74322001)
    expect(typeof parsed.balance).toBe('number')
    expect(parsed.transactions[0]).toEqual({ action_id: 'x', tx_id: 'y' })
  })
})
