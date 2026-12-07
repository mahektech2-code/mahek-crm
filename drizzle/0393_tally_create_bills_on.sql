-- Confirm on Accounts → Bills makes the Sales voucher in Tally by default.
--
-- `tally.createBills` shipped off so the first write to the office book could
-- be watched. The user decided (7 December 2026) it is on by default, and the
-- registry now says so. As with 0042, a registry default alone is not enough:
-- `seedConfig` has already written a stored `false` on every seeded
-- deployment, and that would win forever.
--
-- A value somebody chose on the Settings screen carries an actor in
-- `updated_by_id` and is left alone; only the untouched seeded row moves.
UPDATE "app_settings"
   SET "value" = 'true'::jsonb
 WHERE "key" = 'tally.createBills'
   AND "updated_by_id" IS NULL
   AND "value" = 'false'::jsonb;
