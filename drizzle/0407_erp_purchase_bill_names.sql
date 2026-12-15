-- Purchase → Bills: the name printed on a supplier's invoice where it is not the
-- party's own. One row per bill (party + bill number), so every lot on the bill
-- shows the same name. The party on the lots is not touched. A new table:
-- nothing existing moves, and with no rows every bill reads as it did.
CREATE TABLE IF NOT EXISTS "erp_purchase_bill_names" (
	"id" text PRIMARY KEY NOT NULL,
	"supplier_id" text NOT NULL,
	"bill_number" text NOT NULL,
	"name_on_bill" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by_id" text,
	"updated_by_id" text
);--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "erp_purchase_bill_names" ADD CONSTRAINT "erp_purchase_bill_names_supplier_id_erp_suppliers_id_fk" FOREIGN KEY ("supplier_id") REFERENCES "public"."erp_suppliers"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "erp_purchase_bill_names" ADD CONSTRAINT "erp_purchase_bill_names_created_by_id_users_id_fk" FOREIGN KEY ("created_by_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "erp_purchase_bill_names_bill_key" ON "erp_purchase_bill_names" USING btree ("supplier_id","bill_number");
