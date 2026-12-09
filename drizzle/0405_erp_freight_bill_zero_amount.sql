-- A transporter's bill may be for ₹0. The amount check said "more than zero"; it now says "not
-- below zero". Nothing else about a bill changes, and no row is touched: every
-- bill already saved is above zero, so it satisfies the looser rule as it is.
-- The per-line table already allowed zero (`erp_freight_bill_lines_amount_check`).
ALTER TABLE "erp_freight_bills" DROP CONSTRAINT IF EXISTS "erp_freight_bills_amount_check";--> statement-breakpoint
ALTER TABLE "erp_freight_bills" ADD CONSTRAINT "erp_freight_bills_amount_check" CHECK ("amount_paise" >= 0);
