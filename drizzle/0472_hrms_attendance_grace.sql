CREATE TABLE IF NOT EXISTS "hrms_attendance_grace" (
	"id" text PRIMARY KEY NOT NULL,
	"employee_id" text NOT NULL REFERENCES "employees"("id") ON DELETE cascade,
	"date" date NOT NULL,
	"minutes" integer NOT NULL,
	"reason" text NOT NULL,
	"note" text NOT NULL,
	"created_by_id" text,
	"created_by_name" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"removed_at" timestamp with time zone,
	"removed_by_id" text,
	"removed_by_name" text,
	CONSTRAINT "hrms_attendance_grace_minutes" CHECK ("minutes" between 1 and 1440)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "hrms_attendance_grace_emp_idx" ON "hrms_attendance_grace" ("employee_id","date");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "hrms_attendance_grace_live_key" ON "hrms_attendance_grace" ("employee_id","date") WHERE "removed_at" is null;
