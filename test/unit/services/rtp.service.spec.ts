import { Buffer } from 'node:buffer'
import { beforeEach, describe, expect, test, vi } from 'vitest'

vi.mock('../../../src/db/actions.repository.js')

import type { RtpUserRow } from '../../../src/db/actions.repository.js'
import * as actionsRepo from '../../../src/db/actions.repository.js'
import type { Db } from '../../../src/db/client.js'
import { InvalidCursorError, InvalidTimeRangeError } from '../../../src/models/errors.js'
import {
  computeRtpCasino,
  computeRtpUsers,
  decodeCursor,
  encodeCursor,
  validateTimeRange,
} from '../../../src/services/rtp.service.js'

// Repo is fully mocked → db is never touched, an opaque stub suffices.
const fakeDb = {} as unknown as Db
const cfg = { rtpMaxRangeDays: 90 }

const userRow = (over: Partial<RtpUserRow> = {}): RtpUserRow => ({
  user_id: 'u1',
  currency: 'USD',
  rounds: 3n,
  total_bet: 300n,
  total_win: 285n,
  rtp: 0.95,
  rolled_back_bet_total: 0n,
  rolled_back_win_total: 0n,
  ...over,
})

beforeEach(() => {
  vi.clearAllMocks()
})

describe('rtp_service_cursor_codec', () => {
  test('encode_decode_round_trip', () => {
    const enc = encodeCursor('user-42', 'USD')
    expect(decodeCursor(enc)).toEqual({ userId: 'user-42', currency: 'USD' })
  })

  test('round_trip_preserves_unicode_and_pipe_user_id', () => {
    const enc = encodeCursor('8|USDT|USD — café', 'EUR')
    expect(decodeCursor(enc)).toEqual({ userId: '8|USDT|USD — café', currency: 'EUR' })
  })

  test('garbage_base64_throws_invalid_cursor', () => {
    expect(() => decodeCursor('!!!@@@not-base64')).toThrow(InvalidCursorError)
  })

  test('valid_base64_invalid_json_throws', () => {
    const notJson = Buffer.from('this is not json', 'utf8').toString('base64url')
    expect(() => decodeCursor(notJson)).toThrow(InvalidCursorError)
  })

  test('missing_u_field_throws', () => {
    const bad = Buffer.from(JSON.stringify({ c: 'USD' }), 'utf8').toString('base64url')
    expect(() => decodeCursor(bad)).toThrow(InvalidCursorError)
  })

  test('missing_c_field_throws', () => {
    const bad = Buffer.from(JSON.stringify({ u: 'u1' }), 'utf8').toString('base64url')
    expect(() => decodeCursor(bad)).toThrow(InvalidCursorError)
  })

  test('wrong_field_types_throw', () => {
    const bad = Buffer.from(JSON.stringify({ u: 1, c: null }), 'utf8').toString('base64url')
    expect(() => decodeCursor(bad)).toThrow(InvalidCursorError)
  })

  test('extra_fields_throw_defense_in_depth', () => {
    const bad = Buffer.from(JSON.stringify({ u: 'u1', c: 'USD', evil: 1 }), 'utf8').toString(
      'base64url',
    )
    expect(() => decodeCursor(bad)).toThrow(InvalidCursorError)
  })

  test('non_object_json_throws', () => {
    const arr = Buffer.from(JSON.stringify(['u1', 'USD']), 'utf8').toString('base64url')
    expect(() => decodeCursor(arr)).toThrow(InvalidCursorError)
  })
})

describe('rtp_service_validate_time_range', () => {
  const F = '2026-01-01T00:00:00Z'
  const T = '2026-01-08T00:00:00Z'

  test('valid_range_returns_parsed_dates', () => {
    const { fromDate, toDate } = validateTimeRange(F, T, 90)
    expect(fromDate.toISOString()).toBe('2026-01-01T00:00:00.000Z')
    expect(toDate.toISOString()).toBe('2026-01-08T00:00:00.000Z')
  })

  test('from_after_to_throws', () => {
    expect(() => validateTimeRange(T, F, 90)).toThrow(InvalidTimeRangeError)
  })

  test('from_equals_to_throws_strict_inequality', () => {
    expect(() => validateTimeRange(F, F, 90)).toThrow(InvalidTimeRangeError)
  })

  test('range_exactly_max_days_succeeds_boundary', () => {
    // 90 days exactly — inclusive upper bound (`> max` is the reject test).
    expect(() =>
      validateTimeRange('2026-01-01T00:00:00Z', '2026-04-01T00:00:00Z', 90),
    ).not.toThrow()
  })

  test('range_one_second_over_max_throws', () => {
    expect(() => validateTimeRange('2026-01-01T00:00:00Z', '2026-04-01T00:00:01Z', 90)).toThrow(
      InvalidTimeRangeError,
    )
  })

  // D44 §5 strict calendar guard. `to` is far-future + cap is generous so
  // from<to and the range cap CANNOT fire — ONLY the calendar guard can throw
  // (sub-commit-1 had this asserting via the from≥to branch — false coverage).
  test('day_overflow_feb30_rejected_isolated_from_calendar_guard', () => {
    expect(() => validateTimeRange('2026-02-30T00:00:00Z', '2027-01-01T00:00:00Z', 3650)).toThrow(
      InvalidTimeRangeError,
    )
  })

  test('day_overflow_apr31_rejected', () => {
    expect(() => validateTimeRange('2026-04-31T00:00:00Z', '2027-01-01T00:00:00Z', 3650)).toThrow(
      InvalidTimeRangeError,
    )
  })

  test('feb29_non_leap_year_rejected', () => {
    expect(() => validateTimeRange('2025-02-29T00:00:00Z', '2027-01-01T00:00:00Z', 3650)).toThrow(
      InvalidTimeRangeError,
    )
  })

  test('feb29_leap_year_accepted', () => {
    // 2028 is a leap year — a real date; must NOT be rejected.
    expect(() =>
      validateTimeRange('2028-02-29T00:00:00Z', '2028-03-01T00:00:00Z', 3650),
    ).not.toThrow()
  })

  test('out_of_range_month_thirteen_rejected', () => {
    expect(() => validateTimeRange(F, '2026-13-01T00:00:00Z', 90)).toThrow(InvalidTimeRangeError)
  })

  test('both_malformed_throws', () => {
    expect(() => validateTimeRange('nope', 'also-nope', 90)).toThrow(InvalidTimeRangeError)
  })
})

