-- HQ → Cost calculator: the owner's saved simulations. The calculator reads
-- recipes, purchases, SKUs, invoices and price lists and writes ONLY these two
-- tables. A calculation is the group; each Save is a new, never-updated version.
CREATE TABLE IF NOT EXISTS "cost_calculations" (
  "id" text PRIMARY KEY NOT NULL,
  "formulation_id" text NOT NULL REFERENCES "product_formulations"("id"),
  "product_name" text NOT NULL,
  "created_by_id" text NOT NULL REFERENCES "users"("id"),
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "cost_calculations_formulation_idx" ON "cost_calculations" ("formulation_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "cost_calculation_versions" (
  "id" text PRIMARY KEY NOT NULL,
  "calculation_id" text NOT NULL REFERENCES "cost_calculations"("id") ON DELETE CASCADE,
  "version" integer NOT NULL,
  "name" text NOT NULL,
  "customer_id" text REFERENCES "customers"("id") ON DELETE SET NULL,
  "customer_name" text,
  "snapshot" jsonb NOT NULL,
  "order_margin_percent" double precision,
  "created_by_id" text NOT NULL REFERENCES "users"("id"),
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "cost_calculation_versions_key" ON "cost_calculation_versions" ("calculation_id", "version");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "cost_calculation_versions_created_idx" ON "cost_calculation_versions" ("created_at");
