-- Add CN: an accounts clerk raises a credit note across bills and SKUs, an
-- approver sends it to Tally, and only Tally's number puts it on the ledger.
-- The complaint stays the credit note's record (its cn_status is the state);
-- these two tables hold what a complaint has no room for.
CREATE TABLE "credit_notes" (
  "complaint_id" text PRIMARY KEY REFERENCES "complaints"("id") ON DELETE CASCADE,
  "reason" text NOT NULL,
  "remarks" text,
  "keep_excess" boolean DEFAULT false NOT NULL,
  "from_request" boolean DEFAULT false NOT NULL,
  "raised_by_id" text NOT NULL REFERENCES "users"("id"),
  "raised_at" timestamp with time zone DEFAULT now() NOT NULL,
  "decided_by_id" text REFERENCES "users"("id"),
  "decided_at" timestamp with time zone,
  "reject_reason" text,
  "tally_status" text,
  "tally_company" text,
  "tally_number" text,
  "tally_date" date,
  "tally_request" text,
  "tally_response" text,
  "tally_error" text,
  "tally_sent_at" timestamp with time zone
);--> statement-breakpoint
CREATE TABLE "credit_note_lines" (
  "id" text PRIMARY KEY,
  "complaint_id" text NOT NULL REFERENCES "credit_notes"("complaint_id") ON DELETE CASCADE,
  "position" integer NOT NULL,
  "bill_id" text NOT NULL REFERENCES "bills"("id"),
  "product" text,
  "billed_paise" bigint NOT NULL,
  "mode" text NOT NULL,
  "value" bigint NOT NULL,
  "amount_paise" bigint NOT NULL CHECK ("amount_paise" > 0),
  "gst_bp" integer NOT NULL
);--> statement-breakpoint
CREATE INDEX "credit_note_lines_complaint_idx" ON "credit_note_lines" ("complaint_id");--> statement-breakpoint
CREATE INDEX "credit_note_lines_bill_idx" ON "credit_note_lines" ("bill_id");--> statement-breakpoint
-- Approving is the Delete tick on Accounts → Credit notes. Whoever administers
-- Accounts keeps it; everybody else is ticked on the Access screen.
UPDATE "app_screen_access" s SET "can_edit" = true, "can_delete" = true
  FROM "app_access" a
 WHERE a."user_id" = s."user_id" AND a."app" = s."app"
   AND s."app" = 'accounts' AND s."screen" = 'accounts.credits' AND a."role" = 'admin';
