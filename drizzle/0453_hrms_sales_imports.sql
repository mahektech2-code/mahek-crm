-- WHAT THE FIELD APP ALREADY WORKED OUT, IMPORTED (HRMS PRD section 7, 8.3, acceptance 4).
-- A salesman's final monthly score and the kilometres he rode, each with the id of the row it
-- came from, so importing again updates and never duplicates. HRMS does not recompute either.
-- Empty table; nothing existing changes.
-- Rollback: drop table "hrms_sales_imports";
CREATE TABLE "hrms_sales_imports" (
  "id" text PRIMARY KEY NOT NULL,
  "employee_id" text NOT NULL,
  "kind" text NOT NULL,
  "month" text NOT NULL,
  "source" text DEFAULT 'mbos' NOT NULL,
  "source_id" text NOT NULL,
  "value" numeric(12, 2) NOT NULL,
  "detail" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "source_updated_at" timestamp with time zone,
  "imported_at" timestamp with time zone DEFAULT now() NOT NULL,
  "verified_by_id" text,
  "verified_by_name" text,
  "verified_at" timestamp with time zone,
  "verified_value" numeric(12, 2),
  CONSTRAINT "hrms_sales_imports_kind" CHECK ("kind" in ('score','km'))
);
--> statement-breakpoint
ALTER TABLE "hrms_sales_imports" ADD CONSTRAINT "hrms_sales_imports_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employees"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "hrms_sales_imports_source_key" ON "hrms_sales_imports" USING btree ("source","kind","source_id");
--> statement-breakpoint
CREATE INDEX "hrms_sales_imports_emp_idx" ON "hrms_sales_imports" USING btree ("employee_id","month");
