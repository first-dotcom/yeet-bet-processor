CREATE TABLE "rtp_casino_bucket" (
	"currency" text NOT NULL,
	"bucket" timestamp with time zone NOT NULL,
	"total_bet" bigint DEFAULT 0 NOT NULL,
	"total_win" bigint DEFAULT 0 NOT NULL,
	"rounds" bigint DEFAULT 0 NOT NULL,
	"rolled_back_bet_total" bigint DEFAULT 0 NOT NULL,
	"rolled_back_win_total" bigint DEFAULT 0 NOT NULL,
	CONSTRAINT "rtp_casino_bucket_currency_bucket_pk" PRIMARY KEY("currency","bucket"),
	CONSTRAINT "chk_rtp_casino_bucket_nonneg" CHECK ("total_bet" >= 0 AND "total_win" >= 0 AND "rounds" >= 0 AND "rolled_back_bet_total" >= 0 AND "rolled_back_win_total" >= 0)
);
--> statement-breakpoint
CREATE TABLE "rtp_refresh_state" (
	"id" smallint PRIMARY KEY NOT NULL,
	"cutoff" timestamp with time zone DEFAULT '1970-01-01 00:00:00+00' NOT NULL,
	"last_refresh_at" timestamp with time zone,
	"backfilled" boolean DEFAULT false NOT NULL,
	CONSTRAINT "chk_rtp_refresh_state_singleton" CHECK ("id" = 1)
);
--> statement-breakpoint
CREATE TABLE "rtp_user_bucket" (
	"user_id" text NOT NULL,
	"currency" text NOT NULL,
	"bucket" timestamp with time zone NOT NULL,
	"total_bet" bigint DEFAULT 0 NOT NULL,
	"total_win" bigint DEFAULT 0 NOT NULL,
	"rounds" bigint DEFAULT 0 NOT NULL,
	"rolled_back_bet_total" bigint DEFAULT 0 NOT NULL,
	"rolled_back_win_total" bigint DEFAULT 0 NOT NULL,
	CONSTRAINT "rtp_user_bucket_user_id_currency_bucket_pk" PRIMARY KEY("user_id","currency","bucket"),
	CONSTRAINT "chk_rtp_user_bucket_nonneg" CHECK ("total_bet" >= 0 AND "total_win" >= 0 AND "rounds" >= 0 AND "rolled_back_bet_total" >= 0 AND "rolled_back_win_total" >= 0)
);
--> statement-breakpoint
CREATE INDEX "rtp_user_bucket_currency_bucket_idx" ON "rtp_user_bucket" USING btree ("currency","bucket");--> statement-breakpoint
-- D46 — seed the rtp_refresh_state singleton. The worker reads/updates THIS
-- one row (id pinned to 1 by chk_rtp_refresh_state_singleton). This is DATA,
-- not schema: it is invisible to drizzle's snapshot model, so this curated
-- edit does NOT cause `drizzle-kit generate` drift (it stays "No schema
-- changes") — same curated-SQL discipline as 0001_amount_check.sql /
-- 0002_rtp_index.sql (D43 sub-4 / D46).
INSERT INTO "rtp_refresh_state" ("id") VALUES (1);