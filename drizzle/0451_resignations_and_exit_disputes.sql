-- RESIGNATION BY THE EMPLOYEE, AND A DISPUTE CHANNEL ON THE F&F STATEMENT (HRMS PRD section 11).
-- An employee gives a resignation; HR accepts it (which opens the exit) or declines it. A leaver
-- sees their approved statement, says they have seen it, and may raise a question HR answers.
-- Empty tables and two nullable columns: nothing existing changes.
-- Rollback: drop table "hrms_exit_disputes"; drop table "hrms_resignations";
--           alter table "hrms_exits" drop column "employee_seen_at", drop column "employee_seen_hash";
ALTER TABLE "hrms_exits" ADD COLUMN "employee_seen_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "hrms_exits" ADD COLUMN "employee_seen_hash" text;
--> statement-breakpoint
CREATE TABLE "hrms_resignations" (
  "id" text PRIMARY KEY NOT NULL,
  "employee_id" text NOT NULL,
  "submitted_at" timestamp with time zone DEFAULT now() NOT NULL,
  "intended_last_day" date NOT NULL,
  "reason" text NOT NULL,
  "status" text DEFAULT 'submitted' NOT NULL,
  "exit_id" text,
  "decided_by_id" text,
  "decided_by_name" text,
  "decided_at" timestamp with time zone,
  "decision_note" text,
  CONSTRAINT "hrms_resignations_status" CHECK ("status" in ('submitted','accepted','declined','withdrawn'))
);
--> statement-breakpoint
ALTER TABLE "hrms_resignations" ADD CONSTRAINT "hrms_resignations_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employees"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "hrms_resignations_one_waiting" ON "hrms_resignations" USING btree ("employee_id") WHERE "status" = 'submitted';
--> statement-breakpoint
CREATE TABLE "hrms_exit_disputes" (
  "id" text PRIMARY KEY NOT NULL,
  "exit_id" text NOT NULL,
  "employee_id" text NOT NULL,
  "raised_at" timestamp with time zone DEFAULT now() NOT NULL,
  "body" text NOT NULL,
  "status" text DEFAULT 'open' NOT NULL,
  "reply" text,
  "replied_by_id" text,
  "replied_by_name" text,
  "replied_at" timestamp with time zone,
  CONSTRAINT "hrms_exit_disputes_status" CHECK ("status" in ('open','answered'))
);
--> statement-breakpoint
ALTER TABLE "hrms_exit_disputes" ADD CONSTRAINT "hrms_exit_disputes_exit_id_hrms_exits_id_fk" FOREIGN KEY ("exit_id") REFERENCES "public"."hrms_exits"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "hrms_exit_disputes_exit_idx" ON "hrms_exit_disputes" USING btree ("exit_id","raised_at");
