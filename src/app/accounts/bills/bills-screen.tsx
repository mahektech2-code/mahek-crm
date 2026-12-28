"use client";

import * as React from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { cx } from "@/components/ui/primitives";
import { useToast } from "@/components/ui/toast";
import { BillDetailPanel } from "@/components/bills/bill-detail-panel";
import { BillRowLinks, type BillLinks } from "@/components/bills/bill-links";
import { longDate, money } from "@/lib/format";
import { YearFilter } from "@/components/ui/year-filter";
import { yearLabel, yearSpanLabel } from "@/lib/year-period";
import {
  AgingStrip,
  Cell,
  Empty,
  HeadCell,
  MetricRow,
  Pager,
  Pill,
  Row,
  ScreenHeader,
  Table,
  plural,
  type Bucket,
} from "../parts";

/* ---------------------------------------------------------------------------
 * The bill ledger.
 *
 * It lived in the CRM, which is where it was first needed and not where it
 * belongs: chasing a bill is a telecaller's, but the ledger itself is this
 * desk's.
 *
 * Cut by financial year, because ten thousand bills across three years is not
 * a list anybody scrolls and Mahek's own numbers already carry the year —
 * MMI/26-27/1119. Paging is over what is filtered IN: the totals row, the
 * aging strip and the export all describe the whole year while only the table
 * is cut into pages. A page that changed the totals under it would show a
 * different figure on every click.
 * ------------------------------------------------------------------------- */

export type BillRow = {
  id: string;
  billNo: string;
  customerId: string;
  customerName: string;
  billDate: string;
  dueDate: string;
  amount: number;
  paid: number;
  balance: number;
  overdueDays: number;
  status: string;
  disputed: boolean;
  /** The ERP order it was raised against, where there is one. */
  erpOrderNo: number | null;
};

