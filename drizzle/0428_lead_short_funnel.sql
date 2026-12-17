-- The short lead funnel: negotiations as their own repeatable record, delivery
-- instructions on an order, and the mark that a Prospect asked to order now.
-- Additive only: no existing row or column is changed.
CREATE TABLE IF NOT EXISTS "lead_negotiations" (
	"id" text PRIMARY KEY NOT NULL,
	"customer_id" text NOT NULL REFERENCES "customers"("id") ON DELETE cascade,
	"product" text NOT NULL,
	"offered_price_paise" bigint NOT NULL,
	"requested_credit" text,
	"delivery_discussion" text,
	"objections" text,
	"outcome" text NOT NULL,
	"next_follow_up" date,
	"created_by_id" text REFERENCES "users"("id") ON DELETE set null,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "lead_negotiations_customer_idx" ON "lead_negotiations" ("customer_id", "created_at");
--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "delivery_instructions" text;
--> statement-breakpoint
ALTER TABLE "customers" ADD COLUMN IF NOT EXISTS "lead_fast_track" boolean DEFAULT false NOT NULL;
