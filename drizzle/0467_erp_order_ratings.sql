-- Rate our service after delivery: one rating per order, from the billing party.
CREATE TABLE IF NOT EXISTS "erp_order_ratings" (
	"id" text PRIMARY KEY NOT NULL,
	"order_no" integer NOT NULL,
	"customer_id" text NOT NULL,
	"stars" integer NOT NULL,
	"reasons" text[] DEFAULT '{}'::text[] NOT NULL,
	"comment" text,
	"complaint_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "erp_order_ratings_stars_check" CHECK ("stars" between 1 and 5)
);
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "erp_order_ratings" ADD CONSTRAINT "erp_order_ratings_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id");
EXCEPTION WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "erp_order_ratings" ADD CONSTRAINT "erp_order_ratings_complaint_id_complaints_id_fk" FOREIGN KEY ("complaint_id") REFERENCES "public"."complaints"("id") ON DELETE set null;
EXCEPTION WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "erp_order_ratings_order_key" ON "erp_order_ratings" ("order_no");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "erp_order_ratings_created_idx" ON "erp_order_ratings" ("created_at");
