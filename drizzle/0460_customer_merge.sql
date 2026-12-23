-- Admin merge of two customer records (requirements 19). Additive only: two
-- columns on customers, two new tables. Nothing is moved or deleted here.
ALTER TABLE "customers" ADD COLUMN IF NOT EXISTS "merged_into_id" text;
--> statement-breakpoint
ALTER TABLE "customers" ADD COLUMN IF NOT EXISTS "merged_at" timestamp with time zone;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "customer_merges" (
	"id" text PRIMARY KEY NOT NULL,
	"survivor_id" text NOT NULL REFERENCES "customers"("id"),
	"loser_id" text NOT NULL REFERENCES "customers"("id"),
	"reason" text NOT NULL,
	"merged_by_id" text REFERENCES "users"("id"),
	"merged_at" timestamp with time zone DEFAULT now() NOT NULL,
	"classification_choice" text,
	"before_snapshot" jsonb NOT NULL,
	"survivor_snapshot" jsonb NOT NULL,
	"moved" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"clashes" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"totals" jsonb DEFAULT '{}'::jsonb NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "customer_merges_survivor_idx" ON "customer_merges" USING btree ("survivor_id");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "customer_merges_loser_key" ON "customer_merges" USING btree ("loser_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "customer_aliases" (
	"old_id" text PRIMARY KEY NOT NULL REFERENCES "customers"("id"),
	"survivor_id" text NOT NULL REFERENCES "customers"("id"),
	"merge_id" text NOT NULL REFERENCES "customer_merges"("id"),
	"merged_by_id" text REFERENCES "users"("id"),
	"merged_at" timestamp with time zone DEFAULT now() NOT NULL,
	"reason" text NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "customer_aliases_survivor_idx" ON "customer_aliases" USING btree ("survivor_id");
