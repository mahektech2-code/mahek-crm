-- Drum Type on a GRN line, plastic or MS, and how many of Mahek's own drums a Naked line filled.
-- `naked_drums` is its own column on purpose: `drums` means drums that CAME with the goods, and every
-- reader of it (drums in use, the level screen's drum count, labels) would count Mahek's drums twice.
ALTER TABLE "erp_inward" ADD COLUMN IF NOT EXISTS "drum_type" text;--> statement-breakpoint
ALTER TABLE "erp_inward" ADD COLUMN IF NOT EXISTS "naked_drums" integer;--> statement-breakpoint
ALTER TABLE "erp_inward" DROP CONSTRAINT IF EXISTS "erp_inward_drum_type_check";--> statement-breakpoint
ALTER TABLE "erp_inward" ADD CONSTRAINT "erp_inward_drum_type_check" CHECK ("drum_type" is null or "drum_type" in ('plastic', 'ms'));--> statement-breakpoint
ALTER TABLE "erp_inward" DROP CONSTRAINT IF EXISTS "erp_inward_naked_drums_check";--> statement-breakpoint
ALTER TABLE "erp_inward" ADD CONSTRAINT "erp_inward_naked_drums_check" CHECK ("naked_drums" is null or "naked_drums" >= 0);--> statement-breakpoint
-- Old lines that brought drums, or were Naked, are Plastic until somebody corrects them. A stated type is never overwritten.
UPDATE "erp_inward" SET "drum_type" = 'plastic'
 WHERE "drum_type" is null AND "material_type" = 'Chemical' AND (coalesce("drums", 0) > 0 OR "drum_ownership" = 'naked');
