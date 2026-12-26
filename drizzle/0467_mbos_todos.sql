CREATE TABLE IF NOT EXISTS "mbos_todos" (
	"id" text PRIMARY KEY NOT NULL,
	"client_created_at" timestamp with time zone,
	"server_created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by_id" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by_id" text,
	"device_id" text,
	"user_id" text NOT NULL REFERENCES "users"("id") ON DELETE cascade,
	"title" text NOT NULL,
	"due_date" date,
	"status" text DEFAULT 'open' NOT NULL,
	"completed_at" timestamp with time zone
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "mbos_todos_user_idx" ON "mbos_todos" ("user_id","updated_at");
