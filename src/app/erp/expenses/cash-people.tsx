import { NavLink } from "@/components/shell/nav-link";
import { Card, cx, Td, Th, Tr } from "@/components/ui/primitives";
import { CardGrid } from "@/components/ui/card-grid";
import { fd, inr, nf } from "@/lib/erp/ui";
import { CASH_SOURCES, CASH_SOURCE_LABEL, MONEY_KIND_LABEL, NO_HOLDER, sourceLabelOf } from "@/lib/erp/engines/money";
import { CASH_PERIODS, type CashFilters, type CashPeople } from "@/lib/erp/cash-people";
import { partyOf, type TxnRow } from "@/lib/erp/money";
import { FilterBar, OpenRow, type FilterDef } from "./money-client";
import { Panel, SegSwitch } from "./screens";
import { SectionTitle } from "../_ui/look";
import { Pill } from "./money-ui";

/* ---------------------------------------------------------------------------
 * CASH WITH PEOPLE, as ERP → Petty Cash and Accounts both draw it. Figures:
 * `lib/erp/cash-people.ts`. `openRows` is off where the page has no drawer.
 * ------------------------------------------------------------------------- */

const signed = (p: number) => (p > 0 ? `+${inr(p)}` : p < 0 ? `−${inr(-p)}` : "—");
const plain = (p: number) => (p ? inr(p) : "—");

/** What one row did, in the words somebody would use. */
function what(t: TxnRow): string {
  if (t.kind === "receipt") return "Cash received";
  if (t.kind === "transfer") return t.fromKind === "bank" ? "Withdrawn from the bank" : t.toKind === "bank" ? "Paid into the bank" : t.fromHolderId === t.toHolderId ? "Moved to another cash account" : "Cash given to a person";
  return MONEY_KIND_LABEL[t.kind];
}
function about(t: TxnRow): string {
  if (t.kind === "expense") return [t.category, t.payee].filter(Boolean).join(" · ") || "—";
  if (t.kind === "transfer") return `${t.from ?? "?"} → ${t.to ?? "?"}`;
  if (t.kind === "handover") return t.note ?? "—";
  return partyOf(t);
}
const cashSide = (kind: string | null, holder: string | null) => (!kind || kind === "bank" ? "—" : (holder ?? NO_HOLDER));

