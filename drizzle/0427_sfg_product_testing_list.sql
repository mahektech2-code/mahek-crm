-- The tests an SFG product's QC must record, set on ERP > Masters > SFG products. Empty is "nobody has said",
-- which is what every product is when this runs: QC goes on asking about every test and requiring none.
ALTER TABLE "product_formulations" ADD COLUMN IF NOT EXISTS "testing_list" text[] DEFAULT '{}'::text[] NOT NULL;
