-- Outstation mode. An approved tour that has not ended lets his working day
-- stay open past midnight (mbos.attendance.tourMaxDayHours), expects him away
-- from base, and asks at punch-out how the day ends. Additive only: nothing
-- existing moves.
ALTER TABLE "mbos_tours" ADD COLUMN IF NOT EXISTS "nights" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "mbos_tours" ADD COLUMN IF NOT EXISTS "travel_mode" text;--> statement-breakpoint
ALTER TABLE "mbos_tours" ADD COLUMN IF NOT EXISTS "proposed_by_id" text;--> statement-breakpoint
ALTER TABLE "mbos_tours" ADD COLUMN IF NOT EXISTS "ended_on" date;--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "mbos_tours" ADD CONSTRAINT "mbos_tours_proposed_by_id_users_id_fk" FOREIGN KEY ("proposed_by_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;--> statement-breakpoint
ALTER TABLE "mbos_attendance_days" ADD COLUMN IF NOT EXISTS "day_end" text;--> statement-breakpoint
ALTER TABLE "mbos_attendance_days" ADD COLUMN IF NOT EXISTS "night_halt_city" text;--> statement-breakpoint
ALTER TABLE "mbos_attendance_days" ADD COLUMN IF NOT EXISTS "tour_id" text;--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "mbos_attendance_days" ADD CONSTRAINT "mbos_attendance_days_tour_id_mbos_tours_id_fk" FOREIGN KEY ("tour_id") REFERENCES "public"."mbos_tours"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
