-- Buying predictability cache (requirement 12): a derived label and the spread
-- behind it, rebuilt by recomputeBuyingCycle. Additive: two nullable columns.
ALTER TABLE "customers" ADD COLUMN IF NOT EXISTS "cycle_predictability" text;
--> statement-breakpoint
ALTER TABLE "customers" ADD COLUMN IF NOT EXISTS "cycle_variation_pct" integer;
