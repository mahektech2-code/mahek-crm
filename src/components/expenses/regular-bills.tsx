"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { Modal } from "@/components/ui/modal";
import { Button, Card, cx, Field, Input, PaiseInput, Select, controlClass } from "@/components/ui/primitives";
import { useToast } from "@/components/ui/toast";
import { dropRegularBill, saveRegularBill } from "@/lib/actions/regular-bills";
import { ordinal, type RegularBill } from "@/lib/engines/regular-bills";
import { money, monthLabel, shortDate } from "@/lib/format";
import type { RegularBillRow } from "@/lib/services/regular-bills-service";

/* ACCOUNTS → EXPENSES → REGULAR BILLS: what Tally shows being paid every
   month, and whether this month's has been. See docs/agents/expenses.md. */

export type RegularData = {
  months: string[];
  rows: RegularBillRow[];
  higherPercent: number;
  choices: Array<{ company: string; ledgerGuid: string; ledger: string }>;
};

const th = "border-b border-line bg-[#fafbfc] px-3 py-[9px] text-left text-[11px] font-bold tracking-[0.06em] whitespace-nowrap text-muted uppercase";
const td = "border-b border-divider px-3 py-2 text-[12.8px] whitespace-nowrap text-body";
const num = "text-right tabular-nums";

const stateOf = (r: RegularBill): { label: string; tone: string } => {
  const varies = r.usualPaise === null;
  if (r.state === "higher") return { label: "Higher than usual", tone: "bg-warn-soft text-warn-ink" };
  if (r.state === "short") return { label: `${r.missing} of ${r.usualCount} bills missing`, tone: "bg-warn-soft text-warn-ink" };
  if (r.state === "late") return { label: "Not paid yet", tone: "bg-danger-soft text-danger" };
  if (r.state === "due") return { label: "Not due yet", tone: "bg-[#f1f3f6] text-muted" };
  return { label: "Paid", tone: varies ? "bg-[#f1f3f6] text-muted" : "bg-success-soft text-success" };
};

export function RegularBills({ data, may, adding, closeAdd }: { data: RegularData; may: boolean; adding: boolean; closeAdd: () => void }) {
  const router = useRouter();
  const [open, setOpen] = React.useState<RegularBillRow | null>(null);
  const [edit, setEdit] = React.useState<RegularBillRow | null>(null);
  const done = () => {
    setOpen(null);
    setEdit(null);
    closeAdd();
    router.refresh();
  };
  const both = new Set(data.rows.map((r) => r.company)).size > 1;
  return (
    <Card className="overflow-x-auto">
      <table className="w-full border-collapse">
        <thead>
          <tr>
            <th className={th}>Bill</th>
            {data.months.map((m) => (
              <th key={m} className={cx(th, "text-right")}>{monthLabel(m).slice(0, 3)}</th>
            ))}
            <th className={th}>Usually paid</th>
            <th className={th}>This month</th>
            <th className={th} />
          </tr>
        </thead>
        <tbody>
          {data.rows.map((r) => {
            const s = stateOf(r);
            return (
              <tr key={r.key} className="hover:bg-canvas">
                <td className={td}>
                  <b className="font-[650] text-ink">{r.name}</b>
                  <div className="text-[11.5px] text-muted">
                    {r.ledger}
                    {both ? ` · ${r.companyLabel === "melody" ? "Melody" : "Mahek"}` : ""}
                  </div>
                </td>
                {r.months.map((m, i) => (
                  <td key={m.month} className={cx(td, num, i === 3 && "font-[650] text-ink")}>{m.count ? money(m.paise) : "—"}</td>
                ))}
                <td className={td}>{r.byDay ? `By the ${ordinal(r.byDay)}` : "Varies"}</td>
                <td className={td}>
                  <span className={cx("inline-flex h-[22px] items-center rounded-full px-2 text-[11.5px] font-semibold", s.tone)}>{s.label}</span>
                </td>
                <td className={cx(td, "text-right")}>
                  <button type="button" className="cursor-pointer text-[12.5px] font-semibold text-brand-deep hover:underline" onClick={() => setOpen(r)}>
                    Payments
                  </button>
                </td>
              </tr>
            );
          })}
          {data.rows.length === 0 ? (
            <tr>
              <td colSpan={8} className={cx(td, "py-8 text-center text-muted")}>No payment in Tally has repeated every month yet. Add a regular bill to follow it.</td>
            </tr>
          ) : null}
        </tbody>
      </table>
      <div className="border-t border-divider px-3 py-2 text-[11.5px] text-muted">
        Found from payments that repeat every month in Tally. Accounts are told when one is late, or is more than {data.higherPercent}% above its usual amount.
      </div>
      {open ? <Payments row={open} may={may} close={() => setOpen(null)} edit={() => { setEdit(open); setOpen(null); }} done={done} /> : null}
      {edit ? <BillForm key={edit.key} row={edit} choices={[]} close={() => setEdit(null)} done={done} /> : null}
      {adding ? <BillForm key="new" row={null} choices={data.choices} close={closeAdd} done={done} /> : null}
    </Card>
  );
}

