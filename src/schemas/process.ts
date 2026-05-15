import { type Static, Type } from '@sinclair/typebox'
import { Currency, UserId } from './common.js'

const Uuid = Type.String({
  pattern: '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$',
})

const Amount = Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })

// game_id is an OPAQUE string per spec — NOT a UUID (scenario F/H reuse it
// across requests). game is "provider:game" (e.g. "acceptance:test").
const GameId = Type.String({ minLength: 1 })
const Game = Type.String({ minLength: 1 })

export const BetActionSchema = Type.Object(
  {
    action: Type.Literal('bet'),
    amount: Amount,
    action_id: Uuid,
  },
  { additionalProperties: false },
)
export type BetActionInput = Static<typeof BetActionSchema>

// b3-redux: single action type. b4-redux widens ActionSchema to a Union with
// WinActionSchema; b5-redux adds RollbackActionSchema.
export const ActionSchema = BetActionSchema
export type ActionInput = Static<typeof ActionSchema>

// Two disjoint envelope arms (proven Union pattern, D32/D38):
//
//  - ProcessEnvelope: actions present (≥1) ⇒ game/game_id/finished REQUIRED.
//  - BalanceLookupEnvelope: NO actions ⇒ only user_id+currency required;
//    game/game_id/finished tolerated-and-ignored (README §3 example).
//
// additionalProperties:false on each arm means: a request with `actions` but
// missing envelope fields matches neither arm (ProcessEnvelope needs the
// envelope; BalanceLookupEnvelope forbids `actions`) → 400. `actions:[]` fails
// ProcessEnvelope's minItems:1 and BalanceLookupEnvelope's additionalProperties
// → 400 (locked: empty array is a client error, not a lookup).
const ProcessEnvelope = Type.Object(
  {
    user_id: UserId,
    currency: Currency,
    game: Game,
    game_id: GameId,
    finished: Type.Boolean(),
    actions: Type.Array(ActionSchema, { minItems: 1 }),
  },
  { additionalProperties: false },
)
export type ProcessEnvelope = Static<typeof ProcessEnvelope>

const BalanceLookupEnvelope = Type.Object(
  {
    user_id: UserId,
    currency: Currency,
    game: Type.Optional(Game),
    game_id: Type.Optional(GameId),
    finished: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
)
export type BalanceLookupEnvelope = Static<typeof BalanceLookupEnvelope>

export const ProcessRequest = Type.Union([ProcessEnvelope, BalanceLookupEnvelope])
export type ProcessRequest = Static<typeof ProcessRequest>
