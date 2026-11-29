-- What each phone last said about the update it is being offered.
--
-- The Salesman App now raises the update sheet by itself, at a safe moment,
-- and a salesman can say "Remind me later". App releases shows the office who
-- has the new version, who said later (and how many times), and what a phone
-- is waiting on — on the road, at a shop. The handset sends that state on
-- every request beside its build (`x-mbos-update-state`), and the heartbeat
-- that already records the build records this too. Additive; a phone on an
-- older build simply never fills it.
alter table "mbos_devices" add column if not exists "update_state" jsonb;
alter table "mbos_devices" add column if not exists "update_state_at" timestamp with time zone;
