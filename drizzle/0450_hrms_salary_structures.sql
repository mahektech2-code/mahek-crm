-- AN EMPLOYEE'S SALARY STRUCTURE, EFFECTIVE-DATED (HRMS PRD section 3.4, 8).
-- The Basic part of the fixed monthly gross and PF / ESIC eligibility on their
-- own, set by the admin from the first of a month. Empty at first: every
-- employee keeps the record's own flag and the old PF rule, so this moves no figure.
-- Rollback: drop table "hrms_salary_structures";
CREATE TABLE "hrms_salary_structures" (
  "id" text PRIMARY KEY NOT NULL,
  "employee_id" text NOT NULL,
  "effective_from" date NOT NULL,
  "basic_paise" bigint,
  "pf_applicable" boolean,
  "esic_applicable" boolean,
  "reason" text NOT NULL,
  "set_by_id" text NOT NULL,
  "set_by_name" text NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "hrms_salary_structures_basic" CHECK ("basic_paise" is null or "basic_paise" >= 0)
);
--> statement-breakpoint
ALTER TABLE "hrms_salary_structures" ADD CONSTRAINT "hrms_salary_structures_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employees"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "hrms_salary_structures_emp_date_key" ON "hrms_salary_structures" USING btree ("employee_id","effective_from");
