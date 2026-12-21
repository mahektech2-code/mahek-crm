-- The Submit for Verification step on a direct or third-party Prospect. All
-- three are nullable and nothing is backfilled: null held means the lead is
-- with its manager, exactly as before.
ALTER TABLE "customers" ADD COLUMN IF NOT EXISTS "lead_submit_held_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "customers" ADD COLUMN IF NOT EXISTS "lead_submitted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "customers" ADD COLUMN IF NOT EXISTS "lead_returned_at" timestamp with time zone;
