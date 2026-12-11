-- The Add expense form asks a subcategory (from the Masters list "Expense
-- subcategory", written Category=Subcategory) and the HRMS department the
-- expense is for. Both nullable: every row already saved, and every expense
-- saved through any other form, simply has none. No row is touched.
ALTER TABLE "erp_money_txns" ADD COLUMN IF NOT EXISTS "subcategory" text;--> statement-breakpoint
ALTER TABLE "erp_money_txns" ADD COLUMN IF NOT EXISTS "department" text;