export function CashPeopleView({ d, f, href, openId, openRows = true }: { d: CashPeople; f: CashFilters; href: (set: Record<string, string | null>) => string; openId?: string | null; openRows?: boolean }) {
  const t = d.total;
  const cards = [
    { l: d.sees ? "Total available company cash" : "Cash with you", v: t.balance, sub: "now" },
    ...CASH_SOURCES.map((s) => ({ l: CASH_SOURCE_LABEL[s], v: t.bySource[s], sub: "now" })),
    ...(t.bySource.none ? [{ l: CASH_SOURCE_LABEL.none, v: t.bySource.none, sub: t.bySource.none < 0 ? "spent before sources were recorded" : "from before sources were recorded" }] : []),
    { l: "Total cash received", v: t.received, sub: periodWords(d) },
    { l: "Total cash expenses", v: t.expense, sub: periodWords(d) },
  ];
  const periodOn = d.period !== "all";
  const people = d.people;
  /* What each balance is made of, so neither kind of cash hides in the other. */
  const split = [...CASH_SOURCES, ...(people.some((p) => p.bySource.none) ? (["none"] as const) : [])];
  const splitLabel = { withdrawal: "Bank withdrawal", collection: "Collection / petty", none: "Not recorded" };
  const named = d.people.filter((p) => p.holderId);
  const filters: FilterDef[] = [
    ...(d.sees ? [{ name: "who", label: "Person", value: f.person ?? "", options: [{ v: "", l: "Person: All ▾" }, ...named.map((p) => ({ v: p.holderId!, l: p.name ?? "—" })), { v: "none", l: NO_HOLDER }] }] : []),
    { name: "src", label: "Which cash", value: f.source ?? "", options: [{ v: "", l: "Which cash: All ▾" }, ...CASH_SOURCES.map((s) => ({ v: s as string, l: CASH_SOURCE_LABEL[s] })), { v: "none", l: CASH_SOURCE_LABEL.none }] },
  ];
  const rows = d.history.rows;
  const csv = [
    ["No.", "Date", "What", "Details", "Which cash", "From", "To", "Amount", "Status"],
    ...rows.map((r) => [r.label, r.date, what(r), about(r), sourceLabelOf(r.cashSource), cashSide(r.fromKind, r.fromHolder), cashSide(r.toKind, r.toHolder), String(r.amountPaise / 100), r.status]),
  ];
  return (
    <div className="grid gap-5">
      <div className="flex flex-wrap items-center gap-1" role="group" aria-label="Period">
        {CASH_PERIODS.map((p) => (
          <NavLink key={p.v} href={href({ p: p.v, open: null })} aria-current={p.v === d.period ? "true" : undefined} className={cx("rounded-control px-2.5 py-1 text-sm", p.v === d.period ? "bg-brand-soft font-semibold text-brand-hover" : "text-muted hover:text-body")}>
            {p.l}
          </NavLink>
        ))}
      </div>

      <CardGrid min="card">
        {cards.map((c) => (
          <Card key={c.l} className="px-5 py-4">
            <div className="text-sm font-semibold text-ink">{c.l}</div>
            <div className={cx("mt-1.5 text-2xl font-bold tabular-nums", c.v < 0 ? "text-danger" : "text-ink")}>{inr(c.v)}</div>
            <div className="mt-1 text-sm text-muted">{c.sub}</div>
          </Card>
        ))}
      </CardGrid>

      <Panel>
        <div className="border-b border-divider px-5 py-3.5">
          <SectionTitle>{d.sees ? "Who has the cash" : "Your cash"}</SectionTitle>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full" data-testid="cash-people">
            <thead>
              <Tr>
                <Th className="bg-surface">Person</Th>
                {periodOn ? <Th align="right" className="bg-surface">Held before</Th> : null}
                {["Received", "Expense", "Given to them", "Given by them", "Banked / advances", ...split.map((s) => splitLabel[s]), "Balance", "Advance to account for"].map((h) => (
                  <Th key={h} align="right" className="bg-surface">
                    {h}
                  </Th>
                ))}
              </Tr>
            </thead>
            <tbody>
              {people.map((p) => (
                <Tr key={p.holderId ?? "none"} className="[&>td]:h-11 [&>td]:text-sm">
                  <Td className="font-semibold text-ink">
                    {d.sees ? (
                      <NavLink href={href({ who: p.holderId ?? "none", open: null })} className="text-ink hover:text-brand">
                        {p.holderId ? (p.name ?? "—") : NO_HOLDER}
                      </NavLink>
                    ) : (
                      (p.name ?? "—")
                    )}
                  </Td>
                  {periodOn ? <Td align="right">{plain(p.before)}</Td> : null}
                  <Td align="right">{plain(p.received)}</Td>
                  <Td align="right">{plain(p.expense)}</Td>
                  <Td align="right">{plain(p.transferIn)}</Td>
                  <Td align="right">{plain(p.transferOut)}</Td>
                  <Td align="right">{signed(p.other)}</Td>
                  {split.map((s) => (
                    <Td key={s} align="right">
                      {plain(p.bySource[s])}
                    </Td>
                  ))}
                  <Td align="right" className={cx("font-bold", p.balance < 0 ? "text-danger" : "text-ink")}>
                    {inr(p.balance)}
                  </Td>
                  <Td align="right" className="text-muted">
                    {plain(p.advance)}
                  </Td>
                </Tr>
              ))}
              {d.sees && people.length ? (
                <Tr className="bg-canvas [&>td]:h-11 [&>td]:text-sm [&>td]:font-bold [&>td]:text-ink">
                  <Td>Total</Td>
                  {periodOn ? <Td align="right">{plain(t.before)}</Td> : null}
                  <Td align="right">{plain(t.received)}</Td>
                  <Td align="right">{plain(t.expense)}</Td>
                  <Td align="right">{plain(t.transferIn)}</Td>
                  <Td align="right">{plain(t.transferOut)}</Td>
                  <Td align="right">{signed(t.other)}</Td>
                  {split.map((s) => (
                    <Td key={s} align="right">
                      {plain(t.bySource[s])}
                    </Td>
                  ))}
                  <Td align="right">{inr(t.balance)}</Td>
                  <Td align="right">{plain(d.advances.paise)}</Td>
                </Tr>
              ) : null}
            </tbody>
          </table>
          {!people.length ? <div className="px-5 py-10 text-center text-sm text-muted">No company cash is recorded yet.</div> : null}
        </div>
        {d.advances.paise ? <p className="border-t border-divider px-5 py-3 text-sm text-muted">An advance has already left the cash, so it is in no balance here.</p> : null}
      </Panel>

      <div className="grid gap-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <SectionTitle>History</SectionTitle>
          <SegSwitch
            tabs={[
              { key: "all", label: "All cash", href: href({ h: null, open: null }), active: f.history === "all" },
              { key: "transfers", label: "Between people", href: href({ h: "transfers", open: null }), active: f.history === "transfers" },
            ]}
          />
        </div>
        <Panel>
          <FilterBar filters={filters} count={d.history.total} csv={csv} csvName="cash-with-people" />
          <div className="overflow-x-auto">
            <table className="w-full" data-testid="cash-history">
              <thead>
                <Tr>
                  {["No.", "Date", "What", "Details", "Which cash", "From", "To", "Amount"].map((h) => (
                    <Th key={h} align={h === "Amount" ? "right" : undefined} className="bg-surface">
                      {h}
                    </Th>
                  ))}
                </Tr>
              </thead>
              <tbody>
                {rows.map((r) => {
                  const off = r.status === "cancelled";
                  const cells = (
                    <>
                      <Td>
                        <span className="font-mono text-sm text-brand">{r.label}</span>
                      </Td>
                      <Td>{fd(r.date)}</Td>
                      <Td className="font-medium text-ink">
                        {what(r)} {off ? <Pill tone="muted">Cancelled</Pill> : null}
                      </Td>
                      <Td className="max-w-64 truncate text-muted" title={about(r)}>
                        {about(r)}
                      </Td>
                      <Td>{sourceLabelOf(r.cashSource)}</Td>
                      <Td>{cashSide(r.fromKind, r.fromHolder)}</Td>
                      <Td>{cashSide(r.toKind, r.toHolder)}</Td>
                      <Td align="right" className={cx("font-bold", off ? "text-muted line-through" : "text-ink")}>
                        {inr(r.amountPaise)}
                      </Td>
                    </>
                  );
                  const look = "text-sm [&>td]:h-11 [&>td]:text-sm";
                  return openRows ? (
                    <OpenRow key={r.id} id={r.id} selected={r.id === openId} className={look}>
                      {cells}
                    </OpenRow>
                  ) : (
                    <Tr key={r.id} className={look}>
                      {cells}
                    </Tr>
                  );
                })}
              </tbody>
            </table>
            {!rows.length ? <div className="px-5 py-10 text-center text-sm text-muted">{f.history === "transfers" ? "No cash has passed between people here." : "No cash moved here."}</div> : null}
            {d.history.capped ? <div className="border-t border-divider px-5 py-3 text-sm text-muted">Showing the newest {rows.length} of {nf(d.history.total)}. Narrow the period or a filter to see the rest.</div> : null}
          </div>
        </Panel>
      </div>
    </div>
  );
}

const periodWords = (d: CashPeople) => (CASH_PERIODS.find((p) => p.v === d.period)?.l ?? "").toLowerCase();

/** The page's parameters, read the same way in both apps. */
export function cashFiltersOf(one: (k: string) => string | undefined, period: CashFilters["period"]): CashFilters {
  const src = one("src");
  return {
    period,
    person: one("who") || undefined,
    source: src === "withdrawal" || src === "collection" || src === "none" ? src : undefined,
    history: one("h") === "transfers" ? "transfers" : "all",
  };
}
