"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { Modal } from "@/components/ui/modal";
import { Button, Checkbox, cx, Field, Input } from "@/components/ui/primitives";
import { useToast } from "@/components/ui/toast";
import { linkTallySupplier, markSupplierBillsPaid, openSupplier } from "@/lib/actions/tally-suppliers";
import { longDate, money, shortDate, shortDateWithYear } from "@/lib/format";
import type { SupplierRow, SupplierSettlement } from "@/lib/services/tally-suppliers-service";
import { act, Heads, num, small, td, Two } from "./ui";

const titleOf = (name: string) => `Mark ${name}’${name.endsWith("s") ? "" : "s"} bills paid`;
type May = { link: boolean; settle: boolean };
type Open = { what: "settle" | "link"; row: SupplierRow } | null;

export function SuppliersTable({ rows, ledgers, may }: { rows: SupplierRow[]; ledgers: string[]; may: May }) {
  const router = useRouter();
  const [open, setOpen] = React.useState<Open>(null);
  const done = () => {
    setOpen(null);
    router.refresh();
  };
  return (
    <>
      <table className="w-full border-collapse">
        <Heads h={["Supplier", ["Unpaid in MahekOne"], ["Owed in Tally"], ["Likely already paid"], "Last paid in Tally", ""]} />
        <tbody>
          {rows.map((r) => (
            <tr key={r.supplierId} className="hover:bg-canvas">
              <td className={cx(td, "max-w-[340px] overflow-hidden text-ellipsis")} title={r.party ? `${r.party} in Tally${r.linkedBy ? `, linked by ${r.linkedBy}` : ""}` : undefined}>
                <Two a={r.name} b={`${r.bills.toLocaleString("en-IN")} bill${r.bills === 1 ? "" : "s"}`} />
              </td>
              <td className={cx(td, num)}>{money(r.unpaidPaise)}</td>
              <td className={cx(td, num)}>{r.owedPaise === null ? "—" : money(r.owedPaise)}</td>
              <td className={cx(td, num, "font-[650] text-ink")}>{r.likelyPaidPaise === null ? "—" : money(r.likelyPaidPaise)}</td>
              <td className={td}>{r.lastPaid ? shortDate(r.lastPaid) : <span className="text-muted">{r.party ? "Never" : "Not linked"}</span>}</td>
              <td className={cx(td, "text-right")}>
                {r.party ? (
                  <>
                    <button type="button" className="mr-3 cursor-pointer border-none bg-transparent p-0 text-[12.5px] text-muted hover:underline disabled:cursor-not-allowed disabled:opacity-60" disabled={!may.link} title={`${r.party} in Tally`} onClick={() => setOpen({ what: "link", row: r })}>
                      Change link
                    </button>
                    <button type="button" className={act} onClick={() => setOpen({ what: "settle", row: r })}>
                      Mark bills paid
                    </button>
                  </>
                ) : (
                  <button type="button" className={act} disabled={!may.link} title={may.link ? undefined : "Only someone who records payments in Accounts can do this."} onClick={() => setOpen({ what: "link", row: r })}>
                    Link to Tally
                  </button>
                )}
              </td>
            </tr>
          ))}
          {rows.length === 0 ? (
            <tr>
              <td colSpan={6} className={cx(td, "py-6 text-center text-muted")}>No supplier has an unpaid bill here.</td>
            </tr>
          ) : null}
        </tbody>
      </table>
      {open?.what === "link" ? <LinkSupplier key={open.row.supplierId} row={open.row} ledgers={ledgers} close={() => setOpen(null)} done={done} /> : null}
      {open?.what === "settle" ? <Settle key={open.row.supplierId} row={open.row} may={may.settle} close={() => setOpen(null)} done={done} /> : null}
    </>
  );
}

function LinkSupplier({ row, ledgers, close, done }: { row: SupplierRow; ledgers: string[]; close: () => void; done: () => void }) {
  const { run } = useToast();
  const [q, setQ] = React.useState("");
  const [ledger, setLedger] = React.useState(row.party ?? "");
  const [busy, go] = React.useTransition();
  const found = ledgers.filter((l) => l.toUpperCase().includes(q.trim().toUpperCase()));
  return (
    <Modal
      open
      onClose={close}
      width={480}
      title={`${row.name} in Tally`}
      footer={
        <>
          <Button onClick={close}>Close</Button>
          <Button variant="primary" disabled={busy || !ledger || ledger === row.party} title={!ledger ? "Choose the ledger first." : undefined} onClick={() => go(async () => void ((await run(linkTallySupplier(row.supplierId, ledger))).ok && done()))}>
            Link
          </Button>
        </>
      }
    >
      <Field label="Which Tally ledger is this supplier?">
        <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Ledger name…" />
      </Field>
      <div className="mt-2 max-h-[280px] overflow-y-auto rounded-[6px] border border-line">
        {found.map((l) => (
          <label key={l} className={cx("flex cursor-pointer items-center gap-2 border-t border-divider px-3 py-2 text-[13px] first:border-t-0", ledger === l ? "bg-brand-soft text-ink" : "text-body")}>
            <input type="radio" name="ledger" checked={ledger === l} onChange={() => setLedger(l)} className="accent-brand" />
            {l}
          </label>
        ))}
        {found.length === 0 ? <div className="px-3 py-4 text-center text-[13px] text-muted">No supplier ledger has that name.</div> : null}
      </div>
    </Modal>
  );
}

