-- WhatsApp's id for a template message we sent, linked to our own message, so
-- Wati's delivered and read events (which carry only WhatsApp's id) find it.
-- Additive only.
CREATE TABLE IF NOT EXISTS "wati_message_links" (
	"whatsapp_message_id" text PRIMARY KEY NOT NULL,
	"local_message_id" text NOT NULL,
	"linked_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "wati_message_links_local_key" ON "wati_message_links" USING btree ("local_message_id");
