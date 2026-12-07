-- How each bill was confirmed: created in Tally by MahekOne, or made there by
-- hand and its number typed — and, by hand where Create was the default, why.
-- See "Two ways to confirm" in docs/agents/tally.md.
ALTER TABLE "erp_bill_requests" ADD COLUMN "made_in" text;--> statement-breakpoint
ALTER TABLE "erp_bill_requests" ADD COLUMN "hand_reason" text;--> statement-breakpoint
ALTER TABLE "erp_bill_requests" ADD CONSTRAINT "erp_bill_requests_made_in_check" CHECK ("erp_bill_requests"."made_in" is null or "erp_bill_requests"."made_in" in ('tally', 'hand'));
