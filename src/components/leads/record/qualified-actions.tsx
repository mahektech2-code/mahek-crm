"use client";

import * as React from "react";
import Link from "next/link";
import { Modal } from "@/components/ui/overlays";
import { useToast } from "@/components/ui/toast";
import { cx } from "@/components/ui/primitives";
import { Button } from "@/components/console/parts";
import { money, parseRupees, shortDate } from "@/lib/format";
import { listLeadNegotiations, recordLeadNegotiation, requestFastOrder, type NegotiationRow } from "@/lib/actions/lead-negotiations";

/**
 * What a Qualified lead can do next, all three together: a sample, a
 * negotiation or the first order. None of them waits for another.
 */

const OUTCOMES = ["In discussion", "Agreed", "Needs better price", "Wants a sample first"];
const input =
  "w-full rounded-[4px] border border-line bg-surface px-2.5 py-2 text-sm text-ink outline-none focus:border-brand";
const tile =
  "rounded-[6px] border border-line bg-surface px-4 py-3 text-left no-underline hover:bg-canvas hover:no-underline disabled:opacity-50";

const off = "pointer-events-none opacity-50";

/** On a Prospect: the customer wants to order now. Verification still comes first. */
export function FastOrderCard({ customerId, canWork }: { customerId: string; canWork: boolean }) {
  const toast = useToast();
  const [busy, setBusy] = React.useState(false);
  const [done, setDone] = React.useState(false);
  return (
    <section className="flex flex-wrap items-center justify-between gap-3 rounded-[6px] border border-line bg-surface px-5 py-4" data-testid="fast-order">
      <div>
        <div className="text-sm font-semibold text-ink">Customer wants to order now?</div>
        <p className="mt-0.5 text-[12px] text-muted">
          Send a Direct Order Request. The Sales Manager&rsquo;s verification and Accounts&rsquo; approval are still required.
        </p>
      </div>
      <Button
        size="sm"
        tone="default"
        disabled={!canWork || busy || done}
        onClick={async () => {
          setBusy(true);
          try {
            const r = await requestFastOrder(customerId);
            if (!r.ok) return toast.push(r.error);
            setDone(true);
            toast.push(r.message ?? "Saved.");
          } finally {
            setBusy(false);
          }
        }}
      >
        {done ? "Requested" : "Direct Order Request (fast track)"}
      </Button>
    </section>
  );
}

