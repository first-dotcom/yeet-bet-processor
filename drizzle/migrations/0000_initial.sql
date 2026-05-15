CREATE TYPE "public"."action_status" AS ENUM('applied', 'rejected', 'rolled_back', 'pre_rollback_pending', 'noop_matched_pre_rollback');--> statement-breakpoint
CREATE TYPE "public"."action_type" AS ENUM('bet', 'win', 'rollback');--> statement-breakpoint
CREATE TABLE "accounts" (
	"user_id" text NOT NULL,
	"currency" text NOT NULL,
	"balance" bigint NOT NULL,
	CONSTRAINT "accounts_user_id_currency_pk" PRIMARY KEY("user_id","currency")
);
--> statement-breakpoint
CREATE TABLE "actions" (
	"action_id" uuid PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"currency" text NOT NULL,
	"action_type" "action_type" NOT NULL,
	"amount" bigint,
	"game" text NOT NULL,
	"game_id" text NOT NULL,
	"finished" boolean,
	"original_action_id" uuid,
	"status" "action_status" NOT NULL,
	"error_code" smallint,
	"tx_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "actions" ADD CONSTRAINT "fk_actions_account" FOREIGN KEY ("user_id","currency") REFERENCES "public"."accounts"("user_id","currency") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "actions_user_currency_idx" ON "actions" USING btree ("user_id","currency");--> statement-breakpoint
CREATE INDEX "actions_created_at_idx" ON "actions" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "actions_game_id_idx" ON "actions" USING btree ("game_id");--> statement-breakpoint
CREATE INDEX "actions_original_action_id_idx" ON "actions" USING btree ("original_action_id");--> statement-breakpoint
CREATE INDEX "actions_action_type_status_created_idx" ON "actions" USING btree ("action_type","status","created_at");--> statement-breakpoint
ALTER TABLE "actions" ADD CONSTRAINT "chk_action_amount_when_bet_win" CHECK ("action_type" = 'rollback' OR "amount" IS NOT NULL);--> statement-breakpoint
ALTER TABLE "actions" ADD CONSTRAINT "chk_rollback_has_original_action_id" CHECK ("action_type" <> 'rollback' OR "original_action_id" IS NOT NULL);