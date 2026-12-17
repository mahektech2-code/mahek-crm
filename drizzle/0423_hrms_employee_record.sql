-- The employee record page (Dec 2026, the HRMS canvas's "Employee"): HR's own facts on the employee
-- (education, blood group, employment type, native place, the emergency contact's name and relation),
-- HR's verification of each part of a record, addresses the employee changed awaiting HR, family and
-- nominee shares, previous employers, joining documents, and the log of every full ID number revealed.
-- New columns, new tables and one new attachment kind; nothing existing changes meaning.
ALTER TYPE "public"."attachment_parent" ADD VALUE IF NOT EXISTS 'hrms_employee_document';--> statement-breakpoint
ALTER TABLE "employees" ADD COLUMN IF NOT EXISTS "education" text;--> statement-breakpoint
ALTER TABLE "employees" ADD COLUMN IF NOT EXISTS "blood_group" text;--> statement-breakpoint
ALTER TABLE "employees" ADD COLUMN IF NOT EXISTS "employment_type" text;--> statement-breakpoint
ALTER TABLE "employees" ADD COLUMN IF NOT EXISTS "native_place" text;--> statement-breakpoint
ALTER TABLE "employees" ADD COLUMN IF NOT EXISTS "emergency_contact_name" text;--> statement-breakpoint
ALTER TABLE "employees" ADD COLUMN IF NOT EXISTS "emergency_contact_relation" text;--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "hrms_record_verifications" (
	"id" text PRIMARY KEY NOT NULL,
	"employee_id" text NOT NULL,
	"part" text NOT NULL,
	"values_hash" text NOT NULL,
	"verified_by_id" text,
	"verified_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "hrms_address_changes" (
	"id" text PRIMARY KEY NOT NULL,
	"employee_id" text NOT NULL,
	"kind" text NOT NULL,
	"old_value" text,
	"new_value" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"requested_by_id" text,
	"requested_at" timestamp with time zone DEFAULT now() NOT NULL,
	"decided_by_id" text,
	"decided_at" timestamp with time zone,
	"note" text,
	CONSTRAINT "hrms_address_changes_kind" CHECK ("kind" in ('current','permanent')),
	CONSTRAINT "hrms_address_changes_status" CHECK ("status" in ('pending','verified','sent_back'))
);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "hrms_family_members" (
	"id" text PRIMARY KEY NOT NULL,
	"employee_id" text NOT NULL,
	"name" text NOT NULL,
	"relation" text NOT NULL,
	"date_of_birth" date,
	"covered_pf" boolean DEFAULT false NOT NULL,
	"covered_esic" boolean DEFAULT false NOT NULL,
	"covered_insurance" boolean DEFAULT false NOT NULL,
	"pf_share" integer DEFAULT 0 NOT NULL,
	"esic_share" integer DEFAULT 0 NOT NULL,
	"insurance_share" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by_id" text,
	"updated_by_id" text,
	CONSTRAINT "hrms_family_members_shares" CHECK ("pf_share" between 0 and 100 and "esic_share" between 0 and 100 and "insurance_share" between 0 and 100)
);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "hrms_previous_employers" (
	"id" text PRIMARY KEY NOT NULL,
	"employee_id" text NOT NULL,
	"company" text NOT NULL,
	"designation" text,
	"last_drawn_paise" bigint,
	"contact_name" text,
	"contact_phone" text,
	"reference_checked_by_id" text,
	"reference_checked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by_id" text,
	"updated_by_id" text
);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "hrms_employee_documents" (
	"id" text PRIMARY KEY NOT NULL,
	"employee_id" text NOT NULL,
	"kind" text NOT NULL,
	"attachment_id" text,
	"note" text,
	"status" text DEFAULT 'received' NOT NULL,
	"received_by_id" text,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"verified_by_id" text,
	"verified_at" timestamp with time zone,
	CONSTRAINT "hrms_employee_documents_status" CHECK ("status" in ('received','verified'))
);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "hrms_id_reveals" (
	"id" text PRIMARY KEY NOT NULL,
	"employee_id" text NOT NULL,
	"field" text NOT NULL,
	"reason" text NOT NULL,
	"revealed_by_id" text,
	"revealed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "hrms_id_reveals_field" CHECK ("field" in ('aadhaar','pan','bank'))
);--> statement-breakpoint
ALTER TABLE "hrms_record_verifications" DROP CONSTRAINT IF EXISTS "hrms_record_verifications_employee_id_employees_id_fk";--> statement-breakpoint
ALTER TABLE "hrms_record_verifications" ADD CONSTRAINT "hrms_record_verifications_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employees"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hrms_record_verifications" DROP CONSTRAINT IF EXISTS "hrms_record_verifications_verified_by_id_users_id_fk";--> statement-breakpoint
ALTER TABLE "hrms_record_verifications" ADD CONSTRAINT "hrms_record_verifications_verified_by_id_users_id_fk" FOREIGN KEY ("verified_by_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hrms_address_changes" DROP CONSTRAINT IF EXISTS "hrms_address_changes_employee_id_employees_id_fk";--> statement-breakpoint
ALTER TABLE "hrms_address_changes" ADD CONSTRAINT "hrms_address_changes_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employees"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hrms_address_changes" DROP CONSTRAINT IF EXISTS "hrms_address_changes_requested_by_id_users_id_fk";--> statement-breakpoint
ALTER TABLE "hrms_address_changes" ADD CONSTRAINT "hrms_address_changes_requested_by_id_users_id_fk" FOREIGN KEY ("requested_by_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hrms_address_changes" DROP CONSTRAINT IF EXISTS "hrms_address_changes_decided_by_id_users_id_fk";--> statement-breakpoint
ALTER TABLE "hrms_address_changes" ADD CONSTRAINT "hrms_address_changes_decided_by_id_users_id_fk" FOREIGN KEY ("decided_by_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hrms_family_members" DROP CONSTRAINT IF EXISTS "hrms_family_members_employee_id_employees_id_fk";--> statement-breakpoint
ALTER TABLE "hrms_family_members" ADD CONSTRAINT "hrms_family_members_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employees"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hrms_previous_employers" DROP CONSTRAINT IF EXISTS "hrms_previous_employers_employee_id_employees_id_fk";--> statement-breakpoint
ALTER TABLE "hrms_previous_employers" ADD CONSTRAINT "hrms_previous_employers_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employees"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hrms_previous_employers" DROP CONSTRAINT IF EXISTS "hrms_previous_employers_reference_checked_by_id_users_id_fk";--> statement-breakpoint
ALTER TABLE "hrms_previous_employers" ADD CONSTRAINT "hrms_previous_employers_reference_checked_by_id_users_id_fk" FOREIGN KEY ("reference_checked_by_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hrms_employee_documents" DROP CONSTRAINT IF EXISTS "hrms_employee_documents_employee_id_employees_id_fk";--> statement-breakpoint
ALTER TABLE "hrms_employee_documents" ADD CONSTRAINT "hrms_employee_documents_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employees"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hrms_employee_documents" DROP CONSTRAINT IF EXISTS "hrms_employee_documents_attachment_id_attachments_id_fk";--> statement-breakpoint
ALTER TABLE "hrms_employee_documents" ADD CONSTRAINT "hrms_employee_documents_attachment_id_attachments_id_fk" FOREIGN KEY ("attachment_id") REFERENCES "public"."attachments"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hrms_employee_documents" DROP CONSTRAINT IF EXISTS "hrms_employee_documents_received_by_id_users_id_fk";--> statement-breakpoint
ALTER TABLE "hrms_employee_documents" ADD CONSTRAINT "hrms_employee_documents_received_by_id_users_id_fk" FOREIGN KEY ("received_by_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hrms_employee_documents" DROP CONSTRAINT IF EXISTS "hrms_employee_documents_verified_by_id_users_id_fk";--> statement-breakpoint
ALTER TABLE "hrms_employee_documents" ADD CONSTRAINT "hrms_employee_documents_verified_by_id_users_id_fk" FOREIGN KEY ("verified_by_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hrms_id_reveals" DROP CONSTRAINT IF EXISTS "hrms_id_reveals_employee_id_employees_id_fk";--> statement-breakpoint
ALTER TABLE "hrms_id_reveals" ADD CONSTRAINT "hrms_id_reveals_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employees"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hrms_id_reveals" DROP CONSTRAINT IF EXISTS "hrms_id_reveals_revealed_by_id_users_id_fk";--> statement-breakpoint
ALTER TABLE "hrms_id_reveals" ADD CONSTRAINT "hrms_id_reveals_revealed_by_id_users_id_fk" FOREIGN KEY ("revealed_by_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "hrms_record_verifications_part_key" ON "hrms_record_verifications" USING btree ("employee_id","part");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "hrms_address_changes_emp_idx" ON "hrms_address_changes" USING btree ("employee_id");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "hrms_address_changes_pending_key" ON "hrms_address_changes" USING btree ("employee_id","kind") WHERE "hrms_address_changes"."status" = 'pending';--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "hrms_family_members_emp_idx" ON "hrms_family_members" USING btree ("employee_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "hrms_previous_employers_emp_idx" ON "hrms_previous_employers" USING btree ("employee_id");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "hrms_employee_documents_kind_key" ON "hrms_employee_documents" USING btree ("employee_id","kind");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "hrms_id_reveals_emp_idx" ON "hrms_id_reveals" USING btree ("employee_id","revealed_at");
