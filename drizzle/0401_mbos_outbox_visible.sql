-- The outbox on the phone, reported to the office, and the records the server
-- could not save, counted until they are held. See `mbosDevices.outboxUnsent`
-- and `mbosSyncFailures` in src/db/schema.ts.
ALTER TABLE "mbos_devices" ADD COLUMN IF NOT EXISTS "outbox_unsent" integer;
--> statement-breakpoint
ALTER TABLE "mbos_devices" ADD COLUMN IF NOT EXISTS "outbox_oldest_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "mbos_devices" ADD COLUMN IF NOT EXISTS "outbox_stuck" integer;
--> statement-breakpoint
ALTER TABLE "mbos_devices" ADD COLUMN IF NOT EXISTS "outbox_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "mbos_devices" ADD COLUMN IF NOT EXISTS "outbox_woken_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "mbos_devices" ADD COLUMN IF NOT EXISTS "outbox_alerted_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "mbos_devices" ADD COLUMN IF NOT EXISTS "outbox_courier_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "mbos_devices" DROP CONSTRAINT IF EXISTS "mbos_devices_outbox_dated";
--> statement-breakpoint
ALTER TABLE "mbos_devices" ADD CONSTRAINT "mbos_devices_outbox_dated" CHECK ("outbox_unsent" is null or "outbox_at" is not null);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "mbos_sync_failures" (
  "idempotency_key" text PRIMARY KEY NOT NULL,
  "user_id" text NOT NULL REFERENCES "users"("id"),
  "device_id" text,
  "entity_type" text NOT NULL,
  "entity_id" text NOT NULL,
  "kind" text NOT NULL,
  "failures" integer DEFAULT 1 NOT NULL,
  "first_failed_at" timestamp with time zone DEFAULT now() NOT NULL,
  "last_failed_at" timestamp with time zone DEFAULT now() NOT NULL,
  "last_message" text NOT NULL
);
