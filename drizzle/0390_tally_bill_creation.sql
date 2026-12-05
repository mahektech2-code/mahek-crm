-- CREATING THE BILL IN TALLY (docs/agents/tally.md). Confirm on Accounts →
-- Bills to make in Tally can create the Sales voucher in Tally itself — off
-- until `tally.createBills` is turned on in Settings.
--
-- Additive: four new tables, nothing existing is changed.

-- Tally's stock items, read with its ledgers every half hour.
CREATE TABLE IF NOT EXISTS tally_stock_items (
  guid text NOT NULL,
  company text NOT NULL,
  name text NOT NULL,
  parent text,
  base_unit text,
  alt_unit text,
  per_alt_unit double precision,
  alter_id bigint,
  hash text NOT NULL,
  removed_at timestamptz,
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  changed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company, guid)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS tally_stock_items_name_idx ON tally_stock_items (name);
--> statement-breakpoint

-- Which Tally stock item a product is, and which party ledger a customer is.
CREATE TABLE IF NOT EXISTS tally_item_links (
  product_id text PRIMARY KEY REFERENCES products(id) ON DELETE CASCADE,
  item_name text NOT NULL,
  linked_by_id text REFERENCES users(id),
  linked_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS tally_party_links (
  customer_id text PRIMARY KEY REFERENCES customers(id) ON DELETE CASCADE,
  ledger_name text NOT NULL,
  linked_by_id text REFERENCES users(id),
  linked_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint

-- Every voucher MahekOne sent to Tally, written before it is sent.
CREATE TABLE IF NOT EXISTS tally_bill_writes (
  id text PRIMARY KEY,
  request_ids text[] NOT NULL,
  order_nos integer[] NOT NULL,
  company text NOT NULL,
  host text NOT NULL,
  voucher_number text NOT NULL,
  voucher_date date NOT NULL,
  total_paise bigint NOT NULL,
  status text NOT NULL
    CONSTRAINT tally_bill_writes_status_check CHECK (status IN ('sending', 'created', 'recorded', 'failed', 'unknown', 'unrecorded')),
  request text NOT NULL,
  response text,
  error text,
  created_by_id text NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS tally_bill_writes_status_idx ON tally_bill_writes (status, created_at DESC);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS tally_bill_writes_number_idx ON tally_bill_writes (company, voucher_number) WHERE status <> 'failed';
