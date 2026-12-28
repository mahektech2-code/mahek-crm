ALTER TABLE "mbos_tours" ADD COLUMN IF NOT EXISTS "started_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "mbos_tours" ADD COLUMN IF NOT EXISTS "ended_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "mbos_tours" ADD COLUMN IF NOT EXISTS "times_set_by_id" text REFERENCES "users"("id");--> statement-breakpoint
ALTER TABLE "mbos_tours" ADD COLUMN IF NOT EXISTS "times_set_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "mbos_attendance_days" ADD COLUMN IF NOT EXISTS "night_halt_hotel" text;
