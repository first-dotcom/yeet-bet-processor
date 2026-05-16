import { Buffer } from 'node:buffer'
import {
  type RtpCasinoRow,
  type RtpUserRow,
  findRtpByUser,
  findRtpCasino,
} from '../db/actions.repository.js'
import type { Db } from '../db/client.js'
import { InvalidCursorError, InvalidTimeRangeError } from '../models/errors.js'

const DEFAULT_LIMIT = 50
const SECONDS_PER_DAY = 86_400

// ───────────────────────────── cursor codec ─────────────────────────────────
// the cursor encodes POSITION ONLY — the (user_id,
// currency) keyset tuple. Filters/dates travel in the body every request.
// Opaque base64url JSON, server-controlled, client-treats-as-opaque.

interface CursorPayload {
  u: string
  c: string
}

export function encodeCursor(userId: string, currency: string): string {
  const json = JSON.stringify({ u: userId, c: currency })
  return Buffer.from(json, 'utf8').toString('base64url')
}

// Throws InvalidCursorError (→ 400, never 500) on any malformed input:
// non-base64url bytes, invalid JSON, missing/mistyped u|c, or extra fields
// (the exact 2-key shape is enforced — defense in depth).
export function decodeCursor(cursor: string): { userId: string; currency: string } {
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))
  } catch {
    throw new InvalidCursorError()
  }
  if (typeof parsed !== 'object' || parsed === null) {
    throw new InvalidCursorError()
  }
  const obj = parsed as Record<string, unknown>
  if (Object.keys(obj).length !== 2 || typeof obj.u !== 'string' || typeof obj.c !== 'string') {
    throw new InvalidCursorError()
  }
  const p = obj as unknown as CursorPayload
  return { userId: p.u, currency: p.c }
}

// ─────────────────────────── time validation ────────────────────────────────
// MIRROR: `src/schemas/rtp.ts` `ISO_8601_REGEX` encodes the SAME grammar for
// boundary validation (char-class form, no captures). The duplication is the
// deliberate N1 choice (phase-e self-audit) — validation vs field-capture
// serve different purposes; keep the two grammars in sync.
const ISO_CAPTURE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/

function assertRealCalendarDate(s: string): void {
  const m = ISO_CAPTURE.exec(s)
  if (!m) throw new InvalidTimeRangeError()
  const num = (i: number): number => {
    const v = m[i]
    if (v === undefined) throw new InvalidTimeRangeError()
    return Number(v)
  }
  const year = num(1)
  const month = num(2)
  const day = num(3)
  const hour = num(4)
  const minute = num(5)
  const second = num(6)
  if (month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) {
    throw new InvalidTimeRangeError()
  }
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0
  const maxDay =
    month === 2
      ? leap
        ? 29
        : 28
      : month === 4 || month === 6 || month === 9 || month === 11
        ? 30
        : 31
  if (day < 1 || day > maxDay) throw new InvalidTimeRangeError()
}

export function validateTimeRange(
  from: string,
  to: string,
  maxRangeDays: number,
): { fromDate: Date; toDate: Date } {
  const fromDate = new Date(from)
  const toDate = new Date(to)
  if (Number.isNaN(fromDate.getTime()) || Number.isNaN(toDate.getTime())) {
    throw new InvalidTimeRangeError()
  }
  // Reject day-overflow V8 silently rolled over (D44 §5). Runs before the
  // from≥to check so a rolled-over date cannot mask as an ordering error
  // (the sub-commit-1 false-coverage lesson).
  assertRealCalendarDate(from)
  assertRealCalendarDate(to)
  if (fromDate.getTime() >= toDate.getTime()) {
    throw new InvalidTimeRangeError()
  }
  const rangeSeconds = (toDate.getTime() - fromDate.getTime()) / 1000
  if (rangeSeconds > maxRangeDays * SECONDS_PER_DAY) {
    throw new InvalidTimeRangeError()
  }
  return { fromDate, toDate }
}

// ──────────────────────────── service contract ──────────────────────────────

export interface RtpServiceConfig {
  rtpMaxRangeDays: number
}

export interface RtpUsersBody {
  from: string
  to: string
  currency?: string
  user_ids?: string[]
  cursor?: string
  limit?: number
}

export interface RtpCasinoBody {
  from: string
  to: string
  currency?: string
}

export interface RtpUsersResult {
  items: RtpUserRow[]
  next_cursor: string | null
}

export interface RtpCasinoResult {
  items: RtpCasinoRow[]
  next_cursor: null
}

export async function computeRtpUsers(
  db: Db,
  config: RtpServiceConfig,
  body: RtpUsersBody,
): Promise<RtpUsersResult> {
  // Order is load-bearing: validate time BEFORE decoding the cursor BEFORE any
  // DB round-trip — a bad window or cursor must fail fast (no query cost).
  const { fromDate, toDate } = validateTimeRange(body.from, body.to, config.rtpMaxRangeDays)
  const cursor = body.cursor !== undefined ? decodeCursor(body.cursor) : undefined
  const limit = body.limit ?? DEFAULT_LIMIT

  // Conditional spread for `exactOptionalPropertyTypes` (the server.ts
  // pool-option pattern): never pass an explicit `undefined` for an optional.
  const items = await findRtpByUser(db, {
    fromDate,
    toDate,
    limit,
    ...(body.currency !== undefined ? { currency: body.currency } : {}),
    ...(body.user_ids !== undefined ? { userIds: body.user_ids } : {}),
    ...(cursor !== undefined ? { cursor } : {}),
  })

  // A full page ⇒ there may be more; emit the last row's position as the
  // next cursor. A short page ⇒ definitively the end (next_cursor: null).
  const last = items.length === limit ? items[items.length - 1] : undefined
  const next_cursor = last ? encodeCursor(last.user_id, last.currency) : null
  return { items, next_cursor }
}

export async function computeRtpCasino(
  db: Db,
  config: RtpServiceConfig,
  body: RtpCasinoBody,
): Promise<RtpCasinoResult> {
  const { fromDate, toDate } = validateTimeRange(body.from, body.to, config.rtpMaxRangeDays)
  const items = await findRtpCasino(db, {
    fromDate,
    toDate,
    ...(body.currency !== undefined ? { currency: body.currency } : {}),
  })
  // Casino never paginates (one row per currency) — envelope parity only.
  return { items, next_cursor: null }
}
