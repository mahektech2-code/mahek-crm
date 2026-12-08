-- Wati's monthly API quota, split by purpose so background reads can be capped
-- without touching sends. See lib/engines/wati-budget.ts.
CREATE TABLE IF NOT EXISTS "wati_usage" (
  "day" date NOT NULL,
  "purpose" text NOT NULL,
  "calls" integer DEFAULT 0 NOT NULL,
  "failures" integer DEFAULT 0 NOT NULL,
  "refused" integer DEFAULT 0 NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "wati_usage_day_purpose_pk" PRIMARY KEY ("day", "purpose")
);
--> statement-breakpoint
-- The tick safety net asks Wati about a message once, not every hour.
ALTER TABLE "wa_messages" ADD COLUMN IF NOT EXISTS "receipt_checked_at" timestamp with time zone;
