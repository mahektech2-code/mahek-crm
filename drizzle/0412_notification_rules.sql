-- Who is told about what, as the Admin Console decided it. One row per kind of
-- notification somebody has changed; a kind with no row tells whom the code's
-- catalogue says (src/lib/notification-events). Additive only.
CREATE TABLE IF NOT EXISTS "notification_rules" (
	"event_key" text PRIMARY KEY NOT NULL,
	"slots" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"extras" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"updated_by_id" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "notification_rules" ADD CONSTRAINT "notification_rules_updated_by_id_users_id_fk" FOREIGN KEY ("updated_by_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
