-- MONTHLY SPENDING LIMITS AND THEIR APPROVALS. See "Limits and approvals" in
-- docs/agents/expenses.md. A limit is the Admin's allowance for a department,
-- for one main category or (category null) the department as a whole. Every
-- setting is a row of its own from a month on, so the history stays; the
-- month-by-month balance is worked out on read, never stored.
CREATE TABLE "expense_limits" (
	"id" text PRIMARY KEY NOT NULL,
	"department" text NOT NULL,
	"category_code" text REFERENCES "expense_categories"("code"),
	"amount_paise" bigint,
	"carry_forward" boolean DEFAULT false NOT NULL,
	"carry_months" integer DEFAULT 1 NOT NULL,
	"effective_from" date NOT NULL,
	"reason" text,
	"set_by_id" text REFERENCES "users"("id") ON DELETE set null,
	"set_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "expense_limits_amount_check" CHECK ("amount_paise" is null or "amount_paise" >= 0),
	CONSTRAINT "expense_limits_months_check" CHECK ("carry_months" between 1 and 24),
	CONSTRAINT "expense_limits_month_check" CHECK (extract(day from "effective_from") = 1)
);--> statement-breakpoint
CREATE INDEX "expense_limits_scope_idx" ON "expense_limits" (lower(trim("department")), "category_code", "effective_from");--> statement-breakpoint
-- An Admin keeping an unused amount longer than its months allowed.
CREATE TABLE "expense_limit_extensions" (
	"id" text PRIMARY KEY NOT NULL,
	"department" text NOT NULL,
	"category_code" text REFERENCES "expense_categories"("code"),
	"from_month" date NOT NULL,
	"expires_month" date NOT NULL,
	"reason" text NOT NULL,
	"set_by_id" text REFERENCES "users"("id") ON DELETE set null,
	"set_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "expense_limit_extensions_order_check" CHECK ("expires_month" > "from_month")
);--> statement-breakpoint
-- One request for approval: the extra amount of a spend past its limits, or a
-- difference Accounts want to record past their own allowance. Never edited
-- after it is decided; a correction makes a new version and the old one says
-- it was superseded.
CREATE TABLE "expense_approvals" (
	"id" text PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"expense_id" text NOT NULL REFERENCES "expense_entries"("id"),
	"version" integer DEFAULT 1 NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"extra_paise" bigint NOT NULL,
	"emergency" boolean DEFAULT false NOT NULL,
	"reason" text NOT NULL,
	"month" date NOT NULL,
	"breaches" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"route" text NOT NULL,
	"route_why" text,
	"approver_ids" text[] DEFAULT '{}' NOT NULL,
	"adjustment" jsonb,
	"requested_by_id" text NOT NULL REFERENCES "users"("id"),
	"requested_at" timestamp with time zone DEFAULT now() NOT NULL,
	"decided_by_id" text REFERENCES "users"("id") ON DELETE set null,
	"decided_at" timestamp with time zone,
	"decision_reason" text,
	"reminded_at" timestamp with time zone,
	CONSTRAINT "expense_approvals_kind_check" CHECK ("kind" in ('spend', 'adjustment')),
	CONSTRAINT "expense_approvals_status_check" CHECK ("status" in ('pending', 'approved', 'rejected', 'correction', 'superseded', 'withdrawn')),
	CONSTRAINT "expense_approvals_route_check" CHECK ("route" in ('manager', 'admin')),
	CONSTRAINT "expense_approvals_extra_check" CHECK ("extra_paise" > 0),
	CONSTRAINT "expense_approvals_decision_check" CHECK ("status" not in ('rejected', 'correction') or "decision_reason" is not null),
	CONSTRAINT "expense_approvals_adjustment_check" CHECK (("kind" = 'adjustment') = ("adjustment" is not null))
);--> statement-breakpoint
CREATE UNIQUE INDEX "expense_approvals_one_open" ON "expense_approvals" ("expense_id", "kind") WHERE "status" = 'pending' AND "kind" = 'spend';--> statement-breakpoint
CREATE INDEX "expense_approvals_pending_idx" ON "expense_approvals" ("status", "requested_at");--> statement-breakpoint
CREATE INDEX "expense_approvals_expense_idx" ON "expense_approvals" ("expense_id");
