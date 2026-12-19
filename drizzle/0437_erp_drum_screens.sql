-- Empty Drum & Scrap is three screens: New Empty Drum Weight (new), Empty Drum (takes in Returnable
-- drum outward) and Scrap Sale. Permissions follow, and a drum weighed before its consumption is
-- recorded waits as `weighed`: not stock. Safe to run again.
ALTER TABLE "erp_empty_drums" DROP CONSTRAINT IF EXISTS "erp_empty_drums_status_check";--> statement-breakpoint
ALTER TABLE "erp_empty_drums" ADD CONSTRAINT "erp_empty_drums_status_check" CHECK ("status" in ('available', 'returnable', 'review', 'weighed', 'filled', 'sold', 'returned', 'adjusted', 'cancelled'));--> statement-breakpoint
INSERT INTO "app_module_access" ("id", "user_id", "app", "module", "granted_by_id")
SELECT DISTINCT ON (m."user_id", k."to")
       'mod_' || substr(md5(m."user_id" || '|' || k."to"), 1, 16), m."user_id", m."app", k."to", m."granted_by_id"
  FROM "app_module_access" m
  JOIN (VALUES ('erp.drumReturns', 'erp.emptyDrums'), ('erp.emptyDrums', 'erp.drumWeight')) AS k("from", "to") ON k."from" = m."module"
 WHERE m."app"::text = 'erp'
 ORDER BY m."user_id", k."to"
ON CONFLICT DO NOTHING;--> statement-breakpoint
DELETE FROM "app_module_access" WHERE "app"::text = 'erp' AND ("module" = 'erp.drumReturns' OR "module" LIKE 'erp.drumReturns.%');
--> statement-breakpoint
-- Empty drums bought through a GRN join Mahek's stock. Their purchase is remembered without a key to
-- it, so a voided GRN takes them out again instead of being held by them.
ALTER TABLE "erp_empty_drums" ADD COLUMN IF NOT EXISTS "bought_purchase_id" text;--> statement-breakpoint
ALTER TABLE "erp_empty_drums" DROP CONSTRAINT IF EXISTS "erp_empty_drums_source_check";--> statement-breakpoint
ALTER TABLE "erp_empty_drums" ADD CONSTRAINT "erp_empty_drums_source_check" CHECK ("source" in ('scan', 'desk', 'opening', 'consumption', 'purchase'));--> statement-breakpoint
ALTER TABLE "erp_empty_drums" DROP CONSTRAINT IF EXISTS "erp_empty_drums_link_check";--> statement-breakpoint
ALTER TABLE "erp_empty_drums" ADD CONSTRAINT "erp_empty_drums_link_check" CHECK ("source" in ('opening', 'purchase') or ("purchase_id" is not null and "lot_no" is not null and (("source" = 'consumption' and ("actual_kg" is null or "actual_kg" > 0)) or ("actual_kg" is not null and "actual_kg" > 0))));
