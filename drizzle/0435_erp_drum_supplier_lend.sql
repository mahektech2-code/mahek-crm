-- A supplier return may take Mahek's own empty drums for the excess. Those are marked with who they
-- were lent to; the same number of that supplier's later emptied drums then becomes Mahek's.
ALTER TABLE "erp_empty_drums" ADD COLUMN IF NOT EXISTS "lent_to_supplier_id" text REFERENCES "erp_suppliers"("id");--> statement-breakpoint
ALTER TABLE "erp_empty_drums" ADD COLUMN IF NOT EXISTS "reclaimed_from_supplier_id" text REFERENCES "erp_suppliers"("id");--> statement-breakpoint
ALTER TABLE "erp_empty_drums" DROP CONSTRAINT IF EXISTS "erp_empty_drums_stock_check";--> statement-breakpoint
ALTER TABLE "erp_empty_drums" ADD CONSTRAINT "erp_empty_drums_stock_check" CHECK (
    ("status" <> 'available' or coalesce("ownership", '') = 'mahek')
    and ("status" <> 'returnable' or coalesce("ownership", '') = 'returnable')
    and ("status" <> 'sold' or (coalesce("ownership", '') = 'mahek' and "scrap_sale_id" is not null))
    and ("status" <> 'returned' or ("return_id" is not null and (coalesce("ownership", '') = 'returnable' or "lent_to_supplier_id" is not null)))
    and ("status" <> 'review' or "review_reason" is not null)
);
