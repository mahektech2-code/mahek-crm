-- The tour's start date follows the departure; this keeps the date as asked.
ALTER TABLE "mbos_tours" ADD COLUMN IF NOT EXISTS "asked_start_date" date;
