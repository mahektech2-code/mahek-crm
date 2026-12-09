-- Lot testing is a factory department of its own: whoever is placed in it
-- records and verifies raw-material lot tests on the Factory app.
ALTER TABLE "factory_staff" DROP CONSTRAINT IF EXISTS "factory_staff_area_check";--> statement-breakpoint
ALTER TABLE "factory_staff" ADD CONSTRAINT "factory_staff_area_check" CHECK ("area" in ('head', 'mixing', 'filling', 'packing', 'dispatch', 'qc', 'lots'));--> statement-breakpoint
ALTER TABLE "factory_staff" DROP CONSTRAINT IF EXISTS "factory_staff_areas_check";--> statement-breakpoint
ALTER TABLE "factory_staff" ADD CONSTRAINT "factory_staff_areas_check" CHECK ("areas" <@ ARRAY['head','mixing','filling','packing','dispatch','qc','lots']::text[] AND cardinality("areas") > 0 AND "area" = ANY("areas"));
