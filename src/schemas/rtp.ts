import { type Static, Type } from '@sinclair/typebox'
import { Currency, UserId } from './common.js'

// D44 sub-decision 2: strict ISO-8601 / RFC-3339.
//  - mandatory 'T' separator (no space form)
//  - mandatory explicit timezone (Z or ±HH:MM) — naive timestamps rejected
//  - optional 1–6-digit fractional seconds (PG microsecond precision)
//  - no ordinal-date / week-numbered / extended forms
// Character classes ([0-9], [.]) mirror the schemas/process.ts `Uuid` pattern
// style and sidestep JS-string backslash-escape ambiguity (`'\d'` collapses to
// `'d'` in a string literal). A regex-valid but impossible date (e.g.
// 2026-02-30) passes here and is caught downstream by the service-side
// new Date()/Number.isNaN guard + strict calendar check (D44 sub-decision 5).
//
// MIRROR: `src/services/rtp.service.ts` `ISO_CAPTURE` re-encodes this exact
// grammar with capture groups for the calendar guard. The duplication is
// deliberate (N1, phase-e self-audit): the two serve different purposes
// (boundary validation here vs field extraction there); a shared form would
// couple a validation string to a capturing regex for a small win. Keep the
// grammar in sync — any change here must mirror to ISO_CAPTURE and vice versa.
const ISO_8601_REGEX =
  '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]{1,6})?(Z|[+-][0-9]{2}:[0-9]{2})$'

const IsoTimestamp = Type.String({
  pattern: ISO_8601_REGEX,
  // "2026-01-01T00:00:00Z" = 20; ".999999+00:00" extends it — 35 is a safe cap.
  minLength: 20,
  maxLength: 35,
})

// Opaque, server-controlled base64url cursor (D44 sub-decision 10); bounded so
// a hostile oversized value is rejected at the schema before decode.
const RtpCursor = Type.String({ minLength: 1, maxLength: 1024 })

// Per-user RTP request. additionalProperties:false ⇒ any unknown field is a
// 400 at the boundary (Ajv removeAdditional:false/coerceTypes:false, D43).
// NO response schema (D44 sub-decision 6): the bigint sums must flow through
// the stringifyWithBigInt reply serializer, which a response schema bypasses.
export const RtpUsersRequestSchema = Type.Object(
  {
    from: IsoTimestamp,
    to: IsoTimestamp,
    currency: Type.Optional(Currency),
    user_ids: Type.Optional(Type.Array(UserId, { minItems: 1, maxItems: 100 })),
    cursor: Type.Optional(RtpCursor),
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
  },
  { additionalProperties: false },
)
export type RtpUsersRequest = Static<typeof RtpUsersRequestSchema>

// Casino-wide RTP request: no user_ids / cursor / limit (one row per currency,
// no pagination — D44 sub-decision 6/10).
export const RtpCasinoRequestSchema = Type.Object(
  {
    from: IsoTimestamp,
    to: IsoTimestamp,
    currency: Type.Optional(Currency),
  },
  { additionalProperties: false },
)
export type RtpCasinoRequest = Static<typeof RtpCasinoRequestSchema>
