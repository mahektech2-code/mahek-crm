-- Drum stock from consumption. The per-drum records stay the one ledger: a drum
-- is now also created when consumption empties it (`consumption`), and Mahek's
-- own drums can be `filled` with a Naked delivery. Nothing moves until the
-- go-live count is loaded (`erp_drum_golive` has no row before that).
ALTER TABLE "erp_empty_drums" ADD COLUMN IF NOT EXISTS "drum_type" text DEFAULT 'plastic' NOT NULL;--> statement-breakpoint
ALTER TABLE "erp_empty_drums" ADD COLUMN IF NOT EXISTS "fill_inward_id" text;--> statement-breakpoint
UPDATE "erp_empty_drums" d SET "drum_type" = i."drum_type" FROM "erp_inward" i WHERE i."id" = d."inward_id" AND i."drum_type" is not null;--> statement-breakpoint
ALTER TABLE "erp_empty_drums" DROP CONSTRAINT IF EXISTS "erp_empty_drums_type_check";--> statement-breakpoint
ALTER TABLE "erp_empty_drums" ADD CONSTRAINT "erp_empty_drums_type_check" CHECK ("drum_type" in ('plastic', 'ms'));--> statement-breakpoint
ALTER TABLE "erp_empty_drums" DROP CONSTRAINT IF EXISTS "erp_empty_drums_status_check";--> statement-breakpoint
ALTER TABLE "erp_empty_drums" ADD CONSTRAINT "erp_empty_drums_status_check" CHECK ("status" in ('available', 'returnable', 'review', 'filled', 'sold', 'returned', 'adjusted', 'cancelled'));--> statement-breakpoint
ALTER TABLE "erp_empty_drums" DROP CONSTRAINT IF EXISTS "erp_empty_drums_filled_check";--> statement-breakpoint
ALTER TABLE "erp_empty_drums" ADD CONSTRAINT "erp_empty_drums_filled_check" CHECK (("status" = 'filled') = ("fill_inward_id" is not null) AND ("status" <> 'filled' OR coalesce("ownership", '') = 'mahek'));--> statement-breakpoint
ALTER TABLE "erp_empty_drums" DROP CONSTRAINT IF EXISTS "erp_empty_drums_source_check";--> statement-breakpoint
ALTER TABLE "erp_empty_drums" ADD CONSTRAINT "erp_empty_drums_source_check" CHECK ("source" in ('scan', 'desk', 'opening', 'consumption'));--> statement-breakpoint
ALTER TABLE "erp_empty_drums" DROP CONSTRAINT IF EXISTS "erp_empty_drums_link_check";--> statement-breakpoint
ALTER TABLE "erp_empty_drums" ADD CONSTRAINT "erp_empty_drums_link_check" CHECK ("source" = 'opening' or ("purchase_id" is not null and "lot_no" is not null and (("source" = 'consumption' and ("actual_kg" is null or "actual_kg" > 0)) or ("actual_kg" is not null and "actual_kg" > 0))));--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "erp_drum_golive" (
  "id" text PRIMARY KEY NOT NULL,
  "counted_on" date NOT NULL,
  "loaded_at" timestamp with time zone DEFAULT now() NOT NULL,
  "loaded_by_id" text REFERENCES "users"("id"),
  CONSTRAINT "erp_drum_golive_one_check" CHECK ("id" = 'golive')
);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "erp_drum_lot_baselines" (
  "purchase_id" text PRIMARY KEY NOT NULL,
  "emptied" integer NOT NULL
);
