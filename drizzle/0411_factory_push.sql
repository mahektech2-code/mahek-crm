-- The Factory app rings: a new job, a lot's quality verdict, a supervisor's
-- answer. The address a phone rings on, and the ticket of the last message sent
-- to it, whose receipt is how a dead address is found. Additive only.
ALTER TABLE "factory_devices" ADD COLUMN IF NOT EXISTS "push_token" text;--> statement-breakpoint
ALTER TABLE "factory_devices" ADD COLUMN IF NOT EXISTS "push_ticket" text;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "factory_devices_push_idx" ON "factory_devices" USING btree ("user_id") WHERE "factory_devices"."push_token" is not null;
