-- What AI makes of each Tally payment that has no expense matched to it yet,
-- and the disagreements people raise about one. docs/agents/expenses.md.
CREATE TABLE "expense_ai_reads" (
	"payment_key" text PRIMARY KEY NOT NULL,
	"fingerprint" text NOT NULL,
	"outcome" text NOT NULL,
	"strength" text NOT NULL,
	"confidence" integer DEFAULT 0 NOT NULL,
	"expense_ids" text[] DEFAULT '{}' NOT NULL,
	"reason" text NOT NULL,
	"draft" jsonb,
	"model" text,
	"read_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "expense_ai_reads_outcome_check" CHECK ("outcome" in ('match', 'draft')),
	CONSTRAINT "expense_ai_reads_strength_check" CHECK ("strength" in ('strong', 'likely', 'weak')),
	CONSTRAINT "expense_ai_reads_match_check" CHECK (("outcome" = 'match') = (cardinality("expense_ids") > 0))
);--> statement-breakpoint
CREATE TABLE "expense_ai_rejections" (
	"payment_key" text NOT NULL,
	"expense_id" text NOT NULL REFERENCES "expense_entries"("id") ON DELETE cascade,
	"by_id" text REFERENCES "users"("id") ON DELETE set null,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "expense_ai_rejections_pk" PRIMARY KEY ("payment_key", "expense_id")
);--> statement-breakpoint
CREATE TABLE "expense_conflicts" (
	"id" text PRIMARY KEY NOT NULL,
	"payment_key" text,
	"expense_id" text REFERENCES "expense_entries"("id"),
	"title" text NOT NULL,
	"amount_paise" bigint NOT NULL,
	"kind" text NOT NULL,
	"with_who" text NOT NULL,
	"assignee_id" text REFERENCES "users"("id") ON DELETE set null,
	"with_since" timestamp with time zone DEFAULT now() NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"proposal" jsonb,
	"raised_by_id" text REFERENCES "users"("id") ON DELETE set null,
	"raised_at" timestamp with time zone DEFAULT now() NOT NULL,
	"escalated_at" timestamp with time zone,
	"settled_by_id" text REFERENCES "users"("id") ON DELETE set null,
	"settled_at" timestamp with time zone,
	"settled_note" text,
	CONSTRAINT "expense_conflicts_about_check" CHECK ("payment_key" is not null or "expense_id" is not null),
	CONSTRAINT "expense_conflicts_kind_check" CHECK ("kind" in ('amount', 'twice', 'payee', 'no_bill', 'unknown', 'other')),
	CONSTRAINT "expense_conflicts_with_check" CHECK ("with_who" in ('person', 'accounts', 'founders')),
	CONSTRAINT "expense_conflicts_status_check" CHECK ("status" in ('open', 'settled')),
	CONSTRAINT "expense_conflicts_settled_check" CHECK (("status" = 'settled') = ("settled_at" is not null)),
	CONSTRAINT "expense_conflicts_amount_check" CHECK ("amount_paise" >= 0)
);--> statement-breakpoint
CREATE UNIQUE INDEX "expense_conflicts_open_key" ON "expense_conflicts" USING btree ((coalesce("payment_key", '')), (coalesce("expense_id", ''))) WHERE "status" = 'open';--> statement-breakpoint
CREATE INDEX "expense_conflicts_with_idx" ON "expense_conflicts" USING btree ("status", "with_who", "assignee_id");--> statement-breakpoint
CREATE TABLE "expense_conflict_messages" (
	"id" text PRIMARY KEY NOT NULL,
	"conflict_id" text NOT NULL REFERENCES "expense_conflicts"("id") ON DELETE cascade,
	"kind" text DEFAULT 'message' NOT NULL,
	"body" text NOT NULL,
	"by_id" text REFERENCES "users"("id") ON DELETE set null,
	"at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "expense_conflict_messages_kind_check" CHECK ("kind" in ('message', 'event'))
);--> statement-breakpoint
CREATE INDEX "expense_conflict_messages_conflict_idx" ON "expense_conflict_messages" USING btree ("conflict_id", "at");--> statement-breakpoint
CREATE TABLE "expense_payments_elsewhere" (
	"payment_key" text PRIMARY KEY NOT NULL,
	"amount_paise" bigint NOT NULL,
	"counted_in" text NOT NULL,
	"by_id" text REFERENCES "users"("id") ON DELETE set null,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "expense_payments_elsewhere_amount_check" CHECK ("amount_paise" > 0)
);--> statement-breakpoint
ALTER TABLE "expense_entries" ADD COLUMN "bill_waived_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "expense_entries" ADD COLUMN "bill_waived_by_id" text REFERENCES "users"("id") ON DELETE set null;--> statement-breakpoint
ALTER TABLE "expense_entries" ADD COLUMN "bill_waived_reason" text;
