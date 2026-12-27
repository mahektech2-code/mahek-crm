import { syncPurchasePayouts } from "@/lib/services/vendor-payout-service";
import { supplierPayments } from "@/lib/services/tally-suppliers-service";
import { money } from "@/lib/format";
import { SuppliersTable } from "./suppliers-table";
import { input, type Params } from "./ui";

/** SUPPLIER PAYMENTS — bills still to pay here beside what Tally says we owe. See "Supplier payments" in docs/agents/tally.md. */
export async function Suppliers({ company, main, p, may }: { company: string; main: string; p: Params; may: { link: boolean; settle: boolean } }) {
  if (company !== main)
    return (
      <div className="rounded-[12px] border border-line bg-surface px-5 py-6 text-[13px] text-body">
        <b className="text-ink">Purchases in MahekOne are compared with {main}.</b> Choose it above to see them.
      </div>
    );
  /* The purchase register makes the payouts; one saved a minute ago belongs here now. */
  await syncPurchasePayouts();
  const { rows, ledgers, totals } = await supplierPayments(company);
  const q = (p.q ?? "").trim().toUpperCase();
  const shown = rows.filter((r) => !q || r.name.toUpperCase().includes(q) || r.party?.toUpperCase().includes(q));
  const SHOW = 300;
  return (
    <div className="overflow-x-auto rounded-[12px] border border-line bg-surface">
      <form key={p.q ?? ""} className="flex items-center gap-2 border-b border-divider px-3 py-2.5" action="/accounts/tally">
        <input type="hidden" name="view" value="suppliers" />
        <input type="hidden" name="company" value={company} />
        <input name="q" defaultValue={p.q ?? ""} placeholder="Supplier…" className={`${input} w-[280px]`} />
        <span className="ml-auto text-[12px] text-muted">{money(totals.unpaidPaise)} still to pay here, {money(totals.owedPaise)} owed in Tally.</span>
      </form>
      <SuppliersTable rows={shown.slice(0, SHOW)} ledgers={ledgers} may={may} />
      <div className="px-3 py-2.5 text-[12px] text-muted">
        Showing {Math.min(SHOW, shown.length).toLocaleString("en-IN")} of {rows.length.toLocaleString("en-IN")}, the biggest difference first. A supplier Tally knows by another name is linked once, and stays linked.
      </div>
    </div>
  );
}
