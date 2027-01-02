ALTER TABLE "erp_orders" ADD COLUMN IF NOT EXISTS "freight_term" text;--> statement-breakpoint
ALTER TABLE "erp_orders" ADD COLUMN IF NOT EXISTS "delivery_type" text;
