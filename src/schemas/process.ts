import { type Static, Type } from '@sinclair/typebox'
import { Currency, UserId } from './common.js'

export const BalanceLookupRequest = Type.Object(
  {
    user_id: UserId,
    currency: Currency,
  },
  { additionalProperties: false },
)
export type BalanceLookupRequest = Static<typeof BalanceLookupRequest>

export const BalanceLookupResponse = Type.Object({
  balance: Type.Integer({ minimum: 0 }),
})
export type BalanceLookupResponse = Static<typeof BalanceLookupResponse>
