ALTER TABLE "erp_customer_returns" ADD COLUMN IF NOT EXISTS "transport_cost_paise" bigint NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE "erp_customer_returns" ADD COLUMN IF NOT EXISTS "transport_note" text;
--> statement-breakpoint
ALTER TABLE "erp_customer_returns" DROP CONSTRAINT IF EXISTS "erp_customer_returns_transport_check";
--> statement-breakpoint
ALTER TABLE "erp_customer_returns" ADD CONSTRAINT "erp_customer_returns_transport_check" CHECK ("transport_cost_paise" >= 0);
--> statement-breakpoint
-- A return's transport is part of lot cost, so these tables now move what is derived from the ledgers.
DROP TRIGGER IF EXISTS erp_ledger_tick ON "erp_customer_returns";
--> statement-breakpoint
CREATE TRIGGER erp_ledger_tick AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON "erp_customer_returns" FOR EACH STATEMENT EXECUTE FUNCTION erp_ledger_tick();
--> statement-breakpoint
DROP TRIGGER IF EXISTS erp_ledger_tick ON "erp_return_dispositions";
--> statement-breakpoint
CREATE TRIGGER erp_ledger_tick AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON "erp_return_dispositions" FOR EACH STATEMENT EXECUTE FUNCTION erp_ledger_tick();
--> statement-breakpoint
DROP TRIGGER IF EXISTS erp_ledger_tick ON "erp_rework_orders";
--> statement-breakpoint
CREATE TRIGGER erp_ledger_tick AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON "erp_rework_orders" FOR EACH STATEMENT EXECUTE FUNCTION erp_ledger_tick();
