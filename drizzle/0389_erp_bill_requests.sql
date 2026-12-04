-- THE BILL REQUESTED STEP. The factory asks Accounts for a bill; Accounts make
-- it in Tally and confirm it with the invoice number; only then is the order
-- billed. One row per order per request, never deleted.
--
-- Additive: no order, bill or detail row is changed.
CREATE TABLE IF NOT EXISTS erp_bill_requests (
  id text PRIMARY KEY,
  order_no integer NOT NULL,
  status text NOT NULL DEFAULT 'requested'
    CONSTRAINT erp_bill_requests_status_check CHECK (status IN ('requested', 'in_progress', 'billed', 'sent_back', 'withdrawn')),
  note text,
  requested_by_id text REFERENCES users(id),
  requested_at timestamptz NOT NULL DEFAULT now(),
  started_by_id text REFERENCES users(id),
  started_at timestamptz,
  decided_by_id text REFERENCES users(id),
  decided_at timestamptz,
  reason text,
  tally_bill_no text,
  invoice_date date
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS erp_bill_requests_order_idx ON erp_bill_requests (order_no, requested_at DESC);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS erp_bill_requests_open_idx ON erp_bill_requests (status) WHERE status IN ('requested', 'in_progress');
--> statement-breakpoint
-- One open request per order: two people pressing Request bill at once get one.
CREATE UNIQUE INDEX IF NOT EXISTS erp_bill_requests_one_open ON erp_bill_requests (order_no) WHERE status IN ('requested', 'in_progress');
--> statement-breakpoint

-- WHO MAY REQUEST A BILL ON DAY ONE: everybody who billed an order in the ERP
-- in the last 90 days and still holds the ERP. Without this nobody but an ERP
-- administrator could move a Ready order on the morning this ships. Further
-- grants are made on the Admin Console like any ERP power.
INSERT INTO erp_user_powers (user_id, power)
SELECT DISTINCT d.created_by_id, 'requestBill'
  FROM erp_order_details d
  JOIN users u ON u.id = d.created_by_id AND u.active
  -- As text: on a fresh database the 'erp' app value is added earlier in the
  -- same run, and Postgres refuses a new enum value inside that transaction.
  JOIN app_access a ON a.user_id = u.id AND a.app::text = 'erp'
 WHERE d.created_by_id IS NOT NULL
   AND d.created_at > now() - interval '90 days'
ON CONFLICT DO NOTHING;
