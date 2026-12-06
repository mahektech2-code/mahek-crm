-- MEETINGS (docs/agents/meetings.md): notes, transcripts and files read by AI
-- into a summary, decisions, action items and SUGGESTED tasks, which wait in
-- Tasks › Suggested until somebody adds or dismisses each one. Additive: six
-- new tables, a sequence and two enum values; nothing existing changes.
--
-- The app_id value is only declared here, never used (drizzle-kit applies
-- every pending migration in one transaction). Grant it on the Access screen
-- or with: npm run app:grant -- meetings <email> --level=admin
ALTER TYPE "public"."app_id" ADD VALUE IF NOT EXISTS 'meetings';--> statement-breakpoint
ALTER TYPE "public"."attachment_parent" ADD VALUE IF NOT EXISTS 'meeting';--> statement-breakpoint
CREATE SEQUENCE IF NOT EXISTS meeting_ref_seq START 1;--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "meetings" (
	"id" text PRIMARY KEY NOT NULL,
	"ref" text NOT NULL,
	"title" text NOT NULL,
	"kind" text DEFAULT 'internal' NOT NULL,
	"held_on" date NOT NULL,
	"title_given" boolean DEFAULT false NOT NULL,
	"date_given" boolean DEFAULT false NOT NULL,
	"starts_at" text,
	"duration_min" integer,
	"place" text,
	"source_kind" text NOT NULL,
	"source_name" text,
	"source_url" text,
	"raw_text" text DEFAULT '' NOT NULL,
	"ai_state" text DEFAULT 'reading' NOT NULL,
	"ai_stage" smallint DEFAULT 0 NOT NULL,
	"ai_error" text,
	"ai_provider" text,
	"ai_model" text,
	"ai_ms" integer,
	"read_at" timestamp with time zone,
	"summary" text,
	"decisions" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"risks" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"questions" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"topics" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_by_id" text NOT NULL REFERENCES "users"("id"),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "meetings_source_kind" CHECK ("source_kind" in ('paste','upload','link')),
	CONSTRAINT "meetings_ai_state" CHECK ("ai_state" in ('reading','read','failed')),
	CONSTRAINT "meetings_starts_at" CHECK ("starts_at" is null or "starts_at" ~ '^[0-2][0-9]:[0-5][0-9]$')
);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "meetings_ref_key" ON "meetings" ("ref");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "meetings_held_idx" ON "meetings" ("held_on" DESC);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "meeting_people" (
	"id" text PRIMARY KEY NOT NULL,
	"meeting_id" text NOT NULL REFERENCES "meetings"("id") ON DELETE CASCADE,
	"seq" smallint NOT NULL,
	"name" text NOT NULL,
	"user_id" text REFERENCES "users"("id") ON DELETE SET NULL,
	"role" text
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "meeting_people_meeting_idx" ON "meeting_people" ("meeting_id","seq");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "meeting_people_user_idx" ON "meeting_people" ("user_id");--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "meeting_lines" (
	"meeting_id" text NOT NULL REFERENCES "meetings"("id") ON DELETE CASCADE,
	"seq" integer NOT NULL,
	"at" text,
	"speaker" text,
	"body" text NOT NULL,
	CONSTRAINT "meeting_lines_meeting_id_seq_pk" PRIMARY KEY ("meeting_id","seq")
);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "meeting_actions" (
	"id" text PRIMARY KEY NOT NULL,
	"meeting_id" text NOT NULL REFERENCES "meetings"("id") ON DELETE CASCADE,
	"seq" smallint NOT NULL,
	"body" text NOT NULL,
	"who_name" text,
	"user_id" text REFERENCES "users"("id") ON DELETE SET NULL,
	"line_seq" integer
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "meeting_actions_meeting_idx" ON "meeting_actions" ("meeting_id","seq");--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "meeting_suggestions" (
	"id" text PRIMARY KEY NOT NULL,
	"meeting_id" text NOT NULL REFERENCES "meetings"("id") ON DELETE CASCADE,
	"seq" smallint NOT NULL,
	"title" text NOT NULL,
	"note" text,
	"assignee_id" text REFERENCES "users"("id") ON DELETE SET NULL,
	"assignee_name" text,
	"app" text DEFAULT 'tasks' NOT NULL,
	"priority" text DEFAULT 'normal' NOT NULL,
	"due_date" date NOT NULL,
	"due_time" text,
	"quote" text,
	"line_seq" integer,
	"confidence" text DEFAULT 'medium' NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"task_id" text REFERENCES "tasks"("id") ON DELETE SET NULL,
	"decided_by_id" text REFERENCES "users"("id"),
	"decided_at" timestamp with time zone,
	"edited" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "meeting_suggestions_status" CHECK ("status" in ('pending','added','dismissed')),
	CONSTRAINT "meeting_suggestions_priority" CHECK ("priority" in ('urgent','high','normal','low')),
	CONSTRAINT "meeting_suggestions_confidence" CHECK ("confidence" in ('high','medium','low')),
	CONSTRAINT "meeting_suggestions_due_time" CHECK ("due_time" is null or "due_time" ~ '^[0-2][0-9]:[0-5][0-9]$'),
	CONSTRAINT "meeting_suggestions_decided" CHECK (("status" = 'pending') = ("decided_at" is null))
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "meeting_suggestions_meeting_idx" ON "meeting_suggestions" ("meeting_id","seq");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "meeting_suggestions_pending_idx" ON "meeting_suggestions" ("due_date") WHERE status = 'pending';--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "meeting_suggestions_assignee_idx" ON "meeting_suggestions" ("assignee_id","status");--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "meeting_files" (
	"id" text PRIMARY KEY NOT NULL,
	"meeting_id" text NOT NULL REFERENCES "meetings"("id") ON DELETE CASCADE,
	"filename" text NOT NULL,
	"content_type" text NOT NULL,
	"size_bytes" integer NOT NULL,
	"attachment_id" text REFERENCES "attachments"("id") ON DELETE SET NULL,
	"text" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "meeting_files_meeting_idx" ON "meeting_files" ("meeting_id");
