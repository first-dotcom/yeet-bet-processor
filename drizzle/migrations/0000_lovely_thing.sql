CREATE TABLE "accounts" (
	"user_id" text NOT NULL,
	"currency" text NOT NULL,
	"balance" bigint NOT NULL,
	CONSTRAINT "accounts_user_id_currency_pk" PRIMARY KEY("user_id","currency")
);
