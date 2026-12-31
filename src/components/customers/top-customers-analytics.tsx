"use client";

import * as React from "react";
import { DISPLAY_STATUSES, statusTone } from "@/lib/customer-status";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Badge, Button, Card, EmptyState, Input, MetricStrip, Select, Td, Textarea, Th, Tr } from "@/components/ui/primitives";
import { Drawer, FilterPills } from "@/components/ui/overlays";
import { ExportMenu } from "@/components/ui/export-menu";
import { MonthTargetSection } from "./month-target-section";
import { saveCustomerSalesNote } from "@/lib/actions/customer-sales-notes";
import { NOTE_DETAILS_MAX, NOTE_REASONS, noteReasonLabel, type NoteReason } from "@/lib/customer-note-reasons";
import { money, rupeesFromPaise, shortDate } from "@/lib/format";
import { SPAN_LABEL, TOP_CUSTOMER_SPANS, monthHeading, type TopCustomerSpan } from "@/lib/top-customers-period";
import type { AnalyticsRow, TopAnalytics } from "@/lib/services/top-customers-analytics-service";

type Movement = "all" | "none" | "down" | "up";

const monthName = (m: string) => monthHeading(m, true).replace(" ", " 20");

function monthBefore(month: string, back: number): string {
  const y = Number(month.slice(0, 4));
  const m = Number(month.slice(5, 7)) - 1 - back;
  return `${y + Math.floor(m / 12)}-${String((((m % 12) + 12) % 12) + 1).padStart(2, "0")}`;
}

function Change({ value, current, previous }: { value: number | null; current: number; previous: number }) {
  if (value === null) return <span className="text-muted">{current || previous ? "No comparison" : "No sales"}</span>;
  const tone = value > 0 ? "text-success" : value < 0 ? "text-danger" : "text-muted";
  return (
    <span className={`font-medium ${tone}`}>
      {value > 0 ? "▲ " : value < 0 ? "▼ " : ""}
      {Math.abs(value).toFixed(1)}%
    </span>
  );
}

/* One tone map for every screen (lib/customer-status.ts); the two non-statuses stay neutral. */
const toneOf = (word: string) => (DISPLAY_STATUSES.includes(word as never) ? statusTone(word) : "neutral");

const matches: Record<Movement, (r: AnalyticsRow) => boolean> = {
  all: () => true,
  none: (r) => r.sales === 0,
  down: (r) => r.sales < r.previous,
  up: (r) => r.previous > 0 && r.sales > r.previous,
};

