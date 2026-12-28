-- PORTER, a vehicle hired on the day: chosen on "Delivered by", with its number
-- on the order. It is a transporter of that name that delivers without an LR.
ALTER TABLE "erp_orders" ADD COLUMN IF NOT EXISTS "vehicle_no" text;--> statement-breakpoint
ALTER TABLE "erp_order_intakes" ADD COLUMN IF NOT EXISTS "vehicle_no" text;--> statement-breakpoint
INSERT INTO "erp_transporters" ("id", "name", "active", "delivers_direct")
SELECT 'etr_porter', 'Porter', true, true
 WHERE NOT EXISTS (SELECT 1 FROM "erp_transporters" WHERE lower(trim("name")) = 'porter');--> statement-breakpoint
UPDATE "erp_transporters" SET "active" = true, "delivers_direct" = true WHERE lower(trim("name")) = 'porter';
