"use client";

import * as React from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Modal } from "@/components/ui/modal";
import { Button, cx, Field, Input, MoneyInput, Select } from "@/components/ui/primitives";
import { VoiceTextarea } from "@/components/ui/dictate";
import { useToast } from "@/components/ui/toast";
import { amendReceiptAction, receiptForEditAction } from "@/lib/actions/payments";
import { enterTallyReceipt, leaveTallyReceipt, lookAgainAtReceipt, openTallyReceipt } from "@/lib/actions/tally-receipts";
import { allocate, billBalance } from "@/lib/engines/allocation";
import { longDate, money, parseRupees, rupeesFromPaise, shortDate } from "@/lib/format";
import type { ReceiptForEdit } from "@/lib/services/receipt-service";
import type { ReceiptEntry, ReceiptView } from "@/lib/services/tally-receipts-service";
import { CustomerSearch } from "../customer-search";
import { Banner } from "../parts";
import { RECEIPT_STATUS } from "./receipt-status";
import { act, Heads, num, Pill, td, Two } from "./ui";

type May = { enter: boolean; leave: boolean };
type Open = { what: "enter" | "correct" | "review"; row: ReceiptView } | null;
const NOT_YOURS = "Entering and correcting payments is for whoever confirms them in Accounts.";

export function ReceiptsTable({ rows, sameDays, may, empty }: { rows: ReceiptView[]; sameDays: number; may: May; empty: string }) {
  const router = useRouter();
  const { run } = useToast();
  const [open, setOpen] = React.useState<Open>(null);
  const done = () => {
    setOpen(null);
    router.refresh();
  };
  const sub = (r: ReceiptView): React.ReactNode => {
    const o = r.ours[0];
    if (r.review) return `Left as it is: ${r.review.reason}${r.review.by ? ` (${r.review.by})` : ""}`;
    if (r.hundred) return <span className="font-[650] text-danger">Looks like 100 times the amount</span>;
    if (r.status === "elsewhere") return r.customerName ? `Tally’s bills for this party are on ${r.customerName}` : "This Tally party has no bill here";
    if (r.waiting) return `Reported${r.waitingBy ? ` by ${r.waitingBy}` : ""}, waiting to be confirmed`;
    if (!o) return r.customerName ? `No payment within ${sameDays} days` : "No bill of this party is here";
    return r.ours.length > 1 ? `Entered in ${r.ours.length} parts` : `${o.mode}, ${shortDate(o.date)}`;
  };
  return (
    <>
      <table className="w-full border-collapse">
        <Heads h={["Date", "Tally party", ["Tally amount"], "MahekOne customer", ["MahekOne amount"], ["Difference"], "", ""]} />
        <tbody>
          {rows.map((r) => {
            const o = r.ours[0];
            const here = r.oursCustomerName ?? r.customerName;
            const customerId = o?.customerId ?? r.tally?.customerId;
            const s = RECEIPT_STATUS[r.status];
            return (
              <tr key={r.key} className="hover:bg-canvas">
                <td className={td}>{shortDate(r.tally?.date ?? o.date)}</td>
                <td className={cx(td, "max-w-[250px] overflow-hidden text-ellipsis")} title={r.tally?.party}>
                  {r.tally ? <Two a={r.tally.party} b={r.tally.bank} /> : <span className="text-muted">—</span>}
                </td>
                <td className={cx(td, num)}>{r.tally ? money(r.tally.amountPaise) : "—"}</td>
                <td className={cx(td, "max-w-[290px] overflow-hidden text-ellipsis")}>
                  <Two a={customerId ? <Link href={`/accounts/ledger?customer=${customerId}`} className="font-[650] text-ink">{here ?? "Open account"}</Link> : "Not linked"} b={sub(r)} />
                </td>
                <td className={cx(td, num)}>{r.ours.length ? money(r.ours.reduce((a, x) => a + x.amountPaise, 0)) : "—"}</td>
                <td className={cx(td, num, "font-[650] text-danger")}>{r.status === "differs" ? `${r.diffPaise > 0 ? "+" : "−"}${money(r.diffPaise)}` : ""}</td>
                <td className={td}>
                  <Pill tone={s.tone}>{r.review ? "Left as it is" : s.label}</Pill>
                </td>
                <td className={cx(td, "text-right")}>
                  {r.review ? (
                    <button type="button" className={act} disabled={!may.leave} onClick={async () => (await run(lookAgainAtReceipt(r.key))).ok && router.refresh()}>
                      Look again
                    </button>
                  ) : r.waiting ? (
                    <Link href="/accounts/payments" className={act}>Confirm it</Link>
                  ) : r.status === "missing" ? (
                    <button type="button" className={act} disabled={!may.enter} title={may.enter ? undefined : NOT_YOURS} onClick={() => setOpen({ what: "enter", row: r })}>Enter it</button>
                  ) : r.status === "differs" ? (
                    <button type="button" className={act} disabled={!may.enter} title={may.enter ? undefined : NOT_YOURS} onClick={() => setOpen({ what: "correct", row: r })}>{r.hundred ? "Correct it" : "Review"}</button>
                  ) : r.status === "elsewhere" ? (
                    <button type="button" className={act} onClick={() => setOpen({ what: "review", row: r })}>Review</button>
                  ) : r.status === "only_here" ? (
                    <Link href={`/accounts/ledger?customer=${customerId}`} className={act}>Open account</Link>
                  ) : null}
                </td>
              </tr>
            );
          })}
          {rows.length === 0 ? (
            <tr>
              <td colSpan={8} className={cx(td, "py-6 text-center text-muted")}>{empty}</td>
            </tr>
          ) : null}
        </tbody>
      </table>
      {open?.what === "enter" ? <EnterReceipt key={open.row.key} row={open.row} close={() => setOpen(null)} done={done} /> : null}
      {open?.what === "correct" ? <CorrectReceipt key={open.row.key} row={open.row} close={() => setOpen(null)} done={done} /> : null}
      {open?.what === "review" ? <ReviewElsewhere key={open.row.key} row={open.row} mayLeave={may.leave} close={() => setOpen(null)} done={done} /> : null}
    </>
  );
}

