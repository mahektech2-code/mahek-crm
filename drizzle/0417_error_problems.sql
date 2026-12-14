-- One row per FAULT, grouping the occurrences in server_errors, and the road
-- from first sighting to the fix being live (src/lib/engines/error-autofix.ts).
-- Browser errors are kept beside server ones from here, and have no digest.
-- Additive only.
ALTER TABLE "server_errors" ALTER COLUMN "digest" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "server_errors" ADD COLUMN IF NOT EXISTS "origin" text DEFAULT 'server' NOT NULL;--> statement-breakpoint
ALTER TABLE "server_errors" ADD COLUMN IF NOT EXISTS "fingerprint" text;--> statement-breakpoint
ALTER TABLE "server_errors" ADD COLUMN IF NOT EXISTS "problem_id" bigint;--> statement-breakpoint
ALTER TABLE "server_errors" ADD COLUMN IF NOT EXISTS "user_agent" text;--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "error_problems" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"fingerprint" text NOT NULL,
	"origin" text DEFAULT 'server' NOT NULL,
	"title" text NOT NULL,
	"route_path" text,
	"first_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"occurrences" integer DEFAULT 0 NOT NULL,
	"first_build" text,
	"last_build" text,
	"kind" text,
	"kind_by_id" text REFERENCES "users"("id") ON DELETE set null,
	"read" jsonb,
	"read_model" text,
	"read_at" timestamp with time zone,
	"claimed_at" timestamp with time zone,
	"protected" boolean DEFAULT false NOT NULL,
	"issue_number" integer,
	"issue_url" text,
	"issue_opened_at" timestamp with time zone,
	"ai_fix_requested_at" timestamp with time zone,
	"attempts" integer DEFAULT 0 NOT NULL,
	"pr_number" integer,
	"pr_url" text,
	"pr_seen_at" timestamp with time zone,
	"pr_state" text,
	"pr_merged_sha" text,
	"live_build" text,
	"live_at" timestamp with time zone,
	"builds_before_fix" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"failed_prs" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"resolved_at" timestamp with time zone,
	"regressed_at" timestamp with time zone,
	"rebuilt_at" timestamp with time zone,
	"notified_at" timestamp with time zone,
	"muted_at" timestamp with time zone,
	"muted_by_id" text REFERENCES "users"("id") ON DELETE set null,
	"checked_at" timestamp with time zone,
	"last_step" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "error_problems_kind_check" CHECK ("kind" is null or "kind" in ('code_bug','stale_data','outside_service','server_strain','stale_tab','bad_input','noise')),
	CONSTRAINT "error_problems_pr_state_check" CHECK ("pr_state" is null or "pr_state" in ('open','merged','closed'))
);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "error_problems_fingerprint_key" ON "error_problems" USING btree ("fingerprint");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "error_problems_last_seen_idx" ON "error_problems" USING btree ("last_seen_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "error_problems_issue_idx" ON "error_problems" USING btree ("issue_number") WHERE "issue_number" is not null;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "server_errors_problem_idx" ON "server_errors" USING btree ("problem_id", "occurred_at");
