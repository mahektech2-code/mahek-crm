-- The e-invoice and e-way bill of each Tally sales bill, read back from Tally
-- after Accounts make them there, and what that part of each read found.
-- See "E-invoice and e-way bill, read back" in docs/agents/tally.md.
CREATE TABLE "tally_einvoices" (
	"company" text NOT NULL,
	"guid" text NOT NULL,
	"voucher_number" text,
	"voucher_date" date,
	"irn" text,
	"ack_no" text,
	"ack_date" date,
	"irn_cancelled" boolean DEFAULT false NOT NULL,
	"eway_bill_no" text,
	"eway_bill_date" date,
	"hash" text NOT NULL,
	"first_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"changed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "tally_einvoices_company_guid_pk" PRIMARY KEY("company","guid")
);--> statement-breakpoint
CREATE INDEX "tally_einvoices_number_idx" ON "tally_einvoices" USING btree ("voucher_number");--> statement-breakpoint
ALTER TABLE "tally_sync_runs" ADD COLUMN "einvoices" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "tally_sync_runs" ADD COLUMN "einvoice_error" text;
