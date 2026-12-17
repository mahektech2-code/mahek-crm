-- Payroll runs as cycles (Dec 2026): each cycle's month is one run, calculated by one person,
-- checked by accounts and approved by management (three different people, enforced in the handlers).
-- Who is paid in which cycle is hrms.payroll.cycleRule unless hrms_payroll_cycle_members names one.
-- Salaries gain the run that made them and the expense reimbursement settled with them; existing rows
-- keep run_id null (prepared on their own) and reimbursement 0.
CREATE TABLE IF NOT EXISTS "hrms_payroll_runs" (
	"id" text PRIMARY KEY NOT NULL,
	"run_no" text NOT NULL,
	"cycle" text NOT NULL,
	"month" text NOT NULL,
	"pay_date" date NOT NULL,
	"status" text DEFAULT 'Calculated' NOT NULL,
	"attendance_locked_at" timestamp with time zone NOT NULL,
	"prepared_by_id" text NOT NULL,
	"prepared_by_name" text NOT NULL,
	"prepared_at" timestamp with time zone NOT NULL,
	"checked_by_id" text,
	"checked_by_name" text,
	"checked_at" timestamp with time zone,
	"approved_by_id" text,
	"approved_by_name" text,
	"approved_at" timestamp with time zone,
	"paid_by_id" text,
	"paid_by_name" text,
	"paid_at" timestamp with time zone,
	"paid_on" date,
	"utr" text,
	"flags" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"held" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"history" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by_id" text,
	"updated_by_id" text,
	CONSTRAINT "hrms_payroll_runs_status" CHECK ("status" in ('Calculated','Checked','Approved','Paid'))
);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "hrms_payroll_runs_cycle_month_key" ON "hrms_payroll_runs" USING btree ("cycle","month");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "hrms_payroll_runs_no_key" ON "hrms_payroll_runs" USING btree ("run_no");--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "hrms_payroll_cycle_members" (
	"employee_id" text PRIMARY KEY NOT NULL,
	"cycle" text NOT NULL,
	"reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by_id" text,
	"updated_by_id" text
);--> statement-breakpoint
ALTER TABLE "hrms_payroll_cycle_members" DROP CONSTRAINT IF EXISTS "hrms_payroll_cycle_members_employee_id_employees_id_fk";--> statement-breakpoint
ALTER TABLE "hrms_payroll_cycle_members" ADD CONSTRAINT "hrms_payroll_cycle_members_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employees"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hrms_salaries" ADD COLUMN IF NOT EXISTS "run_id" text;--> statement-breakpoint
ALTER TABLE "hrms_salaries" ADD COLUMN IF NOT EXISTS "reimbursement_paise" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "hrms_salaries" DROP CONSTRAINT IF EXISTS "hrms_salaries_run_id_hrms_payroll_runs_id_fk";--> statement-breakpoint
ALTER TABLE "hrms_salaries" ADD CONSTRAINT "hrms_salaries_run_id_hrms_payroll_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."hrms_payroll_runs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "hrms_salaries_run_idx" ON "hrms_salaries" USING btree ("run_id");