/** "Not ours to enter" and "Leave it as it is": both keep a reason. */
function Leave({ rowKey, title, label, back, done }: { rowKey: string; title: string; label: string; back: () => void; done: () => void }) {
  const { run } = useToast();
  const [reason, setReason] = React.useState("");
  const [busy, go] = React.useTransition();
  const short = reason.trim().length < 5;
  return (
    <Modal
      open
      onClose={back}
      width={480}
      title={title}
      footer={
        <>
          <Button onClick={back}>Back</Button>
          <Button variant="primary" disabled={busy || short} title={short ? "Say why first." : undefined} onClick={() => go(async () => void ((await run(leaveTallyReceipt(rowKey, reason))).ok && done()))}>
            {label}
          </Button>
        </>
      }
    >
      <Field label="Why" required>
        <VoiceTextarea rows={2} value={reason} onChange={(e) => setReason(e.target.value)} onDictate={setReason} />
      </Field>
      <p className="mt-2 mb-0 text-[13px] text-muted">It stops being listed here until either amount changes. Nothing in Tally or on the account changes.</p>
    </Modal>
  );
}

const COUNT = ["", "", "two ", "three ", "four ", "five "];

function EnterReceipt({ row, close, done }: { row: ReceiptView; close: () => void; done: () => void }) {
  const t = row.tally!;
  const [entry, setEntry] = React.useState<{ e: ReceiptEntry } | { error: string } | null>(null);
  const [customerId, setCustomerId] = React.useState<string | undefined>(undefined);
  const [leaving, setLeaving] = React.useState(false);
  React.useEffect(() => {
    let live = true;
    openTallyReceipt(row.key, customerId).then(
      (r) => live && setEntry(r.ok ? { e: r.data } : { error: r.error }),
      () => live && setEntry({ error: "Could not open the receipt. Try again." }),
    );
    return () => {
      live = false;
    };
  }, [row.key, customerId]);
  const title = `Enter ${money(t.amountPaise)} from ${row.customerName ?? t.party}`;
  if (leaving) return <Leave rowKey={row.key} title={`${money(t.amountPaise)} from ${t.party} is not ours to enter`} label="Leave it out" back={() => setLeaving(false)} done={done} />;
  if (!entry || "error" in entry)
    return (
      <Modal open onClose={close} width={560} title={title} footer={<Button onClick={close}>Close</Button>}>
        <p className={entry ? "text-sm text-danger" : "text-sm text-muted"}>{entry ? entry.error : "Opening the account…"}</p>
      </Modal>
    );
  if (!entry.e.customer)
    return (
      <Modal open onClose={close} width={560} title={title} footer={<><Button onClick={() => setLeaving(true)}>Not ours to enter</Button><Button onClick={close}>Close</Button></>}>
        <CustomerSearch title="Whose payment is it?" hint={`No bill here is in Tally under ${t.party}, so say which customer paid.`} placeholder="Customer name, phone or bill number…" onPick={(h) => { setEntry(null); setCustomerId(h.customerId); }} />
      </Modal>
    );
  return <EnterForm key={entry.e.customer.id} e={entry.e} close={close} done={done} leave={() => setLeaving(true)} />;
}

