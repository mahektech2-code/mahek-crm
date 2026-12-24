-- Tally's receipts and supplier payments checked against MahekOne, and the
-- bills that come every month. Additive only; nothing is backfilled.
CREATE TABLE IF NOT EXISTS "tally_receipt_reviews" (
	"company" text NOT NULL,
	"voucher_guid" text NOT NULL,
	"ledger_guid" text NOT NULL,
	"reason" text NOT NULL,
	"tally_paise" bigint NOT NULL,
	"mahek_paise" bigint NOT NULL,
	"reviewed_by_id" text REFERENCES "users"("id"),
	"reviewed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "tally_receipt_reviews_pk" PRIMARY KEY("company","voucher_guid","ledger_guid")
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "tally_supplier_links" (
	"supplier_id" text PRIMARY KEY NOT NULL REFERENCES "erp_suppliers"("id") ON DELETE cascade,
	"ledger_name" text NOT NULL,
	"linked_by_id" text REFERENCES "users"("id"),
	"linked_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "regular_bills" (
	"company" text NOT NULL,
	"ledger_guid" text NOT NULL,
	"name" text,
	"usual_paise" bigint,
	"by_day" integer,
	"followed" boolean DEFAULT true NOT NULL,
	"updated_by_id" text REFERENCES "users"("id"),
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "regular_bills_pk" PRIMARY KEY("company","ledger_guid"),
	CONSTRAINT "regular_bills_by_day" CHECK ("by_day" IS NULL OR "by_day" BETWEEN 1 AND 31)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "regular_bill_alerts" (
	"company" text NOT NULL,
	"ledger_guid" text NOT NULL,
	"month" text NOT NULL,
	"kind" text NOT NULL,
	"told_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "regular_bill_alerts_pk" PRIMARY KEY("company","ledger_guid","month","kind")
);
