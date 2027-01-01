-- OUTSTATION TOUR EXPENSES: night halt types, advances, payments, HR's final
-- approval, and effective dates on expense policy versions. Additive only; no
-- existing expense is repriced (the new rules wait for mbos.tours.rulesFrom).
ALTER TABLE "mbos_expenses" ADD COLUMN IF NOT EXISTS "settlement_tour_id" text;--> statement-breakpoint
ALTER TABLE "mbos_expenses" ADD COLUMN IF NOT EXISTS "stay_city" text;--> statement-breakpoint
ALTER TABLE "mbos_expenses" ADD COLUMN IF NOT EXISTS "stay_exception_reason" text;--> statement-breakpoint
ALTER TABLE "mbos_expenses" ADD COLUMN IF NOT EXISTS "stay_exception_by_id" text REFERENCES "users"("id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "mbos_expenses_settlement_tour_idx" ON "mbos_expenses" ("settlement_tour_id");--> statement-breakpoint
ALTER TABLE "mbos_tours" ADD COLUMN IF NOT EXISTS "policy_set_id" text;--> statement-breakpoint
ALTER TABLE "mbos_tours" ADD COLUMN IF NOT EXISTS "claim_approved_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "mbos_tours" ADD COLUMN IF NOT EXISTS "claim_approved_by_id" text REFERENCES "users"("id");--> statement-breakpoint
ALTER TABLE "mbos_tours" ADD COLUMN IF NOT EXISTS "claim_approved_paise" bigint;--> statement-breakpoint
ALTER TABLE "expense_policy_set_revisions" ADD COLUMN IF NOT EXISTS "effective_from" date;--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "mbos_tour_nights" (
  "id" text PRIMARY KEY,
  "tour_id" text NOT NULL REFERENCES "mbos_tours"("id") ON DELETE cascade,
  "night" date NOT NULL,
  "type" text NOT NULL,
  "hotel_name" text,
  "city" text,
  "exception_reason" text,
  "exception_by_id" text REFERENCES "users"("id"),
  "set_by_id" text REFERENCES "users"("id"),
  "set_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "mbos_tour_nights_type" CHECK ("type" in ('hotel','train','bus','other'))
);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "mbos_tour_nights_key" ON "mbos_tour_nights" ("tour_id","night");--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "mbos_tour_advances" (
  "id" text PRIMARY KEY,
  "tour_id" text NOT NULL REFERENCES "mbos_tours"("id") ON DELETE cascade,
  "user_id" text NOT NULL REFERENCES "users"("id") ON DELETE cascade,
  "requested_paise" bigint NOT NULL,
  "reason" text,
  "requested_at" timestamp with time zone DEFAULT now() NOT NULL,
  "status" text DEFAULT 'requested' NOT NULL,
  "approved_paise" bigint,
  "decided_by_id" text REFERENCES "users"("id"),
  "decided_at" timestamp with time zone,
  "decision_note" text,
  CONSTRAINT "mbos_tour_advances_status" CHECK ("status" in ('requested','approved','rejected')),
  CONSTRAINT "mbos_tour_advances_amount" CHECK ("requested_paise" > 0)
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "mbos_tour_advances_tour_idx" ON "mbos_tour_advances" ("tour_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "mbos_tour_advances_status_idx" ON "mbos_tour_advances" ("status");--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "mbos_tour_payments" (
  "id" text PRIMARY KEY,
  "user_id" text NOT NULL REFERENCES "users"("id") ON DELETE cascade,
  "tour_id" text NOT NULL REFERENCES "mbos_tours"("id") ON DELETE cascade,
  "advance_id" text REFERENCES "mbos_tour_advances"("id"),
  "kind" text NOT NULL,
  "amount_paise" bigint NOT NULL,
  "paid_on" date NOT NULL,
  "mode" text NOT NULL,
  "reference" text NOT NULL,
  "note" text,
  "recorded_by_id" text REFERENCES "users"("id"),
  "recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
  "voided_at" timestamp with time zone,
  "voided_by_id" text REFERENCES "users"("id"),
  "void_reason" text,
  CONSTRAINT "mbos_tour_payments_kind" CHECK ("kind" in ('advance','settlement')),
  CONSTRAINT "mbos_tour_payments_mode" CHECK ("mode" in ('gpay','bank')),
  CONSTRAINT "mbos_tour_payments_amount" CHECK ("amount_paise" > 0)
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "mbos_tour_payments_user_idx" ON "mbos_tour_payments" ("user_id","paid_on");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "mbos_tour_payments_tour_idx" ON "mbos_tour_payments" ("tour_id");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "mbos_tour_payments_reference_key" ON "mbos_tour_payments" ("mode", lower("reference")) WHERE "voided_at" is null;
