import { createHmac, timingSafeEqual } from 'node:crypto'

const SCHEME = 'HMAC-SHA256'
// Lowercase hex only — Node's crypto.createHmac().digest('hex') always emits
// lowercase, so an uppercase digest from a client is malformed. Unlike
// action_id UUIDs (RFC 4122 §3 mandates we accept any case, normalized
// downstream), no upstream standard requires HMAC digest case-insensitivity;
// rejecting is fail-closed (audit-4 N2).
const HEX_DIGEST = /^[0-9a-f]{64}$/

export function computeHmacHex(secret: string, body: Buffer): string {
  return createHmac('sha256', secret).update(body).digest('hex')
}

export function parseAuthHeader(header: string | undefined): string | null {
  if (!header) return null
  const space = header.indexOf(' ')
  if (space === -1) return null
  const scheme = header.slice(0, space)
  const digest = header.slice(space + 1)
  if (scheme.toLowerCase() !== SCHEME.toLowerCase()) return null
  if (!HEX_DIGEST.test(digest)) return null
  return digest
}

export function verifyHmac(authHeader: string | undefined, body: Buffer, secret: string): boolean {
  const provided = parseAuthHeader(authHeader)
  if (provided === null) return false
  const expected = computeHmacHex(secret, body)
  if (provided.length !== expected.length) return false
  return timingSafeEqual(Buffer.from(provided, 'utf8'), Buffer.from(expected, 'utf8'))
}
