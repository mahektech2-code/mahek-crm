-- HOME TIME: a working day runs from leaving home to getting back to it.
--
-- Salesmen were punching in at home, sitting there for an hour or two, and
-- leaving the day open after getting home in the evening. The trail already
-- records every few seconds between punch-in and punch-out, so what was
-- missing was where home IS, and somewhere to put what the trail says about it.
--
-- mbos_home_pins holds the pin and every proposal to move it. A pin is
-- proposed (from the handset, standing at home, or by a manager) and only an
-- APPROVED one is measured against. At most one approved and one pending per
-- person, enforced below rather than trusted to the actions.
--
-- The attendance-day columns are DERIVED (recomputeHomeTime rebuilds them from
-- the trail) except the three home_restored_* columns, which are a manager's
-- decision, and location_downgraded_*, which the positions route records as it
-- happens. See docs/agents/home-time-and-field-integrity.md.

create table if not exists "mbos_home_pins" (
  "id" text primary key,
  "user_id" text not null references "users"("id") on delete cascade,
  "lat" double precision not null,
  "lng" double precision not null,
  "accuracy_m" integer,
  "landmark" text,
  "source" text not null,
  "status" text not null default 'pending',
  "proposed_at" timestamp with time zone not null default now(),
  "proposed_by_id" text references "users"("id"),
  "decided_at" timestamp with time zone,
  "decided_by_id" text references "users"("id"),
  "decision_note" text,
  "client_created_at" timestamp with time zone,
  "device_id" text,
  "created_at" timestamp with time zone not null default now(),
  "updated_at" timestamp with time zone not null default now(),
  constraint "mbos_home_pins_source" check ("source" in ('handset','manager','punch_in_spot')),
  constraint "mbos_home_pins_status" check ("status" in ('pending','approved','refused','replaced','withdrawn')),
  constraint "mbos_home_pins_lat" check ("lat" between -90 and 90),
  constraint "mbos_home_pins_lng" check ("lng" between -180 and 180),
  constraint "mbos_home_pins_decided" check (("status" in ('pending')) = ("decided_at" is null))
);
create unique index if not exists "mbos_home_pins_one_approved" on "mbos_home_pins" ("user_id") where "status" = 'approved';
create unique index if not exists "mbos_home_pins_one_pending" on "mbos_home_pins" ("user_id") where "status" = 'pending';
create index if not exists "mbos_home_pins_user_idx" on "mbos_home_pins" ("user_id", "proposed_at");

-- A per-person near-home distance. NULL is the company setting
-- (mbos.attendance.nearHomeKm); 0 switches the near-home flag off for him.
alter table "users" add column if not exists "mbos_near_home_km" double precision;
alter table "users" drop constraint if exists "users_mbos_near_home_km";
alter table "users" add constraint "users_mbos_near_home_km" check ("mbos_near_home_km" is null or ("mbos_near_home_km" >= 0 and "mbos_near_home_km" <= 100));

-- How far the phone's clock is from the server's, as of the last request that
-- said. Phone minus server, in milliseconds.
alter table "mbos_devices" add column if not exists "clock_skew_ms" integer;
alter table "mbos_devices" add column if not exists "clock_skew_at" timestamp with time zone;

alter table "mbos_attendance_days" add column if not exists "home_pin_id" text references "mbos_home_pins"("id") on delete set null;
alter table "mbos_attendance_days" add column if not exists "home_measured" text;
alter table "mbos_attendance_days" add column if not exists "home_left_at" timestamp with time zone;
alter table "mbos_attendance_days" add column if not exists "home_back_at" timestamp with time zone;
alter table "mbos_attendance_days" add column if not exists "home_closed_at" timestamp with time zone;
alter table "mbos_attendance_days" add column if not exists "home_start_seconds" integer;
alter table "mbos_attendance_days" add column if not exists "home_end_seconds" integer;
alter table "mbos_attendance_days" add column if not exists "home_deduct_seconds" integer;
alter table "mbos_attendance_days" add column if not exists "home_gap_seconds" integer;
alter table "mbos_attendance_days" add column if not exists "furthest_from_home_m" integer;
alter table "mbos_attendance_days" add column if not exists "beyond_near_home_seconds" integer;
alter table "mbos_attendance_days" add column if not exists "near_home" text;
alter table "mbos_attendance_days" add column if not exists "near_home_visits" integer;
alter table "mbos_attendance_days" add column if not exists "clock_skew_ms" integer;
alter table "mbos_attendance_days" add column if not exists "home_computed_at" timestamp with time zone;
alter table "mbos_attendance_days" add column if not exists "home_restored_at" timestamp with time zone;
alter table "mbos_attendance_days" add column if not exists "home_restored_by_id" text references "users"("id");
alter table "mbos_attendance_days" add column if not exists "home_restore_reason" text;
alter table "mbos_attendance_days" add column if not exists "location_downgraded_at" timestamp with time zone;
alter table "mbos_attendance_days" add column if not exists "location_downgraded_to" text;

alter table "mbos_attendance_days" drop constraint if exists "mbos_attendance_days_home_measured";
alter table "mbos_attendance_days" add constraint "mbos_attendance_days_home_measured" check (
  "home_measured" is null or "home_measured" in ('measured','no_pin','no_trail','leave_or_holiday','not_started')
);
alter table "mbos_attendance_days" drop constraint if exists "mbos_attendance_days_near_home";
alter table "mbos_attendance_days" add constraint "mbos_attendance_days_near_home" check (
  "near_home" is null or "near_home" in ('went_out','stayed_near','exempt_beat','exempt_person')
);
alter table "mbos_attendance_days" drop constraint if exists "mbos_attendance_days_home_restored";
alter table "mbos_attendance_days" add constraint "mbos_attendance_days_home_restored" check (
  ("home_restored_at" is null) = ("home_restored_by_id" is null)
);
