-- "Never call again" now waits for the requester's manager. do_not_contact is
-- set at once (nobody is rung while it waits); these say it is still a request.
-- Additive only: every existing mark stays as it is, decided.
ALTER TABLE "customers" ADD COLUMN IF NOT EXISTS "dnc_requested" boolean NOT NULL DEFAULT false;
--> statement-breakpoint
ALTER TABLE "customers" ADD COLUMN IF NOT EXISTS "dnc_requested_by_id" text REFERENCES "users"("id");
--> statement-breakpoint
ALTER TABLE "customers" ADD COLUMN IF NOT EXISTS "dnc_requested_at" timestamp with time zone;