export function TopCustomersAnalytics({
  data,
  basePath,
  customerHrefTemplate,
}: {
  data: TopAnalytics;
  basePath: string;
  customerHrefTemplate: string;
}) {
  const router = useRouter();
  const { report, rows, month, currentMonth, uptoDay } = data;
  const { span, metric } = report;
  const isCurrent = month === currentMonth;
  const [movement, setMovement] = React.useState<Movement>("all");
  const [query, setQuery] = React.useState("");
  const [sort, setSort] = React.useState<{ key: "sales" | "rank" | "prev" | "ly"; dir: 1 | -1 }>({ key: "sales", dir: -1 });
  const [openId, setOpenId] = React.useState<string | null>(null);
  const [noteFor, setNoteFor] = React.useState<string | null>(null);

  const go = (patch: { span?: TopCustomerSpan; by?: string; month?: string }) => {
    const p = new URLSearchParams({ view: "top" });
    const s = patch.span ?? span;
    const b = patch.by ?? metric;
    const m = patch.month ?? month;
    if (s !== 3) p.set("span", String(s));
    if (b !== "value") p.set("by", b);
    if (m !== currentMonth) p.set("month", m);
    router.push(`${basePath}?${p.toString()}`, { scroll: false });
  };

  const prevMonth = monthBefore(month, 1);
  const lastYearMonth = monthBefore(month, 12);
  const range = isCurrent ? `1–${uptoDay} ` : "";

  const needle = query.trim().toLowerCase();
  const found = rows.filter((r) => !needle || `${r.name} ${r.location}`.toLowerCase().includes(needle));
  const sortValue = {
    sales: (r: AnalyticsRow) => r.sales,
    rank: (r: AnalyticsRow) => r.rank,
    prev: (r: AnalyticsRow) => r.vsPrevious ?? -Infinity,
    ly: (r: AnalyticsRow) => r.vsLastYear ?? -Infinity,
  }[sort.key];
  const shown = found
    .filter(matches[movement])
    .sort((a, b) => (sortValue(a) > sortValue(b) ? sort.dir : sortValue(a) < sortValue(b) ? -sort.dir : a.rank - b.rank));

  const total = rows.reduce((s, r) => s + r.sales, 0);
  const rankedValue = report.wholeCompany ? report.companyTopValuePaise : rows.reduce((s, r) => s + r.rankedValuePaise, 0);
  const share = (v: number) => (report.totalPaise > 0 ? `${((v / report.totalPaise) * 100).toFixed(1)}%` : "—");

  const header = (label: string, key: typeof sort.key) => (
    <button
      type="button"
      className="cursor-pointer uppercase"
      onClick={() => setSort({ key, dir: sort.key === key ? (sort.dir === 1 ? -1 : 1) : key === "rank" ? 1 : -1 })}
    >
      {label} {sort.key === key ? (sort.dir === 1 ? "↑" : "↓") : ""}
    </button>
  );

  const open = rows.find((r) => r.id === openId) ?? null;
  const noting = rows.find((r) => r.id === noteFor) ?? null;

  const csv = () => [
    [
      "Company rank", "Party", "Location", `${monthName(month)} sales excl. GST (Rs)`, "Bills",
      `${range}${monthName(prevMonth)} (Rs)`, "Change %", `${range}${monthName(lastYearMonth)} (Rs)`, "Change %",
      "Share of company sales in ranking period", "Last order", "Buying status", "Customer note", "Note details", "Noted by", "Noted on",
    ],
    ...shown.map((r) => {
      const n = r.notes.find((x) => x.month === month);
      return [
        r.rank, r.name, r.location, rupeesFromPaise(r.sales), r.bills,
        rupeesFromPaise(r.previous), r.vsPrevious === null ? "" : r.vsPrevious.toFixed(1),
        rupeesFromPaise(r.lastYear), r.vsLastYear === null ? "" : r.vsLastYear.toFixed(1),
        share(r.rankedValuePaise), r.lastOrder ?? "", r.status,
        n ? noteReasonLabel(n.reason) : "", n?.details ?? "", n?.by ?? "", n?.at ?? "",
      ];
    }),
  ];

  return (
    <>
      <div className="mb-3 flex flex-wrap items-center gap-x-4 gap-y-2">
        <label className="flex items-center gap-2 text-[13px]">
          Month
          <Select value={month} onChange={(e) => go({ month: e.target.value })} className="h-9" aria-label="Sales month">
            {data.monthOptions.map((m) => (
              <option key={m} value={m}>
                {monthName(m)}
                {m === currentMonth ? " (to date)" : ""}
              </option>
            ))}
          </Select>
        </label>
        <FilterPills
          options={TOP_CUSTOMER_SPANS.map((s) => ({ key: String(s), label: SPAN_LABEL[s] }))}
          value={String(span)}
          onChange={(k) => go({ span: Number(k) as TopCustomerSpan })}
        />
        <FilterPills
          options={[
            { key: "value", label: "Rank by sales" },
            { key: "orders", label: "Rank by number of orders" },
          ]}
          value={metric}
          onChange={(k) => go({ by: k })}
        />
        <span className="flex-1" />
        <ExportMenu name={`Top customers, ${monthName(month)}`} csv={csv} />
      </div>

      <p className="mb-3 text-[13px] text-muted">
        The Top {report.limit} are ranked over the last {SPAN_LABEL[span]} by the monthly report. Sales below are bills by bill date, excluding GST
        {isCurrent ? `, 1–${uptoDay} of this month against the same days of earlier months.` : ", whole months."}
      </p>

      <MetricStrip
        metrics={[
          { label: `Actual sales, ${monthName(month)}`, value: money(total), sub: isCurrent ? `1–${uptoDay} only` : "whole month" },
          ...(isCurrent
            ? [
                {
                  label: "Expected sales this month",
                  value: data.expectedTotal === null ? "Too early to project" : money(data.expectedTotal),
                  sub: `projection · ${data.workingDays.elapsed} of ${data.workingDays.total} working days done`,
                },
              ]
            : []),
          { label: "No sales", value: String(rows.filter(matches.none).length), onClick: () => setMovement("none") },
          { label: `Down on ${monthName(prevMonth)}`, value: String(rows.filter(matches.down).length), onClick: () => setMovement("down") },
          { label: `Up on ${monthName(prevMonth)}`, value: String(rows.filter(matches.up).length), onClick: () => setMovement("up") },
          { label: "Share of all sales", value: share(rankedValue), sub: `ranking period, of ${money(report.totalPaise)}` },
        ]}
      />

      <Card className="mb-0 flex flex-wrap items-center gap-x-4 gap-y-2 rounded-b-none border-b-0 px-4 py-3">
        <Input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search party or town"
          aria-label="Search party or town"
          className="h-8 w-56"
        />
        <FilterPills
          options={(
            [
              ["all", "All"],
              ["none", "No sales"],
              ["down", "Down"],
              ["up", "Up"],
            ] as const
          ).map(([key, label]) => ({ key, label, count: found.filter(matches[key]).length }))}
          value={movement}
          onChange={setMovement}
        />
        <span className="flex-1" />
        <span className="text-[13px] text-muted">
          {shown.length} of {rows.length}
          {report.wholeCompany ? "" : " in your book · rank is company-wide"}
        </span>
      </Card>

      <Card className="max-h-[calc(100vh-300px)] overflow-auto rounded-t-none">
        {shown.length ? (
          <table>
            <thead>
              <tr>
                <Th align="right">{header("Rank", "rank")}</Th>
                <Th>Party</Th>
                <Th align="right">{header(`${monthName(month)} sales`, "sales")}</Th>
                <Th align="right">{header(`Vs ${monthName(prevMonth)}`, "prev")}</Th>
                <Th align="right">{header(`Vs ${monthName(lastYearMonth)}`, "ly")}</Th>
                <Th>12-month trend</Th>
                <Th align="right">Share</Th>
                <Th>Last order</Th>
                <Th>Buying status</Th>
                <Th>Customer note</Th>
              </tr>
            </thead>
            <tbody>
              {shown.map((r) => {
                const note = r.notes.find((n) => n.month === month);
                const max = Math.max(1, ...r.trend.map((t) => t.value));
                return (
                  <Tr key={r.id} className="hover:bg-canvas">
                    <Td align="right" className="font-medium text-ink">{r.rank}</Td>
                    <Td>
                      <Link href={customerHrefTemplate.replace("{id}", r.id)} className="font-medium text-ink no-underline hover:underline">
                        {r.name}
                      </Link>
                      {r.thirdParty ? <Badge className="ml-2" tone="neutral">Third party</Badge> : null}
                      <div className="text-xs text-muted">
                        {r.location} · Sales {r.salesAmName ?? "unassigned"}
                      </div>
                    </Td>
                    <Td align="right" className="font-medium text-ink">{money(r.sales)}</Td>
                    <Td align="right"><Change value={r.vsPrevious} current={r.sales} previous={r.previous} /></Td>
                    <Td align="right"><Change value={r.vsLastYear} current={r.sales} previous={r.lastYear} /></Td>
                    <Td>
                      <button
                        type="button"
                        onClick={() => setOpenId(r.id)}
                        aria-label={`Open analytics for ${r.name}`}
                        title="Open analytics"
                        className="flex h-7 cursor-pointer items-end gap-0.5"
                      >
                        {r.trend.map((t, i) => (
                          <span
                            key={t.month}
                            className={`block w-1.5 rounded-sm ${t.value ? (i === 11 ? "bg-brand" : "bg-brand-softer") : "bg-line-strong"}`}
                            style={{ height: t.value ? Math.max(3, Math.round((t.value / max) * 26)) : 2 }}
                          />
                        ))}
                      </button>
                    </Td>
                    <Td align="right">{share(r.rankedValuePaise)}</Td>
                    <Td>{r.lastOrder ? shortDate(r.lastOrder) : "—"}</Td>
                    <Td><Badge tone={toneOf(r.status)}>{r.status}</Badge></Td>
                    <Td className="min-w-[200px] max-w-[240px] whitespace-normal">
                      {note ? (
                        <button type="button" onClick={() => setNoteFor(r.id)} className="cursor-pointer text-left">
                          <span className="block font-medium text-ink">{noteReasonLabel(note.reason)}</span>
                          <span className="block text-xs text-muted">
                            {note.by} · {note.at}
                            {note.details ? ` · ${note.details.length > 40 ? `${note.details.slice(0, 40)}…` : note.details}` : ""}
                          </span>
                        </button>
                      ) : data.editable && (r.sales === 0 || r.sales < r.previous) ? (
                        <button type="button" onClick={() => setNoteFor(r.id)} className="cursor-pointer text-[13px] text-brand">
                          + Add reason
                        </button>
                      ) : (
                        <button
                          type="button"
                          onClick={() => setNoteFor(r.id)}
                          aria-label={`Customer notes for ${r.name}`}
                          className="cursor-pointer text-muted"
                        >
                          —
                        </button>
                      )}
                    </Td>
                  </Tr>
                );
              })}
            </tbody>
          </table>
        ) : (
          <EmptyState
            title={rows.length ? "No party matches" : "None of the top customers are in your book"}
            body={rows.length ? "Clear the search or choose All." : "The company's top customers are looked after by other people."}
          />
        )}
      </Card>

      <Drawer open={open !== null} onClose={() => setOpenId(null)} label="Customer analytics" width={540}>
        {open ? <AnalyticsPanel key={`${open.id}:${month}`} r={open} data={data} onClose={() => setOpenId(null)} onMonth={(m) => go({ month: m })} /> : null}
      </Drawer>

      <Drawer open={noting !== null} onClose={() => setNoteFor(null)} label="Customer note" width={420}>
        {noting ? <NotePanel key={`${noting.id}:${month}`} r={noting} month={month} editable={data.editable} onClose={() => setNoteFor(null)} /> : null}
      </Drawer>
    </>
  );
}

