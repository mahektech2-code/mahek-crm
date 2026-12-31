-- Litres asked of one customer, one brand line, one month. It sits beside
-- monthly_targets (rupees and bills), which it never changes.
CREATE TABLE "customer_brand_targets" (
  "id" text PRIMARY KEY,
  "customer_id" text NOT NULL REFERENCES "customers"("id") ON DELETE CASCADE,
  "year" integer NOT NULL,
  "month" integer NOT NULL,
  "brand_id" text NOT NULL REFERENCES "product_brands"("id") ON DELETE CASCADE,
  "millilitres" bigint NOT NULL,
  "set_by_id" text REFERENCES "users"("id"),
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "customer_brand_targets_positive" CHECK ("millilitres" > 0)
);--> statement-breakpoint
CREATE UNIQUE INDEX "customer_brand_targets_key" ON "customer_brand_targets" ("customer_id","year","month","brand_id");--> statement-breakpoint
CREATE INDEX "customer_brand_targets_period_idx" ON "customer_brand_targets" ("year","month");
