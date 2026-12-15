-- Product Sharing in Upload & Bulk Forward. A forward is now one of two kinds: `forward` (the picture as it is,
-- with a caption — every existing row, by the default) and `product_share` (the picture as the header of the
-- approved WhatsApp template that shares a product, with the product's name). Adds columns only; no row changes
-- meaning, and every existing forward stays a plain forward.
ALTER TABLE "studio_forwards" ADD COLUMN IF NOT EXISTS "kind" text DEFAULT 'forward' NOT NULL;--> statement-breakpoint
ALTER TABLE "studio_forwards" ADD COLUMN IF NOT EXISTS "product_id" text;--> statement-breakpoint
ALTER TABLE "studio_forwards" ADD COLUMN IF NOT EXISTS "product_name" text;--> statement-breakpoint
ALTER TABLE "studio_forwards" DROP CONSTRAINT IF EXISTS "studio_forwards_product_id_products_id_fk";--> statement-breakpoint
ALTER TABLE "studio_forwards" ADD CONSTRAINT "studio_forwards_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "studio_forwards" DROP CONSTRAINT IF EXISTS "studio_forwards_kind";--> statement-breakpoint
ALTER TABLE "studio_forwards" ADD CONSTRAINT "studio_forwards_kind" CHECK ("kind" in ('forward','product_share'));--> statement-breakpoint
ALTER TABLE "studio_forwards" DROP CONSTRAINT IF EXISTS "studio_forwards_product_named";--> statement-breakpoint
ALTER TABLE "studio_forwards" ADD CONSTRAINT "studio_forwards_product_named" CHECK ("kind" <> 'product_share' or "product_name" is not null);
