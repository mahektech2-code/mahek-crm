-- Every server error a screen showed a code for, so the code can be looked up
-- after the container that raised it is replaced (src/lib/server-errors.ts).
-- Additive only.
CREATE TABLE IF NOT EXISTS "server_errors" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"digest" text NOT NULL,
	"occurred_at" timestamp with time zone DEFAULT now() NOT NULL,
	"method" text,
	"path" text,
	"route_path" text,
	"route_type" text,
	"render_source" text,
	"user_id" text REFERENCES "users"("id") ON DELETE set null,
	"name" text,
	"message" text,
	"stack" text,
	"cause" text,
	"build" text
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "server_errors_digest_idx" ON "server_errors" USING btree ("digest");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "server_errors_occurred_idx" ON "server_errors" USING btree ("occurred_at");
