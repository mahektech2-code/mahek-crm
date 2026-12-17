-- HRMS policies (Dec 2026, the canvas's Policies screen): a policy, its versions (drafted by HR,
-- published as a whole, never edited once published) and each employee's acknowledgement of the
-- published version. New tables only; nothing existing changes.
CREATE TABLE IF NOT EXISTS "hrms_policies" (
	"id" text PRIMARY KEY NOT NULL,
	"title" text NOT NULL,
	"summary" text,
	"applies_to" text DEFAULT 'All locations' NOT NULL,
	"audience_offices" text[] DEFAULT '{}'::text[] NOT NULL,
	"needs_ack" boolean DEFAULT true NOT NULL,
	"retired_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by_id" text,
	"updated_by_id" text
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "hrms_policies_title_idx" ON "hrms_policies" USING btree ("title");--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "hrms_policy_versions" (
	"id" text PRIMARY KEY NOT NULL,
	"policy_id" text NOT NULL,
	"version" integer,
	"status" text DEFAULT 'draft' NOT NULL,
	"body" text DEFAULT '' NOT NULL,
	"effective_on" date,
	"pending_with" text,
	"signed_by" text,
	"published_by_id" text,
	"published_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by_id" text,
	"updated_by_id" text,
	CONSTRAINT "hrms_policy_versions_status" CHECK ("status" in ('draft','published','superseded'))
);--> statement-breakpoint
ALTER TABLE "hrms_policy_versions" DROP CONSTRAINT IF EXISTS "hrms_policy_versions_policy_id_hrms_policies_id_fk";--> statement-breakpoint
ALTER TABLE "hrms_policy_versions" ADD CONSTRAINT "hrms_policy_versions_policy_id_hrms_policies_id_fk" FOREIGN KEY ("policy_id") REFERENCES "public"."hrms_policies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "hrms_policy_versions_policy_idx" ON "hrms_policy_versions" USING btree ("policy_id");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "hrms_policy_versions_number_key" ON "hrms_policy_versions" USING btree ("policy_id","version");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "hrms_policy_versions_one_draft" ON "hrms_policy_versions" USING btree ("policy_id") WHERE "hrms_policy_versions"."status" = 'draft';--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "hrms_policy_versions_one_live" ON "hrms_policy_versions" USING btree ("policy_id") WHERE "hrms_policy_versions"."status" = 'published';--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "hrms_policy_acks" (
	"id" text PRIMARY KEY NOT NULL,
	"version_id" text NOT NULL,
	"employee_id" text NOT NULL,
	"user_id" text,
	"acknowledged_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
ALTER TABLE "hrms_policy_acks" DROP CONSTRAINT IF EXISTS "hrms_policy_acks_version_id_hrms_policy_versions_id_fk";--> statement-breakpoint
ALTER TABLE "hrms_policy_acks" ADD CONSTRAINT "hrms_policy_acks_version_id_hrms_policy_versions_id_fk" FOREIGN KEY ("version_id") REFERENCES "public"."hrms_policy_versions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hrms_policy_acks" DROP CONSTRAINT IF EXISTS "hrms_policy_acks_employee_id_employees_id_fk";--> statement-breakpoint
ALTER TABLE "hrms_policy_acks" ADD CONSTRAINT "hrms_policy_acks_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employees"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "hrms_policy_acks_once" ON "hrms_policy_acks" USING btree ("version_id","employee_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "hrms_policy_acks_emp_idx" ON "hrms_policy_acks" USING btree ("employee_id");
