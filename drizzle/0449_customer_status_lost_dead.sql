-- Customer Lost and Dead (requirements 13.3 / 13.5): two new customer statuses.
-- Additive. THIS FILE ADDS THE VALUES AND USES NONE OF THEM: Postgres refuses
-- to use an enum value in the transaction that added it, and drizzle-kit applies
-- every pending migration in one transaction (see 0112).
ALTER TYPE "customer_status" ADD VALUE IF NOT EXISTS 'lost';
--> statement-breakpoint
ALTER TYPE "customer_status" ADD VALUE IF NOT EXISTS 'dead';
