"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { Button, Callout, controlClass, cx, DecimalInput, Field, Input, PaiseInput, Radio, Select, Textarea } from "@/components/ui/primitives";
import { ImpactDialog } from "@/components/ui/impact-dialog";
import { useToast } from "@/components/ui/toast";
import { applyInvoiceCorrectionAction, findInvoicePartiesAction } from "@/lib/actions/invoice-corrections";
import { roundedTotal } from "@/lib/bill-round";
import { readDraft, type DraftLine, type GstSaid } from "@/lib/engines/invoice-correction";
import { billFigures, orderType } from "@/lib/erp/engines/sales";
import { cleanWhole, money, shortDate } from "@/lib/format";
import type { InvoiceState } from "@/lib/services/invoice-correction-service";
import type { PartyHit } from "@/lib/services/invoice-corrections-read";
import { Card, DataTable, TD, TH } from "../../_shell/kit";

/* ---------------------------------------------------------------------------
 * CORRECT OR CANCEL ONE INVOICE. The form writes nothing: it builds the
 * correction, and the impact dialog says everything it reaches before the
 * invoice's own number is typed to save it.
 * ------------------------------------------------------------------------- */

type Product = { id: string; name: string; litresPerCan: number; boxType: string | null };
type Line = Omit<DraftLine, "qtyCans"> & { key: string; qty: string };
type Party = { id: string; name: string };

const DISPATCH = { none: "Not dispatched yet", some: "Partly dispatched", all: "Dispatched" } as const;