function Payments({ row, may, close, edit, done }: { row: RegularBillRow; may: boolean; close: () => void; edit: () => void; done: () => void }) {
  const { run } = useToast();
  const [busy, go] = React.useTransition();
  return (
    <Modal
      open
      onClose={close}
      width={560}
      title={`${row.name}, ${row.ledger}`}
      footer={
        <>
          <Button disabled={!may || busy} onClick={() => go(async () => void ((await run(dropRegularBill(row.company, row.ledgerGuid))).ok && done()))}>
            Not a regular bill
          </Button>
          <Button disabled={!may} onClick={edit}>Change</Button>
          <Button onClick={close}>Close</Button>
        </>
      }
    >
      <div className="max-h-[50vh] overflow-y-auto">
        <table className="w-full border-collapse">
          <thead>
            <tr>
              <th className={th}>Date</th>
              <th className={th}>Note in Tally</th>
              <th className={cx(th, "text-right")}>Amount</th>
            </tr>
          </thead>
          <tbody>
            {row.payments.map((p, i) => (
              <tr key={i}>
                <td className={td}>{shortDate(p.date)}</td>
                <td className={cx(td, "whitespace-normal")}>{p.narration ?? "—"}</td>
                <td className={cx(td, num, "font-[650] text-ink")}>{money(p.amountPaise)}</td>
              </tr>
            ))}
            {row.payments.length === 0 ? (
              <tr>
                <td colSpan={3} className={cx(td, "py-6 text-center text-muted")}>No payment in the last four months.</td>
              </tr>
            ) : null}
          </tbody>
        </table>
      </div>
    </Modal>
  );
}

function BillForm({ row, choices, close, done }: { row: RegularBillRow | null; choices: RegularData["choices"]; close: () => void; done: () => void }) {
  const { run } = useToast();
  const [key, setKey] = React.useState(row ? row.key : "");
  const [name, setName] = React.useState(row?.name ?? "");
  const [usual, setUsual] = React.useState<number | null>(row?.usualPaise ?? null);
  const [day, setDay] = React.useState(row?.byDay ? String(row.byDay) : "");
  const [busy, go] = React.useTransition();
  const at = row ?? choices.find((c) => `${c.company}|${c.ledgerGuid}` === key);
  const companies = [...new Set(choices.map((c) => c.company))];
  const blocked = !at ? "Choose the ledger it is paid from." : name.trim().length < 2 ? "Say what the bill is for." : undefined;
  return (
    <Modal
      open
      onClose={close}
      width={480}
      title={row ? `Change ${row.name}` : "Add a regular bill"}
      footer={
        <>
          <Button onClick={close}>Close</Button>
          <Button
            variant="primary"
            disabled={busy || !!blocked}
            title={blocked}
            onClick={() => go(async () => void (at && (await run(saveRegularBill({ company: at.company, ledgerGuid: at.ledgerGuid, name, usualPaise: usual, byDay: day ? Number(day) : null }))).ok && done()))}
          >
            {busy ? "Saving…" : "Save"}
          </Button>
        </>
      }
    >
      <div className="grid grid-cols-2 gap-x-4 gap-y-3">
        {row ? null : (
          <div className="col-span-2">
            <Field label="Paid from which Tally ledger" required>
              <Select value={key} onChange={(e) => { setKey(e.target.value); const c = choices.find((x) => `${x.company}|${x.ledgerGuid}` === e.target.value); if (c && !name.trim()) setName(c.ledger); }}>
                <option value="">Choose…</option>
                {companies.map((c) => (
                  <optgroup key={c} label={c}>
                    {choices.filter((x) => x.company === c).map((x) => (
                      <option key={x.ledgerGuid} value={`${x.company}|${x.ledgerGuid}`}>{x.ledger}</option>
                    ))}
                  </optgroup>
                ))}
              </Select>
            </Field>
          </div>
        )}
        <div className="col-span-2">
          <Field label="What it is for" required>
            <Input value={name} maxLength={80} onChange={(e) => setName(e.target.value)} placeholder="Office rent" />
          </Field>
        </div>
        <Field label="Usual amount a month (₹)" optional>
          <PaiseInput paise={usual} onPaise={setUsual} className={controlClass()} />
        </Field>
        <Field label="Usually paid by day" optional>
          <Select value={day} onChange={(e) => setDay(e.target.value)}>
            <option value="">Varies</option>
            {Array.from({ length: 31 }, (_, i) => (
              <option key={i} value={i + 1}>{ordinal(i + 1)}</option>
            ))}
          </Select>
        </Field>
      </div>
      <p className="mt-3 mb-0 text-[13px] text-muted">Left blank, both are read from the last three months in Tally.</p>
    </Modal>
  );
}
