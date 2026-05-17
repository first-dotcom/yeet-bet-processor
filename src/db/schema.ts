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
  (t) => [
    primaryKey({ columns: [t.userId, t.currency] }),
    check('chk_account_balance_non_negative', sql`"balance" >= 0`),
  ],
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

// D46 (+ hourly-bucket amendment) — RTP rollup tables. Maintained
// ASYNCHRONOUSLY by the scheduled single-writer refresh worker (later D46
// tasks). They pre-aggregate the slow full-window RTP scans into per-bucket
// rows so the casino/unfiltered reports become O(buckets) instead of O(rows).
//
// BUCKET GRANULARITY = UTC HOUR. The D46 re-benchmark proved the worst-case
// window extending into the still-being-written current day forced a ~24h raw
// `actions` re-aggregate (the D19 adversarial miss). Shrinking the rollup
// bucket from a calendar DAY to a UTC HOUR cuts that worst-case raw tail ~24×.
//
// CRITICAL CONSISTENCY CONTRACT (reconciliation gate — A2/A3/A4 MUST agree):
// `bucket` = the UTC hour-start instant of each row's bucket. The worker (A2)
// writes it as `date_trunc('hour', created_at AT TIME ZONE 'UTC') AT TIME
// ZONE 'UTC'`; the slice helper (A3) emits UTC-hour-aligned `timestamptz`
// bounds; the read overlay (A4) compares interior buckets against those same
// aligned values. If any of the three disagree on the hour-start definition,
// the overlay silently double-counts or drops a boundary bucket. This task
// only DEFINES the column as `timestamptz NOT NULL` (no default — the worker
// always supplies it explicitly).
//
// Naming: `_bucket` (not `_hourly`) is deliberate — the slice helper is being
// generalized to a configurable bucket size and sub-hourly is a documented
// fallback (D46 amendment fallback F). The name must not lie if granularity
// changes.
//
// schema.ts stays the canonical source — every column/default/PK/CHECK/index
// drizzle CAN model is declared here so `drizzle-kit generate` stays
// drift-free (D43 sub-4). The only curated migration-SQL addition is the
// rtp_refresh_state singleton seed row (DATA, invisible to drizzle's snapshot
// — same discipline as 0001/0002).

// Per-(user,currency,UTC-bucket) rollup. PK (user_id, currency, bucket);
// the (currency, bucket) index serves the casino rollup's per-bucket scan /
// currency filter.
export const rtpUserBucket = pgTable(
  'rtp_user_bucket',
  {
    userId: text('user_id').notNull(),
    currency: text('currency').notNull(),
    // bucket = UTC hour-start instant; worker/overlay/slice-helper MUST agree
    // (reconciliation gate). No default — the worker always supplies it.
    bucket: timestamp('bucket', { withTimezone: true }).notNull(),
    totalBet: bigint('total_bet', { mode: 'bigint' }).notNull().default(sql`0`),
    totalWin: bigint('total_win', { mode: 'bigint' }).notNull().default(sql`0`),
    rounds: bigint('rounds', { mode: 'bigint' }).notNull().default(sql`0`),
    rolledBackBetTotal: bigint('rolled_back_bet_total', { mode: 'bigint' })
      .notNull()
      .default(sql`0`),
    rolledBackWinTotal: bigint('rolled_back_win_total', { mode: 'bigint' })
      .notNull()
      .default(sql`0`),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.currency, t.bucket] }),
    index('rtp_user_bucket_currency_bucket_idx').on(t.currency, t.bucket),
    check(
      'chk_rtp_user_bucket_nonneg',
      sql`"total_bet" >= 0 AND "total_win" >= 0 AND "rounds" >= 0 AND "rolled_back_bet_total" >= 0 AND "rolled_back_win_total" >= 0`,
    ),
  ],
)

// Casino-wide per-(currency,UTC-bucket) rollup. One row per (currency,
// bucket) — the casino report sums these across the window (O(buckets)).
// PK-only (no secondary index): the PK (currency, bucket) already covers the
// windowed scan, matching the original casino-table rationale.
export const rtpCasinoBucket = pgTable(
  'rtp_casino_bucket',
  {
    currency: text('currency').notNull(),
    // bucket = UTC hour-start instant; worker/overlay/slice-helper MUST agree
    // (reconciliation gate). No default — the worker always supplies it.
    bucket: timestamp('bucket', { withTimezone: true }).notNull(),
    totalBet: bigint('total_bet', { mode: 'bigint' }).notNull().default(sql`0`),
    totalWin: bigint('total_win', { mode: 'bigint' }).notNull().default(sql`0`),
    rounds: bigint('rounds', { mode: 'bigint' }).notNull().default(sql`0`),
    rolledBackBetTotal: bigint('rolled_back_bet_total', { mode: 'bigint' })
      .notNull()
      .default(sql`0`),
    rolledBackWinTotal: bigint('rolled_back_win_total', { mode: 'bigint' })
      .notNull()
      .default(sql`0`),
  },
  (t) => [
    primaryKey({ columns: [t.currency, t.bucket] }),
    check(
      'chk_rtp_casino_bucket_nonneg',
      sql`"total_bet" >= 0 AND "total_win" >= 0 AND "rounds" >= 0 AND "rolled_back_bet_total" >= 0 AND "rolled_back_win_total" >= 0`,
    ),
  ],
)

// Single-row refresh-state ledger for the worker. id is pinned to 1 by the
// chk_rtp_refresh_state_singleton CHECK (one row only). `cutoff` is the
// high-water mark of already-rolled-up actions; `backfilled` flips true once
// the initial historical backfill completes. The singleton seed row
// (id = 1) is inserted as curated DATA in the migration.
export const rtpRefreshState = pgTable(
  'rtp_refresh_state',
  {
    id: smallint('id').primaryKey(),
    cutoff: timestamp('cutoff', { withTimezone: true })
      .notNull()
      .default(sql`'1970-01-01 00:00:00+00'`),
    lastRefreshAt: timestamp('last_refresh_at', { withTimezone: true }),
    backfilled: boolean('backfilled').notNull().default(false),
  },
  () => [check('chk_rtp_refresh_state_singleton', sql`"id" = 1`)],
)