function Tile({ label, value, sub, current }: { label: string; value: React.ReactNode; sub?: React.ReactNode; current?: boolean }) {
  return (
    <div className={`rounded-card border px-3 py-2 ${current ? "border-brand-softer bg-brand-soft" : "border-line bg-surface"}`}>
      <div className="text-[11px] font-medium tracking-label text-muted uppercase">{label}</div>
      <div className="text-[17px] font-semibold text-ink tabular-nums">{value}</div>
      {sub ? <div className="text-xs text-muted">{sub}</div> : null}
    </div>
  );
}

function AnalyticsPanel({
  r,
  data,
  onClose,
  onMonth,
}: {
  r: AnalyticsRow;
  data: TopAnalytics;
  onClose: () => void;
  onMonth: (m: string) => void;
}) {
  const { month, currentMonth, uptoDay } = data;
  const isCurrent = month === currentMonth;
  const [picked, setPicked] = React.useState(month);
  const bar = r.trend.find((t) => t.month === picked) ?? r.trend[11];
  const max = Math.max(1, ...r.trend.map((t) => t.value));
  const day = Number(data.today.slice(8, 10));
  const range = isCurrent ? `1–${uptoDay} ` : "";
  const ofAverage = r.average ? Math.round((r.sales / r.average) * 100) : null;

  return (
    <div className="flex h-full flex-col gap-4 overflow-auto p-5">
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1">
          <div className="text-lg font-semibold text-ink">{r.name}</div>
          <div className="text-xs text-muted">{r.location} · Company rank {r.rank}</div>
        </div>
        <Button variant="secondary" size="sm" onClick={onClose}>Close</Button>
      </div>
      <Select value={month} onChange={(e) => onMonth(e.target.value)} aria-label="Sales month" className="h-9 w-52">
        {data.monthOptions.map((m) => (
          <option key={m} value={m}>
            {monthName(m)}
            {m === currentMonth ? " (to date)" : ""}
          </option>
        ))}
      </Select>

      <Card className="px-4 py-3">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <div className="text-xs text-muted">
              Actual sales, {monthName(month)} · {isCurrent ? `1–${uptoDay}` : "whole month"}
            </div>
            <div className="text-3xl font-bold text-ink tabular-nums">{money(r.sales)}</div>
          </div>
          {isCurrent ? (
            <div className="max-w-[220px] rounded-card border border-dashed border-brand bg-brand-soft px-3 py-1.5">
              <div className="text-[11px] font-medium tracking-label text-muted uppercase">Expected sales this month</div>
              <div className="text-lg font-semibold text-ink tabular-nums">{r.expected === null ? "Too early to project" : money(r.expected)}</div>
              <div className="text-xs text-muted">
                A projection, not confirmed sales. {r.monthBills} bill{r.monthBills === 1 ? "" : "s"}, {data.workingDays.elapsed} of {data.workingDays.total} working days.
              </div>
            </div>
          ) : null}
        </div>
        <div className="mt-2 space-y-0.5 text-[13px]">
          <div>
            <Change value={r.vsPrevious} current={r.sales} previous={r.previous} /> vs {range}
            {monthName(monthBefore(month, 1))} · {money(r.previous)}
          </div>
          <div>
            <Change value={r.vsLastYear} current={r.sales} previous={r.lastYear} /> vs {range}
            {monthName(monthBefore(month, 12))} · {money(r.lastYear)}
          </div>
          <div>
            <span className="font-medium text-ink">{ofAverage === null ? "No comparison" : `${ofAverage}%`}</span> of the 12-month average
            {r.average === null ? " (not enough history)" : ` · ${money(r.average)}`}
          </div>
        </div>
        <div className="mt-3 flex h-28 items-end gap-1">
          {r.trend.map((t) => (
            <button
              key={t.month}
              type="button"
              onClick={() => setPicked(t.month)}
              aria-pressed={picked === t.month}
              aria-label={`${monthName(t.month)} ${money(t.value)}`}
              className={`flex h-full min-w-0 flex-1 cursor-pointer flex-col items-center justify-end rounded-control ${picked === t.month ? "bg-brand-soft" : ""}`}
            >
              <span
                className={`block w-full rounded-t-sm ${!t.value ? "bg-line-strong" : picked === t.month ? "bg-brand" : "bg-brand-softer"}`}
                style={{ height: t.value ? Math.max(4, Math.round((t.value / max) * 88)) : 2 }}
              />
              <span className={`text-[10px] ${picked === t.month ? "font-bold text-ink" : "text-muted"}`}>{monthHeading(t.month, false)}</span>
            </button>
          ))}
        </div>
        <div className="mt-2 flex flex-wrap gap-x-6 gap-y-1 rounded-card bg-brand-soft px-3 py-2 text-[13px]">
          <span className="font-semibold text-ink">
            {monthName(bar.month)}
            {bar.month === currentMonth ? ` (1–${day})` : ""}
          </span>
          <span>Sales excl. GST: <b className="text-ink">{money(bar.value)}</b></span>
          <span>Bills: <b className="text-ink">{bar.bills}</b></span>
        </div>
      </Card>

      {isCurrent ? (
        <MonthTargetSection key={r.id} customerId={r.id} />
      ) : (
        <div className="text-xs text-muted">Targets are shown for the running month only.</div>
      )}

      <div className="text-xs text-muted">The cards below are as of today and do not change with the month.</div>
      <div className="grid grid-cols-2 gap-2">
        <Tile label="Last order" value={r.lastOrder ? shortDate(r.lastOrder) : "—"} sub={r.usualGap ? `Usually every ${r.usualGap} days` : "Usual gap: insufficient history"} />
        <Tile label="Next order (estimate)" value={r.nextOrder ? shortDate(r.nextOrder) : "—"} sub={r.nextNote} />
        <Tile label="Average bill" value={r.avgBill === null ? "—" : money(r.avgBill)} sub={r.avgBill === null ? "Too few bills" : `${r.historyBills} bills, ${r.historyMonths} months`} />
        <Tile
          current
          label="This month average / bill"
          value={r.monthBills ? money(Math.round(r.monthToDate / r.monthBills)) : "—"}
          sub={r.monthBills ? `Across ${r.monthBills} bill${r.monthBills === 1 ? "" : "s"}` : "No bills yet"}
        />
      </div>
      <Card className="px-4 py-3">
        <div className="text-[11px] font-medium tracking-label text-muted uppercase">Average sales bills per month</div>
        <div className="mt-1 grid gap-2">
          <Tile
            label="Historical average"
            value={r.avgMonth === null ? "—" : money(r.avgMonth)}
            sub={r.billsPerMonth === null ? "Under three months of history" : `${r.billsPerMonth.toFixed(1)} bills a month · ${r.historyMonths} completed months`}
          />
        </div>
      </Card>
    </div>
  );
}

