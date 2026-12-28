"use client";

import * as React from "react";
import { PaiseInput, cx } from "@/components/ui/primitives";
import {
  ALLOCATION_OPTIONS,
  allocate,
  billBalance,
  optionRequest,
  type AllocatableBill,
  type AllocationMode,
  type AllocationOption,
  type AllocationOrder,
  type AllocationResult,
} from "@/lib/engines/allocation";
import { longDate, money } from "@/lib/format";

/* ---------------------------------------------------------------------------
 * WHERE A CUSTOMER'S PAYMENT GOES — the five options and the bills, drawn once.
 *
 * Every screen that takes, confirms or moves a customer's money uses this, so
 * the choice is the same everywhere. The preview is `allocate`, the function
 * the server runs, so what is shown is what is saved.
 * ------------------------------------------------------------------------- */

export type PickBill = AllocatableBill & { note?: string };

export type AllocationPick = {
  option: AllocationOption;
  /** `settle`: the bills ticked. */
  selected: string[];
  /** `custom`: paise by bill id. */
  custom: Record<string, number>;
};

export const startingPick = (option: AllocationOption): AllocationPick => ({ option, selected: [], custom: {} });

/** What the server is sent for a pick. */
export function pickRequest(p: AllocationPick): {
  allocation: AllocationMode;
  order: AllocationOrder;
  selectedBillIds: string[];
  custom: Record<string, number>;
} {
  const { mode, order } = optionRequest(p.option);
  return {
    allocation: mode,
    order,
    selectedBillIds: mode === "settle" ? p.selected : [],
    custom: mode === "custom" ? Object.fromEntries(Object.entries(p.custom).filter(([, v]) => v > 0)) : {},
  };
}

export function previewPick(bills: readonly AllocatableBill[], amount: number, p: AllocationPick, allowOnAccount: boolean): AllocationResult {
  const { allocation, ...rest } = pickRequest(p);
  return allocate(bills, { mode: allocation, ...rest, amount, allowOnAccount });
}

export function AllocationPicker({
  bills,
  amount,
  value,
  onChange,
  allowOnAccount,
  options,
  leftOver = "Left over, on account",
}: {
  bills: PickBill[];
  /** Paise. */
  amount: number;
  value: AllocationPick;
  onChange: (p: AllocationPick) => void;
  allowOnAccount: boolean;
  /** The options offered; all five where omitted. */
  options?: readonly AllocationOption[];
  leftOver?: string;
}) {
  const name = React.useId();
  const preview = previewPick(bills, amount, value, allowOnAccount);
  const offered = ALLOCATION_OPTIONS.filter((o) => !options || options.includes(o.key));
  return (
    <div>
      <div role="radiogroup" aria-label="Against which bills" className="flex flex-wrap gap-1.5">
        {offered.map((o) => {
          const on = value.option === o.key;
          const off = o.key === "on-account" && !allowOnAccount;
          return (
            <label
              key={o.key}
              title={off ? "Money on account is switched off in Settings" : o.hint}
              className={cx(
                "inline-flex h-8 items-center rounded-[4px] border px-2.5 text-[13px]",
                off ? "cursor-not-allowed border-divider text-line-strong" : "cursor-pointer",
                on ? "border-brand bg-brand-soft font-medium text-brand" : !off && "border-line bg-surface text-body hover:border-line-strong",
              )}
            >
              <input type="radio" name={name} className="sr-only" checked={on} disabled={off} onChange={() => onChange({ ...value, option: o.key })} />
              {o.label}
            </label>
          );
        })}
      </div>

      <div className="mt-2 max-h-[280px] overflow-y-auto rounded-[4px] border border-line">
        {bills.map((b) => {
          const line = preview.lines.find((l) => l.billId === b.id);
          return (
            <div key={b.id} className={cx("flex items-center gap-2.5 border-b border-canvas px-3 py-2 text-sm last:border-0", line && "bg-brand-soft")}>
              {value.option === "settle" ? (
                <input
                  type="checkbox"
                  aria-label={`Settle ${b.billNo}`}
                  checked={value.selected.includes(b.id)}
                  onChange={(e) => onChange({ ...value, selected: e.target.checked ? [...value.selected, b.id] : value.selected.filter((x) => x !== b.id) })}
                  className="h-[15px] w-[15px] flex-none accent-brand"
                />
              ) : null}
              <span className="min-w-0 flex-1">
                <span className="block truncate font-medium text-ink">{b.billNo}</span>
                <span className="block text-[12px] text-muted">
                  {longDate(b.billDate)}
                  {b.note ? ` · ${b.note}` : ""}
                </span>
              </span>
              <span className="w-[96px] flex-none text-right tabular-nums text-ink">{money(billBalance(b))}</span>
              {value.option === "custom" ? (
                <PaiseInput
                  paise={value.custom[b.id]}
                  onPaise={(paise) => onChange({ ...value, custom: { ...value.custom, [b.id]: paise ?? 0 } })}
                  placeholder="0"
                  aria-label={`Amount against ${b.billNo}`}
                  className="h-7.5 w-[96px] flex-none rounded-[4px] border border-line px-2 text-right tabular-nums focus:border-brand focus:outline-none"
                />
              ) : (
                <span className="w-[96px] flex-none text-right font-medium tabular-nums text-brand-deep">{line ? money(line.amount) : "—"}</span>
              )}
            </div>
          );
        })}
        {preview.onAccount > 0 || !bills.length ? (
          <div className="flex items-center justify-between border-t border-divider px-3 py-2 text-sm first:border-t-0">
            <span className="text-body">{!bills.length ? "No bill is open, so it goes on account" : preview.allocated ? leftOver : "On account"}</span>
            <b className="font-semibold tabular-nums text-warn-ink">{money(preview.onAccount)}</b>
          </div>
        ) : null}
      </div>
      {amount > 0 && preview.errors.length ? <p className="mt-1.5 mb-0 text-[13px] text-danger">{preview.errors[0]}</p> : null}
    </div>
  );
}

