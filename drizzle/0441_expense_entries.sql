-- ONE EXPENSE RECORD FOR EVERY DEPARTMENT. See docs/agents/expenses.md.
-- The departments that may use each subcategory are the "Position" column of
-- Mahek's "Expences Category" workbook, read 21 Dec 2026.
ALTER TYPE "attachment_parent" ADD VALUE IF NOT EXISTS 'expense_entry';--> statement-breakpoint
ALTER TABLE "expense_subcategories" ADD COLUMN "departments" text[] DEFAULT '{}' NOT NULL;--> statement-breakpoint
ALTER TABLE "expense_subcategories" ADD COLUMN "bill_required" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "expense_subcategories" ADD COLUMN "description_required" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "expense_subcategories" ADD COLUMN "guidance" text;--> statement-breakpoint
UPDATE "expense_subcategories" SET "departments" = '{accounts,admin}' WHERE "code" IN ('EXP-01-06', 'EXP-02-01', 'EXP-02-06', 'EXP-09-01', 'EXP-09-02', 'EXP-09-08', 'EXP-10-01', 'EXP-10-02', 'EXP-10-03', 'EXP-10-06', 'EXP-10-07', 'EXP-11-05', 'EXP-11-06', 'EXP-14-05', 'EXP-18-01', 'EXP-18-02', 'EXP-18-03', 'EXP-18-04', 'EXP-18-05', 'EXP-18-06', 'EXP-19-01', 'EXP-19-02', 'EXP-19-03', 'EXP-19-04', 'EXP-19-07', 'EXP-20-01', 'EXP-20-02', 'EXP-20-03', 'EXP-20-04', 'EXP-20-05', 'EXP-21-01', 'EXP-21-02', 'EXP-21-03', 'EXP-21-04', 'EXP-21-05');--> statement-breakpoint
UPDATE "expense_subcategories" SET "departments" = '{hr,accounts,admin}' WHERE "code" IN ('EXP-11-01');--> statement-breakpoint
UPDATE "expense_subcategories" SET "departments" = '{production,accounts,admin}' WHERE "code" IN ('EXP-01-01', 'EXP-01-02', 'EXP-01-03', 'EXP-02-02', 'EXP-02-03', 'EXP-02-04', 'EXP-02-05', 'EXP-03-01', 'EXP-03-07', 'EXP-04-01', 'EXP-04-02', 'EXP-04-03', 'EXP-04-04', 'EXP-04-05', 'EXP-04-06', 'EXP-05-01', 'EXP-05-02', 'EXP-05-03', 'EXP-07-01', 'EXP-07-02', 'EXP-07-03', 'EXP-07-04', 'EXP-07-05', 'EXP-07-06', 'EXP-09-06', 'EXP-09-07', 'EXP-11-04', 'EXP-14-01', 'EXP-14-06', 'EXP-15-01', 'EXP-19-05', 'EXP-19-06');--> statement-breakpoint
UPDATE "expense_subcategories" SET "departments" = '{production,admin}' WHERE "code" IN ('EXP-01-04', 'EXP-01-05');--> statement-breakpoint
UPDATE "expense_subcategories" SET "departments" = '{production,hr,accounts,admin}' WHERE "code" IN ('EXP-03-02', 'EXP-03-03', 'EXP-03-04', 'EXP-03-05', 'EXP-05-05', 'EXP-06-01', 'EXP-06-02', 'EXP-06-03', 'EXP-06-04', 'EXP-08-01', 'EXP-08-02');--> statement-breakpoint
UPDATE "expense_subcategories" SET "departments" = '{production,hr,logistics,accounts,admin}' WHERE "code" IN ('EXP-08-03', 'EXP-09-03', 'EXP-09-04', 'EXP-09-05');--> statement-breakpoint
UPDATE "expense_subcategories" SET "departments" = '{production,logistics,accounts,admin}' WHERE "code" IN ('EXP-13-01', 'EXP-15-02', 'EXP-15-03', 'EXP-15-04', 'EXP-15-05', 'EXP-15-06');--> statement-breakpoint
UPDATE "expense_subcategories" SET "departments" = '{production,sales,accounts,admin}' WHERE "code" IN ('EXP-03-06');--> statement-breakpoint
UPDATE "expense_subcategories" SET "departments" = '{production,sales,hr,accounts,admin}' WHERE "code" IN ('EXP-08-06', 'EXP-11-02', 'EXP-11-03', 'EXP-11-07', 'EXP-12-01', 'EXP-12-08', 'EXP-14-03', 'EXP-14-04', 'EXP-22-01', 'EXP-22-02', 'EXP-22-03', 'EXP-22-04', 'EXP-22-05');--> statement-breakpoint
UPDATE "expense_subcategories" SET "departments" = '{production,sales,hr,logistics,accounts,admin}' WHERE "code" IN ('EXP-05-04', 'EXP-08-04', 'EXP-08-05', 'EXP-13-03', 'EXP-13-04', 'EXP-13-05', 'EXP-17-05', 'EXP-23-01');--> statement-breakpoint
UPDATE "expense_subcategories" SET "departments" = '{production,sales,logistics,accounts,admin}' WHERE "code" IN ('EXP-13-02', 'EXP-13-06');--> statement-breakpoint
UPDATE "expense_subcategories" SET "departments" = '{sales,accounts,admin}' WHERE "code" IN ('EXP-10-05', 'EXP-12-05');--> statement-breakpoint
UPDATE "expense_subcategories" SET "departments" = '{sales,hr,accounts,admin}' WHERE "code" IN ('EXP-10-04', 'EXP-12-02', 'EXP-12-03', 'EXP-12-04', 'EXP-12-06', 'EXP-12-07', 'EXP-16-01', 'EXP-16-02', 'EXP-16-03', 'EXP-16-04', 'EXP-16-05', 'EXP-16-06', 'EXP-16-07', 'EXP-17-01', 'EXP-17-02', 'EXP-17-03', 'EXP-17-04', 'EXP-17-06');--> statement-breakpoint
UPDATE "expense_subcategories" SET "departments" = '{sales,logistics,accounts,admin}' WHERE "code" IN ('EXP-14-02');--> statement-breakpoint
UPDATE "expense_subcategories" SET "guidance" = 'Transport for materials purchased by Mahek.' WHERE "code" = 'EXP-13-01';--> statement-breakpoint
UPDATE "expense_subcategories" SET "guidance" = 'Mahek-paid customer delivery. If the customer will pay it back, say so and write the order or bill number.' WHERE "code" = 'EXP-13-02';--> statement-breakpoint
UPDATE "expense_subcategories" SET "guidance" = 'Write what it was for.', "description_required" = true WHERE "code" = 'EXP-23-01';--> statement-breakpoint
CREATE TABLE "expense_entries" (
	"id" text PRIMARY KEY NOT NULL,
	"entry_no" integer GENERATED ALWAYS AS IDENTITY (START WITH 1001) NOT NULL,
	"request_key" text NOT NULL,
	"expense_date" date NOT NULL,
	"company" text NOT NULL,
	"department" text,
	"subcategory_code" text NOT NULL REFERENCES "expense_subcategories"("code"),
	"amount_paise" bigint NOT NULL,
	"description" text,
	"payee" text,
	"for_employee_id" text REFERENCES "employees"("id") ON DELETE set null,
	"bill_no" text,
	"paid_by" text NOT NULL,
	"payment_reference" text,
	"separate_from_similar" boolean DEFAULT false NOT NULL,
	"status" text DEFAULT 'submitted' NOT NULL,
	"status_reason" text,
	"status_by_id" text REFERENCES "users"("id") ON DELETE set null,
	"status_at" timestamp with time zone,
	"entered_by_id" text NOT NULL REFERENCES "users"("id"),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "expense_entries_amount_check" CHECK ("amount_paise" > 0),
	CONSTRAINT "expense_entries_company_check" CHECK ("company" in ('mahek', 'melody')),
	CONSTRAINT "expense_entries_paid_by_check" CHECK ("paid_by" in ('unpaid', 'bank', 'petty_cash', 'employee')),
	CONSTRAINT "expense_entries_status_check" CHECK ("status" in ('submitted', 'returned', 'cancelled')),
	CONSTRAINT "expense_entries_reason_check" CHECK ("status" = 'submitted' or "status_reason" is not null)
);--> statement-breakpoint
CREATE UNIQUE INDEX "expense_entries_no_key" ON "expense_entries" USING btree ("entry_no");--> statement-breakpoint
CREATE UNIQUE INDEX "expense_entries_request_key" ON "expense_entries" USING btree ("request_key");--> statement-breakpoint
CREATE INDEX "expense_entries_date_idx" ON "expense_entries" USING btree ("expense_date");--> statement-breakpoint
CREATE INDEX "expense_entries_enterer_idx" ON "expense_entries" USING btree ("entered_by_id","expense_date");
