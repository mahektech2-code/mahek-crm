-- The HRMS canvas's salary advances desk and exit screen (Dec 2026). What the two screens draw that
-- was not stored: an old balance brought over from the paper register, the monthly EMI (and its
-- pauses, each with who, why and from when), the amount HR sanctions and the signed deduction
-- authorisation, a request sent back; and on an exit the notice period owed, the statement's draft
-- number, management's approval, an earlier pay date, the sign-in switched off, the experience letter,
-- the leaver's acknowledgement and a written undertaking for a shortfall. New columns, one new table
-- and a widened status list; nothing existing changes meaning.
ALTER TABLE "hrms_advances" ADD COLUMN IF NOT EXISTS "kind" text DEFAULT 'advance' NOT NULL;--> statement-breakpoint
ALTER TABLE "hrms_advances" DROP CONSTRAINT IF EXISTS "hrms_advances_kind";--> statement-breakpoint
ALTER TABLE "hrms_advances" ADD CONSTRAINT "hrms_advances_kind" CHECK ("kind" in ('advance','opening'));--> statement-breakpoint
ALTER TABLE "hrms_advance_requests" ADD COLUMN IF NOT EXISTS "sanctioned_paise" bigint;--> statement-breakpoint
ALTER TABLE "hrms_advance_requests" ADD COLUMN IF NOT EXISTS "emi_paise" bigint;--> statement-breakpoint
ALTER TABLE "hrms_advance_requests" ADD COLUMN IF NOT EXISTS "first_month" text;--> statement-breakpoint
ALTER TABLE "hrms_advance_requests" ADD COLUMN IF NOT EXISTS "authorised_on" date;--> statement-breakpoint
ALTER TABLE "hrms_advance_requests" ADD COLUMN IF NOT EXISTS "authorised_by_id" text;--> statement-breakpoint
ALTER TABLE "hrms_advance_requests" DROP CONSTRAINT IF EXISTS "hrms_advance_requests_status";--> statement-breakpoint
ALTER TABLE "hrms_advance_requests" ADD CONSTRAINT "hrms_advance_requests_status" CHECK ("status" in ('Requested','Verified','Approved','Paid','Declined','Withdrawn','Returned'));--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "hrms_advance_emis" (
	"id" text PRIMARY KEY NOT NULL,
	"employee_id" text NOT NULL,
	"from_month" text NOT NULL,
	"emi_paise" bigint NOT NULL,
	"paused" boolean DEFAULT false NOT NULL,
	"until_month" text,
	"reason" text NOT NULL,
	"request_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by_id" text,
	"updated_by_id" text
);--> statement-breakpoint
ALTER TABLE "hrms_advance_emis" DROP CONSTRAINT IF EXISTS "hrms_advance_emis_employee_id_employees_id_fk";--> statement-breakpoint
ALTER TABLE "hrms_advance_emis" ADD CONSTRAINT "hrms_advance_emis_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employees"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "hrms_advance_emis_emp_idx" ON "hrms_advance_emis" USING btree ("employee_id","from_month");--> statement-breakpoint
ALTER TABLE "hrms_exits" ADD COLUMN IF NOT EXISTS "notice_days" integer;--> statement-breakpoint
ALTER TABLE "hrms_exits" ADD COLUMN IF NOT EXISTS "draft_no" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "hrms_exits" ADD COLUMN IF NOT EXISTS "approved_by_id" text;--> statement-breakpoint
ALTER TABLE "hrms_exits" ADD COLUMN IF NOT EXISTS "approved_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "hrms_exits" ADD COLUMN IF NOT EXISTS "sent_back_remark" text;--> statement-breakpoint
ALTER TABLE "hrms_exits" ADD COLUMN IF NOT EXISTS "pay_on" date;--> statement-breakpoint
ALTER TABLE "hrms_exits" ADD COLUMN IF NOT EXISTS "pay_on_reason" text;--> statement-breakpoint
ALTER TABLE "hrms_exits" ADD COLUMN IF NOT EXISTS "pay_on_by_id" text;--> statement-breakpoint
ALTER TABLE "hrms_exits" ADD COLUMN IF NOT EXISTS "signin_off_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "hrms_exits" ADD COLUMN IF NOT EXISTS "signin_off_by_id" text;--> statement-breakpoint
ALTER TABLE "hrms_exits" ADD COLUMN IF NOT EXISTS "letter_on" date;--> statement-breakpoint
ALTER TABLE "hrms_exits" ADD COLUMN IF NOT EXISTS "letter_by_id" text;--> statement-breakpoint
ALTER TABLE "hrms_exits" ADD COLUMN IF NOT EXISTS "acknowledged_on" date;--> statement-breakpoint
ALTER TABLE "hrms_exits" ADD COLUMN IF NOT EXISTS "acknowledged_by_id" text;--> statement-breakpoint
ALTER TABLE "hrms_exits" ADD COLUMN IF NOT EXISTS "undertaking" jsonb;
