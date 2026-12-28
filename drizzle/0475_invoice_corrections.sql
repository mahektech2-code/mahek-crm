-- Task 01: a sales invoice corrected or cancelled at any stage, by the platform
-- administrator only. See docs/agents/invoice-corrections.md.

-- What physically left, where an administrator changed the billed quantity after
-- dispatch. Null: the billed quantity is what left. Stock never moves on a
-- correction, so whatever counts goods reads coalesce(dispatched_qty_cans, qty_cans).
ALTER TABLE "erp_orders" ADD COLUMN "dispatched_qty_cans" integer;--> statement-breakpoint
-- The bill date an administrator put on the order book. Null: the dispatch date, as always.
ALTER TABLE "erp_orders" ADD COLUMN "book_bill_date" date;--> statement-breakpoint

CREATE TABLE "invoice_corrections" (
  "id" text PRIMARY KEY,
  "kind" text NOT NULL,
  "way" text,
  "invoice_no" text NOT NULL,
  "invoice_no_after" text,
  "invoice_date" date,
  "invoice_date_after" date,
  "customer_id" text NOT NULL REFERENCES "customers"("id") ON DELETE CASCADE,
  "customer_id_after" text REFERENCES "customers"("id") ON DELETE CASCADE,
  "amount_paise" bigint NOT NULL,
  "amount_after_paise" bigint NOT NULL,
  "order_nos" integer[] NOT NULL DEFAULT '{}',
  "bill_refs" text[] NOT NULL DEFAULT '{}',
  "dispatched" boolean NOT NULL DEFAULT false,
  "changes" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "before_state" jsonb NOT NULL,
  "after_state" jsonb,
  "on_account_paise" bigint NOT NULL DEFAULT 0,
  "reason" text NOT NULL,
  "gst_declaration" text,
  "gst_reference" text,
  "tally_state" text NOT NULL DEFAULT 'pending',
  "tally_cleared_at" timestamp with time zone,
  "by_id" text REFERENCES "users"("id"),
  "at" timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT "invoice_corrections_kind" CHECK ("kind" IN ('edit', 'cancel')),
  CONSTRAINT "invoice_corrections_way" CHECK ("way" IS NULL OR "way" IN ('after_dispatch', 'bill_again', 'order_too', 'sheet')),
  CONSTRAINT "invoice_corrections_reason" CHECK (length(btrim("reason")) > 0),
  CONSTRAINT "invoice_corrections_gst" CHECK ("gst_declaration" IS NULL OR ("gst_declaration" IN ('einvoice_cancelled', 'credit_note') AND length(btrim(coalesce("gst_reference", ''))) > 0)),
  CONSTRAINT "invoice_corrections_tally" CHECK ("tally_state" IN ('pending', 'done', 'not_needed', 'superseded'))
);--> statement-breakpoint
CREATE INDEX "invoice_corrections_at_idx" ON "invoice_corrections" ("at" DESC);--> statement-breakpoint
CREATE INDEX "invoice_corrections_customer_idx" ON "invoice_corrections" ("customer_id");--> statement-breakpoint
CREATE INDEX "invoice_corrections_customer_after_idx" ON "invoice_corrections" ("customer_id_after");--> statement-breakpoint
CREATE INDEX "invoice_corrections_refs_idx" ON "invoice_corrections" USING gin ("bill_refs");--> statement-breakpoint
CREATE INDEX "invoice_corrections_orders_idx" ON "invoice_corrections" USING gin ("order_nos");--> statement-breakpoint
CREATE INDEX "invoice_corrections_tally_idx" ON "invoice_corrections" ("tally_state") WHERE "tally_state" = 'pending';
