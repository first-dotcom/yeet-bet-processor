import { sql } from 'drizzle-orm'
import {
  bigint,
  boolean,
  check,
  foreignKey,
  index,
  pgEnum,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core'

export const accounts = pgTable(
  'accounts',
  {
    userId: text('user_id').notNull(),
    currency: text('currency').notNull(),
    balance: bigint('balance', { mode: 'bigint' }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.currency] })],
)

// All five statuses declared now; b3-redux only writes 'applied' / 'rejected'.
// b5-redux activates rolled_back / pre_rollback_pending / noop_matched_pre_rollback.
export const actionStatusEnum = pgEnum('action_status', [
  'applied',
  'rejected',
  'rolled_back',
  'pre_rollback_pending',
  'noop_matched_pre_rollback',
])

// All three types declared now; b3-redux only writes 'bet'.
export const actionTypeEnum = pgEnum('action_type', ['bet', 'win', 'rollback'])

export const actions = pgTable(
  'actions',
  {
    actionId: uuid('action_id').primaryKey(),
    userId: text('user_id').notNull(),
    currency: text('currency').notNull(),
    actionType: actionTypeEnum('action_type').notNull(),
    // NULLABLE per Q3 — pre_rollback_pending rows (b5-redux) have NULL amount.
    // CHECK (action_type='rollback' OR amount IS NOT NULL) enforces bet/win
    // always carry an amount (added in the migration SQL).
    amount: bigint('amount', { mode: 'bigint' }),
    // Envelope-level fields denormalized per Q2/D38.
    game: text('game').notNull(),
    gameId: text('game_id').notNull(), // opaque string, NOT uuid
    finished: boolean('finished'),
    originalActionId: uuid('original_action_id'), // set on rollback rows (b5-redux)
    status: actionStatusEnum('status').notNull(),
    errorCode: smallint('error_code'),
    txId: uuid('tx_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      columns: [t.userId, t.currency],
      foreignColumns: [accounts.userId, accounts.currency],
      name: 'fk_actions_account',
    }),
    index('actions_user_currency_idx').on(t.userId, t.currency),
    index('actions_created_at_idx').on(t.createdAt),
    index('actions_game_id_idx').on(t.gameId),
    index('actions_original_action_id_idx').on(t.originalActionId),
    // RTP query prep (D6/D37): COUNT(DISTINCT game_id) WHERE bet AND applied
    // in a created_at window.
    index('actions_action_type_status_created_idx').on(t.actionType, t.status, t.createdAt),
    // D44 §13 — RTP partial COVERING index. drizzle-orm 0.44's IndexBuilder
    // exposes no `.include()` (pg-core/indexes.d.ts: only concurrently/with/
    // where), so the `INCLUDE (action_type, status, amount, game_id)` clause
    // is hand-added in 0002_rtp_index.sql and intentionally NOT modeled here.
    // schema.ts stays canonical for everything drizzle CAN model (name,
    // columns, partial predicate) so `drizzle-kit generate` stays drift-free;
    // INCLUDE is invisible to drizzle's model and never re-emitted. Same
    // curated-migration-SQL discipline as 0001_amount_check.sql (D43 sub-4).
    index('actions_rtp_idx')
      .on(t.userId, t.currency, t.createdAt)
      .where(sql`"status" IN ('applied', 'rolled_back') AND "action_type" IN ('bet', 'win')`),
    // CHECK constraints (audit-1 FIX 4): declared here so schema.ts is the
    // single source of truth and future `drizzle-kit generate` runs do not
    // silently drop them. The first two predicates match 0000_initial.sql
    // byte-for-byte (they are ALREADY deployed by 0000 — the 0001 migration
    // adds ONLY chk_amount_non_negative). chk_amount_non_negative is the
    // wallet ledger-integrity invariant: no negative amount ever persisted.
    check(
      'chk_action_amount_when_bet_win',
      sql`"action_type" = 'rollback' OR "amount" IS NOT NULL`,
    ),
    check(
      'chk_rollback_has_original_action_id',
      sql`"action_type" <> 'rollback' OR "original_action_id" IS NOT NULL`,
    ),
    check('chk_amount_non_negative', sql`"amount" IS NULL OR "amount" >= 0`),
  ],
)
