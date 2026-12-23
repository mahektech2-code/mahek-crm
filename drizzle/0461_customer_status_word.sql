-- Customer status resolver (requirement 13). Additive only: three derived-cache
-- columns on customers. status_word is the display word (Active | At Risk |
-- Inactive | Lost | Deactivated | Dead), reorder_due_on / reorder_state are the
-- Call Log's reorder rule. All are written by recomputeInactivity; null means
-- "not computed yet" and every reader falls back to customers.status. Nothing
-- is backfilled here; the next recompute (or `npm run jobs -- nightly`) fills them.
ALTER TABLE "customers" ADD COLUMN IF NOT EXISTS "status_word" text;
--> statement-breakpoint
ALTER TABLE "customers" ADD COLUMN IF NOT EXISTS "reorder_due_on" date;
--> statement-breakpoint
ALTER TABLE "customers" ADD COLUMN IF NOT EXISTS "reorder_state" text;
