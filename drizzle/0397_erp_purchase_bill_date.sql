-- The date printed on the supplier's invoice, kept beside the bill number.
-- Nullable and left blank on every existing lot: nothing is filled from the
-- received date, and nothing is imported from Tally.
ALTER TABLE "erp_purchases" ADD COLUMN IF NOT EXISTS "bill_date" date;
