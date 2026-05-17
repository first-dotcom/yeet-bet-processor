-- phase d 1/3: accounts balance-integrity invariant — the spec hard rule
-- "balance must never go negative", enforced at the DB layer as the last line
-- of defense. The application already prevents it (wallet.service FOR UPDATE +
-- Pass 1/Pass 2); this is defense-in-depth, symmetric with 0001's
-- chk_amount_non_negative on actions.amount. schema.ts declares the constraint
-- (D43 §4 canonical source) so future `drizzle-kit generate` stays drift-free;
-- this migration adds only the one new constraint (0004_snapshot.json matches).
ALTER TABLE "accounts" ADD CONSTRAINT "chk_account_balance_non_negative" CHECK ("balance" >= 0);