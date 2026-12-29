-- BONUS: one amount for one person. HR adds it, the Owner approves, accounts pays. It replaces the
-- Diwali bonus screens; hrms_bonus_cycles and hrms_bonus_awards are kept as they are, with their rows.
-- Empty table; nothing existing changes.
-- Rollback: drop table "hrms_bonuses";
CREATE TABLE IF NOT EXISTS "hrms_bonuses" (
  "id" text PRIMARY KEY NOT NULL,
  "bonus_no" text NOT NULL,
  "employee_id" text NOT NULL REFERENCES "employees"("id"),
  "amount_paise" bigint NOT NULL,
  "bonus_on" date NOT NULL,
  "reason" text NOT NULL,
  "status" text DEFAULT 'waiting' NOT NULL,
  "added_by_id" text NOT NULL,
  "added_by_name" text NOT NULL,
  "approved_by_id" text,
  "approved_by_name" text,
  "approved_at" timestamp with time zone,
  "reject_reason" text,
  "paid_by_id" text,
  "paid_by_name" text,
  "paid_on" date,
  "utr" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "hrms_bonuses_status" CHECK ("status" in ('waiting','approved','paid','rejected','cancelled')),
  CONSTRAINT "hrms_bonuses_amount" CHECK ("amount_paise" > 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "hrms_bonuses_no_key" ON "hrms_bonuses" USING btree ("bonus_no");
