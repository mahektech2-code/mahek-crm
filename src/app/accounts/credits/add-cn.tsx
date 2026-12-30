"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { CardGrid } from "@/components/ui/card-grid";
import { Drawer, DrawerHeader } from "@/components/ui/overlays";
import { Button, Checkbox, Field, Input, Select, Textarea } from "@/components/ui/primitives";
import { useToast } from "@/components/ui/toast";
import { cnCustomerAction, raiseCreditNoteAction, searchCnCustomersAction } from "@/lib/actions/accounts";
import { CN_REASONS, checkCreditNote, exGst, splitAcross, type CnLineInput } from "@/lib/engines/credit-note";
import { longDate, money } from "@/lib/format";
import type { CnCustomer, CnCustomerHit } from "@/lib/services/credit-note-raise-service";

/* ---------------------------------------------------------------------------
 * ADD CN. Customer, reason, bills, and the SKU-wise breakup, reviewed and sent
 * for approval. Nothing on any bill moves here: that waits for the approver
 * and for Tally, which also gives the number — so there is no number to type.
 * ------------------------------------------------------------------------- */

export type CnStart = {
  customerId?: string;
  complaintId?: string;
  billId?: string | null;
  reason?: string;
  remarks?: string;
};

type Row = { key: number; pick: string; mode: "amount" | "percent"; value: string };

const paise = (v: string) => (v.trim() === "" ? NaN : Math.round(Number(v) * 100));
/** A picker value: the bill, then the SKU ("" where the bill is taken whole). */
const pickOf = (billId: string, product: string | null) => `${billId}|${product ?? ""}`;

function toLine(r: Row): CnLineInput {
  const at = r.pick.indexOf("|");
  return { billId: r.pick.slice(0, at), product: r.pick.slice(at + 1) || null, mode: r.mode, value: paise(r.value) };
}

