-- audit-1 FIX 4: wallet ledger-integrity invariant — no negative amount ever
-- persisted. chk_action_amount_when_bet_win and chk_rollback_has_original_
-- action_id are intentionally NOT re-added here: 0000_initial.sql already
-- deployed them (re-adding on any migrated DB fails 42710 duplicate_object).
-- schema.ts declares all three so future `drizzle-kit generate` stays
-- drift-free; this migration adds only the one new constraint. A fresh DB
-- ends with all three (0000 → 2, 0001 → +1), matching 0001_snapshot.json.
ALTER TABLE "actions" ADD CONSTRAINT "chk_amount_non_negative" CHECK ("amount" IS NULL OR "amount" >= 0);