type OpenBillsAnswer = {
  bills: Array<{ id: string; billNo: string; billDate: string; amount: number; paid: number; reported: number; daysOverdue: number }>;
  allowOnAccount?: boolean;
  defaultOption?: AllocationOption;
};

/** The customer's open bills and the settings the options obey. Null until they are read. */
export function useOpenBills(customerId: string | null): { bills: PickBill[]; allowOnAccount: boolean; defaultOption: AllocationOption } | null {
  const [read, setRead] = React.useState<{ of: string; bills: PickBill[]; allowOnAccount: boolean; defaultOption: AllocationOption } | null>(null);
  React.useEffect(() => {
    if (!customerId) return;
    const stop = new AbortController();
    fetch(`/api/payments/open-bills?customerId=${encodeURIComponent(customerId)}`, { signal: stop.signal })
      .then((r) => r.json())
      .then((d: OpenBillsAnswer) =>
        setRead({
          of: customerId,
          bills: d.bills.map((b) => ({
            id: b.id,
            billNo: b.billNo,
            billDate: b.billDate,
            amount: b.amount,
            paid: b.paid,
            note: [b.daysOverdue > 0 ? `${b.daysOverdue} days overdue` : "", b.reported > 0 ? `${money(b.reported)} claimed, on hold` : ""].filter(Boolean).join(" · ") || undefined,
          })),
          allowOnAccount: d.allowOnAccount ?? true,
          defaultOption: d.defaultOption ?? "on-account",
        }),
      )
      .catch(() => {});
    return () => stop.abort();
  }, [customerId]);
  return read && read.of === customerId ? read : null;
}

/** The picker for a customer whose bills this screen has not read. `null` in `value` is "nobody has chosen": the default option. */
export function CustomerAllocation({
  customerId,
  amount,
  value,
  onChange,
}: {
  customerId: string | null;
  amount: number;
  value: AllocationPick | null;
  onChange: (p: AllocationPick) => void;
}) {
  const open = useOpenBills(customerId);
  if (!customerId) return <p className="m-0 text-[13px] text-muted">Choose the customer first.</p>;
  if (!open) return <p className="m-0 text-[13px] text-muted">Reading their open bills…</p>;
  return <AllocationPicker bills={open.bills} amount={amount} allowOnAccount={open.allowOnAccount} value={value ?? startingPick(open.defaultOption)} onChange={onChange} />;
}
