-- What the phone itself was doing while he worked: battery, network, signal,
-- carrier, ringer and Do Not Disturb, minute by minute, plus the phone's own
-- speed on each fix. Additive only. See `mbosPhoneReadings` in src/db/schema.ts.
CREATE TABLE IF NOT EXISTS "mbos_phone_readings" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
	"device_id" text,
	"at" timestamp with time zone NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"battery_percent" integer,
	"battery_charging" boolean,
	"network" text,
	"cell_gen" text,
	"signal_level" integer,
	"carrier" text,
	"ringer" text,
	"dnd" boolean,
	"from_device_state" boolean DEFAULT false NOT NULL
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "mbos_phone_readings_user_at_idx" ON "mbos_phone_readings" ("user_id", "at");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "mbos_phone_readings_user_at_key" ON "mbos_phone_readings" ("user_id", "at");--> statement-breakpoint
ALTER TABLE "mbos_positions" ADD COLUMN IF NOT EXISTS "speed_mps" double precision;--> statement-breakpoint
ALTER TABLE "mbos_devices" ADD COLUMN IF NOT EXISTS "ringer_mode" text;--> statement-breakpoint
ALTER TABLE "mbos_devices" ADD COLUMN IF NOT EXISTS "dnd" boolean;--> statement-breakpoint
ALTER TABLE "mbos_devices" ADD COLUMN IF NOT EXISTS "network" text;--> statement-breakpoint
ALTER TABLE "mbos_devices" ADD COLUMN IF NOT EXISTS "cell_gen" text;--> statement-breakpoint
ALTER TABLE "mbos_devices" ADD COLUMN IF NOT EXISTS "signal_level" integer;--> statement-breakpoint
ALTER TABLE "mbos_devices" ADD COLUMN IF NOT EXISTS "carrier" text;
