-- Customer order tracking: how a cleared order will be prepared, when a city update was
-- recorded, and the delivery date a customer was first told.
ALTER TABLE "erp_orders" ADD COLUMN IF NOT EXISTS "production_mode" text DEFAULT 'under_process' NOT NULL;--> statement-breakpoint
ALTER TABLE "erp_orders" ADD CONSTRAINT "erp_orders_production_mode_check" CHECK ("production_mode" in ('under_process', 'scheduled'));--> statement-breakpoint
-- Added without a default first: old events never stored when they were recorded, and must stay empty.
ALTER TABLE "erp_transport_events" ADD COLUMN IF NOT EXISTS "recorded_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "erp_transport_events" ALTER COLUMN "recorded_at" SET DEFAULT now();--> statement-breakpoint
ALTER TABLE "erp_transports" ADD COLUMN IF NOT EXISTS "first_expected_on" date;