describe('rtp_service_compute_users', () => {
  const body = { from: '2026-01-01T00:00:00Z', to: '2026-01-08T00:00:00Z' }

  test('limit_defaults_to_50_when_absent', async () => {
    vi.mocked(actionsRepo.findRtpByUser).mockResolvedValue([])
    await computeRtpUsers(fakeDb, cfg, body)
    expect(actionsRepo.findRtpByUser).toHaveBeenCalledWith(
      fakeDb,
      expect.objectContaining({ limit: 50 }),
    )
  })

  test('next_cursor_null_when_short_page', async () => {
    vi.mocked(actionsRepo.findRtpByUser).mockResolvedValue([userRow()])
    const res = await computeRtpUsers(fakeDb, cfg, { ...body, limit: 10 })
    expect(res.next_cursor).toBeNull()
    expect(res.items).toHaveLength(1)
  })

  test('next_cursor_encoded_when_full_page_and_round_trips', async () => {
    vi.mocked(actionsRepo.findRtpByUser).mockResolvedValue([
      userRow({ user_id: 'a', currency: 'USD' }),
      userRow({ user_id: 'b', currency: 'EUR' }),
    ])
    const res = await computeRtpUsers(fakeDb, cfg, { ...body, limit: 2 })
    expect(res.next_cursor).not.toBeNull()
    expect(decodeCursor(res.next_cursor as string)).toEqual({
      userId: 'b',
      currency: 'EUR',
    })
  })

  test('cursor_in_body_is_decoded_and_passed_to_repo', async () => {
    vi.mocked(actionsRepo.findRtpByUser).mockResolvedValue([])
    const c = encodeCursor('last-user', 'GBP')
    await computeRtpUsers(fakeDb, cfg, { ...body, cursor: c })
    expect(actionsRepo.findRtpByUser).toHaveBeenCalledWith(
      fakeDb,
      expect.objectContaining({ cursor: { userId: 'last-user', currency: 'GBP' } }),
    )
  })

  test('invalid_time_range_throws_before_repo_called', async () => {
    vi.mocked(actionsRepo.findRtpByUser).mockResolvedValue([])
    await expect(computeRtpUsers(fakeDb, cfg, { from: body.to, to: body.from })).rejects.toThrow(
      InvalidTimeRangeError,
    )
    expect(actionsRepo.findRtpByUser).not.toHaveBeenCalled()
  })

  test('invalid_cursor_throws_before_repo_called', async () => {
    vi.mocked(actionsRepo.findRtpByUser).mockResolvedValue([])
    await expect(computeRtpUsers(fakeDb, cfg, { ...body, cursor: '!!!bad' })).rejects.toThrow(
      InvalidCursorError,
    )
    expect(actionsRepo.findRtpByUser).not.toHaveBeenCalled()
  })

  test('forwards_currency_and_user_ids_filters_to_repo', async () => {
    vi.mocked(actionsRepo.findRtpByUser).mockResolvedValue([])
    await computeRtpUsers(fakeDb, cfg, {
      ...body,
      currency: 'USD',
      user_ids: ['u1', 'u2'],
    })
    expect(actionsRepo.findRtpByUser).toHaveBeenCalledWith(
      fakeDb,
      expect.objectContaining({ currency: 'USD', userIds: ['u1', 'u2'] }),
    )
  })
})

describe('rtp_service_compute_casino', () => {
  const body = { from: '2026-01-01T00:00:00Z', to: '2026-01-08T00:00:00Z' }

  test('returns_items_with_next_cursor_null', async () => {
    const { user_id: _drop, ...casinoRow } = userRow()
    vi.mocked(actionsRepo.findRtpCasino).mockResolvedValue([casinoRow])
    const res = await computeRtpCasino(fakeDb, cfg, { ...body, currency: 'USD' })
    expect(res.next_cursor).toBeNull()
    expect(res.items).toEqual([casinoRow])
    expect(actionsRepo.findRtpCasino).toHaveBeenCalledWith(
      fakeDb,
      expect.objectContaining({ currency: 'USD' }),
    )
  })

  test('invalid_time_range_throws_before_repo_called', async () => {
    vi.mocked(actionsRepo.findRtpCasino).mockResolvedValue([])
    await expect(computeRtpCasino(fakeDb, cfg, { from: body.to, to: body.from })).rejects.toThrow(
      InvalidTimeRangeError,
    )
    expect(actionsRepo.findRtpCasino).not.toHaveBeenCalled()
  })
})
