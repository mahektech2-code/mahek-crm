-- A STOP FROM A NUMBER ON NO RECORD. Do-not-message is a flag on the customer, so a number the CRM does not know had
-- nowhere to keep "stop" and could be messaged again. One row per number (its last ten digits). Lifted, not deleted,
-- so who allowed messages again is kept. See docs/agents/studio.md.
create table if not exists "studio_wa_stops" (
  "phone_key" text primary key,
  "word" text not null,
  "stopped_at" timestamp with time zone not null default now(),
  "lifted_at" timestamp with time zone,
  "lifted_by_id" text references "users"("id") on delete set null
);