export function QualifiedActions({
  customerId,
  base,
  productName,
  creditDays,
  canWork,
  verifyHref,
}: {
  customerId: string;
  base: string;
  /** Set while the manager's verification is still owed: everything here waits for it. */
  verifyHref: string | null;
  productName: string | null;
  /** Already asked at Prospect or Qualification, so it is not typed again. */
  creditDays: number | null;
  canWork: boolean;
}) {
  const toast = useToast();
  const [rows, setRows] = React.useState<NegotiationRow[]>([]);
  const [open, setOpen] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [f, setF] = React.useState({
    product: productName ?? "",
    price: "",
    credit: creditDays == null ? "" : `${creditDays} days`,
    delivery: "",
    objections: "",
    outcome: OUTCOMES[0],
    followUp: "",
  });
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });

  React.useEffect(() => {
    let live = true;
    void listLeadNegotiations(customerId).then((r) => {
      if (live && r.ok) setRows(r.data);
    });
    return () => {
      live = false;
    };
  }, [customerId]);

  async function save() {
    const paise = parseRupees(f.price);
    if (!f.product.trim()) return setError("Say which product.");
    if (!paise) return setError("Enter the price you offered.");
    setBusy(true);
    setError(null);
    try {
      const r = await recordLeadNegotiation({
        customerId,
        product: f.product,
        offeredPricePaise: paise,
        requestedCredit: f.credit || undefined,
        deliveryDiscussion: f.delivery || undefined,
        objections: f.objections || undefined,
        outcome: f.outcome,
        nextFollowUp: f.followUp || undefined,
      });
      if (!r.ok) return setError(r.error);
      toast.push("Negotiation recorded.");
      setOpen(false);
      setF({ ...f, price: "", objections: "", followUp: "" });
      const list = await listLeadNegotiations(customerId);
      if (list.ok) setRows(list.data);
    } finally {
      setBusy(false);
    }
  }

  const field = (label: string, node: React.ReactNode) => (
    <label className="block">
      <span className="mb-1 block text-[13px] font-medium text-ink">{label}</span>
      {node}
    </label>
  );

  return (
    <section className="rounded-[6px] border border-line bg-surface px-5 py-4" data-testid="qualified-actions">
      <div className="text-[11px] font-medium tracking-[0.04em] text-muted uppercase">Qualified opportunity</div>
      <p className="mt-1 mb-3 text-[12px] text-muted">
        Sample and Negotiation are optional, in any order, as many times as needed. The first order can be taken directly.
      </p>
      {verifyHref ? (
        <p className="mt-0 mb-3 text-[13px] text-warn-ink">
          Your sales manager must check this customer first. <Link href={verifyHref}>Verification call</Link>
        </p>
      ) : null}
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
        <Link href={`${base}?tab=samples`} className={cx(tile, verifyHref && off)} aria-disabled={verifyHref ? true : undefined}>
          <span className="block text-sm font-semibold text-ink">Record Sample</span>
          <span className="block text-[12px] text-muted">Request a sample and follow its trial</span>
        </Link>
        <button type="button" className={tile} disabled={!canWork || Boolean(verifyHref)} onClick={() => { setError(null); setOpen(true); }}>
          <span className="block text-sm font-semibold text-ink">Record Negotiation</span>
          <span className="block text-[12px] text-muted">{rows.length ? `${rows.length} recorded` : "Price, credit and terms"}</span>
        </button>
        <Link href={`${base}?tab=commercial`} className={cx(tile, verifyHref && off)} aria-disabled={verifyHref ? true : undefined}>
          <span className="block text-sm font-semibold text-ink">Create Order</span>
          <span className="block text-[12px] text-muted">Customer once Accounts approve it</span>
        </Link>
      </div>

      {rows.length ? (
        <ul className="m-0 mt-3 list-none p-0">
          {rows.map((r) => (
            <li key={r.id} className="border-t border-divider py-2 text-[13px]">
              <span className="font-medium text-ink">
                {r.product} at {money(r.offeredPricePaise)}
              </span>
              <span className="text-body"> · {r.outcome}</span>
              <span className="block text-[12px] text-muted">
                {[
                  shortDate(r.at),
                  r.by,
                  r.requestedCredit && `Credit: ${r.requestedCredit}`,
                  r.deliveryDiscussion && `Delivery: ${r.deliveryDiscussion}`,
                  r.objections && `Objections: ${r.objections}`,
                  r.nextFollowUp && `Follow up ${shortDate(r.nextFollowUp)}`,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </span>
            </li>
          ))}
        </ul>
      ) : null}

      <Modal open={open} onClose={() => setOpen(false)} title="Record negotiation" width={620}>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          {field("Product", <input className={input} value={f.product} onChange={set("product")} />)}
          {field("Offered price (₹)", <input className={input} value={f.price} inputMode="decimal" onChange={set("price")} />)}
          {field("Requested credit", <input className={input} value={f.credit} placeholder="30 days" onChange={set("credit")} />)}
          {field("Delivery discussion", <input className={input} value={f.delivery} placeholder="Within 3 days" onChange={set("delivery")} />)}
          {field("Customer objections", <input className={input} value={f.objections} placeholder="Optional" onChange={set("objections")} />)}
          {field(
            "Negotiation outcome",
            <select className={input} value={f.outcome} onChange={set("outcome")}>
              {OUTCOMES.map((o) => (
                <option key={o}>{o}</option>
              ))}
            </select>,
          )}
          {field("Next follow-up", <input type="date" className={input} value={f.followUp} onChange={set("followUp")} />)}
        </div>
        {error ? <p className="mt-3 text-[13px] text-danger" role="alert">{error}</p> : null}
        <div className="mt-4 flex justify-end gap-2">
          <Button tone="quiet" onClick={() => setOpen(false)}>Cancel</Button>
          <Button tone="primary" disabled={busy} onClick={() => void save()}>
            {busy ? "Saving…" : "Save negotiation"}
          </Button>
        </div>
      </Modal>
    </section>
  );
}
