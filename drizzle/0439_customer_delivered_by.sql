-- Who takes a customer's goods: our vehicle, a transporter, or the customer
-- decides. Null is "never asked"; lib/delivered-by.ts then reads the answer off
-- the transporter, so nothing is backfilled.
ALTER TABLE "customers" ADD COLUMN IF NOT EXISTS "delivered_by" text;
