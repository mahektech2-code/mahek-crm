import Link from "next/link";
import { cx } from "@/components/ui/primitives";
import { money, stamp } from "@/lib/format";
import type { BilledToday, BilledTodayList } from "@/lib/services/bill-request-service";
import type { TallyReach } from "@/lib/tally/manual-bill";
import { ReachChip } from "./bills-screen";

/* ---------------------------------------------------------------------------
 * Bills to make in Tally › BILLED TODAY. Every bill Accounts confirmed today,
 * either way: how it was made (and why, by hand), who confirmed it, whether
 * the reads of Tally since have found it under its number for the same total,
 * and the e-invoice and e-way bill Accounts made in Tally after it. A bill no
 * read has found `tally.seenWithinMinutes` after it was confirmed is red —
 * the one a typed number got wrong. See "Billed today" in docs/agents/tally.md.
 * ------------------------------------------------------------------------- */

const th = "border-b border-line px-3 py-2.5 text-left text-[11px] font-medium tracking-[0.04em] whitespace-nowrap text-muted uppercase";
const td = "border-b border-divider px-3 py-3 align-top text-[13px]";

/** To make, or Billed today — two views of one page, each a link so the browser's back works. */
export function ViewTabs({ view, toMake, billed }: { view: "make" | "billed"; toMake: number; billed: number }) {
  const tab = (on: boolean) => cx("-mb-px border-b-2 px-1 pb-2 text-[14px] font-medium", on ? "border-brand text-brand-deep" : "border-transparent text-muted hover:text-ink");
  return (
    <nav aria-label="Bills" className="mb-4 flex gap-6 border-b border-line">
      <Link href="/accounts/tally-bills" className={tab(view === "make")} aria-current={view === "make" ? "page" : undefined}>
        To make · {toMake}
      </Link>
      <Link href="/accounts/tally-bills?view=billed" className={tab(view === "billed")} aria-current={view === "billed" ? "page" : undefined}>
        Billed today · {billed}
      </Link>
    </nav>
  );
}

function Pill({ tone, children, title }: { tone: "success" | "warn" | "danger" | "muted" | "brand"; children: React.ReactNode; title?: string }) {
  const c = {
    success: "bg-success-soft text-success",
    warn: "bg-warn-soft text-warn-ink",
    danger: "bg-danger-soft text-danger",
    muted: "bg-canvas text-muted",
    brand: "bg-brand-soft text-brand-hover",
  }[tone];
  return (
    <span className={cx("inline-block rounded-full px-2.5 py-0.5 text-[12.5px] font-medium whitespace-nowrap", c)} title={title}>
      {children}
    </span>
  );
}

function Standing({ r, readAt, within }: { r: BilledToday; readAt: string | null; within: number }) {
  const s = r.standing;
  if (s.state === "seen")
    return (
      <>
        <Pill tone="success">✓ In Tally</Pill>
        <div className="mt-1 text-muted">same total</div>
      </>
    );
  if (s.state === "differs")
    return (
      <>
        <Pill tone="danger">Total differs</Pill>
        <div className="mt-1 text-danger">
          {money(s.tallyPaise)} in Tally · {s.diffPaise > 0 ? `${money(s.diffPaise)} more` : `${money(-s.diffPaise)} less`}
        </div>
      </>
    );
  if (s.state === "missing")
    return (
      <>
        <Pill tone="danger" title={`No read of Tally has found ${r.invoiceNo} in the ${within} minutes since it was confirmed`}>
          Not in Tally
        </Pill>
        <div className="mt-1 text-danger">no read has found {r.invoiceNo} — check the number in Tally</div>
      </>
    );
  return (
    <>
      <Pill tone="muted">Not seen yet</Pill>
      <div className="mt-1 text-muted">{s.readSince ? `not found at the read of ${readAt ? stamp(readAt) : "—"}; the next read looks again` : readAt ? `confirmed after the last read (${stamp(readAt)}); the next read looks for it` : "Tally not read yet"}</div>
    </>
  );
}

function Einvoice({ r, off }: { r: BilledToday; off: boolean }) {
  const e = r.einvoice;
  if (!e) return <span className="text-muted">{off ? "not read (Settings)" : "not made yet"}</span>;
  return (
    <div className="space-y-1">
      {e.ackNo || e.irn ? (
        <div>
          <span className={cx("font-medium", e.irnCancelled ? "text-danger line-through" : "text-ink")}>Ack {e.ackNo ?? "—"}</span>
          {e.ackDate ? <span className="text-muted"> · {e.ackDate.slice(8, 10)}/{e.ackDate.slice(5, 7)}</span> : null}
          {e.irnCancelled ? <span className="text-danger"> · IRN cancelled</span> : null}
          {e.irn ? (
            <div className="font-mono text-[11.5px] text-muted" title={e.irn}>
              IRN {e.irn.slice(0, 10)}…{e.irn.slice(-6)}
            </div>
          ) : null}
        </div>
      ) : (
        <div className="text-muted">no e-invoice yet</div>
      )}
      {e.ewayBillNo ? (
        <div>
          <span className="text-ink">E-way {e.ewayBillNo.replace(/(\d{4})(?=\d)/g, "$1 ")}</span>
        </div>
      ) : (
        <div className="text-muted">no e-way bill yet</div>
      )}
    </div>
  );
}

