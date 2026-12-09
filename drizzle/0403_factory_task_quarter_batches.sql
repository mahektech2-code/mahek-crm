-- A mixing job's batch count goes in quarters now — 0.5 to 10 (MIX_BATCH_STEP
-- in lib/factory/types.ts). A whole number casts across unchanged.
ALTER TABLE "factory_tasks" ALTER COLUMN "batches" TYPE double precision USING "batches"::double precision;
