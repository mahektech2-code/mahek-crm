ALTER TABLE "erp_return_dispositions" ADD COLUMN IF NOT EXISTS "damaged_boxes" integer NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE "erp_return_dispositions" ADD COLUMN IF NOT EXISTS "damaged_cans" integer NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE "erp_return_dispositions" ADD COLUMN IF NOT EXISTS "spoiled_litres" numeric(12, 3) NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE "erp_return_dispositions" ADD COLUMN IF NOT EXISTS "damage_reason" text;
--> statement-breakpoint
ALTER TABLE "erp_return_dispositions" ADD COLUMN IF NOT EXISTS "fault" text;
--> statement-breakpoint
ALTER TABLE "erp_return_dispositions" ADD COLUMN IF NOT EXISTS "held_qty" numeric(12, 3) NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE "erp_return_dispositions" ADD COLUMN IF NOT EXISTS "needs_qc" boolean NOT NULL DEFAULT false;
--> statement-breakpoint
ALTER TABLE "erp_return_dispositions" ADD COLUMN IF NOT EXISTS "qc_passed_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "erp_return_dispositions" ADD COLUMN IF NOT EXISTS "qc_passed_by_id" text REFERENCES "users"("id");
--> statement-breakpoint
ALTER TABLE "erp_return_dispositions" ADD COLUMN IF NOT EXISTS "packing_scrap_entry_id" text;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "erp_return_replacements" (
  "id" text PRIMARY KEY NOT NULL,
  "disposition_id" text NOT NULL REFERENCES "erp_return_dispositions"("id"),
  "customer_return_id" text NOT NULL REFERENCES "erp_customer_returns"("id"),
  "kind" text NOT NULL,
  "raw_material_id" text REFERENCES "erp_raw_materials"("id"),
  "sfg_lot_code" text,
  "godown_id" text NOT NULL REFERENCES "erp_godowns"("id"),
  "quantity" numeric(12, 3) NOT NULL,
  "cost_paise" bigint,
  "scrapped_cost_paise" bigint,
  "status" text NOT NULL DEFAULT 'pending',
  "posted_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "erp_return_replacements_kind_check" CHECK ("kind" in ('box', 'can', 'thinner')),
  CONSTRAINT "erp_return_replacements_status_check" CHECK ("status" in ('pending', 'posted', 'reversed')),
  CONSTRAINT "erp_return_replacements_item_check" CHECK (("kind" = 'thinner' and "sfg_lot_code" is not null) or ("kind" <> 'thinner' and "raw_material_id" is not null)),
  CONSTRAINT "erp_return_replacements_qty_check" CHECK ("quantity" > 0)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "erp_return_replacements_disposition_idx" ON "erp_return_replacements" USING btree ("disposition_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "erp_return_replacements_return_idx" ON "erp_return_replacements" USING btree ("customer_return_id");
--> statement-breakpoint
DROP TRIGGER IF EXISTS erp_ledger_tick ON "erp_return_replacements";
--> statement-breakpoint
CREATE TRIGGER erp_ledger_tick AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON "erp_return_replacements" FOR EACH STATEMENT EXECUTE FUNCTION erp_ledger_tick();
--> statement-breakpoint
INSERT INTO "erp_ref_values" ("id", "list_key", "value", "sort_order") VALUES
  ('erprv_scrap_packing', 'scrapCategory', 'Packing scrap', 5)
ON CONFLICT DO NOTHING;
