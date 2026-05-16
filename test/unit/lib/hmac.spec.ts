import { describe, expect, test } from 'vitest'
import { computeHmacHex, parseAuthHeader, verifyHmac } from '../../../src/lib/hmac.js'

describe('compute_hmac_hex', () => {
  // audit-4 N1: names were section-swapped (the compact body is the spec §8
  // example, the spaced body is the spec §3 example). Renamed descriptively
  // and section refs dropped — both spec example signatures stay pinned.
  test('spec_example_compact_body_signature_verifies', () => {
    const body = Buffer.from(
      '{"user_id":"8|USDT|USD","currency":"USD","game":"acceptance:test"}',
      'utf8',
    )
    expect(computeHmacHex('test', body)).toBe(
      '442c4cd8926008096225416b21f5a1862fbf4fc4e5224362e3b463e85a39f40a',
    )
  })

  test('spec_example_spaced_body_signature_verifies', () => {
    const body = Buffer.from(
      '{"user_id": "8|USDT|USD","currency": "USD","game": "acceptance:test"}',
      'utf8',
    )
    expect(computeHmacHex('test', body)).toBe(
      '7376e78d5f65ca750c9719d2163daffa129e8a07ba9a1abe12241b3b1de51295',
    )
  })

  test('output_is_lowercase_64_char_hex', () => {
    const out = computeHmacHex('any-secret', Buffer.from('hello', 'utf8'))
    expect(out).toMatch(/^[0-9a-f]{64}$/)
  })

  test('empty_body_produces_stable_digest', () => {
    const out = computeHmacHex('test', Buffer.alloc(0))
    expect(out).toMatch(/^[0-9a-f]{64}$/)
    expect(out).toBe(computeHmacHex('test', Buffer.alloc(0)))
  })
})

describe('parse_auth_header', () => {
  const validDigest = 'a'.repeat(64)

  test('undefined_returns_null', () => {
    expect(parseAuthHeader(undefined)).toBeNull()
  })

  test('empty_string_returns_null', () => {
    expect(parseAuthHeader('')).toBeNull()
  })

  test('wrong_scheme_bearer_returns_null', () => {
    expect(parseAuthHeader(`Bearer ${validDigest}`)).toBeNull()
  })

  test('canonical_scheme_returns_digest', () => {
    expect(parseAuthHeader(`HMAC-SHA256 ${validDigest}`)).toBe(validDigest)
  })

  test('lowercase_scheme_case_insensitive', () => {
    expect(parseAuthHeader(`hmac-sha256 ${validDigest}`)).toBe(validDigest)
  })

  test('mixed_case_scheme_case_insensitive', () => {
    expect(parseAuthHeader(`Hmac-Sha256 ${validDigest}`)).toBe(validDigest)
  })

  test('uppercase_hex_returns_null', () => {
    expect(parseAuthHeader(`HMAC-SHA256 ${'A'.repeat(64)}`)).toBeNull()
  })

  test('hex_63_chars_returns_null', () => {
    expect(parseAuthHeader(`HMAC-SHA256 ${'a'.repeat(63)}`)).toBeNull()
  })

  test('hex_65_chars_returns_null', () => {
    expect(parseAuthHeader(`HMAC-SHA256 ${'a'.repeat(65)}`)).toBeNull()
  })

  test('non_hex_char_returns_null', () => {
    expect(parseAuthHeader(`HMAC-SHA256 ${'g'.repeat(64)}`)).toBeNull()
  })

  test('extra_space_between_scheme_and_digest_returns_null', () => {
    expect(parseAuthHeader(`HMAC-SHA256  ${validDigest}`)).toBeNull()
  })

  test('leading_whitespace_returns_null', () => {
    expect(parseAuthHeader(` HMAC-SHA256 ${validDigest}`)).toBeNull()
  })

  test('trailing_whitespace_returns_null', () => {
    expect(parseAuthHeader(`HMAC-SHA256 ${validDigest} `)).toBeNull()
  })

  test('no_space_after_scheme_returns_null', () => {
    expect(parseAuthHeader(`HMAC-SHA256${validDigest}`)).toBeNull()
  })
})

describe('verify_hmac', () => {
  const secret = 'test'
  const body = Buffer.from(
    '{"user_id":"8|USDT|USD","currency":"USD","game":"acceptance:test"}',
    'utf8',
  )
  const goodDigest = '442c4cd8926008096225416b21f5a1862fbf4fc4e5224362e3b463e85a39f40a'

  test('correct_signature_returns_true', () => {
    expect(verifyHmac(`HMAC-SHA256 ${goodDigest}`, body, secret)).toBe(true)
  })

  test('off_by_one_byte_returns_false', () => {
    const bad = `${goodDigest.slice(0, -1)}${goodDigest.slice(-1) === '0' ? '1' : '0'}`
    expect(verifyHmac(`HMAC-SHA256 ${bad}`, body, secret)).toBe(false)
  })

  test('truncated_hex_returns_false_no_throw', () => {
    const truncated = goodDigest.slice(0, 32)
    expect(() => verifyHmac(`HMAC-SHA256 ${truncated}`, body, secret)).not.toThrow()
    expect(verifyHmac(`HMAC-SHA256 ${truncated}`, body, secret)).toBe(false)
  })

  test('missing_header_returns_false', () => {
    expect(verifyHmac(undefined, body, secret)).toBe(false)
  })

  test('wrong_secret_returns_false', () => {
    expect(verifyHmac(`HMAC-SHA256 ${goodDigest}`, body, 'wrong-secret')).toBe(false)
  })

  test('body_modified_returns_false', () => {
    const modified = Buffer.concat([body, Buffer.from(' ')])
    expect(verifyHmac(`HMAC-SHA256 ${goodDigest}`, modified, secret)).toBe(false)
  })

  test('wrong_scheme_returns_false', () => {
    expect(verifyHmac(`Bearer ${goodDigest}`, body, secret)).toBe(false)
  })
})
