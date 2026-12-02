-- TALLY, READ-ONLY. TallyPrime on the office PCs, read over Tailscale every half hour while they are on. Tally's own
-- word, kept apart from bills and customers: nothing here writes to the ledger. See docs/agents/tally.md.
create table if not exists "tally_sync_runs" (
  "id" text primary key,
  "started_at" timestamp with time zone not null default now(),
  "finished_at" timestamp with time zone,
  "host" text,
  "company" text,
  "ok" boolean,
  "offline" boolean not null default false,
  "error" text,
  "ledgers" integer not null default 0,
  "vouchers" integer not null default 0,
  "added" integer not null default 0,
  "changed" integer not null default 0,
  "removed" integer not null default 0,
  "tally_ms" integer
);
--> statement-breakpoint
create index if not exists "tally_sync_runs_started_idx" on "tally_sync_runs" ("started_at" desc);
--> statement-breakpoint
create table if not exists "tally_ledgers" (
  "guid" text not null,
  "company" text not null,
  "name" text not null,
  "parent" text,
  "primary_group" text,
  "opening_paise" bigint not null default 0,
  "closing_paise" bigint not null default 0,
  "gstin" text,
  "phone" text,
  "alter_id" bigint,
  "hash" text not null,
  "removed_at" timestamp with time zone,
  "first_seen_at" timestamp with time zone not null default now(),
  "changed_at" timestamp with time zone not null default now(),
  primary key ("company", "guid")
);
--> statement-breakpoint
create index if not exists "tally_ledgers_company_group_idx" on "tally_ledgers" ("company", "primary_group");
--> statement-breakpoint
create index if not exists "tally_ledgers_name_idx" on "tally_ledgers" ("name");
--> statement-breakpoint
create table if not exists "tally_vouchers" (
  "guid" text not null,
  "company" text not null,
  "voucher_date" date not null,
  "voucher_type" text not null,
  "voucher_number" text,
  "party" text,
  "amount_paise" bigint not null default 0,
  "cancelled" boolean not null default false,
  "optional" boolean not null default false,
  "alter_id" bigint,
  "hash" text not null,
  "removed_at" timestamp with time zone,
  "first_seen_at" timestamp with time zone not null default now(),
  "changed_at" timestamp with time zone not null default now(),
  primary key ("company", "guid")
);
--> statement-breakpoint
create index if not exists "tally_vouchers_type_date_idx" on "tally_vouchers" ("company", "voucher_type", "voucher_date" desc);
--> statement-breakpoint
create index if not exists "tally_vouchers_number_idx" on "tally_vouchers" ("voucher_number");
--> statement-breakpoint
create index if not exists "tally_vouchers_date_idx" on "tally_vouchers" ("company", "voucher_date" desc);
