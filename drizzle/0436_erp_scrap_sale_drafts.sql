-- A scrap sale can be saved as a draft (no stock, nothing owed) until its Tally bill or delivery
-- challan is known, keeps that document's date, and cash records who collected it.
ALTER TABLE "erp_scrap_sales" ADD COLUMN IF NOT EXISTS "ref_date" date;--> statement-breakpoint
ALTER TABLE "erp_scrap_sales" DROP CONSTRAINT IF EXISTS "erp_scrap_sales_status_check";--> statement-breakpoint
ALTER TABLE "erp_scrap_sales" ADD CONSTRAINT "erp_scrap_sales_status_check" CHECK ("status" in ('draft', 'confirmed', 'cancelled'));--> statement-breakpoint
ALTER TABLE "erp_cash_receipts" ADD COLUMN IF NOT EXISTS "collected_by" text;
