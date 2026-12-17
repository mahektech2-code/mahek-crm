-- "Drums belong to" gains a third answer, naked: the goods came loose, with no drum of anybody's.
-- Only the GRN line and the supplier master can say it; a recorded drum is still Mahek's or a supplier's.
-- Widens two checks. No row changes.
ALTER TABLE "erp_suppliers" DROP CONSTRAINT IF EXISTS "erp_suppliers_drum_ownership_check";--> statement-breakpoint
ALTER TABLE "erp_suppliers" ADD CONSTRAINT "erp_suppliers_drum_ownership_check" CHECK ("drum_ownership" is null or "drum_ownership" in ('mahek', 'returnable', 'naked'));--> statement-breakpoint
ALTER TABLE "erp_inward" DROP CONSTRAINT IF EXISTS "erp_inward_drum_ownership_check";--> statement-breakpoint
ALTER TABLE "erp_inward" ADD CONSTRAINT "erp_inward_drum_ownership_check" CHECK ("drum_ownership" is null or "drum_ownership" in ('mahek', 'returnable', 'naked'));
