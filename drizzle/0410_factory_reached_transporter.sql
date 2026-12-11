-- Reached transporter from the factory app. A loader standing at the
-- transporter's godown marks bills reached; the phone's position is checked
-- against the godown's pin (erp.factory.reachRadiusM), or, where the godown has
-- no pin yet, becomes it. Additive only.
ALTER TABLE "erp_transports" ADD COLUMN IF NOT EXISTS "at_transport_by_id" text;--> statement-breakpoint
ALTER TABLE "erp_transports" ADD COLUMN IF NOT EXISTS "at_transport_from" text;--> statement-breakpoint
ALTER TABLE "erp_transports" ADD COLUMN IF NOT EXISTS "at_transport_godown_id" text;--> statement-breakpoint
ALTER TABLE "erp_transports" ADD COLUMN IF NOT EXISTS "at_transport_lat" double precision;--> statement-breakpoint
ALTER TABLE "erp_transports" ADD COLUMN IF NOT EXISTS "at_transport_lng" double precision;--> statement-breakpoint
ALTER TABLE "erp_transports" ADD COLUMN IF NOT EXISTS "at_transport_accuracy_m" double precision;--> statement-breakpoint
ALTER TABLE "erp_transports" ADD COLUMN IF NOT EXISTS "at_transport_distance_m" integer;--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "erp_transports" ADD CONSTRAINT "erp_transports_at_transport_by_id_users_id_fk" FOREIGN KEY ("at_transport_by_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;--> statement-breakpoint
ALTER TABLE "erp_transporter_godowns" ADD COLUMN IF NOT EXISTS "pin_from" text;--> statement-breakpoint
ALTER TABLE "erp_transporter_godowns" ADD COLUMN IF NOT EXISTS "pin_by_id" text;--> statement-breakpoint
ALTER TABLE "erp_transporter_godowns" ADD COLUMN IF NOT EXISTS "pin_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "erp_transporter_godowns" ADD COLUMN IF NOT EXISTS "pin_accuracy_m" double precision;--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "erp_transporter_godowns" ADD CONSTRAINT "erp_transporter_godowns_pin_by_id_users_id_fk" FOREIGN KEY ("pin_by_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;--> statement-breakpoint
UPDATE "erp_transporter_godowns" SET "pin_from" = 'office' WHERE "lat" IS NOT NULL AND "pin_from" IS NULL;--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "factory_reach_requests" (
	"id" text PRIMARY KEY NOT NULL,
	"transporter_key" text NOT NULL,
	"transporter_name" text NOT NULL,
	"transporter_id" text,
	"godown_id" text,
	"transport_ids" text[] NOT NULL,
	"lat" double precision NOT NULL,
	"lng" double precision NOT NULL,
	"accuracy_m" double precision NOT NULL,
	"distance_m" integer,
	"note" text,
	"status" text DEFAULT 'open' NOT NULL,
	"by_id" text NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"decided_by_id" text,
	"decided_at" timestamp with time zone,
	"decision" text,
	CONSTRAINT "factory_reach_requests_status_check" CHECK ("status" in ('open', 'done', 'dismissed'))
);--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "factory_reach_requests" ADD CONSTRAINT "factory_reach_requests_transporter_id_erp_transporters_id_fk" FOREIGN KEY ("transporter_id") REFERENCES "public"."erp_transporters"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "factory_reach_requests" ADD CONSTRAINT "factory_reach_requests_by_id_users_id_fk" FOREIGN KEY ("by_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "factory_reach_requests" ADD CONSTRAINT "factory_reach_requests_decided_by_id_users_id_fk" FOREIGN KEY ("decided_by_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "factory_reach_requests_open_idx" ON "factory_reach_requests" USING btree ("status","at");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "factory_reach_requests_one_open_key" ON "factory_reach_requests" USING btree ("transporter_key","by_id") WHERE "factory_reach_requests"."status" = 'open';
--> statement-breakpoint
-- Reached transporter is a factory department of its own, ticked in Admin →
-- Manage access → Factory like Lot testing.
ALTER TABLE "factory_staff" DROP CONSTRAINT IF EXISTS "factory_staff_area_check";--> statement-breakpoint
ALTER TABLE "factory_staff" ADD CONSTRAINT "factory_staff_area_check" CHECK ("area" in ('head', 'mixing', 'filling', 'packing', 'dispatch', 'qc', 'lots', 'reach'));--> statement-breakpoint
ALTER TABLE "factory_staff" DROP CONSTRAINT IF EXISTS "factory_staff_areas_check";--> statement-breakpoint
ALTER TABLE "factory_staff" ADD CONSTRAINT "factory_staff_areas_check" CHECK ("areas" <@ ARRAY['head','mixing','filling','packing','dispatch','qc','lots','reach']::text[] AND cardinality("areas") > 0 AND "area" = ANY("areas"));
