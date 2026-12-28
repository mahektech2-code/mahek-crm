import { Suspense } from "react";
import Link from "next/link";
import { cx } from "@/components/ui/primitives";
import { calendarDate } from "@/lib/business-date";
import { clock, daysBetween, money, nowMs, shortDate } from "@/lib/format";
import { currentTallyCompany, tallyDebtors, tallyMoneyCompanies, tallySalesComparison, tallyVoucherList } from "@/lib/services/tally-read-service";
import { tallyBillsNeedingAttention } from "@/lib/services/tally-bill-service";
import { requireUser } from "@/lib/auth";
import { canFor } from "@/lib/access-control";
import { billPrefix } from "@/lib/engines/tally-receipts";
import { receiptsToLookAt } from "@/lib/services/tally-receipts-service";
import { Banner } from "../parts";
import { Receipts } from "./receipts-view";
import { SyncNow } from "./sync-now";
import { Suppliers } from "./suppliers-view";
import { act, Cards, href, num, Pill, td, th, type Params } from "./ui";
import { MoneyInAndOut, WhatLedgersAreFor } from "./money-view";
import { CorrectionList } from "@/components/bills/invoice-corrections";
import { correctionList, tallyUpdatesWaiting } from "@/lib/services/invoice-corrections-read";
import { matchKey } from "@/lib/engines/tally-compare";
import type { DebtorStatus, SaleStatus } from "@/lib/engines/tally-compare";

export const metadata = { title: "Tally — Accounts — MahekOne" };

/* ---------------------------------------------------------------------------
 * ACCOUNTS → TALLY. TallyPrime's books beside MahekOne's, read-only.
 *
 * Seven views of one stored copy (docs/agents/tally.md): Bills — every Tally
 * sales voucher against MahekOne's bill of the same number; Debtors — what
 * each customer owes in both; Receipts — money Tally received against the
 * payments entered here; Supplier payments — bills unpaid here against what
 * Tally says we owe; Vouchers — Tally's own day book; Money in and out — its
 * bank and cash, line by line; What ledgers are for — those lines named in
 * Mahek's expense categories. One company at a time. Read from the copy, never
 * from Tally, so it opens when the office PCs are off, and says how old the
 * copy is at the top. Nothing on it changes Tally; a payment entered here from
 * a Tally receipt is entered by the person who presses the button.
 * ------------------------------------------------------------------------- */

const SALE_STATUS: Record<SaleStatus, { label: string; tone: string; say: string }> = {
  amount: { label: "Amount differs", tone: "bg-danger-soft text-danger", say: "Same bill number, different money." },
  only_tally: { label: "Only in Tally", tone: "bg-warn-soft text-warn", say: "Billed in Tally, no bill in MahekOne." },
  only_mahekone: { label: "Only in MahekOne", tone: "bg-warn-soft text-warn", say: "A bill here Tally does not have." },
  date: { label: "Date differs", tone: "bg-info-soft text-info", say: "Same money, a different day." },
  match: { label: "Match", tone: "bg-success-soft text-success", say: "Same number, money and day." },
};
const SALE_ORDER: SaleStatus[] = ["amount", "only_tally", "only_mahekone", "date", "match"];

const DEBTOR_STATUS: Record<DebtorStatus, { label: string; tone: string; say: string }> = {
  differs: { label: "Differs", tone: "bg-danger-soft text-danger", say: "Linked, and the two balances disagree." },
  not_linked: { label: "Not linked", tone: "bg-warn-soft text-warn", say: "A Tally party none of whose bills matched one here, so which customer it is is not known." },
  no_ledger: { label: "No Tally ledger", tone: "bg-warn-soft text-warn", say: "Owes here; no Tally party is known to be this customer." },
  match: { label: "Match", tone: "bg-success-soft text-success", say: "Linked, and the balances agree." },
};
const DEBTOR_ORDER: DebtorStatus[] = ["differs", "not_linked", "no_ledger", "match"];

