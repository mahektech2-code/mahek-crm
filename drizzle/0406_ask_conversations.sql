-- Ask AI keeps its conversations, so a person can reopen what they asked.
-- One row per conversation per app drawer; the turns (question, answer, the
-- tables and charts it showed) are written by the server as each answer
-- finishes. Pruned after `askHistory.days`. A new table: nothing existing moves.
CREATE TABLE IF NOT EXISTS "ask_conversations" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"app" text NOT NULL,
	"title" text NOT NULL,
	"turns" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "ask_conversations" ADD CONSTRAINT "ask_conversations_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "ask_conversations_user_app_idx" ON "ask_conversations" USING btree ("user_id","app","updated_at");