function NotePanel({ r, month, editable, onClose }: { r: AnalyticsRow; month: string; editable: boolean; onClose: () => void }) {
  const router = useRouter();
  const latest = r.notes.find((n) => n.month === month);
  const [reason, setReason] = React.useState<NoteReason | "">((latest?.reason as NoteReason) ?? "");
  const [details, setDetails] = React.useState(latest?.details ?? "");
  const [error, setError] = React.useState<string | null>(null);
  const [saving, setSaving] = React.useState(false);

  const save = async () => {
    if (!reason) return setError("Choose a reason first.");
    setSaving(true);
    const result = await saveCustomerSalesNote({ customerId: r.id, month, reason, details });
    setSaving(false);
    if (!result.ok) return setError(result.error);
    router.refresh();
    onClose();
  };

  return (
    <div className="flex h-full flex-col gap-3 overflow-auto p-5">
      <div>
        <div className="font-semibold text-ink">{r.name}</div>
        <div className="text-xs text-muted">Customer note · {monthName(month)}</div>
      </div>
      {editable ? (
        <>
          <div role="radiogroup" aria-label="Reason" className="flex flex-wrap gap-1.5">
            {NOTE_REASONS.map((o) => (
              <button
                key={o.code}
                type="button"
                role="radio"
                aria-checked={reason === o.code}
                onClick={() => {
                  setReason(o.code);
                  setError(null);
                }}
                className={`cursor-pointer rounded-full border px-3 py-1 text-[13px] ${reason === o.code ? "border-brand bg-brand text-white" : "border-line bg-surface text-body"}`}
              >
                {o.label}
              </button>
            ))}
          </div>
          <Textarea
            value={details}
            onChange={(e) => {
              setDetails(e.target.value);
              setError(null);
            }}
            maxLength={NOTE_DETAILS_MAX}
            rows={2}
            aria-label="Additional details"
            placeholder={reason === "other" ? "Describe the reason (required)" : "Additional details (optional)"}
          />
          {error ? <div className="text-xs text-danger">{error}</div> : null}
          <div className="flex justify-end gap-2">
            <Button variant="secondary" onClick={onClose}>Cancel</Button>
            <Button variant="primary" onClick={save} disabled={saving}>{saving ? "Saving…" : "Save"}</Button>
          </div>
        </>
      ) : (
        <div className="rounded-card bg-canvas px-3 py-2 text-[13px] text-muted">
          Read-only. Notes can be written for this month and last month only.
        </div>
      )}
      <div className="border-t border-divider pt-2">
        <div className="text-[11px] font-medium tracking-label text-muted uppercase">History</div>
        {r.notes.length ? (
          r.notes.map((n, i) => (
            <div key={i} className="border-b border-divider py-1.5 text-[13px]">
              <div className="flex justify-between gap-2">
                <span className="font-medium text-ink">{noteReasonLabel(n.reason)}</span>
                <span className="text-muted">{monthName(n.month)}</span>
              </div>
              {n.details ? <div>{n.details}</div> : null}
              <div className="text-xs text-muted">{n.by}, {n.at}</div>
            </div>
          ))
        ) : (
          <div className="py-1.5 text-[13px] text-muted">No notes yet.</div>
        )}
      </div>
    </div>
  );
}