function EnterForm({ e, close, done, leave }: { e: ReceiptEntry; close: () => void; done: () => void; leave: () => void }) {
  const { run } = useToast();
  const [amountText, setAmountText] = React.useState(rupeesFromPaise(e.tally.amountPaise));
  const [receivedAt, setReceivedAt] = React.useState(e.tally.date);
  const [mode, setMode] = React.useState(e.mode);
  const [reference, setReference] = React.useState(e.tally.reference ?? "");
  const [instrumentDate, setInstrumentDate] = React.useState("");
  const [busy, go] = React.useTransition();
  const amount = parseRupees(amountText) ?? 0;
  const split = allocate(e.bills, { mode: "auto", amount, allowOnAccount: e.allowOnAccount });
  const on = new Map(split.lines.filter((l) => l.billId).map((l) => [l.billId!, l.amount]));
  const taken = split.lines.filter((l) => l.billId).length;
  const whole = taken > 0 && split.onAccount === 0 && e.bills.filter((b) => on.has(b.id)).every((b) => on.get(b.id) === billBalance(b));
  const owes = e.bills.reduce((a, b) => a + billBalance(b), 0) - split.allocated;
  const dated = e.datedModes.includes(mode);
  const blocked =
    amount <= 0 ? "Enter the amount." : (split.errors[0] ?? (dated && !instrumentDate ? `Enter the date on the ${mode.toLowerCase()}.` : e.referenceRequiredModes.includes(mode) && !reference.trim() ? "A reference is required for this mode." : undefined));
  const [entryKey, customerId, name] = [e.key, e.customer!.id, e.customer!.name];
  return (
    <Modal
      open
      onClose={close}
      width={560}
      title={`Enter ${money(e.tally.amountPaise)} from ${name}`}
      footer={
        <>
          <Button onClick={leave}>Not ours to enter</Button>
          <Button onClick={close}>Close</Button>
          <Button
            variant="primary"
            disabled={busy || !!blocked}
            title={blocked}
            onClick={() => go(async () => void ((await run(enterTallyReceipt({ key: entryKey, customerId, amountPaise: amount, receivedAt, mode, reference, instrumentDate: dated ? instrumentDate : undefined }))).ok && done()))}
          >
            {busy ? "Entering…" : "Enter payment"}
          </Button>
        </>
      }
    >
      <p className="mb-3 text-[13px] text-pretty text-muted">
        Filled in from Tally’s receipt of {shortDate(e.tally.date)}. {whole ? `It is exactly the ${taken === 1 ? "oldest bill" : `${COUNT[taken] ?? `${taken} `}oldest bills`}. ` : ""}Nothing is saved until you enter it, and it counts as confirmed because Tally already has the money.
      </p>
      <div className="grid grid-cols-2 gap-x-4 gap-y-3">
        <Field label="Amount (₹)">
          <MoneyInput value={amountText} onChange={(x) => setAmountText(x.target.value)} />
        </Field>
        <Field label="Received on">
          <Input type="date" value={receivedAt} max={e.today} onChange={(x) => setReceivedAt(x.target.value)} />
        </Field>
        <Field label="How">
          <Select value={mode} onChange={(x) => setMode(x.target.value)}>
            {e.modes.map((m) => (
              <option key={m}>{m}</option>
            ))}
          </Select>
        </Field>
        <Field label="Reference">
          <Input value={reference} onChange={(x) => setReference(x.target.value)} />
        </Field>
        {dated ? (
          <Field label={`Date on the ${mode.toLowerCase()}`} required>
            <Input type="date" value={instrumentDate} onChange={(x) => setInstrumentDate(x.target.value)} />
          </Field>
        ) : null}
      </div>
      <div className="mt-4 mb-2 text-[11px] font-medium tracking-[0.04em] text-muted uppercase">Against which bills</div>
      <div className="max-h-[260px] overflow-y-auto rounded-[6px] border border-line">
        {e.bills.map((b) => (
          <div key={b.id} className={cx("flex items-center gap-3 border-t border-divider px-3 py-2 first:border-t-0", on.has(b.id) ? "bg-brand-soft" : "bg-surface")}>
            <span className="min-w-0 flex-1">
              <span className="block text-sm font-medium text-ink">{b.billNo}</span>
              <span className="block text-[13px] text-muted">{longDate(b.billDate)}</span>
            </span>
            <span className="w-[100px] text-right text-sm tabular-nums text-ink">{money(billBalance(b))}</span>
            <span className="w-[100px] text-right text-sm font-medium tabular-nums text-[#5223E0]">{on.has(b.id) ? money(on.get(b.id)!) : "—"}</span>
          </div>
        ))}
        {split.onAccount > 0 || !e.bills.length ? (
          <div className="flex items-center justify-between border-t border-divider px-3 py-2 text-sm first:border-t-0">
            <span className="text-body">{e.bills.length ? "Left over, on account" : "No bill is open, so it goes on account"}</span>
            <b className="font-semibold tabular-nums text-warn-ink">{money(split.onAccount)}</b>
          </div>
        ) : null}
      </div>
      <p className="mt-3 mb-0 text-[13px] text-body">
        After this, {name} owes <b className="text-ink">{money(owes)}</b>.
        {e.tallyBalancePaise === null ? "" : e.tallyBalancePaise >= 0 ? ` Tally says ${money(e.tallyBalancePaise)}.` : ` Tally has them ${money(-e.tallyBalancePaise)} in credit.`}
      </p>
    </Modal>
  );
}