export function BillsScreen({
  rows,
  total,
  page,
  perPage,
  totals,
  buckets,
  openBills,
  years,
  year,
  today,
  links,
}: {
  /** ONE PAGE of the year. The figures beside it describe all of it. */
  rows: BillRow[];
  total: number;
  page: number;
  perPage: number;
  totals: { billed: number; received: number; open: number; count: number };
  buckets: Bucket[];
  /** How many bills are still open in this year — the strip's own row count. */
  openBills: number;
  /** The years with bills in them, both ways of counting. */
  years: { fy: string[]; cy: string[] };
  /** "26-27" (financial) or "2026" (calendar) — see year-period.ts. */
  year: string;
  today: string;
  /** Where a row may lead this reader — see `BillRowLinks`. */
  links: BillLinks;
}) {
  const router = useRouter();
  const { push } = useToast();

  /*
   * THE TOTALS COME FROM POSTGRES NOW, not from adding up what was sent.
   *
   * They used to be `rows.reduce(...)`, which was only correct because every
   * row of the year was in the browser. With a page in hand that arithmetic
   * would silently describe 25 bills under a heading saying "Whole year" —
   * the most believable kind of wrong number, because nothing about it looks
   * broken.
   */
  const billed = totals.billed;
  const received = totals.received;
  const openTotal = totals.open;
  /*
   * One bill open at a time. Six rows expanded is a ledger you cannot read,
   * and the panel fetches its own items — opening every row would fetch every
   * order behind a page of bills to show one.
   */
  const [openBillId, setOpenBillId] = React.useState<string | null>(null);
  /* Already the page — the server cut it. Kept as a name so the table below
     reads the same as every other ledger in this app. */
  const shown = rows;

  const go = (next: { page?: number; per?: number }) => {
    const params = new URLSearchParams();
    params.set("year", year);
    params.set("page", String(next.page ?? page));
    params.set("per", String(next.per ?? perPage));
    router.push(`/accounts/bills?${params.toString()}`);
  };

  return (
    <div className="px-6 pt-6 pb-12">
      <div className="w-full min-w-0">
        <ScreenHeader
          title="Bills"
          subtitle="Every bill raised, cut by financial or calendar year. The totals, the aging strip and the export describe the whole year — only the table is paged."
          actions={
            /*
             * THE WHOLE YEAR, BUILT ON THE SERVER.
             *
             * This assembled the CSV from `rows`, which was only a whole year
             * because the whole year was in the browser. With a page in hand
             * that would have written out 25 bills under a filename saying
             * 26-27 — a file somebody opens, reads as the year, and acts on.
             *
             * A plain link rather than a fetch: the browser's own download is
             * what a `content-disposition` is for, it needs no JavaScript, and
             * it does not hold ten thousand rows in memory to hand them
             * straight back out again.
             */
            <a
              href={`/accounts/bills/export?year=${encodeURIComponent(year)}`}
              onClick={() => push("Building the file — the whole year, not this page")}
              className="inline-flex h-9 cursor-pointer items-center rounded-[4px] border border-line-strong bg-surface px-3.5 text-sm font-medium text-body no-underline hover:bg-canvas"
            >
              Export
            </a>
          }
        />

        {/*
          A different year starts at its first page — carrying page 7 across
          would land on an empty table in a year that has six.
        */}
        <YearFilter
          className="mb-4"
          value={year}
          options={years}
          today={today}
          onChange={(y) => router.push(`/accounts/bills?year=${y}&page=1&per=${perPage}`)}
        />

        <MetricRow
          metrics={[
            { label: "Billed", value: money(billed), sub: `in ${yearLabel(year)}` },
            { label: "Received", value: money(received), sub: "confirmed only" },
            {
              label: "Still open",
              value: money(openTotal),
              /* `open` here used to be the global `window.open`, whose
                 `length` is 3 — so this said "3 bills" on every ledger in the
                 app, and read as a figure rather than as a mistake. It is the
                 count of bills with something still on them, from SQL. */
              sub: plural(openBills, "bill"),
              tone: openTotal > 0 ? "danger" : undefined,
            },
          ]}
        />

        <section className="mb-4 rounded-[6px] border border-line bg-surface px-5 py-4">
          <div className="mb-2.5 text-[11px] font-medium tracking-[0.04em] text-muted uppercase">
            What is open, by age
          </div>
          <AgingStrip buckets={buckets} />
        </section>

        {rows.length === 0 ? (
          <Empty
            title="No bills in this year"
            body={`Nothing was billed in ${yearLabel(year)} (${yearSpanLabel(year)}). Try another year, or run the sheet import if this year should have bills in it.`}
          />
        ) : (
          <div className="overflow-hidden rounded-[6px] border border-line bg-surface">
            <Table
              minWidth={1000}
              head={
                <>
                  <HeadCell>Bill</HeadCell>
                  <HeadCell>Customer</HeadCell>
                  <HeadCell>Billed</HeadCell>
                  <HeadCell>Due</HeadCell>
                  <HeadCell align="right">Amount</HeadCell>
                  <HeadCell align="right">Received</HeadCell>
                  <HeadCell align="right">Open</HeadCell>
                  <HeadCell>Status</HeadCell>
                  <HeadCell width={48} />
                </>
              }
            >
              {shown.map((r, i) => (
                <React.Fragment key={r.id}>
                <Row striped={i % 2 === 1}>
                  {/*
                    The bill number OPENS the bill rather than navigating away.
                    "How much and when" is on the row; "what was actually
                    bought" is the next question anybody asks, and it used to
                    have no answer on this side at all — the whole row went to
                    the customer's statement instead, which answers a different
                    question and, for a customer whose back office seat you
                    hold and whose sales seat you do not, used to throw.
                  */}
                  <Cell className="font-medium text-ink">
                    <button
                      onClick={() => setOpenBillId(openBillId === r.id ? null : r.id)}
                      aria-expanded={openBillId === r.id}
                      className="inline-flex cursor-pointer items-center gap-1.5 text-left font-medium text-ink transition-colors hover:text-brand"
                      title={openBillId === r.id ? "Hide the order" : "Show what was ordered"}
                    >
                      <span
                        aria-hidden
                        className={cx(
                          "text-[10px] text-muted transition-transform",
                          openBillId === r.id ? "rotate-90" : "",
                        )}
                      >
                        ▶
                      </span>
                      {r.billNo}
                    </button>
                  </Cell>
                  {/* The customer's name leads to their account, which is
                      where the REST of their bills are, with the payments
                      against them and a running balance. */}
                  <Cell truncate={230}>
                    <Link
                      href={`/accounts/ledger?customer=${r.customerId}`}
                      className="text-ink no-underline hover:text-brand"
                    >
                      {r.customerName}
                    </Link>
                  </Cell>
                  {/* Read as a date, not as a database value — "2026-08-06"
                      is not how anybody says the sixth of August. */}
                  <Cell>{longDate(r.billDate)}</Cell>
                  <Cell>{longDate(r.dueDate)}</Cell>
                  <Cell align="right">{money(r.amount)}</Cell>
                  <Cell align="right">{r.paid ? money(r.paid) : "—"}</Cell>
                  <Cell
                    align="right"
                    className={cx(
                      "font-medium",
                      r.balance <= 0
                        ? "text-muted"
                        : r.overdueDays > 45
                          ? "text-danger"
                          : "text-ink",
                    )}
                  >
                    {r.balance > 0 ? money(r.balance) : "—"}
                  </Cell>
                  <Cell>
                    <Pill
                      tone={
                        r.disputed
                          ? "warn"
                          : r.balance <= 0
                            ? "success"
                            : r.overdueDays > 45
                              ? "danger"
                              : r.paid > 0
                                ? "warn"
                                : "neutral"
                      }
                    >
                      {statusWord(r)}
                    </Pill>
                  </Cell>
                  <Cell align="right">
                    <BillRowLinks billId={r.id} customerId={r.customerId} erpOrderNo={r.erpOrderNo} links={links} />
                  </Cell>
                </Row>
                {openBillId === r.id ? (
                  <tr>
                    <td colSpan={9} className="p-0">
                      {/* Keyed on the bill, so opening another row mounts a
                          fresh panel rather than resetting one in an effect. */}
                      <BillDetailPanel
                        key={r.id}
                        billId={r.id}
                        customerHref={(id) => `/accounts/ledger?customer=${id}`}
                      />
                    </td>
                  </tr>
                ) : null}
                </React.Fragment>
              ))}

              {/* The whole year, not this page — said in the row itself so
                  nobody reads it as a page subtotal. */}
              <tr className="border-t border-line bg-canvas">
                <td colSpan={4} className="px-4 py-2.5 text-sm font-semibold text-ink">
                  Whole year
                </td>
                <td className="px-4 py-2.5 text-right text-sm font-semibold tabular-nums text-ink">
                  {money(billed)}
                </td>
                <td className="px-4 py-2.5 text-right text-sm font-semibold tabular-nums text-ink">
                  {money(received)}
                </td>
                <td className="px-4 py-2.5 text-right text-sm font-semibold tabular-nums text-ink">
                  {money(openTotal)}
                </td>
                <td />
                <td />
              </tr>
            </Table>

            <Pager
              total={total}
              page={page}
              perPage={perPage}
              note="Totals, the aging strip and the export describe the whole year, not this page"
              onPage={(p) => go({ page: p })}
              onPerPage={(n) => go({ page: 1, per: n })}
            />
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * The age belongs in the status rather than beside it — "Overdue" in one
 * column and "41 days" in another is one fact split across the width of the
 * table, and it was the split that pushed the status off the screen.
 */
function statusWord(r: BillRow): string {
  if (r.disputed) return "Disputed";
  if (r.balance <= 0) return "Paid";
  if (r.overdueDays > 0) {
    return r.paid > 0
      ? `Part paid · ${r.overdueDays}d late`
      : `${r.overdueDays}d overdue`;
  }
  return r.paid > 0 ? "Partly paid" : "Open";
}
