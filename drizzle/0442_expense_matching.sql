-- WHAT SETTLED EACH EXPENSE. See "Matching" in docs/agents/expenses.md.
-- An allocation says how much of one expense one payment covers: a Tally bank
-- or cash line, or a Petty Cash row. Many to many, never past either side's
-- amount, never edited: a wrong one is reversed with a reason.
ALTER TABLE "expense_entries" ADD COLUMN "accepted_paise" bigint;--> statement-breakpoint
ALTER TABLE "expense_entries" ADD COLUMN "accepted_reason" text;--> statement-breakpoint
ALTER TABLE "expense_entries" ADD COLUMN "accepted_by_id" text REFERENCES "users"("id") ON DELETE set null;--> statement-breakpoint
ALTER TABLE "expense_entries" ADD COLUMN "accepted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "expense_entries" ADD CONSTRAINT "expense_entries_accepted_check" CHECK ("accepted_at" is null or ("accepted_paise" is not null and "accepted_paise" >= 0 and "accepted_paise" <= "amount_paise" and ("accepted_paise" = "amount_paise" or "accepted_reason" is not null)));--> statement-breakpoint
CREATE TABLE "expense_allocations" (
	"id" text PRIMARY KEY NOT NULL,
	"expense_id" text NOT NULL REFERENCES "expense_entries"("id"),
	"kind" text NOT NULL,
	"source" text NOT NULL,
	"tally_company" text,
	"tally_voucher_guid" text,
	"tally_ledger_guid" text,
	"money_txn_id" text REFERENCES "erp_money_txns"("id"),
	"amount_paise" bigint NOT NULL,
	"reason" text,
	"via" text DEFAULT 'hand' NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"confirmed_by_id" text REFERENCES "users"("id") ON DELETE set null,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"reversed_reason" text,
	"reversed_by_id" text REFERENCES "users"("id") ON DELETE set null,
	"reversed_at" timestamp with time zone,
	CONSTRAINT "expense_allocations_amount_check" CHECK ("amount_paise" > 0),
	CONSTRAINT "expense_allocations_kind_check" CHECK ("kind" in ('payment', 'adjust_expense', 'adjust_bank')),
	CONSTRAINT "expense_allocations_reason_check" CHECK ("kind" = 'payment' or "reason" is not null),
	CONSTRAINT "expense_allocations_via_check" CHECK ("via" in ('suggestion', 'hand', 'assignment')),
	CONSTRAINT "expense_allocations_status_check" CHECK ("status" in ('active', 'reversed') and ("status" = 'active' or "reversed_reason" is not null)),
	CONSTRAINT "expense_allocations_source_check" CHECK (
		("source" = 'tally' and "tally_company" is not null and "tally_voucher_guid" is not null and "tally_ledger_guid" is not null and "money_txn_id" is null)
		or ("source" = 'petty_cash' and "money_txn_id" is not null and "tally_company" is null and "kind" = 'payment')
	)
);--> statement-breakpoint
CREATE INDEX "expense_allocations_expense_idx" ON "expense_allocations" USING btree ("expense_id");--> statement-breakpoint
CREATE INDEX "expense_allocations_tally_idx" ON "expense_allocations" USING btree ("tally_company","tally_voucher_guid");--> statement-breakpoint
CREATE INDEX "expense_allocations_txn_idx" ON "expense_allocations" USING btree ("money_txn_id");--> statement-breakpoint
CREATE UNIQUE INDEX "expense_allocations_once_key" ON "expense_allocations" USING btree ("expense_id","kind",(coalesce("money_txn_id", "tally_company" || '|' || "tally_voucher_guid" || '|' || "tally_ledger_guid"))) WHERE "status" = 'active';--> statement-breakpoint
CREATE TABLE "expense_assignments" (
	"id" text PRIMARY KEY NOT NULL,
	"tally_company" text NOT NULL,
	"tally_voucher_guid" text NOT NULL,
	"tally_ledger_guid" text NOT NULL,
	"amount_paise" bigint NOT NULL,
	"paid_on" date NOT NULL,
	"department" text NOT NULL,
	"subcategory_code" text REFERENCES "expense_subcategories"("code"),
	"note" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"expense_id" text REFERENCES "expense_entries"("id"),
	"return_reason" text,
	"suggested_department" text,
	"assigned_by_id" text REFERENCES "users"("id") ON DELETE set null,
	"assigned_at" timestamp with time zone DEFAULT now() NOT NULL,
	"answered_by_id" text REFERENCES "users"("id") ON DELETE set null,
	"answered_at" timestamp with time zone,
	CONSTRAINT "expense_assignments_status_check" CHECK ("status" in ('pending', 'returned', 'submitted', 'resolved', 'withdrawn')),
	CONSTRAINT "expense_assignments_expense_check" CHECK ("status" not in ('submitted', 'resolved') or "expense_id" is not null),
	CONSTRAINT "expense_assignments_return_check" CHECK ("status" <> 'returned' or "return_reason" is not null)
);--> statement-breakpoint
CREATE UNIQUE INDEX "expense_assignments_line_key" ON "expense_assignments" USING btree ("tally_company","tally_voucher_guid","tally_ledger_guid") WHERE "status" <> 'withdrawn';--> statement-breakpoint
CREATE INDEX "expense_assignments_department_idx" ON "expense_assignments" USING btree ("department","status");