function CorrectReceipt({ row, close, done }: { row: ReceiptView; close: () => void; done: () => void }) {
  const [r, setR] = React.useState<{ d: ReceiptForEdit } | { error: string } | null>(null);
  const [leaving, setLeaving] = React.useState(false);
  const id = row.ours[0].id;
  React.useEffect(() => {
    let live = true;
    receiptForEditAction(id).then(
      (x) => live && setR(x.ok ? { d: x.data } : { error: x.error }),
      () => live && setR({ error: "Could not open the payment. Try again." }),
    );
    return () => {
      live = false;
    };
  }, [id]);
  if (leaving) return <Leave rowKey={row.key} title={`Leave ${money(row.ours[0].amountPaise)} as it is`} label="Leave it as it is" back={() => setLeaving(false)} done={done} />;
  if (!r || "error" in r)
    return (
      <Modal open onClose={close} width={560} title={`Edit ${money(row.ours[0].amountPaise)} from ${row.oursCustomerName ?? row.tally!.party}`} footer={<Button onClick={close}>Close</Button>}>
        <p className={r ? "text-sm text-danger" : "text-sm text-muted"}>{r ? r.error : "Opening the payment…"}</p>
      </Modal>
    );
  return <CorrectForm row={row} d={r.d} close={close} done={done} leave={() => setLeaving(true)} />;
}

