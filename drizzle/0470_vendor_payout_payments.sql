CREATE TABLE IF NOT EXISTS "vendor_payout_payments" (
  "id" text PRIMARY KEY NOT NULL,
  "payout_id" text NOT NULL REFERENCES "vendor_payouts"("id") ON DELETE CASCADE,
  "paid_on" date NOT NULL,
  "amount_paise" bigint NOT NULL,
  "mode" text,
  "reference" text,
  "closes" boolean DEFAULT false NOT NULL,
  "source" text NOT NULL,
  "tally_company" text,
  "tally_guid" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "created_by_id" text REFERENCES "users"("id"),
  "voided_at" timestamp with time zone,
  "voided_by_id" text REFERENCES "users"("id"),
  "void_reason" text,
  CONSTRAINT "vendor_payout_payments_amount_check" CHECK ("amount_paise" >= 0),
  CONSTRAINT "vendor_payout_payments_source_check" CHECK ("source" in ('manual', 'bank', 'tally'))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "vendor_payout_payments_payout_idx" ON "vendor_payout_payments" ("payout_id");
--> statement-breakpoint
ALTER TABLE "vendor_payouts" ADD COLUMN IF NOT EXISTS "tally_skip" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
INSERT INTO "vendor_payout_payments" ("id", "payout_id", "paid_on", "amount_paise", "mode", "reference", "closes", "source", "created_at", "created_by_id")
SELECT 'vpp_' || p.id, p.id, coalesce(p.paid_on, p.pay_on), coalesce(p.paid_amount_paise, p.amount_paise), p.payment_mode, p.payment_reference, true, 'manual', p.updated_at, p.paid_by_id
  FROM "vendor_payouts" p WHERE p.status = 'paid'
ON CONFLICT DO NOTHING;
--> statement-breakpoint
DROP INDEX IF EXISTS "erp_bank_matches_payout_live_key";
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "erp_bank_matches_payout_line_live_key" ON "erp_bank_matches" ("line_id", "payout_id") WHERE "voided_at" is null and "payout_id" is not null;
