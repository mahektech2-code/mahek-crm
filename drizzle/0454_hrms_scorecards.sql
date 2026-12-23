-- THE PERFORMANCE SCORECARD AND ITS APPEAL FLOW (HRMS PRD section 7).
-- One card per person per month, scored with the PRD's weights and keeping the weights it was
-- scored with; accuracy and production results entered with their evidence; an employee may
-- appeal a part of a published card and HR answers in writing. Empty tables; nothing changes.
-- Rollback: drop table "hrms_scorecard_appeals"; drop table "hrms_scorecard_inputs"; drop table "hrms_scorecards";
CREATE TABLE "hrms_scorecards" (
  "id" text PRIMARY KEY NOT NULL,
  "employee_id" text NOT NULL,
  "month" text NOT NULL,
  "role_key" text NOT NULL,
  "components" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "total" numeric(5, 1),
  "excluded" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "status" text DEFAULT 'draft' NOT NULL,
  "version" integer DEFAULT 1 NOT NULL,
  "built_at" timestamp with time zone DEFAULT now() NOT NULL,
  "published_by_id" text,
  "published_by_name" text,
  "published_at" timestamp with time zone,
  "history" jsonb DEFAULT '[]'::jsonb NOT NULL,
  CONSTRAINT "hrms_scorecards_status" CHECK ("status" in ('draft','published')),
  CONSTRAINT "hrms_scorecards_role" CHECK ("role_key" in ('office','sales','production_head','attendance_only'))
);
--> statement-breakpoint
ALTER TABLE "hrms_scorecards" ADD CONSTRAINT "hrms_scorecards_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employees"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "hrms_scorecards_emp_month_key" ON "hrms_scorecards" USING btree ("employee_id","month");
--> statement-breakpoint
CREATE INDEX "hrms_scorecards_month_idx" ON "hrms_scorecards" USING btree ("month","status");
--> statement-breakpoint
CREATE TABLE "hrms_scorecard_inputs" (
  "id" text PRIMARY KEY NOT NULL,
  "employee_id" text NOT NULL,
  "month" text NOT NULL,
  "key" text NOT NULL,
  "score" numeric(5, 1) NOT NULL,
  "evidence" text NOT NULL,
  "entered_by_id" text NOT NULL,
  "entered_by_name" text NOT NULL,
  "entered_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "hrms_scorecard_inputs_key_check" CHECK ("key" in ('accuracy','production')),
  CONSTRAINT "hrms_scorecard_inputs_score" CHECK ("score" >= 0 and "score" <= 100)
);
--> statement-breakpoint
ALTER TABLE "hrms_scorecard_inputs" ADD CONSTRAINT "hrms_scorecard_inputs_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employees"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "hrms_scorecard_inputs_key" ON "hrms_scorecard_inputs" USING btree ("employee_id","month","key");
--> statement-breakpoint
CREATE TABLE "hrms_scorecard_appeals" (
  "id" text PRIMARY KEY NOT NULL,
  "scorecard_id" text NOT NULL,
  "employee_id" text NOT NULL,
  "component" text NOT NULL,
  "body" text NOT NULL,
  "status" text DEFAULT 'open' NOT NULL,
  "response" text,
  "corrected_score" numeric(5, 1),
  "decided_by_id" text,
  "decided_by_name" text,
  "decided_at" timestamp with time zone,
  "raised_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "hrms_scorecard_appeals_status" CHECK ("status" in ('open','upheld','rejected'))
);
--> statement-breakpoint
ALTER TABLE "hrms_scorecard_appeals" ADD CONSTRAINT "hrms_scorecard_appeals_scorecard_id_hrms_scorecards_id_fk" FOREIGN KEY ("scorecard_id") REFERENCES "public"."hrms_scorecards"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "hrms_scorecard_appeals_one_open" ON "hrms_scorecard_appeals" USING btree ("scorecard_id") WHERE "status" = 'open';
