-- Why a customer is not ordering, by sales month. Additive: one new table.
CREATE TABLE IF NOT EXISTS "customer_sales_notes" (
	"id" text PRIMARY KEY NOT NULL,
	"customer_id" text NOT NULL REFERENCES "customers"("id") ON DELETE CASCADE,
	"month" text NOT NULL,
	"reason" text NOT NULL,
	"details" text,
	"created_by_id" text REFERENCES "users"("id") ON DELETE SET NULL,
	"created_by_name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "customer_sales_notes_customer_idx" ON "customer_sales_notes" ("customer_id", "month", "created_at");
