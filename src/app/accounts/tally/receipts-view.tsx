import { today } from "@/lib/recompute";
import { money, shortDate } from "@/lib/format";
import { NEEDS_LOOK, type ReceiptStatus } from "@/lib/engines/tally-receipts";
import { RECEIPT_ORDER, receiptRules, receiptsFor } from "@/lib/services/tally-receipts-service";
import { ReceiptsTable } from "./receipts-table";
import { RECEIPT_STATUS } from "./receipt-status";
import { Cards, href, input, type Params } from "./ui";

/** RECEIPTS — every payment Tally received beside the one entered here. See "Receipts" in docs/agents/tally.md. */
export async function Receipts({ company, p, may }: { company: string; p: Params; may: { enter: boolean; leave: boolean } }) {
  const [{ rows: all, from: earliest }, rules] = await Promise.all([receiptsFor(company), receiptRules()]);
  const day = (s: string | undefined) => (s && /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null);
  const wanted = day(p.from);
  const from = wanted && wanted > earliest ? wanted : earliest;
  const to = day(p.to) ?? (await today());
  const q = (p.q ?? "").trim().toUpperCase();
  const at = (r: (typeof all)[number]) => r.tally?.date ?? r.ours[0].date;
  const rows = all.filter(
    (r) =>
      at(r) >= from &&
      at(r) <= to &&
      (!q || [r.tally?.party, r.tally?.reference, r.customerName, r.oursCustomerName].some((s) => s?.toUpperCase().includes(q))),
  );
  const status = RECEIPT_ORDER.find((s) => s === p.status) ?? null;
  const shown = rows.filter((r) => (status ? r.status === status : p.status === "all" || NEEDS_LOOK.includes(r.status)));
  const counts = Object.fromEntries(
    RECEIPT_ORDER.map((s) => {
      const of = rows.filter((r) => r.status === s);
      const paise = of.reduce((a, r) => a + (s === "differs" ? Math.abs(r.diffPaise) : (r.tally?.amountPaise ?? r.ours[0].amountPaise)), 0);
      return [s, { count: of.length, sub: s === "differs" ? `${money(paise)} apart` : money(paise) }];
    }),
  ) as Record<ReceiptStatus, { count: number; sub: string }>;
  const keep = { view: "receipts", company, from: p.from, to: p.to, q: p.q };
  const SHOW = 300;

  return (
    <>
      <Cards order={RECEIPT_ORDER} meta={RECEIPT_STATUS} counts={counts} active={status} link={(s) => href({ ...keep, status: s ?? undefined })} />
      <div className="overflow-x-auto rounded-[12px] border border-line bg-surface">
        <form key={JSON.stringify(p)} className="flex flex-wrap items-center gap-2 border-b border-divider px-3 py-2.5" action="/accounts/tally">
          <input type="hidden" name="view" value="receipts" />
          <input type="hidden" name="company" value={company} />
          {p.status ? <input type="hidden" name="status" value={p.status} /> : null}
          <input name="q" defaultValue={p.q ?? ""} placeholder="Party, customer or reference…" className={`${input} w-[280px]`} />
          <input type="date" name="from" aria-label="From" min={earliest} defaultValue={from} className={input} />
          <input type="date" name="to" aria-label="To" defaultValue={to} className={input} />
          <button type="submit" className="h-8 cursor-pointer rounded-[8px] border border-line bg-surface px-3 text-[12.5px] font-[650] text-ink">
            Show
          </button>
          <span className="ml-auto text-[12px] text-muted">
            {status ? RECEIPT_STATUS[status].say : "Amounts 100 times too big come first. A receipt entered here in parts counts as one."}
          </span>
        </form>
        <ReceiptsTable rows={shown.slice(0, SHOW)} sameDays={rules.sameDays} may={may} empty={q || status ? "Nothing here." : `Every receipt in Tally since ${shortDate(from)} is entered here.`} />
        {shown.length ? (
          <div className="px-3 py-2.5 text-[12px] text-muted">
            Showing {Math.min(SHOW, shown.length).toLocaleString("en-IN")} of {shown.length.toLocaleString("en-IN")}
            {status || p.status === "all" ? "" : " that need a look"}.
          </div>
        ) : null}
      </div>
    </>
  );
}
