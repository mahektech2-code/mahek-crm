-- Salary advance requests (Dec 2026): a person asks, HR verifies, management approves, accounts pays.
-- Paying writes the hrms_advances row salaries recover from, so the balance stays derived where it was.
-- A new table only; nothing existing changes.
CREATE TABLE IF NOT EXISTS "hrms_advance_requests" (
	"id" text PRIMARY KEY NOT NULL,
	"req_no" text NOT NULL,
	"employee_id" text NOT NULL,
	"applied_on" date NOT NULL,
	"amount_paise" bigint NOT NULL,
	"months" integer NOT NULL,
	"reason" text NOT NULL,
	"status" text DEFAULT 'Requested' NOT NULL,
	"cap_paise" bigint NOT NULL,
	"owed_paise" bigint NOT NULL,
	"verified_by_id" text,
	"verified_at" timestamp with time zone,
	"approved_by_id" text,
	"approved_at" timestamp with time zone,
	"paid_by_id" text,
	"paid_at" timestamp with time zone,
	"paid_on" date,
	"utr" text,
	"advance_id" text,
	"declined_by_id" text,
	"declined_at" timestamp with time zone,
	"remark" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by_id" text,
	"updated_by_id" text,
	CONSTRAINT "hrms_advance_requests_status" CHECK ("status" in ('Requested','Verified','Approved','Paid','Declined','Withdrawn'))
);--> statement-breakpoint
ALTER TABLE "hrms_advance_requests" DROP CONSTRAINT IF EXISTS "hrms_advance_requests_employee_id_employees_id_fk";--> statement-breakpoint
ALTER TABLE "hrms_advance_requests" ADD CONSTRAINT "hrms_advance_requests_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employees"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hrms_advance_requests" DROP CONSTRAINT IF EXISTS "hrms_advance_requests_advance_id_hrms_advances_id_fk";--> statement-breakpoint
ALTER TABLE "hrms_advance_requests" ADD CONSTRAINT "hrms_advance_requests_advance_id_hrms_advances_id_fk" FOREIGN KEY ("advance_id") REFERENCES "public"."hrms_advances"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "hrms_advance_requests_no_key" ON "hrms_advance_requests" USING btree ("req_no");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "hrms_advance_requests_emp_idx" ON "hrms_advance_requests" USING btree ("employee_id","applied_on");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "hrms_advance_requests_status_idx" ON "hrms_advance_requests" USING btree ("status");
