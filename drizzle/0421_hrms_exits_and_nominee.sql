-- Employee self-service, part two (Dec 2026): the nominee on the employee record (filled in by the
-- employee on HRMS; not a sheet column, so the sync never writes it), and leavers' exits with their
-- full and final settlement. New columns and a new table only; nothing existing changes meaning.
ALTER TABLE "employees" ADD COLUMN IF NOT EXISTS "nominee_name" text;--> statement-breakpoint
ALTER TABLE "employees" ADD COLUMN IF NOT EXISTS "nominee_relation" text;--> statement-breakpoint
ALTER TABLE "employees" ADD COLUMN IF NOT EXISTS "nominee_mobile" text;--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "hrms_exits" (
	"id" text PRIMARY KEY NOT NULL,
	"exit_no" text NOT NULL,
	"employee_id" text NOT NULL,
	"kind" text NOT NULL,
	"notice_on" date NOT NULL,
	"last_day" date NOT NULL,
	"reason" text,
	"status" text DEFAULT 'Notice' NOT NULL,
	"clearance" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"lines" jsonb,
	"prepared_by_id" text,
	"prepared_at" timestamp with time zone,
	"net_paise" bigint,
	"advance_recovered_paise" bigint DEFAULT 0 NOT NULL,
	"settled_by_id" text,
	"settled_at" timestamp with time zone,
	"paid_on" date,
	"utr" text,
	"remark" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by_id" text,
	"updated_by_id" text,
	CONSTRAINT "hrms_exits_status" CHECK ("status" in ('Notice','Settled','Cancelled'))
);--> statement-breakpoint
ALTER TABLE "hrms_exits" DROP CONSTRAINT IF EXISTS "hrms_exits_employee_id_employees_id_fk";--> statement-breakpoint
ALTER TABLE "hrms_exits" ADD CONSTRAINT "hrms_exits_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employees"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "hrms_exits_no_key" ON "hrms_exits" USING btree ("exit_no");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "hrms_exits_emp_idx" ON "hrms_exits" USING btree ("employee_id");
