-- A day somebody worked while on approved leave: HR decides what happens to
-- that leave. The leave request itself is never edited; the decision sits
-- beside it, and every change is kept with its reason.
ALTER TABLE "hrms_attendance_decisions" ADD COLUMN IF NOT EXISTS "leave_ref" text;--> statement-breakpoint
ALTER TABLE "hrms_attendance_decisions" DROP CONSTRAINT IF EXISTS "hrms_attendance_decisions_kind";--> statement-breakpoint
ALTER TABLE "hrms_attendance_decisions" ADD CONSTRAINT "hrms_attendance_decisions_kind" CHECK ("kind" in ('off_day','leave_day'));--> statement-breakpoint
ALTER TABLE "hrms_attendance_decisions" DROP CONSTRAINT IF EXISTS "hrms_attendance_decisions_choice";--> statement-breakpoint
ALTER TABLE "hrms_attendance_decisions" ADD CONSTRAINT "hrms_attendance_decisions_choice" CHECK ("choice" in ('comp_off','extra_pay','none','cancel_leave','half_leave'));--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "hrms_leave_day_changes" (
	"id" text PRIMARY KEY NOT NULL,
	"employee_id" text NOT NULL REFERENCES "employees"("id") ON DELETE cascade,
	"date" date NOT NULL,
	"leave_ref" text NOT NULL,
	"from_choice" text,
	"to_choice" text NOT NULL,
	"reason" text NOT NULL,
	"changed_by_id" text,
	"changed_by_name" text,
	"changed_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "hrms_leave_day_changes_day_idx" ON "hrms_leave_day_changes" USING btree ("employee_id","date");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "hrms_leave_day_changes_leave_idx" ON "hrms_leave_day_changes" USING btree ("leave_ref");
