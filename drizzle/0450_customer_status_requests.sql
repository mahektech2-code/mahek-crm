-- Customer Lost / Dead requests (13.3, 13.5): the request and its decision, one
-- row each. Additive: one new table. Names no enum value (0449 added them).
CREATE TABLE IF NOT EXISTS "customer_status_requests" (
	"id" text PRIMARY KEY NOT NULL,
	"customer_id" text NOT NULL REFERENCES "customers"("id") ON DELETE cascade,
	"kind" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"reason" text NOT NULL,
	"remarks" text,
	"status_at_request" text,
	"requested_by_id" text REFERENCES "users"("id"),
	"requested_at" timestamp with time zone DEFAULT now() NOT NULL,
	"decided_by_id" text REFERENCES "users"("id"),
	"decided_at" timestamp with time zone,
	"decision_remarks" text,
	"outstanding_at_decision" bigint,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "customer_status_requests_customer_idx" ON "customer_status_requests" USING btree ("customer_id","requested_at" DESC NULLS LAST);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "customer_status_requests_pending_key" ON "customer_status_requests" USING btree ("customer_id","kind") WHERE status = 'pending';