export function CorrectionForm({ state, products, today }: { state: InvoiceState; products: Product[]; today: string }) {
  const [act, setAct] = React.useState<"edit" | "cancel">("edit");
  const [reason, setReason] = React.useState("");
  const [gstKind, setGstKind] = React.useState<"" | NonNullable<GstSaid>["kind"]>("");
  const [gstRef, setGstRef] = React.useState("");
  const [customer, setCustomer] = React.useState<Party>(state.customer);
  /* Where the goods went follows the billed party while the two were one, until somebody picks. */
  const together = state.delivery?.id === state.customer.id;
  const [picked, setPicked] = React.useState<Party | null>(null);
  const delivery = picked ?? (together ? customer : state.delivery);
  const [invoiceNo, setInvoiceNo] = React.useState(state.invoiceNo);
  const [invoiceDate, setInvoiceDate] = React.useState(state.invoiceDate);
  const [amount, setAmount] = React.useState<number | null>(state.amountPaise);
  const [lines, setLines] = React.useState<Line[]>(() => state.lines.map((l) => ({ ...l, key: l.id, qty: String(l.qtyCans) })));
  const added = React.useRef(0);
  const [file, setFile] = React.useState<{ id: string; name: string } | null>(null);
  const [undispatched, setUndispatched] = React.useState<"bill_again" | "order_too">("bill_again");
  const [error, setError] = React.useState<{ error: string; field?: string } | null>(null);
  const [asking, setAsking] = React.useState<string | null>(null);
  const router = useRouter();
  const toast = useToast();
  const byId = React.useMemo(() => new Map(products.map((p) => [p.id, p])), [products]);

  const figure = (l: Line) => {
    const p = byId.get(l.skuId);
    if (!p) return null;
    return billFigures({ type: orderType(p.boxType), qtyCans: Number(l.qty) || 0, litresPerCan: p.litresPerCan, ratePaise: l.ratePaise, discountBp: l.discountBp, transportCostPaise: l.transportCostPaise, gstBp: l.gstBp }).finalPaise;
  };
  /* Each order is its own bill in Accounts, rounded on its own. */
  const total = state.orderNos.reduce((n, no) => n + roundedTotal(lines.filter((l) => l.orderNo === no).reduce((s, l) => s + (figure(l) ?? 0), 0)), 0);
  const newAmount = state.kind === "erp" ? total : (amount ?? 0);
  const set = (key: string, patch: Partial<Line>) => setLines((ls) => ls.map((l) => (l.key === key ? { ...l, ...patch } : l)));
  const fieldError = (k: string) => (error?.field === k ? error.error : null);

  function review() {
    const gst: GstSaid = gstKind ? { kind: gstKind, reference: gstRef } : null;
    const base = { ref: state.ref, stamp: state.stamp, reason, gst };
    const draft =
      act === "cancel"
        ? { ...base, act, undispatched }
        : {
            ...base,
            act,
            customerId: customer.id,
            deliveryCustomerId: state.kind === "erp" ? (delivery?.id ?? null) : null,
            invoiceNo,
            invoiceDate,
            lines: state.kind === "erp" ? lines.map((l) => ({ id: l.id, orderNo: l.orderNo, skuId: l.skuId, qtyCans: Number(l.qty) || 0, ratePaise: l.ratePaise, discountBp: l.discountBp, gstBp: l.gstBp, transportCostPaise: l.transportCostPaise })) : null,
            amountPaise: state.kind === "bill" ? amount : null,
            fileId: file?.id ?? null,
          };
    const raw = JSON.stringify(draft);
    const read = readDraft(raw);
    if ("error" in read) return setError(read);
    setError(null);
    setAsking(raw);
  }

  return (
    <>
      <Card>
        <div className="flex flex-wrap items-center gap-x-6 gap-y-2 px-4 py-3 text-[13px] text-body">
          <span>
            <b className="font-semibold text-ink">{state.customer.name}</b> · {shortDate(state.invoiceDate)}
          </span>
          <span>{money(state.amountPaise)}</span>
          <span>{money(state.paidPaise)} received</span>
          {state.orderNos.length ? <span>Order{state.orderNos.length === 1 ? "" : "s"} {state.orderNos.join(", ")}</span> : null}
          {state.kind === "erp" ? <span>{DISPATCH[state.dispatched]}</span> : null}
          <span className="ml-auto flex gap-4">
            <Radio name="act" label="Correct it" checked={act === "edit"} onChange={() => setAct("edit")} />
            <Radio name="act" label="Cancel it" checked={act === "cancel"} onChange={() => setAct("cancel")} />
          </span>
        </div>
      </Card>

      {act === "edit" ? (
        <Card flush>
          <div className="grid gap-4 p-4 sm:grid-cols-2 xl:grid-cols-4">
            <Field label="Billed to" required error={fieldError("customer")}>
              <PartyPicker label="Billed to" value={customer} onPick={setCustomer} />
            </Field>
            {state.kind === "erp" ? (
              <Field label="Goods went to" error={fieldError("delivery")}>
                <PartyPicker label="Goods went to" value={delivery} onPick={setPicked} />
              </Field>
            ) : null}
            <Field label="Invoice number" required error={fieldError("invoiceNo")}>
              <Input value={invoiceNo} onChange={(e) => setInvoiceNo(e.target.value)} invalid={!!fieldError("invoiceNo")} />
            </Field>
            <Field label="Invoice date" required error={fieldError("invoiceDate")}>
              <Input type="date" max={today} value={invoiceDate} onChange={(e) => setInvoiceDate(e.target.value)} invalid={!!fieldError("invoiceDate")} />
            </Field>
            {state.kind === "bill" ? (
              <Field label="Amount, GST included" required error={fieldError("amount")}>
                <PaiseInput paise={amount} onPaise={setAmount} className={cx(controlClass({ invalid: !!fieldError("amount") }), "h-8.5")} />
              </Field>
            ) : (
              <Field label="Replace the invoice PDF" optional group error={fieldError("file")}>
                <FilePick file={file} onFile={setFile} had={state.file?.filename ?? null} />
              </Field>
            )}
          </div>
          {state.kind === "erp" ? (
            <>
              <DataTable>
                <thead>
                  <tr>
                    {state.orderNos.length > 1 ? <TH>Order</TH> : null}
                    <TH>Product</TH>
                    <TH>Cans</TH>
                    <TH>Rate</TH>
                    <TH>Discount %</TH>
                    <TH>GST</TH>
                    <TH>Freight billed</TH>
                    <TH align="right">Amount</TH>
                    <TH />
                  </tr>
                </thead>
                <tbody>
                  {lines.map((l, i) => {
                    const bad = fieldError(`l${i}`);
                    return (
                      <tr key={l.key}>
                        {state.orderNos.length > 1 ? (
                          <TD>
                            {l.id ? (
                              l.orderNo
                            ) : (
                              <Select aria-label="Order" value={String(l.orderNo)} onChange={(e) => set(l.key, { orderNo: Number(e.target.value) })}>
                                {state.orderNos.map((n) => (
                                  <option key={n}>{n}</option>
                                ))}
                              </Select>
                            )}
                          </TD>
                        ) : null}
                        <TD>
                          <Select aria-label={`Product, line ${i + 1}`} className="w-[280px]" value={l.skuId} onChange={(e) => set(l.key, { skuId: e.target.value })}>
                            {l.skuId ? null : <option value="">Pick the product</option>}
                            {l.skuId && !byId.has(l.skuId) ? <option value={l.skuId}>{state.lines.find((x) => x.skuId === l.skuId)?.name}</option> : null}
                            {products.map((p) => (
                              <option key={p.id} value={p.id}>
                                {p.name}
                              </option>
                            ))}
                          </Select>
                          {bad ? <span className="mt-1 block text-danger">{bad}</span> : null}
                        </TD>
                        <TD>
                          <Input aria-label={`Cans, line ${i + 1}`} inputMode="decimal" className="w-[84px]" value={l.qty} onChange={(e) => set(l.key, { qty: cleanWhole(e.target.value) })} />
                        </TD>
                        <TD>
                          <PaiseInput aria-label={`Rate, line ${i + 1}`} paise={l.ratePaise} onPaise={(v) => set(l.key, { ratePaise: v ?? 0 })} className={cx(controlClass({ className: "w-[110px]" }), "h-8.5")} />
                        </TD>
                        <TD>
                          <DecimalInput aria-label={`Discount, line ${i + 1}`} className="w-[80px]" value={l.discountBp / 100 || null} onValue={(v) => set(l.key, { discountBp: Math.round((v ?? 0) * 100) })} />
                        </TD>
                        <TD>
                          <Select aria-label={`GST, line ${i + 1}`} value={String(l.gstBp)} onChange={(e) => set(l.key, { gstBp: Number(e.target.value) })}>
                            <option value="1800">18%</option>
                            <option value="0">No GST</option>
                          </Select>
                        </TD>
                        <TD>
                          <PaiseInput aria-label={`Freight, line ${i + 1}`} paise={l.transportCostPaise} onPaise={(v) => set(l.key, { transportCostPaise: v ?? 0 })} className={cx(controlClass({ className: "w-[110px]" }), "h-8.5")} />
                        </TD>
                        <TD align="right" className="tabular-nums">
                          {figure(l) == null ? "—" : money(figure(l)!)}
                        </TD>
                        <TD align="right">
                          <Button type="button" size="sm" variant="secondary" disabled={lines.length === 1} title={lines.length === 1 ? "An invoice needs a product. Cancel it instead." : undefined} onClick={() => setLines((ls) => ls.filter((x) => x.key !== l.key))}>
                            Take off
                          </Button>
                        </TD>
                      </tr>
                    );
                  })}
                </tbody>
              </DataTable>
              <div className="flex flex-wrap items-center gap-3 px-4 py-3">
                <Button
                  type="button"
                  size="sm"
                  onClick={() => {
                    added.current += 1;
                    const key = `new-${added.current}`;
                    setLines((ls) => [...ls, { key, id: null, orderNo: state.orderNos[0], skuId: "", qty: "", ratePaise: 0, discountBp: 0, gstBp: state.lines[0]?.gstBp ?? 1800, transportCostPaise: 0 }]);
                  }}
                >
                  Add a product
                </Button>
                {fieldError("lines") ? <span className="text-danger">{fieldError("lines")}</span> : null}
                <span className="ml-auto text-[13px] text-body">
                  New total <b className="text-[15px] font-bold text-ink tabular-nums">{money(newAmount)}</b>
                  {newAmount !== state.amountPaise ? <span className="text-muted"> · was {money(state.amountPaise)}</span> : null}
                </span>
              </div>
            </>
          ) : null}
        </Card>
      ) : (
        <Card>
          <div className="grid gap-3 p-4 text-[13px] text-body">
            {state.dispatched !== "none" ? (
              <p className="m-0">The goods have left. They stay out of stock and come back only through a customer return. To bill them under another number, correct the invoice number instead of cancelling.</p>
            ) : null}
            {state.kind === "erp" && state.dispatched !== "all" ? (
              <div className="grid gap-2">
                <span className="font-semibold text-ink">{state.dispatched === "some" ? "The orders not dispatched yet" : "The order"}</span>
                <Radio name="undispatched" label="Keep the order, to be billed again under a new number" checked={undispatched === "bill_again"} onChange={() => setUndispatched("bill_again")} />
                <Radio name="undispatched" label="Cancel the order too" checked={undispatched === "order_too"} onChange={() => setUndispatched("order_too")} />
              </div>
            ) : null}
            <p className="m-0">{`${state.invoiceNo} cannot be used on another invoice afterwards.`}</p>
          </div>
        </Card>
      )}

      <Card>
        <div className="grid gap-4 p-4">
          <Field label="Reason" required error={fieldError("reason")}>
            <Textarea rows={2} value={reason} onChange={(e) => setReason(e.target.value)} invalid={!!fieldError("reason")} />
          </Field>
          {state.gstPapers ? (
            <Callout tone="warn" className="mb-0">
              <span className="text-[13px] text-body">
                Tally shows {state.gstPapers} live on this invoice. An e-invoice can be cancelled on the GST portal within 24 hours of making it; after that GST needs a credit note. Do that first, then record it here.
              </span>
            </Callout>
          ) : null}
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Done under GST" required={!!state.gstPapers} optional={!state.gstPapers} error={gstKind ? null : fieldError("gst")}>
              <Select value={gstKind} onChange={(e) => setGstKind(e.target.value as typeof gstKind)}>
                <option value="">{state.gstPapers ? "Choose what was done" : "Nothing needed"}</option>
                <option value="einvoice_cancelled">E-invoice cancelled on the portal</option>
                <option value="credit_note">GST credit note issued</option>
              </Select>
            </Field>
            {gstKind ? (
              <Field label={gstKind === "credit_note" ? "Credit note number" : "IRN or acknowledgement number"} required error={fieldError("gst")}>
                <Input value={gstRef} onChange={(e) => setGstRef(e.target.value)} />
              </Field>
            ) : null}
          </div>
          {error && !["reason", "gst", "customer", "delivery", "invoiceNo", "invoiceDate", "amount", "file", "lines"].includes(error.field ?? "") && !/^l\d+$/.test(error.field ?? "") ? <p className="m-0 text-danger">{error.error}</p> : null}
          <div>
            <Button type="button" variant={act === "cancel" ? "danger" : "primary"} onClick={review}>
              {act === "cancel" ? "Review and cancel" : "Review the changes"}
            </Button>
          </div>
        </div>
      </Card>

      {asking ? (
        <ImpactDialog
          key={asking}
          kind="invoice-correction"
          id={asking}
          confirmLabel={act === "cancel" ? "Cancel the invoice" : "Save the correction"}
          onClose={() => setAsking(null)}
          onConfirm={async (confirmation) => {
            const res = await applyInvoiceCorrectionAction(asking, confirmation);
            if (res.ok) {
              toast.push(res.message ?? "Saved");
              router.refresh();
            }
            return res;
          }}
        />
      ) : null}
    </>
  );
}