const SHOW = 300;
/** A signed Tally balance the way Tally says it. */
const drcr = (p: number | null) => (p == null ? "—" : p === 0 ? "₹0" : `${money(p)} ${p > 0 ? "Dr" : "Cr"}`);
const signedMoney = (p: number) => (p === 0 ? "₹0" : `${p > 0 ? "+" : "−"}${money(p)}`);

export default async function TallyPage({ searchParams }: { searchParams: Promise<Params> }) {
  const p = await searchParams;
  const view = (["debtors", "receipts", "suppliers", "vouchers", "money", "ledgers", "corrections"] as const).find((v) => v === p.view) ?? "bills";
  const [current, stuck, waiting] = await Promise.all([currentTallyCompany(), tallyBillsNeedingAttention(), tallyUpdatesWaiting()]);
  const now = nowMs();
  const user = await requireUser();
  const [mayRecord, mayConfirm] = await Promise.all([canFor(user, "payment.record"), canFor(user, "payment.confirm")]);

  if (!current) {
    return (
      <div className="px-6 pt-5 pb-12">
        <div className="flex items-center justify-between gap-3">
          <h1 className="text-[22px] font-bold text-heading">Tally</h1>
          <SyncNow allowed={mayRecord} />
        </div>
        <div className="mt-4 rounded-[12px] border border-line bg-surface px-5 py-6 text-[13px] text-body">
          <b className="text-ink">Tally has not been read yet.</b> MahekOne reads TallyPrime every half hour while an office PC is on with Tally open. Once the first
          read lands, Tally&apos;s bills, debtors and vouchers appear here beside MahekOne&apos;s. Whether the PCs are answering is on the Admin Console, under Tally.
        </div>
      </div>
    );
  }

  const companies = await tallyMoneyCompanies();
  const chosen = companies.find((c) => c.company === p.company);
  const company = chosen?.company ?? current.company;
  const readAt = chosen && chosen.readAt && company !== current.company ? chosen.readAt : current.readAt;
  const today = calendarDate(new Date(now));
  const daysOld = daysBetween(calendarDate(readAt), today);
  const ageH = (now - readAt.getTime()) / 3_600_000;
  const readLabel = daysOld === 0 ? `${clock(readAt)} today` : `${shortDate(readAt)}, ${clock(readAt)}`;

  const tabs: Array<[string, string]> = [
    ["bills", "Bills"],
    ["debtors", "Debtors"],
    ["receipts", "Receipts"],
    ["suppliers", "Supplier payments"],
    ["vouchers", "Vouchers"],
    ["money", "Money in and out"],
    ["ledgers", "What ledgers are for"],
    ["corrections", "Corrected invoices"],
  ];

  return (
    <div className="px-6 pt-5 pb-12">
      <div className="mb-3 flex flex-wrap items-end gap-3">
        <div>
          <h1 className="text-[22px] font-bold text-heading">Tally</h1>
          <div className="mt-0.5 text-[12.5px] text-muted">
            {company} · read {readLabel}
            {ageH > 24 && company === current.company ? <b className="ml-1 text-danger">— over a day old; the office PCs may be off</b> : null}
            {" · nothing here changes Tally"}
          </div>
        </div>
        <div className="ml-auto">
          <SyncNow allowed={mayRecord} />
        </div>
      </div>

      {stuck.length ? (
        <div className="mb-3.5 rounded-[12px] border-2 border-danger bg-danger-soft/40 px-4 py-3 text-[13px] text-body">
          <b className="text-danger">
            {stuck.length === 1 ? "A bill sent to Tally needs a person" : `${stuck.length} bills sent to Tally need a person`}
          </b>
          <ul className="mt-1.5 list-disc pl-5">
            {stuck.map((w) => (
              <li key={w.id}>
                <b className="text-ink">{w.number}</b> · order{w.orderNos.length === 1 ? "" : "s"} {w.orderNos.join(", ")} · {shortDate(w.at)}, {clock(w.at)} —{" "}
                {w.status === "unrecorded"
                  ? `made in Tally but not recorded here (${w.error ?? "no reason given"}). Fix that and Confirm the bill again — it records ${w.number}, it does not make another — or cancel ${w.number} in Tally.`
                  : `Tally never said whether it made it${w.error ? ` (${w.error})` : ""}. Confirm the bill again when Tally is on: it records ${w.number} if Tally has it, and makes it afresh if not.`}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {waiting && view !== "corrections" ? (
        <Banner tone="warn" title={waiting === 1 ? "A corrected invoice is waiting for Tally" : `${waiting} corrected invoices are waiting for Tally`}>
          MahekOne does not change them in Tally. <Link href="/accounts/tally?view=corrections">See what to change</Link>.
        </Banner>
      ) : null}

      <div className="mb-3.5 flex gap-1 border-b border-line">
        {tabs.map(([slug, label]) => (
          <Link
            key={slug}
            href={href({ view: slug === "bills" ? undefined : slug, company: chosen?.company })}
            className={cx(
              "-mb-px border-b-2 px-3.5 py-2 text-[13px] font-[650] no-underline hover:no-underline",
              view === slug ? "border-brand text-brand-deep" : "border-transparent text-muted hover:text-ink",
            )}
          >
            {label}
            {slug === "receipts" ? (
              <Suspense fallback={null}>
                <ToLookAt company={company} />
              </Suspense>
            ) : null}
          </Link>
        ))}
      </div>

      {companies.length > 1 ? (
        <div className="mb-3 flex flex-wrap gap-2">
          {companies.map((c) => (
            <Link
              key={c.company}
              href={href({ view: view === "bills" ? undefined : view, company: c.company })}
              className={cx(
                "rounded-full border px-3 py-1 text-[12.5px] font-[650] no-underline hover:no-underline",
                c.company === company ? "border-brand bg-[#f3f1ff] text-brand-deep" : "border-line bg-surface text-muted hover:text-ink",
              )}
            >
              {c.company}
            </Link>
          ))}
        </div>
      ) : null}

      {company !== current.company && daysOld >= 1 ? (
        <Banner tone="warn" title={`${company} was last read ${daysOld === 1 ? "yesterday" : `${daysOld} days ago`}`}>
          Tally reads a company only while it is open on an office PC. Open {company} in Tally, then Sync now.
        </Banner>
      ) : null}

      {view === "bills" ? <Bills company={company} p={p} /> : null}
      {view === "debtors" ? <Debtors company={company} main={current.company} companies={companies.map((c) => c.company)} p={p} /> : null}
      {view === "receipts" ? <Receipts company={company} p={p} may={{ enter: mayConfirm, leave: mayRecord }} /> : null}
      {view === "suppliers" ? <Suppliers company={company} main={current.company} p={p} may={{ link: mayRecord, settle: mayConfirm }} /> : null}
      {view === "vouchers" ? <Vouchers company={company} p={p} /> : null}
      {view === "money" ? <MoneyInAndOut p={{ ...p, company }} seesBalances={mayConfirm} /> : null}
      {view === "corrections" ? <Corrections q={(p.q ?? "").trim()} /> : null}
      {view === "ledgers" ? <WhatLedgersAreFor p={{ ...p, company }} canConfirm={mayRecord} /> : null}
    </div>
  );
}

/** How many receipts want a look, streamed: the page does not wait for the comparison to draw its tabs. */
async function ToLookAt({ company }: { company: string }) {
  const n = await receiptsToLookAt(company);
  return n ? <span className="ml-1.5 rounded-full bg-brand-soft px-1.5 text-[11px] text-brand-deep tabular-nums">{n.toLocaleString("en-IN")}</span> : null;
}

/** Every invoice an administrator corrected or cancelled, and what Tally still has to be told. */
async function Corrections({ q }: { q: string }) {
  const rows = await correctionList({ q });
  const todo = rows.filter((r) => r.tallyState === "pending");
  const rest = rows.filter((r) => r.tallyState !== "pending");
  return (
    <div className="grid gap-3.5">
      <form className="flex items-center gap-2" action="/accounts/tally">
        <input type="hidden" name="view" value="corrections" />
        <input name="q" defaultValue={q} placeholder="Invoice number, order number or customer" className="h-8 w-[320px] rounded-[8px] border border-line px-2.5 text-[12.5px] outline-none placeholder:text-faint focus:border-brand" />
      </form>
      <section className="overflow-hidden rounded-[12px] border border-line bg-surface">
        <h2 className="border-b border-divider px-4 py-2.5 text-[14px] font-bold text-heading">Update in Tally</h2>
        {todo.length ? <CorrectionList rows={todo} named /> : <p className="px-4 py-5 text-[13px] text-muted">Nothing to update in Tally.</p>}
      </section>
      <section className="overflow-hidden rounded-[12px] border border-line bg-surface">
        <h2 className="border-b border-divider px-4 py-2.5 text-[14px] font-bold text-heading">History</h2>
        {rest.length ? <CorrectionList rows={rest} named /> : <p className="px-4 py-5 text-[13px] text-muted">{q ? "Nothing matches." : "Nothing else has been corrected or cancelled."}</p>}
      </section>
    </div>
  );
}

async function Bills({ company, p }: { company: string; p: Params }) {
  const { rows, summary, from, corrected } = await tallySalesComparison(company);
  const status = SALE_ORDER.includes(p.status as SaleStatus) ? (p.status as SaleStatus) : null;
  const q = (p.q ?? "").trim().toUpperCase();
  const shown = rows.filter(
    (r) =>
      (status ? r.status === status : r.status !== "match") &&
      (!q || r.number.includes(q) || (r.tally?.party ?? "").toUpperCase().includes(q) || (r.mahek?.customerName ?? "").toUpperCase().includes(q)),
  );
  const counts = Object.fromEntries(
    SALE_ORDER.map((s) => [s, { count: summary[s].count, sub: s === "amount" ? `${money(summary[s].paise)} apart` : money(summary[s].paise) }]),
  ) as Record<SaleStatus, { count: number; sub: string }>;

  return (
    <>
      <Cards order={SALE_ORDER} meta={SALE_STATUS} counts={counts} active={status} link={(s) => href({ company, status: s ?? undefined, q: p.q })} />
      <div className="overflow-hidden rounded-[12px] border border-line bg-surface">
        <form className="flex items-center gap-2 border-b border-divider px-3 py-2.5" action="/accounts/tally">
          <input type="hidden" name="company" value={company} />
          {status ? <input type="hidden" name="status" value={status} /> : null}
          <input name="q" defaultValue={p.q ?? ""} placeholder="Bill number, party or customer…" className="h-8 w-[280px] rounded-[8px] border border-line px-2.5 text-[12.5px] outline-none placeholder:text-faint focus:border-brand" />
          <span className="ml-auto text-[12px] text-muted">
            {status ? SALE_STATUS[status].say : "Every disagreement — pick Match above to see the bills that agree."} Tally&apos;s sales from {shortDate(from)}; a bill split by line here is summed onto its Tally number.
          </span>
        </form>
        <table className="w-full border-collapse">
          <thead>
            <tr>
              <th className={th}>Bill number</th>
              <th className={th}>Tally</th>
              <th className={cx(th, "text-right")}>Tally amount</th>
              <th className={th}>MahekOne</th>
              <th className={cx(th, "text-right")}>MahekOne amount</th>
              <th className={cx(th, "text-right")}>Difference</th>
              <th className={th} />
            </tr>
          </thead>
          <tbody>
            {shown.slice(0, SHOW).map((r) => (
              <tr key={r.number}>
                <td className={cx(td, "font-mono text-[12px] text-brand-deep")}>{r.number}</td>
                <td className={cx(td, "max-w-[260px] overflow-hidden text-ellipsis")} title={r.tally?.party ?? undefined}>
                  {r.tally ? (
                    <>
                      <b className="font-[650] text-ink">{r.tally.party ?? "—"}</b>
                      <div className="text-[11.5px] text-muted">
                        {shortDate(r.tally.date)}
                        {r.tally.vouchers > 1 ? ` · ${r.tally.vouchers} vouchers under this number` : ""}
                      </div>
                    </>
                  ) : (
                    <span className="text-muted">—</span>
                  )}
                </td>
                <td className={cx(td, num)}>{r.tally ? money(r.tally.amountPaise) : "—"}</td>
                <td className={cx(td, "max-w-[260px] overflow-hidden text-ellipsis")} title={r.mahek?.bills.join(", ")}>
                  {r.mahek ? (
                    <>
                      <Link href={`/accounts/ledger?customer=${r.mahek.customerId}`} className="font-[650] text-ink">
                        {r.mahek.customerName}
                      </Link>
                      <div className="text-[11.5px] text-muted">
                        {shortDate(r.mahek.date)}
                        {r.mahek.bills.length > 1 ? ` · ${r.mahek.bills.length} bills` : ""}
                      </div>
                    </>
                  ) : (
                    <span className="text-muted">—</span>
                  )}
                </td>
                <td className={cx(td, num)}>{r.mahek ? money(r.mahek.amount) : "—"}</td>
                <td className={cx(td, num, r.status === "amount" && "font-[650] text-danger")}>{r.status === "amount" ? signedMoney(r.diffPaise) : ""}</td>
                <td className={td}>
                  <Pill tone={SALE_STATUS[r.status].tone}>{SALE_STATUS[r.status].label}</Pill>
                  {r.status !== "match" && corrected.has(matchKey(r.number)) ? (
                    <Link href={"/accounts/tally?view=corrections"} className="mt-1 block text-[11.5px] font-[650] text-brand-deep">
                      {corrected.get(matchKey(r.number)) === "cancel" ? "Cancelled here. Update Tally" : "Corrected here. Update Tally"}
                    </Link>
                  ) : null}
                </td>
              </tr>
            ))}
            {shown.length === 0 ? (
              <tr>
                <td className={cx(td, "py-6 text-center text-muted")} colSpan={7}>
                  {status || q ? "Nothing here." : "Every Tally bill matches MahekOne."}
                </td>
              </tr>
            ) : null}
          </tbody>
        </table>
        {shown.length > SHOW ? <div className="px-3 py-2.5 text-[12px] text-muted">Showing {SHOW} of {shown.length.toLocaleString("en-IN")} — search to narrow.</div> : null}
      </div>
    </>
  );
}

/** "M/" and "MMI/": how each company's bill numbers start. */
const series = (rows: Array<{ number: string }>) => {
  const n = new Map<string, number>();
  for (const r of rows) if (/^[A-Z]+\//.test(r.number)) n.set(`${billPrefix(r.number)}/`, (n.get(`${billPrefix(r.number)}/`) ?? 0) + 1);
  return [...n].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
};

async function Debtors({ company, main, companies, p }: { company: string; main: string; companies: string[]; p: Params }) {
  const [rows, sales] = await Promise.all([tallyDebtors(company), tallySalesComparison(company)]);
  const own = companies.length > 1 ? series(sales.rows.filter((r) => r.tally)) : null;
  const other = company === main ? null : series((await tallySalesComparison(main)).rows.filter((r) => r.tally));
  const status = DEBTOR_ORDER.includes(p.status as DebtorStatus) ? (p.status as DebtorStatus) : null;
  const q = (p.q ?? "").trim().toUpperCase();
  const shown = rows.filter(
    (r) => (status ? r.status === status : r.status !== "match") && (!q || (r.party ?? "").toUpperCase().includes(q) || (r.customerName ?? "").toUpperCase().includes(q)),
  );
  const counts = Object.fromEntries(
    DEBTOR_ORDER.map((s) => {
      const of = rows.filter((r) => r.status === s);
      return [s, { count: of.length, sub: `${money(of.reduce((a, r) => a + Math.abs(r.diffPaise), 0))} apart` }];
    }),
  ) as Record<DebtorStatus, { count: number; sub: string }>;
  counts.match.sub = `${money(rows.filter((r) => r.status === "match").reduce((a, r) => a + (r.mahekPaise ?? 0), 0))} owed`;
  const tallyOwed = rows.reduce((a, r) => a + Math.max(r.tallyPaise ?? 0, 0), 0);
  const mahekOwed = rows.reduce((a, r) => a + (r.mahekPaise ?? 0), 0);

  return (
    <>
      <Cards order={DEBTOR_ORDER} meta={DEBTOR_STATUS} counts={counts} active={status} link={(s) => href({ view: "debtors", company, status: s ?? undefined, q: p.q })} />
      <div className="overflow-hidden rounded-[12px] border border-line bg-surface">
        <form className="flex items-center gap-2 border-b border-divider px-3 py-2.5" action="/accounts/tally">
          <input type="hidden" name="view" value="debtors" />
          <input type="hidden" name="company" value={company} />
          {status ? <input type="hidden" name="status" value={status} /> : null}
          <input name="q" defaultValue={p.q ?? ""} placeholder="Party or customer…" className="h-8 w-[280px] rounded-[8px] border border-line px-2.5 text-[12.5px] outline-none placeholder:text-faint focus:border-brand" />
          <span className="ml-auto text-[12px] text-muted">
            {company !== main && own && other
              ? `Only ${own} bills are compared here. The same customer’s ${other} bills are compared under ${main}.`
              : `Owed in Tally ${money(tallyOwed)} · in MahekOne ${money(mahekOwed)}. A Tally party is linked to a customer through the bills both agree on — never by its name.`}
          </span>
        </form>
        <table className="w-full border-collapse">
          <thead>
            <tr>
              <th className={th}>Tally party</th>
              <th className={th}>MahekOne customer</th>
              <th className={cx(th, "text-right")}>Tally balance</th>
              <th className={cx(th, "text-right")}>{own ? `MahekOne, ${own} bills` : "MahekOne outstanding"}</th>

              <th className={cx(th, "text-right")} title="What Tally says is owed (a credit balance counts as nothing) minus MahekOne's outstanding">
                Difference
              </th>
              <th className={th} />
              <th className={th} />
            </tr>
          </thead>
          <tbody>
            {shown.slice(0, SHOW).map((r, i) => (
              <tr key={`${r.party ?? ""}|${r.customerId ?? ""}|${i}`}>
                <td className={cx(td, "max-w-[280px] overflow-hidden text-ellipsis")} title={r.party ?? undefined}>
                  {r.party ? (
                    <>
                      <b className="font-[650] text-ink">{r.party}</b>
                      <div className="text-[11.5px] text-muted">{r.group}</div>
                    </>
                  ) : (
                    <span className="text-muted">—</span>
                  )}
                </td>
                <td className={cx(td, "max-w-[260px] overflow-hidden text-ellipsis")}>
                  {r.customerId ? (
                    <Link href={`/accounts/ledger?customer=${r.customerId}`} className="font-[650] text-ink">
                      {r.customerName ?? "Open account"}
                    </Link>
                  ) : (
                    <span className="text-muted">—</span>
                  )}
                </td>
                <td className={cx(td, num)}>{drcr(r.tallyPaise)}</td>
                <td className={cx(td, num)}>{r.mahekPaise == null ? "—" : money(r.mahekPaise)}</td>
                <td className={cx(td, num, r.status === "differs" && "font-[650] text-danger")}>{r.status === "match" ? "" : signedMoney(r.diffPaise)}</td>
                <td className={td}>
                  <Pill tone={DEBTOR_STATUS[r.status].tone}>{DEBTOR_STATUS[r.status].label}</Pill>
                </td>
                <td className={cx(td, "text-right")}>
                  <Link href={href({ view: "receipts", company, status: "all", q: r.party ?? r.customerName ?? undefined })} className={act}>
                    See receipts
                  </Link>
                </td>
              </tr>
            ))}
            {shown.length === 0 ? (
              <tr>
                <td className={cx(td, "py-6 text-center text-muted")} colSpan={7}>
                  Nothing here.
                </td>
              </tr>
            ) : null}
          </tbody>
        </table>
        {shown.length > SHOW ? <div className="px-3 py-2.5 text-[12px] text-muted">Showing {SHOW} of {shown.length.toLocaleString("en-IN")} — search to narrow.</div> : null}
      </div>
    </>
  );
}

async function Vouchers({ company, p }: { company: string; p: Params }) {
  const date = (s: string | undefined) => (s && /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null);
  const f = { type: p.type || null, q: (p.q ?? "").trim() || null, from: date(p.from), to: date(p.to) };
  const { rows, total, types } = await tallyVoucherList(company, f);
  const input = "h-8 rounded-[8px] border border-line px-2.5 text-[12.5px] outline-none placeholder:text-faint focus:border-brand";

  return (
    <div className="overflow-hidden rounded-[12px] border border-line bg-surface">
      <form className="flex flex-wrap items-center gap-2 border-b border-divider px-3 py-2.5" action="/accounts/tally">
        <input type="hidden" name="view" value="vouchers" />
        <input type="hidden" name="company" value={company} />
        <select name="type" defaultValue={f.type ?? ""} className={input}>
          <option value="">Every type</option>
          {types.map((t) => (
            <option key={t.type} value={t.type}>
              {t.type} ({t.n.toLocaleString("en-IN")})
            </option>
          ))}
        </select>
        <input type="date" name="from" defaultValue={f.from ?? ""} className={input} aria-label="From" />
        <input type="date" name="to" defaultValue={f.to ?? ""} className={input} aria-label="To" />
        <input name="q" defaultValue={f.q ?? ""} placeholder="Number or party…" className={cx(input, "w-[220px]")} />
        <button type="submit" className="h-8 rounded-[8px] border border-brand bg-brand px-3 text-[12.5px] font-[650] text-white">
          Show
        </button>
        <span className="ml-auto text-[12px] text-muted tabular-nums">
          {total.n.toLocaleString("en-IN")} vouchers · {money(total.paise)}
        </span>
      </form>
      <table className="w-full border-collapse">
        <thead>
          <tr>
            <th className={th}>Date</th>
            <th className={th}>Type</th>
            <th className={th}>Number</th>
            <th className={th}>Party</th>
            <th className={cx(th, "text-right")}>Amount</th>
            <th className={th} />
          </tr>
        </thead>
        <tbody>
          {rows.map((v) => (
            <tr key={v.guid} className={cx(v.cancelled && "opacity-55")}>
              <td className={td}>{shortDate(v.voucherDate)}</td>
              <td className={td}>{v.voucherType}</td>
              <td className={cx(td, "font-mono text-[12px] text-brand-deep")}>{v.voucherNumber ?? "—"}</td>
              <td className={cx(td, "max-w-[340px] overflow-hidden text-ellipsis")} title={v.party ?? undefined}>
                {v.party ?? "—"}
              </td>
              <td className={cx(td, num)}>{money(v.amountPaise)}</td>
              <td className={td}>{v.cancelled ? <Pill tone="bg-[#f1f3f6] text-muted">Cancelled</Pill> : v.optional ? <Pill tone="bg-[#f1f3f6] text-muted">Optional</Pill> : null}</td>
            </tr>
          ))}
          {rows.length === 0 ? (
            <tr>
              <td className={cx(td, "py-6 text-center text-muted")} colSpan={6}>
                No vouchers match.
              </td>
            </tr>
          ) : null}
        </tbody>
      </table>
      {total.n > rows.length ? <div className="px-3 py-2.5 text-[12px] text-muted">Showing the newest {rows.length} of {total.n.toLocaleString("en-IN")} — narrow by type, dates or search.</div> : null}
    </div>
  );
}
