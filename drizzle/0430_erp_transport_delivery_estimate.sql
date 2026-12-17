-- How long this road usually takes, worked out once as the consignment goes on
-- the road and kept: the average days, the day that puts it, and what it was
-- worked out from (so a corrected LR date or transporter works it out again).
-- Separate from "expected_delivery_on", which a person types and the customer is told.
ALTER TABLE "erp_transports" ADD COLUMN IF NOT EXISTS "avg_delivery_days" double precision;
--> statement-breakpoint
ALTER TABLE "erp_transports" ADD COLUMN IF NOT EXISTS "expected_calc_on" date;
--> statement-breakpoint
ALTER TABLE "erp_transports" ADD COLUMN IF NOT EXISTS "estimate_basis" text;
