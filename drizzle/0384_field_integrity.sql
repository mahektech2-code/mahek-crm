-- FIELD INTEGRITY: live refresh, fake GPS, activity, geofence and device facts.
-- See docs/agents/home-time-and-field-integrity.md.

-- WHEN THE OFFICE LAST CHANGED SOMETHING A PERSON'S PHONE HOLDS. Bumped by
-- nudgeHandsets(); read by /api/mbos/ping, which a phone with the app open asks
-- every few seconds instead of pulling its whole delta. user_id '*' is the
-- mark for everybody (a setting or a remote-control item changed).
-- nudged_at throttles the silent push to one per person per few seconds.
create table if not exists "mbos_sync_marks" (
  "user_id" text primary key,
  "changed_at" timestamp with time zone not null default now(),
  "reason" text,
  "nudged_at" timestamp with time zone
);

-- A reading the phone itself marked as coming from a fake-location app, and
-- what the phone thought he was doing when it took it.
alter table "mbos_positions" add column if not exists "mocked" boolean;
alter table "mbos_positions" add column if not exists "activity" text;
alter table "mbos_positions" drop constraint if exists "mbos_positions_activity";
alter table "mbos_positions" add constraint "mbos_positions_activity" check (
  "activity" is null or "activity" in ('still','walking','running','on_bicycle','in_vehicle','unknown')
);

-- What the trail says the day did with fake locations and with movement.
alter table "mbos_attendance_days" add column if not exists "mock_location_at" timestamp with time zone;
alter table "mbos_attendance_days" add column if not exists "mock_fixes" integer;
alter table "mbos_attendance_days" add column if not exists "still_seconds" integer;
alter table "mbos_attendance_days" add column if not exists "vehicle_seconds" integer;
alter table "mbos_attendance_days" add column if not exists "home_events" integer;

-- THE OS's OWN WORD that he crossed the home circle, from Android's Geofencing
-- API. Evidence beside the trail, never instead of it: a transition is
-- delivered even with the app killed, which is exactly the case the trail is
-- weakest in. Its id is its own reading, like a position's.
create table if not exists "mbos_home_events" (
  "id" text primary key,
  "user_id" text not null references "users"("id") on delete cascade,
  "device_id" text,
  "pin_id" text references "mbos_home_pins"("id") on delete set null,
  "kind" text not null,
  "at" timestamp with time zone not null,
  "lat" double precision,
  "lng" double precision,
  "accuracy_m" integer,
  "created_at" timestamp with time zone not null default now(),
  constraint "mbos_home_events_kind" check ("kind" in ('enter','exit','dwell'))
);
create index if not exists "mbos_home_events_user_at_idx" on "mbos_home_events" ("user_id", "at");

-- What the phone says about itself that IMEI used to be wanted for. IMEI is
-- not readable by an ordinary app since Android 10; these are.
alter table "mbos_devices" add column if not exists "android_id" text;
alter table "mbos_devices" add column if not exists "manufacturer" text;
alter table "mbos_devices" add column if not exists "os_version" text;
alter table "mbos_devices" add column if not exists "api_level" integer;
alter table "mbos_devices" add column if not exists "is_emulator" boolean;
alter table "mbos_devices" add column if not exists "dev_options_on" boolean;
alter table "mbos_devices" add column if not exists "mock_app_seen_at" timestamp with time zone;
alter table "mbos_devices" add column if not exists "activity_permission" text;
alter table "mbos_devices" add column if not exists "geofence_state" text;
alter table "mbos_devices" add column if not exists "integrity_verdict" text;
alter table "mbos_devices" add column if not exists "integrity_detail" jsonb;
alter table "mbos_devices" add column if not exists "integrity_at" timestamp with time zone;
alter table "mbos_devices" add column if not exists "device_facts_at" timestamp with time zone;
alter table "mbos_devices" drop constraint if exists "mbos_devices_integrity_verdict";
alter table "mbos_devices" add constraint "mbos_devices_integrity_verdict" check (
  "integrity_verdict" is null or "integrity_verdict" in ('strong','device','basic','failed','unverified','error')
);