export function BilledTodayScreen({ data, reach, toMake, erp }: { data: BilledTodayList; reach: TallyReach; toMake: number; erp: boolean }) {
  const rows = data.rows;
  const byHand = rows.filter((r) => r.madeIn === "hand").length;
  const seen = rows.filter((r) => r.standing.state === "seen").length;
  const trouble = rows.filter((r) => r.standing.state === "missing" || r.standing.state === "differs").length;
  const einv = rows.filter((r) => r.einvoice?.ackNo || r.einvoice?.irn).length;
  const figure = (label: string, value: string, sub: string, red = false) => (
    <div className="border-r border-b border-line px-4 py-3 last:border-r-0 sm:border-b-0">
      <div className="text-[12px] text-muted">{label}</div>
      <div className={cx("mt-0.5 text-2xl font-semibold tabular-nums", red ? "text-danger" : "text-ink")}>{value}</div>
      <div className="truncate text-[12px] text-muted">{sub}</div>
    </div>
  );
  return (
    <section className="mx-auto w-full max-w-(--container-measure) px-6 pt-6 pb-10" aria-labelledby="billed-today">
      <div className="mb-1 flex flex-wrap items-center justify-between gap-3">
        <h1 id="billed-today" className="text-2xl font-semibold text-ink">
          Bills to make in Tally
        </h1>
        <ReachChip reach={reach} />
      </div>
      <p className="mb-4 text-[13px] text-muted">
        Every bill confirmed today, either way, and whether Tally has it: each read of Tally (every half hour in office hours) looks for its number and total, and brings back the e-invoice and e-way bill once they are made in Tally.
      </p>
      <ViewTabs view="billed" toMake={toMake} billed={rows.length} />

      <div className="mb-4 grid grid-cols-2 overflow-hidden rounded-card border border-line bg-surface sm:grid-cols-4">
        {figure("Billed today", String(rows.length), rows.length ? `${rows.length - byHand} created in Tally · ${byHand} by hand` : "none yet")}
        {figure("In Tally", String(seen), data.tallyReadAt ? `Tally read ${stamp(data.tallyReadAt)}` : "Tally not read yet")}
        {figure("Needs a look", String(trouble), trouble ? "total differs, or not in Tally" : "nothing", trouble > 0)}
        {figure("E-invoice made", String(einv), data.einvoiceOff ? "not read — Settings" : `of ${rows.length}`)}
      </div>

      <div className="overflow-x-auto rounded-card border border-line bg-surface">
        <table className="w-full min-w-[980px] border-collapse">
          <thead>
            <tr>
              <th className={th}>Invoice</th>
              <th className={th}>Customer</th>
              <th className={cx(th, "text-right")}>Bill total</th>
              <th className={th}>Made</th>
              <th className={th}>Confirmed</th>
              <th className={th}>In Tally</th>
              <th className={th}>E-invoice · e-way bill</th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 ? (
              <tr>
                <td colSpan={7} className="px-4 py-10 text-center text-[13px] text-muted">
                  No bill has been confirmed today.
                </td>
              </tr>
            ) : (
              rows.map((r) => (
                <tr key={r.requestIds.join(",")} className={cx((r.standing.state === "missing" || r.standing.state === "differs") && "bg-danger-soft/40")}>
                  <td className={cx(td, "font-semibold whitespace-nowrap")}>
                    {r.invoiceNo}
                    <div className="font-normal text-muted">
                      order{r.orderNos.length === 1 ? "" : "s"}{" "}
                      {r.orderNos.map((no, i) => (
                        <span key={no}>
                          {i ? ", " : ""}
                          {erp ? (
                            <Link href={`/erp/orders?q=${no}`} className="hover:text-brand" title="Open the order in the ERP">
                              {no}
                            </Link>
                          ) : (
                            no
                          )}
                        </span>
                      ))}
                    </div>
                  </td>
                  <td className={td}>
                    {r.billingId ? (
                      <Link href={`/accounts/ledger?customer=${r.billingId}`} className="font-medium text-ink hover:text-brand" title="The customer's account">
                        {r.billingName}
                      </Link>
                    ) : (
                      r.billingName
                    )}
                  </td>
                  <td className={cx(td, "text-right font-medium tabular-nums")}>{money(r.totalPaise)}</td>
                  <td className={td}>
                    {r.madeIn === "tally" ? <Pill tone="brand">Created in Tally</Pill> : r.madeIn === "hand" ? <Pill tone="muted">By hand</Pill> : <span className="text-muted">—</span>}
                    {r.madeIn === "hand" && r.handReason ? <div className="mt-1 text-muted">{r.handReason}</div> : null}
                  </td>
                  <td className={cx(td, "whitespace-nowrap")}>
                    {stamp(r.confirmedAt)}
                    <div className="text-muted">{r.confirmedBy ?? "—"}</div>
                  </td>
                  <td className={td}>
                    <Standing r={r} readAt={data.tallyReadAt} within={data.seenWithinMinutes} />
                  </td>
                  <td className={td}>
                    <Einvoice r={r} off={data.einvoiceOff} />
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
      <p className="mt-3 text-[12.5px] text-muted">
        Red: a read of Tally since has not found the number for {data.seenWithinMinutes} minutes, or found it for another total. Fix it in Tally, or undo the billing from the order if the number was typed wrong.
      </p>
    </section>
  );
}
