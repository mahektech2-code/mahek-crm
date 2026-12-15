-- The AI connector: MahekOne inside Claude or ChatGPT, over MCP (src/lib/mcp/).
-- Additive only. The 'connector' app id is declared here and never used here:
-- drizzle-kit applies every pending migration in one transaction, and Postgres
-- refuses a new enum value inside the transaction that adds it. Grant it with
-- `npm run app:grant -- connector <email>` or the Access screen.
ALTER TYPE "public"."app_id" ADD VALUE IF NOT EXISTS 'connector';--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "mcp_clients" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"redirect_uris" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "mcp_grants" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL REFERENCES "users"("id") ON DELETE cascade,
	"client_id" text NOT NULL REFERENCES "mcp_clients"("id") ON DELETE cascade,
	"scopes" text NOT NULL,
	"refresh_hash" text NOT NULL,
	"prev_refresh_hash" text,
	"access_session_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_used_at" timestamp with time zone,
	"revoked_at" timestamp with time zone
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "mcp_grants_user_idx" ON "mcp_grants" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "mcp_grants_refresh_key" ON "mcp_grants" USING btree ("refresh_hash");--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "mcp_auth_codes" (
	"code_hash" text PRIMARY KEY NOT NULL,
	"client_id" text NOT NULL REFERENCES "mcp_clients"("id") ON DELETE cascade,
	"user_id" text NOT NULL REFERENCES "users"("id") ON DELETE cascade,
	"redirect_uri" text NOT NULL,
	"code_challenge" text NOT NULL,
	"scopes" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"used_at" timestamp with time zone
);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "mcp_calls" (
	"id" text PRIMARY KEY NOT NULL,
	"grant_id" text NOT NULL REFERENCES "mcp_grants"("id") ON DELETE cascade,
	"user_id" text NOT NULL REFERENCES "users"("id") ON DELETE cascade,
	"tool" text NOT NULL,
	"write" boolean DEFAULT false NOT NULL,
	"ok" boolean NOT NULL,
	"ms" integer NOT NULL,
	"error" text,
	"args_hash" text,
	"result" jsonb,
	"at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "mcp_calls_grant_at_idx" ON "mcp_calls" USING btree ("grant_id","at" DESC);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "mcp_calls_at_idx" ON "mcp_calls" USING btree ("at");--> statement-breakpoint
ALTER TABLE "sessions" ADD COLUMN IF NOT EXISTS "mcp_grant_id" text REFERENCES "mcp_grants"("id") ON DELETE cascade;
