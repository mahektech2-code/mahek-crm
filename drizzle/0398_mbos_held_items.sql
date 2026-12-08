-- What a rule would have refused from a handset, kept for the office rather
-- than bounced back to a phone nobody in the office can see. See the comment
-- on `mbosHeldItems` in src/db/schema.ts.
CREATE TABLE IF NOT EXISTS "mbos_held_items" (
  "id" text PRIMARY KEY NOT NULL,
  "idempotency_key" text NOT NULL,
  "device_id" text,
  "user_id" text NOT NULL REFERENCES "users"("id"),
  "entity_type" text NOT NULL,
  "entity_id" text NOT NULL,
  "op" text NOT NULL,
  "item" jsonb NOT NULL,
  "customer_id" text,
  "code" text NOT NULL,
  "message" text NOT NULL,
  "held_behind" text,
  "status" text DEFAULT 'held' NOT NULL,
  "held_at" timestamp with time zone DEFAULT now() NOT NULL,
  "last_tried_at" timestamp with time zone DEFAULT now() NOT NULL,
  "resolved_at" timestamp with time zone,
  "resolved_by_id" text REFERENCES "users"("id"),
  "resolution_note" text
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "mbos_held_items_key" ON "mbos_held_items" ("idempotency_key");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "mbos_held_items_status_idx" ON "mbos_held_items" ("status","held_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "mbos_held_items_entity_idx" ON "mbos_held_items" ("entity_id");