function CorrectForm({ row, d, close, done, leave }: { row: ReceiptView; d: ReceiptForEdit; close: () => void; done: () => void; leave: () => void }) {
  const { run } = useToast();
  const t = row.tally!;
  /* The point put back keeps the paise that were typed; Tally rounds them off. */
  const right = row.hundred ? Math.round(d.amount / 100) : t.amountPaise;
  const [amountText, setAmountText] = React.useState(rupeesFromPaise(right));
  const [receivedAt, setReceivedAt] = React.useState(d.receivedAt);
  const [reason, setReason] = React.useState(row.hundred ? "Typed without the decimal point." : "");
  const [error, setError] = React.useState<string | null>(null);
  const [busy, go] = React.useTransition();
  const amount = parseRupees(amountText) ?? 0;
  const onBills = d.amount - d.onAccount;
  const blocked = amount <= 0 ? "Enter the amount that arrived." : amount === d.amount && receivedAt === d.receivedAt ? "Nothing has changed yet." : reason.trim().length < 5 ? "Say what was wrong. It is kept with the change." : undefined;
  return (
    <Modal
      open
      onClose={close}
      width={560}
      title={`Edit ${money(d.amount)} from ${d.customerName}`}
      footer={
        <>
          {row.hundred ? null : <Button onClick={leave}>Leave it as it is</Button>}
          <Button onClick={close}>Cancel</Button>
          <Button
            variant="primary"
            disabled={busy || !!blocked}
            title={blocked}
            onClick={() =>
              go(async () => {
                const r = await run(amendReceiptAction(d.receiptId, { amount, receivedAt, mode: d.mode, reference: d.reference ?? "", instrumentDate: d.instrumentDate ?? "", note: d.note ?? "" }, reason));
                if (r.ok) done();
                else setError(r.error);
              })
            }
          >
            {busy ? "Saving…" : "Save the corrected payment"}
          </Button>
        </>
      }
    >
      <Banner tone="danger" title={row.hundred ? "100 times what Tally received" : `${money(Math.abs(row.diffPaise))} ${row.diffPaise > 0 ? "more" : "less"} than Tally received`}>
        Tally has {money(t.amountPaise)} on {shortDate(t.date)}.
        {row.hundred && d.onAccount > 0
          ? onBills > 0
            ? ` The bills it paid took ${money(onBills)}, so ${money(d.onAccount)} is sitting on account as credit that does not exist.`
            : ` All of it is sitting on account, as credit that does not exist.`
          : ""}
      </Banner>
      {error ? <p role="alert" className="mb-3 text-[13px] text-danger">{error}</p> : null}
      <p className="mb-3 text-[13px] text-pretty text-muted">
        Recorded {shortDate(d.reportedAt)} and already counted. Saving marks this entry reversed, with your reason, and records the corrected payment against the same bills in one step. The statement shows both.
      </p>
      <div className="grid grid-cols-2 gap-x-4 gap-y-3">
        <Field label="Amount (₹)" hint={row.hundred ? `What was typed, with its decimal point back.${right === t.amountPaise ? "" : ` Tally has it as ${money(t.amountPaise)}.`}` : "What Tally received."} hintShown>
          <MoneyInput value={amountText} onChange={(e) => setAmountText(e.target.value)} />
        </Field>
        <Field label="Received on">
          <Input type="date" value={receivedAt} max={d.correct.today} onChange={(e) => setReceivedAt(e.target.value)} />
        </Field>
        <div className="col-span-2">
          <Field label="What was wrong" required>
            <Input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={300} />
          </Field>
        </div>
      </div>
    </Modal>
  );
}

function ReviewElsewhere({ row, mayLeave, close, done }: { row: ReceiptView; mayLeave: boolean; close: () => void; done: () => void }) {
  const [leaving, setLeaving] = React.useState(false);
  const t = row.tally!;
  const o = row.ours[0];
  if (leaving) return <Leave rowKey={row.key} title={`Leave it on ${row.oursCustomerName ?? "this customer"}`} label="Leave it as it is" back={() => setLeaving(false)} done={done} />;
  return (
    <Modal
      open
      onClose={close}
      width={560}
      title={`${money(t.amountPaise)} from ${t.party}`}
      footer={
        <>
          <Button onClick={close}>Close</Button>
          <Button variant="primary" disabled={!mayLeave} onClick={() => setLeaving(true)}>
            It is right, leave it
          </Button>
        </>
      }
    >
      <p className="mt-0 mb-3 text-[13px] text-pretty text-body">
        Tally received this on {shortDate(t.date)}. Here the same money is on <b className="text-ink">{row.oursCustomerName}</b>, {o.mode.toLowerCase()}, {shortDate(o.date)}.{" "}
        {row.customerName ? (
          <>
            Tally’s bills for this party are on <b className="text-ink">{row.customerName}</b>.
          </>
        ) : (
          "No bill of this Tally party is here."
        )}
      </p>
      <p className="mt-0 mb-3 text-[13px] text-pretty text-muted">
        If it is on the wrong customer, open that account, reverse the payment there and enter it on the right one. If the two are one shop, leave it.
      </p>
      <div className="flex gap-4">
        <Link href={`/accounts/ledger?customer=${o.customerId}`} className={act}>Open {row.oursCustomerName}</Link>
        {t.customerId ? <Link href={`/accounts/ledger?customer=${t.customerId}`} className={act}>Open {row.customerName}</Link> : null}
      </div>
    </Modal>
  );
}
