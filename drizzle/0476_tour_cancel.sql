ALTER TABLE "mbos_tours" ADD COLUMN IF NOT EXISTS "cancelled_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "mbos_tours" ADD COLUMN IF NOT EXISTS "cancelled_by_id" text REFERENCES "users"("id");--> statement-breakpoint
ALTER TABLE "mbos_tours" ADD COLUMN IF NOT EXISTS "cancel_reason" text;