function Settle({ row, may, close, done }: { row: SupplierRow; may: boolean; close: () => void; done: () => void }) {
  const [s, setS] = React.useState<{ d: SupplierSettlement } | { error: string } | null>(null);
  React.useEffect(() => {
    let live = true;
    openSupplier(row.supplierId).then(
      (r) => live && setS(r.ok ? { d: r.data } : { error: r.error }),
      () => live && setS({ error: "Could not open the bills. Try again." }),
    );
    return () => {
      live = false;
    };
  }, [row.supplierId]);
  if (!s || "error" in s)
    return (
      <Modal open onClose={close} width={720} title={titleOf(row.name)} footer={<Button onClick={close}>Close</Button>}>
        <p className={s ? "text-sm text-danger" : "text-sm text-muted"}>{s ? s.error : "Finding the payments…"}</p>
      </Modal>
    );
  return <SettleForm d={s.d} may={may} close={close} done={done} />;
}

function SettleForm({ d, may, close, done }: { d: SupplierSettlement; may: boolean; close: () => void; done: () => void }) {
  const { run } = useToast();
  const paid = d.rows.filter((r) => r.payment);
  const old = d.rows.filter((r) => r.old);
  const [off, setOff] = React.useState<ReadonlySet<string>>(new Set());
  const [closeOld, setCloseOld] = React.useState(false);
  const [busy, go] = React.useTransition();
  const ticked = paid.filter((r) => !off.has(r.id));
  const all = [...ticked, ...(closeOld ? old : [])];
  const total = all.reduce((a, r) => a + r.amountPaise, 0);
  const flip = (id: string) =>
    setOff((was) => {
      const next = new Set(was);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  /* The ones Tally paid first: they are what this is for. */
  const rows = [...paid, ...d.rows.filter((r) => !r.payment)];
  return (
    <Modal
      open
      onClose={close}
      width={720}
      title={titleOf(d.name)}
      footer={
        <>
          <Button onClick={close}>Close</Button>
          <Button
            variant="primary"
            disabled={!may || busy || !all.length}
            title={!may ? "Marking bills paid is for whoever confirms payments in Accounts." : !all.length ? "Tick the bills Tally shows as paid." : undefined}
            onClick={() => go(async () => void ((await run(markSupplierBillsPaid({ supplierId: d.supplierId, ids: ticked.map((r) => r.id), old: closeOld }))).ok && done()))}
          >
            {busy ? "Saving…" : `Mark ${all.length} bill${all.length === 1 ? "" : "s"} paid, ${money(total)}`}
          </Button>
        </>
      }
    >
      <p className="mb-3 text-[13px] text-pretty text-muted">Ticked where Tally paid exactly this bill’s amount after its date. Untick anything that is wrong. Bills without a match are left unpaid.</p>
      <div className="max-h-[52vh] overflow-y-auto">
        <table className="w-full border-collapse">
          <Heads h={["", "Bill", "Purchased", ["Amount"], "Payment in Tally"]} />
          <tbody>
            {rows.map((r) => {
              const on = !!r.payment && !off.has(r.id);
              return (
                <tr key={r.id} className={on ? "bg-brand-soft" : undefined}>
                  <td className={cx(td, "w-8")}>
                    <input type="checkbox" aria-label={`Mark ${r.ref} paid`} disabled={!r.payment} title={r.payment ? undefined : "Tally has no payment for this bill."} checked={on} onChange={() => flip(r.id)} className="h-[15px] w-[15px] accent-brand" />
                  </td>
                  <td className={cx(td, "max-w-[200px] overflow-hidden font-mono text-[12px] text-ellipsis text-brand-deep")} title={r.ref}>{r.ref}</td>
                  <td className={td}>{r.date ? shortDateWithYear(r.date, d.booksFrom ?? r.date) : "—"}</td>
                  <td className={cx(td, num, "font-[650] text-ink")}>{money(r.amountPaise)}</td>
                  <td className={cx(td, !r.payment && "text-muted")}>
                    {r.payment ? `${money(r.payment.amountPaise)} on ${shortDate(r.payment.date)}` : r.old ? "Before Tally’s books began" : r.earlier ? `Same amount paid ${shortDate(r.earlier)}, before this bill` : "No payment of this amount"}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {old.length && d.booksFrom ? (
        <div className="mt-3">
          <Checkbox label={`Also close bills from before ${longDate(d.booksFrom)} that Tally’s opening balance does not include`} checked={closeOld} onChange={(e) => setCloseOld(e.target.checked)} />
          <div className={cx(small, "mt-0.5 ml-6")}>
            {old.length.toLocaleString("en-IN")} bill{old.length === 1 ? "" : "s"}, {money(old.reduce((a, r) => a + r.amountPaise, 0))}
          </div>
        </div>
      ) : null}
    </Modal>
  );
}
