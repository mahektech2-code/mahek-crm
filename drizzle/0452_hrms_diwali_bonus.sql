-- THE DIWALI BONUS (HRMS PRD section 9): the company's discretionary annual scheme, per festival year.
-- HR builds the list, management selects, the Owner approves, accounts pays. Statutory bonus is not
-- here (the PRD keeps its ledger lines separate and it is not built): an award is kind = 'diwali'.
-- Empty tables; nothing existing changes.
-- Rollback: drop table "hrms_bonus_awards"; drop table "hrms_bonus_cycles";
CREATE TABLE "hrms_bonus_cycles" (
  "id" text PRIMARY KEY NOT NULL,
  "cycle_no" text NOT NULL,
  "year" integer NOT NULL,
  "diwali_date" date NOT NULL,
  "status" text DEFAULT 'draft' NOT NULL,
  "prepared_by_id" text NOT NULL,
  "prepared_by_name" text NOT NULL,
  "approved_by_id" text,
  "approved_by_name" text,
  "approved_at" timestamp with time zone,
  "paid_by_id" text,
  "paid_by_name" text,
  "paid_on" date,
  "utr" text,
  "history" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "hrms_bonus_cycles_status" CHECK ("status" in ('draft','awaiting_owner','approved','paid'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "hrms_bonus_cycles_no_key" ON "hrms_bonus_cycles" USING btree ("cycle_no");
--> statement-breakpoint
CREATE UNIQUE INDEX "hrms_bonus_cycles_year_key" ON "hrms_bonus_cycles" USING btree ("year");
--> statement-breakpoint
CREATE TABLE "hrms_bonus_awards" (
  "id" text PRIMARY KEY NOT NULL,
  "cycle_id" text NOT NULL,
  "employee_id" text NOT NULL,
  "kind" text DEFAULT 'diwali' NOT NULL,
  "selected" boolean DEFAULT false NOT NULL,
  "service_months" integer NOT NULL,
  "salary_paise" bigint NOT NULL,
  "share_pct" numeric(5, 1) NOT NULL,
  "factor_pct" numeric(5, 1) NOT NULL,
  "factor_override_pct" numeric(5, 1),
  "override_reason" text,
  "amount_paise" bigint NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "hrms_bonus_awards_kind" CHECK ("kind" = 'diwali'),
  CONSTRAINT "hrms_bonus_awards_override" CHECK ("factor_override_pct" is null or ("factor_override_pct" >= 0 and "factor_override_pct" <= 100))
);
--> statement-breakpoint
ALTER TABLE "hrms_bonus_awards" ADD CONSTRAINT "hrms_bonus_awards_cycle_id_hrms_bonus_cycles_id_fk" FOREIGN KEY ("cycle_id") REFERENCES "public"."hrms_bonus_cycles"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "hrms_bonus_awards" ADD CONSTRAINT "hrms_bonus_awards_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employees"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "hrms_bonus_awards_cycle_emp_key" ON "hrms_bonus_awards" USING btree ("cycle_id","employee_id");
