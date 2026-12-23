-- STATUTORY RATES BY VERSION (HRMS PRD section 8, 15).
-- PF, ESIC, PT and the February divisor change by Admin draft -> HR review ->
-- Owner approval, effective from the first of a month. Empty at first: the
-- stored settings stand as the baseline until a version is approved, so this
-- moves no figure.
-- Rollback: drop table "hrms_statutory_versions";
CREATE TABLE "hrms_statutory_versions" (
  "id" text PRIMARY KEY NOT NULL,
  "version_no" text NOT NULL,
  "effective_from" date NOT NULL,
  "values" jsonb NOT NULL,
  "reason" text NOT NULL,
  "status" text DEFAULT 'draft' NOT NULL,
  "drafted_by_id" text NOT NULL,
  "drafted_by_name" text NOT NULL,
  "reviewed_by_id" text,
  "reviewed_by_name" text,
  "reviewed_at" timestamp with time zone,
  "decided_by_id" text,
  "decided_by_name" text,
  "decided_at" timestamp with time zone,
  "history" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "hrms_statutory_versions_status" CHECK ("status" in ('draft','in_review','awaiting_owner','approved','rejected','withdrawn'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "hrms_statutory_versions_no_key" ON "hrms_statutory_versions" USING btree ("version_no");
--> statement-breakpoint
CREATE INDEX "hrms_statutory_versions_effective_idx" ON "hrms_statutory_versions" USING btree ("status","effective_from");
