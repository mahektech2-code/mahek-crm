-- WHO HOLDS THE COMPANY'S CASH, and where it came from.
--
-- One ledger still: `erp_money_txns`. A row that takes cash out of a cash or
-- petty cash account now says whose hands it left (`from_holder_id`), one that
-- puts cash in says whose hands it went into (`to_holder_id`), and both say
-- which cash it is (`cash_source`). Null source: nobody recorded it. Null
-- holder: not with a named person. Neither is guessed for an older row.
--
-- `handover` is cash passed from one person to another: the same account on
-- both sides, so no account's balance and no total moves.
ALTER TABLE "erp_money_txns" ADD COLUMN "from_holder_id" text;--> statement-breakpoint
ALTER TABLE "erp_money_txns" ADD COLUMN "to_holder_id" text;--> statement-breakpoint
ALTER TABLE "erp_money_txns" ADD COLUMN "cash_source" text;--> statement-breakpoint
ALTER TABLE "erp_money_txns" ADD CONSTRAINT "erp_money_txns_from_holder_id_users_id_fk" FOREIGN KEY ("from_holder_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "erp_money_txns" ADD CONSTRAINT "erp_money_txns_to_holder_id_users_id_fk" FOREIGN KEY ("to_holder_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "erp_money_txns_from_holder_idx" ON "erp_money_txns" USING btree ("from_holder_id");--> statement-breakpoint
CREATE INDEX "erp_money_txns_to_holder_idx" ON "erp_money_txns" USING btree ("to_holder_id");--> statement-breakpoint
ALTER TABLE "erp_money_txns" DROP CONSTRAINT "erp_money_txns_kind_check";--> statement-breakpoint
ALTER TABLE "erp_money_txns" ADD CONSTRAINT "erp_money_txns_kind_check" CHECK ("erp_money_txns"."kind" in ('expense', 'receipt', 'transfer', 'advance', 'advance_return', 'advance_topup', 'handover'));--> statement-breakpoint
ALTER TABLE "erp_money_txns" ADD CONSTRAINT "erp_money_txns_cash_source_check" CHECK ("erp_money_txns"."cash_source" is null or "erp_money_txns"."cash_source" in ('withdrawal', 'collection'));--> statement-breakpoint
ALTER TABLE "erp_money_txns" ADD CONSTRAINT "erp_money_txns_handover_check" CHECK ("erp_money_txns"."kind" <> 'handover' or ("erp_money_txns"."from_account_id" is not null and "erp_money_txns"."to_account_id" is not null and "erp_money_txns"."from_account_id" = "erp_money_txns"."to_account_id" and "erp_money_txns"."to_holder_id" is not null and "erp_money_txns"."from_holder_id" is distinct from "erp_money_txns"."to_holder_id"));--> statement-breakpoint
-- WHAT THE OLDER ROWS THEMSELVES SAY. Money moved out of a bank into cash is a
-- withdrawal; cash received from a customer, a named payer or a scrap buyer is
-- a collection.
UPDATE "erp_money_txns" t SET "cash_source" = 'withdrawal'
  FROM "erp_money_accounts" fa, "erp_money_accounts" ta
 WHERE t."kind" = 'transfer' AND fa."id" = t."from_account_id" AND ta."id" = t."to_account_id" AND fa."kind" = 'bank' AND ta."kind" <> 'bank';--> statement-breakpoint
UPDATE "erp_money_txns" t SET "cash_source" = 'collection'
  FROM "erp_money_accounts" ta
 WHERE t."kind" = 'receipt' AND ta."id" = t."to_account_id" AND ta."kind" <> 'bank';--> statement-breakpoint
-- Paid onward from one of those, by its own link.
UPDATE "erp_money_txns" t SET "cash_source" = s."cash_source"
  FROM "erp_money_txns" s, "erp_money_accounts" fa
 WHERE s."id" = t."source_txn_id" AND s."cash_source" IS NOT NULL AND t."cash_source" IS NULL AND fa."id" = t."from_account_id" AND fa."kind" <> 'bank';--> statement-breakpoint
-- An advance the dialog marked as given out of a customer's cash.
UPDATE "erp_money_txns" t SET "cash_source" = 'collection'
  FROM "erp_money_accounts" fa
 WHERE t."kind" = 'advance' AND t."note" LIKE 'From customer cash TXN-%' AND fa."id" = t."from_account_id" AND fa."kind" <> 'bank';--> statement-breakpoint
-- The unspent part of an advance, back in cash: the cash it was given from.
UPDATE "erp_money_txns" t SET "cash_source" = CASE WHEN ga."kind" = 'bank' THEN 'withdrawal' ELSE g."cash_source" END
  FROM "erp_money_txns" g, "erp_money_accounts" ga, "erp_money_accounts" ta
 WHERE t."kind" = 'advance_return' AND g."advance_id" = t."advance_id" AND g."kind" = 'advance' AND ga."id" = g."from_account_id" AND ta."id" = t."to_account_id" AND ta."kind" <> 'bank';