/** A customer, by typing part of the name. */
function PartyPicker({ label, value, onPick }: { label: string; value: Party | null; onPick: (p: Party) => void }) {
  const [q, setQ] = React.useState<string | null>(null);
  const [found, setFound] = React.useState<{ q: string; hits: PartyHit[]; error?: string } | null>(null);
  const term = (q ?? "").trim();
  React.useEffect(() => {
    if (term.length < 2) return;
    let live = true;
    const t = setTimeout(() => {
      findInvoicePartiesAction(term).then(
        (r) => live && setFound({ q: term, hits: r.ok ? r.data : [], error: r.ok ? undefined : r.error }),
        () => live && setFound({ q: term, hits: [], error: "The search did not answer. Try again." }),
      );
    }, 200);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [term]);
  const answer = found && found.q === term ? found : null;
  return (
    <span className="relative block">
      <Input
        aria-label={label}
        value={q ?? value?.name ?? ""}
        placeholder={value ? undefined : "Different on each order. Search to set one"}
        onFocus={(e) => e.target.select()}
        onChange={(e) => setQ(e.target.value)}
        onBlur={() => setTimeout(() => setQ(null), 150)}
        onKeyDown={(e) => {
          if (e.key === "Escape") setQ(null);
          if (e.key === "Enter" && answer?.hits[0]) {
            e.preventDefault();
            onPick(answer.hits[0]);
            setQ(null);
          }
        }}
      />
      {q !== null && term.length >= 2 ? (
        <span className="absolute top-full left-0 z-20 mt-1 grid max-h-64 w-full min-w-[240px] overflow-y-auto rounded-control border border-line bg-surface py-1 shadow-lg">
          {!answer ? (
            <span className="px-3 py-2 text-[13px] text-muted">Searching…</span>
          ) : answer.hits.length ? (
            answer.hits.map((h) => (
              <button
                key={h.id}
                type="button"
                className="cursor-pointer px-3 py-1.5 text-left text-[13px] text-ink hover:bg-canvas"
                onMouseDown={(e) => {
                  e.preventDefault();
                  onPick(h);
                  setQ(null);
                }}
              >
                {h.name}
                {h.city ? <span className="text-muted"> · {h.city}</span> : null}
              </button>
            ))
          ) : (
            <span className="px-3 py-2 text-[13px] text-muted">{answer.error ?? "No customer matches."}</span>
          )}
        </span>
      ) : null}
    </span>
  );
}

function FilePick({ file, had, onFile }: { file: { id: string; name: string } | null; had: string | null; onFile: (f: { id: string; name: string } | null) => void }) {
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  async function pick(f: File | undefined) {
    if (!f) return;
    setBusy(true);
    setError(null);
    try {
      const body = new FormData();
      body.set("file", f);
      const res = await fetch("/api/admin/invoice-file", { method: "POST", body });
      const j = (await res.json()) as { id?: string; error?: string };
      if (!res.ok || !j.id) throw new Error(j.error ?? "Upload failed");
      onFile({ id: j.id, name: f.name });
    } catch (e) {
      setError(e instanceof Error ? e.message : "Upload failed");
    } finally {
      setBusy(false);
    }
  }
  return (
    <span className="block">
      <span className={cx("relative flex h-8.5 items-center truncate rounded-control border px-2.5 text-sm", file ? "border-success bg-success-soft text-success" : "border-dashed border-line-strong bg-surface text-body")}>
        {busy ? "Uploading…" : (file?.name ?? had ?? "Choose a PDF or photo")}
        <input type="file" aria-label="Invoice PDF" accept="application/pdf,image/jpeg,image/png" className="absolute inset-0 cursor-pointer opacity-0" onChange={(e) => pick(e.target.files?.[0])} />
      </span>
      {error ? <span className="mt-1 block text-[13px] text-danger">{error}</span> : null}
    </span>
  );
}

