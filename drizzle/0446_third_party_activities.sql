-- What a third-party shop ordered or paid, kept as activity only: never an
-- order, bill, receipt or ERP order. Additive: one new table.
CREATE TABLE IF NOT EXISTS "third_party_activities" (
	"id" text PRIMARY KEY NOT NULL,
	"customer_id" text NOT NULL REFERENCES "customers"("id") ON DELETE cascade,
	"distributor_customer_id" text REFERENCES "customers"("id") ON DELETE set null,
	"kind" text NOT NULL,
	"source" text NOT NULL,
	"user_id" text REFERENCES "users"("id"),
	"occurred_at" timestamp with time zone NOT NULL,
	"amount_paise" bigint,
	"line_items" jsonb,
	"mode" text,
	"reference" text,
	"note" text,
	"visit_id" text,
	"cancelled_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "third_party_activities_customer_idx" ON "third_party_activities" USING btree ("customer_id","occurred_at" DESC NULLS LAST);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "third_party_activities_user_idx" ON "third_party_activities" USING btree ("user_id","updated_at");