export function AddCreditNote({ start, onClose }: { start: CnStart; onClose: () => void }) {
  const router = useRouter();
  const { push } = useToast();
  const [query, setQuery] = React.useState("");
  const [hits, setHits] = React.useState<CnCustomerHit[]>([]);
  const [customer, setCustomer] = React.useState<CnCustomer | null>(null);
  const [loading, setLoading] = React.useState(!!start.customerId);
  const [reason, setReason] = React.useState(start.reason ?? "");
  const [remarks, setRemarks] = React.useState(start.remarks ?? "");
  const [chosen, setChosen] = React.useState<string[]>(start.billId ? [start.billId] : []);
  const [rows, setRows] = React.useState<Row[]>([{ key: 1, pick: "", mode: "amount", value: "" }]);
  const [amount, setAmount] = React.useState("");
  const [keepExcess, setKeepExcess] = React.useState(false);
  const [split, setSplit] = React.useState<{ mode: "amount" | "percent"; value: string }>({ mode: "percent", value: "" });
  const [tried, setTried] = React.useState(false);
  const [reviewing, setReviewing] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [problem, setProblem] = React.useState<string | null>(null);
  const nextKey = React.useRef(2);
  const searched = React.useRef(0);

  async function choose(id: string) {
    setLoading(true);
    setProblem(null);
    const r = await cnCustomerAction(id);
    setLoading(false);
    if (!r.ok) return setProblem(r.error);
    setCustomer(r.data);
    setHits([]);
    setQuery("");
  }

  React.useEffect(() => {
    if (!start.customerId) return;
    let off = false;
    void cnCustomerAction(start.customerId).then((r) => {
      if (off) return;
      setLoading(false);
      if (r.ok) setCustomer(r.data);
      else setProblem(r.error);
    });
    return () => {
      off = true;
    };
  }, [start.customerId]);

  async function search(q: string) {
    setQuery(q);
    const ticket = ++searched.current;
    const r = await searchCnCustomersAction(q);
    /* A slower, older search must not overwrite a newer one. */
    if (ticket === searched.current) setHits(r.ok ? r.data : []);
  }

  const bills = customer ? customer.bills.filter((b) => chosen.includes(b.id)) : [];
  const picked = rows.filter((r) => r.pick || r.value);
  const check = checkCreditNote({ reason, remarks, keepExcess, bills, lines: picked.map(toLine) });
  const errors = [...(customer ? [] : ["Choose a customer."]), ...check.errors];
  if (check.total > 0 && paise(amount) !== check.total) errors.push(`CN amount must equal the breakup total, ${money(check.total)}.`);
  if (!amount.trim()) errors.push("Enter the CN amount.");

  const setRow = (key: number, v: Partial<Row>) => setRows((all) => all.map((r) => (r.key === key ? { ...r, ...v } : r)));

  function toggleBill(id: string) {
    setChosen((c) => (c.includes(id) ? c.filter((x) => x !== id) : [...c, id]));
    setRows((all) => {
      const left = all.filter((r) => !chosen.includes(id) || !r.pick.startsWith(`${id}|`));
      return left.length ? left : [{ key: nextKey.current++, pick: "", mode: "amount", value: "" }];
    });
  }

  function applySplit() {
    const value = paise(split.value);
    if (!(value > 0) || !bills.length) return;
    const lines = splitAcross(bills, { mode: split.mode, value });
    setRows(lines.map((l) => ({ key: nextKey.current++, pick: pickOf(l.billId, l.product), mode: l.mode, value: String(l.value / 100) })));
    const total = checkCreditNote({ reason, remarks, keepExcess, bills, lines }).total;
    setAmount(String(total / 100));
  }

  async function send() {
    if (!customer) return;
    setBusy(true);
    const r = await raiseCreditNoteAction({ customerId: customer.id, reason, remarks, keepExcess, lines: picked.map(toLine), complaintId: start.complaintId ?? null });
    setBusy(false);
    if (!r.ok) {
      setReviewing(false);
      return setProblem(r.error);
    }
    push(r.message ?? "Sent for approval");
    router.refresh();
    onClose();
  }

  const excess = check.bills.some((b) => b.onAccount > 0);

  return (
    <Drawer open onClose={onClose} width={940} label="Add credit note">
      <DrawerHeader onClose={onClose}>
        <h2 className="text-lg font-semibold text-ink">{reviewing ? "Review credit note" : "Add CN"}</h2>
        <p className="text-[13px] text-muted">Nothing changes on any bill until it is approved and Tally gives it a number.</p>
      </DrawerHeader>

      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
        {problem ? <p className="rounded-control border border-danger-soft bg-danger-soft px-3 py-2 text-sm text-danger">{problem}</p> : null}

        {reviewing && customer ? (
          <>
            <p className="text-sm text-body">
              <span className="font-medium text-ink">{customer.name}</span> · {CN_REASONS.find((r) => r.code === reason)?.label}
              {remarks ? ` · ${remarks}` : ""}
            </p>
            <table className="w-full text-sm">
              <thead className="text-left text-[11px] tracking-[0.04em] text-muted uppercase">
                <tr>
                  <th className="py-1">Bill</th>
                  <th>SKU</th>
                  <th className="text-right">CN amount</th>
                  <th className="text-right">Margin</th>
                </tr>
              </thead>
              <tbody>
                {check.lines.map((l, i) => (
                  <tr key={i} className="border-t border-line">
                    <td className="py-1.5">{bills.find((b) => b.id === l.billId)?.billNo}</td>
                    <td>{l.product ?? "Whole bill"}{l.mode === "percent" ? ` · ${l.value / 100}%` : ""}</td>
                    <td className="text-right tabular-nums">{money(l.amountPaise)}</td>
                    <td className="text-right tabular-nums text-muted">−{money(exGst(l.amountPaise, l.gstBp))}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {check.bills.map((b) => (
              <p key={b.billId} className="text-[13px] text-muted">
                {b.billNo}: {money(b.share - b.onAccount)} off the bill{b.onAccount > 0 ? `, ${money(b.onAccount)} kept on account` : ""}
              </p>
            ))}
            <p className="text-base font-semibold text-ink">Total {money(check.total)}</p>
          </>
        ) : (
          <>
            {!customer ? (
              <Field label="Customer" required error={tried ? "Choose a customer." : undefined}>
                <Input autoFocus placeholder="Search by name, city or phone" value={query} onChange={(e) => void search(e.target.value)} />
                {hits.length ? (
                  <div className="mt-1 max-h-60 overflow-y-auto rounded-control border border-line bg-surface">
                    {hits.map((h) => (
                      <button key={h.id} type="button" onClick={() => void choose(h.id)} className="block w-full cursor-pointer px-3 py-1.5 text-left text-sm hover:bg-canvas">
                        <span className="text-ink">{h.name}</span>
                        <span className="text-muted"> · {[h.city, h.phone].filter(Boolean).join(" · ")}</span>
                      </button>
                    ))}
                  </div>
                ) : null}
                {loading ? <span className="mt-1 block text-[13px] text-muted">Loading…</span> : null}
              </Field>
            ) : (
              <div className="rounded-[6px] border border-line p-3">
                <div className="flex items-center justify-between gap-3">
                  <span className="text-sm font-medium text-ink">{customer.name}</span>
                  {!start.complaintId ? (
                    <Button
                      size="sm"
                      onClick={() => {
                        setCustomer(null);
                        setChosen([]);
                        setRows([{ key: nextKey.current++, pick: "", mode: "amount", value: "" }]);
                      }}
                    >
                      Change
                    </Button>
                  ) : null}
                </div>
                <CardGrid min={180} gap="gap-x-4 gap-y-2" className="mt-2 text-sm">
                  {[
                    ["Salesman", customer.salesman],
                    ["Back office manager", customer.backOffice],
                    ["Sales manager", customer.salesManager],
                    ["City", customer.city],
                    ["Phone", customer.phone],
                    ["Outstanding", money(customer.outstanding)],
                  ].map(([label, value]) => (
                    <dl key={label}>
                      <dt className="text-[11px] tracking-[0.04em] text-muted uppercase">{label}</dt>
                      <dd className="text-ink">{value || "—"}</dd>
                    </dl>
                  ))}
                </CardGrid>
                {customer.waiting > 0 ? (
                  <p className="mt-2 text-[13px] text-warn-ink">{customer.waiting} credit note already waiting for this customer. Check it is not the same one.</p>
                ) : null}
              </div>
            )}

            <Field label="CN reason" required error={tried && !reason ? "Choose a CN reason." : undefined} hint="Goods returned? Use ERP → Material returns. A wrong bill itself is corrected by the Admin under Invoices." hintShown>
              <Select value={reason} onChange={(e) => setReason(e.target.value)} className="w-full">
                <option value="">Choose…</option>
                {CN_REASONS.map((r) => (
                  <option key={r.code} value={r.code}>{r.label}</option>
                ))}
              </Select>
            </Field>
            <Field label="Remarks" required={reason === "other"} optional={reason !== "other"}>
              <Textarea rows={2} value={remarks} onChange={(e) => setRemarks(e.target.value)} />
            </Field>

            {customer ? (
              <>
                <div>
                  <p className="mb-1 text-[13px] font-medium text-body">Bills</p>
                  {customer.bills.length ? (
                    <div className="max-h-52 overflow-y-auto rounded-control border border-line">
                      {customer.bills.map((b) => (
                        <div key={b.id} className="flex items-center gap-3 border-b border-line px-3 py-1.5 last:border-b-0">
                          <Checkbox checked={chosen.includes(b.id)} onChange={() => toggleBill(b.id)} label={b.billNo} className="min-w-[190px]" />
                          <span className="text-[13px] text-muted">{longDate(b.billDate)}</span>
                          <span className="ml-auto text-[13px] text-muted tabular-nums">
                            {money(b.amount)} · {b.open > 0 ? `${money(b.open)} open` : "fully paid"}
                            {b.held > 0 ? ` · ${money(b.held)} already on a waiting CN` : ""}
                            {b.unstated ? " · payment not stated" : ""}
                          </span>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <p className="text-[13px] text-muted">This customer has no bills.</p>
                  )}
                </div>

                {bills.length ? (
                  <>
                    <div className="flex flex-wrap items-end gap-2 rounded-[6px] border border-dashed border-line p-3">
                      <span className="w-full text-[13px] font-medium text-body">Split one discount across all SKUs</span>
                      <Select value={split.mode} onChange={(e) => setSplit({ ...split, mode: e.target.value as "amount" | "percent" })}>
                        <option value="percent">% of each SKU</option>
                        <option value="amount">Total ₹</option>
                      </Select>
                      <Input inputMode="decimal" className="w-32" value={split.value} onChange={(e) => setSplit({ ...split, value: e.target.value })} />
                      <Button onClick={applySplit}>Split</Button>
                    </div>

                    <div>
                      <p className="mb-1 text-[13px] font-medium text-body">SKU-wise breakup</p>
                      {rows.map((r) => {
                        const line = checkCreditNote({ reason, remarks, keepExcess, bills, lines: [toLine(r)] }).lines[0];
                        return (
                          <div key={r.key} className="mb-2 flex flex-wrap items-center gap-2">
                            <Select value={r.pick} onChange={(e) => setRow(r.key, { pick: e.target.value })} className="min-w-0 flex-1">
                              <option value="">Bill · SKU…</option>
                              {bills.flatMap((b) =>
                                b.skus.map((s) => (
                                  <option key={pickOf(b.id, s.product)} value={pickOf(b.id, s.product)}>
                                    {b.billNo} · {s.product ?? "Whole bill"} ({money(s.billedPaise)})
                                  </option>
                                )),
                              )}
                            </Select>
                            <Select value={r.mode} onChange={(e) => setRow(r.key, { mode: e.target.value as "amount" | "percent" })}>
                              <option value="amount">₹</option>
                              <option value="percent">%</option>
                            </Select>
                            <Input inputMode="decimal" aria-label="Value" className="w-28" value={r.value} onChange={(e) => setRow(r.key, { value: e.target.value })} />
                            <span className="w-28 text-right text-sm text-ink tabular-nums">{line ? money(line.amountPaise) : "—"}</span>
                            <Button size="sm" disabled={rows.length === 1} title={rows.length === 1 ? "One row is needed" : "Remove this row"} onClick={() => setRows((all) => all.filter((x) => x.key !== r.key))}>
                              Remove
                            </Button>
                          </div>
                        );
                      })}
                      <div className="flex items-center justify-between">
                        <Button size="sm" onClick={() => setRows((all) => [...all, { key: nextKey.current++, pick: "", mode: "amount", value: "" }])}>
                          Add row
                        </Button>
                        <span className="text-sm font-medium text-ink tabular-nums">Breakup total {money(check.total)}</span>
                      </div>
                    </div>

                    {check.bills.length ? (
                      <table className="w-full text-sm">
                        <thead className="text-left text-[11px] tracking-[0.04em] text-muted uppercase">
                          <tr>
                            <th className="py-1">Bill</th>
                            <th className="text-right">Open</th>
                            <th className="text-right">CN share</th>
                            <th className="text-right">Check</th>
                          </tr>
                        </thead>
                        <tbody>
                          {check.bills.map((b) => (
                            <tr key={b.billId} className="border-t border-line">
                              <td className="py-1.5">{b.billNo}</td>
                              <td className="text-right tabular-nums">{money(b.available)}</td>
                              <td className="text-right tabular-nums">{money(b.share)}</td>
                              <td className={b.onAccount > 0 ? "text-right text-warn-ink" : "text-right text-muted"}>{b.onAccount > 0 ? `${money(b.onAccount)} more than open` : "OK"}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    ) : null}
                    {bills.some((b) => b.unstated) ? <p className="text-[13px] text-warn-ink">A chosen bill has no payment recorded either way. Crediting it makes the rest of that bill count as owed.</p> : null}
                    {excess || keepExcess ? <Checkbox checked={keepExcess} onChange={(e) => setKeepExcess(e.target.checked)} label="Keep the excess on the customer's account" /> : null}

                    <Field label="CN amount (₹, GST included)" required>
                      <div className="flex gap-2">
                        <Input inputMode="decimal" className="w-44" value={amount} onChange={(e) => setAmount(e.target.value)} />
                        <Button disabled={check.total <= 0} title={check.total > 0 ? undefined : "Fill the breakup first"} onClick={() => setAmount(String(check.total / 100))}>
                          Use breakup total
                        </Button>
                      </div>
                    </Field>
                  </>
                ) : null}
              </>
            ) : null}

            {tried && errors.length ? (
              <ul className="rounded-control border border-danger-soft bg-danger-soft px-3 py-2 text-sm text-danger">
                {errors.map((e) => (
                  <li key={e}>{e}</li>
                ))}
              </ul>
            ) : null}
          </>
        )}
      </div>

      <div className="flex flex-none justify-end gap-2 border-t border-line px-5 py-3">
        <Button onClick={reviewing ? () => setReviewing(false) : onClose}>{reviewing ? "Back" : "Cancel"}</Button>
        {reviewing ? (
          <Button variant="primary" disabled={busy} title={busy ? "Sending" : undefined} onClick={() => void send()}>
            {busy ? "Sending…" : "Send for approval"}
          </Button>
        ) : (
          <Button
            variant="primary"
            onClick={() => {
              setTried(true);
              setProblem(null);
              if (!errors.length) setReviewing(true);
            }}
          >
            Review
          </Button>
        )}
      </div>
    </Drawer>
  );
}
