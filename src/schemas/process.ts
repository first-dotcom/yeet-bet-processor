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

// Win mirrors bet structurally; only the `action` literal differs (spec §2.1,
// scenarios D/F). No game_id/finished per action — envelope-level only.
export const WinActionSchema = Type.Object(
  {
    action: Type.Literal('win'),
    amount: Amount,
    action_id: Uuid,
  },
  { additionalProperties: false },
)
export type WinActionInput = Static<typeof WinActionSchema>

// b4-redux: 2-way disjoint union (proven mechanism — b3-redux ships a working
// Type.Union envelope under the same Ajv config: removeAdditional:false,
// coerceTypes:false, allErrors:false). Branches are disjoint by the `action`
// literal; each is additionalProperties:false so an unknown action type or any
// extra field matches no branch → 400. b5-redux adds RollbackActionSchema.
export const ActionSchema = Type.Union([BetActionSchema, WinActionSchema])
export type ActionInput = Static<typeof ActionSchema>

// Two disjoint envelope arms (proven Union pattern, D32/D38):
//
//  - ProcessEnvelope: actions present (≥1) ⇒ game/game_id REQUIRED, finished
//    OPTIONAL (D39: spec scenarios D/F/G-req1/H omit it; b3-redux wrongly
//    required it — see D38 Open #2 revision).
//  - BalanceLookupEnvelope: NO actions ⇒ only user_id+currency required;
//    game/game_id/finished tolerated-and-ignored (README §3 example).
//
// additionalProperties:false on each arm means: a request with `actions` but
// missing game/game_id matches neither arm (ProcessEnvelope needs them;
// BalanceLookupEnvelope forbids `actions`) → 400. `actions:[]` fails
// ProcessEnvelope's minItems:1 and BalanceLookupEnvelope's additionalProperties
// → 400 (locked: empty array is a client error, not a lookup).
const ProcessEnvelope = Type.Object(
  {
    user_id: UserId,
    currency: Currency,
    game: Game,
    game_id: GameId,
    finished: Type.Optional(Type.Boolean()),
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
