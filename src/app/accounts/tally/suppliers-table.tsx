"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { Modal } from "@/components/ui/modal";
import { Button, Checkbox, cx, Field, Input } from "@/components/ui/primitives";
import { useToast } from "@/components/ui/toast";
import { linkTallySupplier, matchSupplierToTally, openSupplier } from "@/lib/actions/tally-suppliers";
import { money, shortDate, shortDateWithYear, signedMoney } from "@/lib/format";
import type { SupplierRow, SupplierSettlement } from "@/lib/services/tally-suppliers-service";
import { act, Heads, num, small, td, Two } from "./ui";

const titleOf = (name: string) => `${name}: bills and payments`;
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
        <Heads h={["Supplier", ["Unpaid in MahekOne"], ["Owed in Tally"], ["Difference"], "Last paid in Tally", ""]} />
        <tbody>
          {rows.map((r) => (
            <tr key={r.supplierId} className="hover:bg-canvas">
              <td className={cx(td, "max-w-[340px] overflow-hidden text-ellipsis")} title={r.party ? `${r.party} in Tally${r.linkedBy ? `, linked by ${r.linkedBy}` : ""}` : undefined}>
                <Two a={r.name} b={`${r.bills.toLocaleString("en-IN")} bill${r.bills === 1 ? "" : "s"}`} />
              </td>
              <td className={cx(td, num)}>{money(r.unpaidPaise)}</td>
              <td className={cx(td, num)}>{r.owedPaise === null ? "—" : money(r.owedPaise)}</td>
              <td className={cx(td, num, r.differencePaise ? "font-[650] text-danger" : "text-muted")}>
                {r.differencePaise === null ? "—" : r.differencePaise ? signedMoney(r.differencePaise) : "None"}
                {r.waitingPaise ? <div className={cx(small, "font-normal")}>{money(r.waitingPaise)} not in Tally yet</div> : null}
              </td>
              <td className={td}>{r.lastPaid ? shortDate(r.lastPaid) : <span className="text-muted">{r.party ? "Never" : "Not linked"}</span>}</td>
              <td className={cx(td, "text-right")}>
                {r.party ? (
                  <>
                    <button type="button" className="mr-3 cursor-pointer border-none bg-transparent p-0 text-[12.5px] text-muted hover:underline disabled:cursor-not-allowed disabled:opacity-60" disabled={!may.link} title={`${r.party} in Tally`} onClick={() => setOpen({ what: "link", row: r })}>
                      Change link
                    </button>
                    <button type="button" className={act} onClick={() => setOpen({ what: "settle", row: r })}>
                      Bills and payments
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
              <td colSpan={6} className={cx(td, "py-6 text-center text-muted")}>Nothing is owed to any supplier.</td>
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
      <Modal open onClose={close} width={860} title={titleOf(row.name)} footer={<Button onClick={close}>Close</Button>}>
        <p className={s ? "text-sm text-danger" : "text-sm text-muted"}>{s ? s.error : "Opening the bills…"}</p>
      </Modal>
    );
  return <SettleForm d={s.d} may={may} close={close} done={done} />;
}

function SettleForm({ d, may, close, done }: { d: SupplierSettlement; may: boolean; close: () => void; done: () => void }) {
  const { run } = useToast();
  const [leave, setLeave] = React.useState<ReadonlySet<string>>(() => new Set(d.rows.filter((r) => r.skip).map((r) => r.id)));
  const [paidToo, setPaidToo] = React.useState(false);
  const [busy, go] = React.useTransition();
  const flipped = d.rows.some((r) => leave.has(r.id) !== r.skip);
  const changing = d.rows.filter((r) => r.next).length;
  const here = d.rows.reduce((a, r) => a + r.nowLeftPaise, 0);
  const waiting = d.rows.filter((r) => r.waiting).reduce((a, r) => a + r.nowLeftPaise, 0);
  const shown = d.rows.filter((r) => paidToo || r.nowLeftPaise > 0 || r.next || r.skip);
  const flip = (id: string) =>
    setLeave((was) => {
      const next = new Set(was);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  const why = !may ? "Settling bills is for whoever confirms payments in Accounts." : !changing && !flipped ? "Every bill already agrees with Tally." : undefined;
  return (
    <Modal
      open
      onClose={close}
      width={860}
      title={titleOf(d.name)}
      footer={
        <>
          <Button onClick={close}>Close</Button>
          <Button variant="primary" disabled={busy || !!why} title={why} onClick={() => go(async () => void ((await run(matchSupplierToTally({ supplierId: d.supplierId, leave: [...leave] }))).ok && done()))}>
            {busy ? "Matching…" : "Match to Tally"}
          </Button>
        </>
      }
    >
      <dl className="mb-3 grid grid-cols-3 gap-3 text-[13px]">
        <Sum label="Still to pay here" paise={here} />
        <Sum label="Owed in Tally" paise={d.owedPaise} />
        <Sum label="Not in Tally yet" paise={waiting} />
      </dl>
      <div className="max-h-[52vh] overflow-auto">
        <table className="w-full border-collapse">
          <Heads h={["Bill", "Purchased", ["Amount"], "Payments", ["Still to pay"], "Tally settles it"]} />
          <tbody>
            {shown.map((r) => (
              <tr key={r.id} className={cx("align-top", r.next && !leave.has(r.id) && "bg-brand-soft")}>
                <td className={cx(td, "max-w-[180px] overflow-hidden font-mono text-[12px] text-ellipsis text-brand-deep")} title={r.ref}>{r.ref}</td>
                <td className={td}>{r.date ? shortDateWithYear(r.date, d.booksFrom ?? r.date) : "—"}</td>
                <td className={cx(td, num, "font-[650] text-ink")}>{money(r.amountPaise)}</td>
                <td className={cx(td, "whitespace-normal")}>
                  {r.payments.map((p, i) => (
                    <div key={i} title={[p.reference, p.by].filter(Boolean).join(" · ") || undefined}>
                      {money(p.amountPaise)} on {shortDateWithYear(p.date, d.booksFrom ?? p.date)} <span className="text-muted">{p.source === "tally" ? "from Tally" : (p.by ?? "recorded here")}</span>
                    </div>
                  ))}
                  {r.next && !leave.has(r.id) ? (
                    <div className="font-medium text-brand-deep">
                      {r.next.length ? `Will be ${r.next.map((n) => `${money(n.amountPaise)} on ${shortDateWithYear(n.date, d.booksFrom ?? n.date)}`).join(", ")}` : "Tally’s payment will come off"}
                    </div>
                  ) : !r.payments.length ? (
                    <span className="text-muted">{r.waiting ? "Not in Tally yet" : "None"}</span>
                  ) : null}
                </td>
                <td className={cx(td, num, r.nowLeftPaise ? "font-[650] text-ink" : "text-muted")}>{r.nowLeftPaise ? money(r.nowLeftPaise) : "Paid"}</td>
                <td className={cx(td, "text-center")}>
                  <input type="checkbox" aria-label={`Let Tally settle ${r.ref}`} disabled={!may} checked={!leave.has(r.id)} onChange={() => flip(r.id)} className="h-[15px] w-[15px] accent-brand" />
                </td>
              </tr>
            ))}
            {shown.length === 0 ? (
              <tr>
                <td colSpan={6} className={cx(td, "py-6 text-center text-muted")}>{d.rows.length ? "Every bill is paid." : "MahekOne has no purchase bill from this supplier."}</td>
              </tr>
            ) : null}
          </tbody>
        </table>
      </div>
      {d.rows.length > shown.length || paidToo ? (
        <div className="mt-3">
          <Checkbox label="Show paid bills too" checked={paidToo} onChange={(e) => setPaidToo(e.target.checked)} />
        </div>
      ) : null}
    </Modal>
  );
}

function Sum({ label, paise }: { label: string; paise: number }) {
  return (
    <div>
      <dt className={small}>{label}</dt>
      <dd className="m-0 text-[17px] font-semibold text-ink tabular-nums">{money(paise)}</dd>
    </div>
  );
}
