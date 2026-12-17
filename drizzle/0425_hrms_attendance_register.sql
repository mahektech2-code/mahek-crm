-- HR's attendance register (Dec 2026): corrections stored beside the punch, the monthly lock, and the
-- decision on a day off somebody worked. New tables only; nothing existing changes meaning.
CREATE TABLE IF NOT EXISTS "hrms_attendance_corrections" (
	"id" text PRIMARY KEY NOT NULL,
	"employee_id" text NOT NULL,
	"date" date NOT NULL,
	"attendance_id" text,
	"was_in" text,
	"was_out" text,
	"now_in" text,
	"now_out" text,
	"source" text NOT NULL,
	"reason" text NOT NULL,
	"asked_by_id" text,
	"asked_by_name" text,
	"approved_by_id" text,
	"approved_by_name" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "hrms_attendance_corrections_source" CHECK ("source" in ('self','officer','hr','help'))
);--> statement-breakpoint
ALTER TABLE "hrms_attendance_corrections" DROP CONSTRAINT IF EXISTS "hrms_attendance_corrections_employee_id_employees_id_fk";--> statement-breakpoint
ALTER TABLE "hrms_attendance_corrections" ADD CONSTRAINT "hrms_attendance_corrections_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employees"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "hrms_attendance_corrections_emp_idx" ON "hrms_attendance_corrections" USING btree ("employee_id","date");--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "hrms_attendance_locks" (
	"month" text PRIMARY KEY NOT NULL,
	"locked_at" timestamp with time zone DEFAULT now() NOT NULL,
	"locked_by_id" text,
	"locked_by_name" text,
	"unlocked_at" timestamp with time zone,
	"unlocked_by_id" text,
	"unlocked_by_name" text,
	"unlock_note" text
);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "hrms_attendance_decisions" (
	"id" text PRIMARY KEY NOT NULL,
	"employee_id" text NOT NULL,
	"date" date NOT NULL,
	"kind" text NOT NULL,
	"choice" text NOT NULL,
	"note" text,
	"leave_credit_id" text,
	"decided_by_id" text,
	"decided_by_name" text,
	"decided_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "hrms_attendance_decisions_kind" CHECK ("kind" in ('off_day')),
	CONSTRAINT "hrms_attendance_decisions_choice" CHECK ("choice" in ('comp_off','extra_pay','none'))
);--> statement-breakpoint
ALTER TABLE "hrms_attendance_decisions" DROP CONSTRAINT IF EXISTS "hrms_attendance_decisions_employee_id_employees_id_fk";--> statement-breakpoint
ALTER TABLE "hrms_attendance_decisions" ADD CONSTRAINT "hrms_attendance_decisions_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employees"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "hrms_attendance_decisions_key" ON "hrms_attendance_decisions" USING btree ("employee_id","date","kind");
