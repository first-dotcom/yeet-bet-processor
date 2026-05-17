// phase d 3/3 (D18) — property: HMAC is the entire trust boundary, so its
// primitives must hold for ARBITRARY bytes/secrets, not just the spec §3
// example vector. Properties: (1) determinism/idempotence — same (secret,body)
// always yields the same lowercase-hex digest; (2) round-trip — a digest the
// signer produced verifies; (3) integrity — any body OR secret change fails
// verification (no false accept).
import { createHmac } from 'node:crypto'
import fc from 'fast-check'
import { describe, expect, test } from 'vitest'
import { computeHmacHex, verifyHmac } from '../../src/lib/hmac.js'

const HEX64 = /^[0-9a-f]{64}$/
const secretArb = fc.string({ minLength: 1, maxLength: 64 })
const bodyArb = fc.uint8Array({ maxLength: 512 }).map((u) => Buffer.from(u))

describe('property: HMAC signing/verification', () => {
  test('digest is deterministic and lowercase-hex(64) for any secret/body', () => {
    fc.assert(
      fc.property(secretArb, bodyArb, (secret, body) => {
        const a = computeHmacHex(secret, body)
        const b = computeHmacHex(secret, body)
        expect(a).toBe(b) // idempotent / deterministic
        expect(a).toMatch(HEX64) // matches the parseAuthHeader contract
      }),
      { seed: 0x4d4143, numRuns: 200, endOnFailure: true },
    )
  })

  test('a signer-produced digest round-trips through verifyHmac', () => {
    fc.assert(
      fc.property(secretArb, bodyArb, (secret, body) => {
        const header = `HMAC-SHA256 ${computeHmacHex(secret, body)}`
        expect(verifyHmac(header, body, secret)).toBe(true)
      }),
      { seed: 0x4d4144, numRuns: 200, endOnFailure: true },
    )
  })

  test('integrity: any body or secret mismatch fails verification', () => {
    fc.assert(
      fc.property(secretArb, secretArb, bodyArb, bodyArb, (s1, s2, b1, b2) => {
        const header = `HMAC-SHA256 ${computeHmacHex(s1, b1)}`
        // tampered body (b1 ≠ b2) ⇒ reject
        if (!b1.equals(b2)) expect(verifyHmac(header, b2, s1)).toBe(false)
        // wrong secret (s1 ≠ s2) ⇒ reject
        if (s1 !== s2) {
          const wrong = createHmac('sha256', s2).update(b1).digest('hex')
          expect(verifyHmac(`HMAC-SHA256 ${wrong}`, b1, s1)).toBe(false)
        }
      }),
      { seed: 0x4d4145, numRuns: 200, endOnFailure: true },
    )
  })
})
