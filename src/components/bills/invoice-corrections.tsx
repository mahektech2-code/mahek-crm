import { Badge, cx } from "@/components/ui/primitives";
import { money, stamp } from "@/lib/format";
import type { CorrectionRow } from "@/lib/services/invoice-corrections-read";

/* ---------------------------------------------------------------------------
 * AN INVOICE'S CORRECTIONS — the old value, the new value, who, when and why —
 * drawn once for every place that shows them: the Admin Console, Accounts'
 * bill record and Tally page, and the ERP order's Invoice tab.
 * ------------------------------------------------------------------------- */

const WAY: Record<string, string> = {
  after_dispatch: "After dispatch. The goods stay out of stock until they are returned.",
  bill_again: "Before dispatch. The order went back to be billed again.",
  order_too: "Before dispatch. The order was cancelled too.",
};

export function CorrectionList({ rows, named = false, className }: { rows: CorrectionRow[]; /** Say which invoice and customer: the list is not one invoice's. */ named?: boolean; className?: string }) {
  return (
    <ul className={cx("divide-y divide-divider", className)}>
      {rows.map((r) => (
        <li key={r.id} className="grid gap-1.5 px-4 py-3 text-[13px]">
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
            <Badge tone={r.kind === "cancel" ? "danger" : "brand"}>{r.kind === "cancel" ? "Cancelled" : "Corrected"}</Badge>
            {named ? (
              <>
                <b className="font-semibold text-ink">{r.invoiceNo}</b>
                <span className="text-body">{r.customer}</span>
                {r.orderNos.length ? <span className="text-muted">Order{r.orderNos.length === 1 ? "" : "s"} {r.orderNos.join(", ")}</span> : null}
              </>
            ) : null}
            <span className="ml-auto text-muted">
              {r.by} · {stamp(r.at)}
            </span>
          </div>
          <div className="grid max-w-[860px] gap-0.5">
            {r.changes.map((c, i) => (
              <div key={i} className="grid gap-x-4 sm:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)_minmax(0,1.2fr)]">
                <span className="text-body">{c.field}</span>
                <span className="text-muted line-through decoration-line-strong">{c.before ?? ""}</span>
                <span className="font-medium text-ink">{c.after ?? "Taken off"}</span>
              </div>
            ))}
          </div>
          <p className="text-body">
            <span className="text-muted">Reason: </span>
            {r.reason}
          </p>
          {r.way && WAY[r.way] ? <p className="text-muted">{WAY[r.way]}</p> : null}
          {r.onAccountPaise > 0 ? (
            <p className="text-body">
              {money(r.onAccountPaise)} already received moved to {r.customer}&rsquo;s account.
            </p>
          ) : null}
          {r.gst ? <p className="text-body">{r.gst}</p> : null}
          {r.tallyState === "pending" ? (
            <p className="font-medium text-warn-ink">Tally: {r.tallyToDo}</p>
          ) : r.tallyState === "done" ? (
            <p className="text-muted">Tally agrees{r.tallyClearedAt ? ` since ${stamp(r.tallyClearedAt)}` : ""}.</p>
          ) : null}
        </li>
      ))}
    </ul>
  );
}
