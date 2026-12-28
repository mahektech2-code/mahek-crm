"use client";

import * as React from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { AllocationPicker, pickRequest, previewPick, startingPick, useOpenBills, type AllocationPick } from "@/components/payments/allocation-picker";
import { Modal } from "@/components/ui/modal";
import { Button, cx } from "@/components/ui/primitives";
import { useToast } from "@/components/ui/toast";
import { applyOnAccountAction, onAccountLedgerAction } from "@/lib/actions/accounts";
import { longDate, money } from "@/lib/format";
import type { OnAccountEntry, OnAccountHolder } from "@/lib/services/on-account-service";
import {
  Cell,
  Empty,
  HeadCell,
  MetricRow,
  Row,
  ScreenHeader,
  Table,
  plural,
} from "../parts";

/* ---------------------------------------------------------------------------
 * Money on account.
 *
 * Real, confirmed money that is simply not pointed at anything yet. It was
 * created and consumed silently — `allocate()` makes these lines and nothing
 * listed them — so a customer could carry a credit for months while appearing
 * on the collections worklist for a bill that credit would have settled.
 * ------------------------------------------------------------------------- */

export function OnAccountScreen({
  holders,
  canApply,
}: {
  holders: OnAccountHolder[];
  canApply: boolean;
}) {
  const router = useRouter();
  const [open, setOpen] = React.useState<{ holder: OnAccountHolder; apply: boolean } | null>(null);

  const total = holders.reduce((a, h) => a + h.amount, 0);

  return (
    <div className="px-6 pt-6 pb-12">
      <div className="w-full min-w-0">
        <ScreenHeader
          title="On account"
          subtitle="Money received against no bill. It is real, confirmed money — it is simply not pointed at anything yet."
        />

        <MetricRow
          metrics={[
            { label: "Held on account", value: money(total) },
            { label: "Customers", value: String(holders.length) },
          ]}
        />

        {holders.length === 0 ? (
          <Empty
            title="Nobody is holding a credit"
            body="Every payment received has been pointed at a bill. Money arrives here when a transfer is worth more than the bills it named, or lands before the bill exists."
          />
        ) : (
          <div className="overflow-hidden rounded-[6px] border border-line bg-surface">
            <Table
              minWidth={860}
              head={
                <>
                  <HeadCell>Customer</HeadCell>
                  <HeadCell align="right">On account</HeadCell>
                  <HeadCell>Owed</HeadCell>
                  <HeadCell>What to do with it</HeadCell>
                  <HeadCell />
                </>
              }
            >
              {holders.map((h, i) => {
                const can = Boolean(h.oldestOpenBillId) && canApply;
                const why = !canApply
                  ? "Only the accounts team can move money between bills"
                  : h.oldestOpenBillId
                    ? undefined
                    : "Nothing open to apply it to";
                return (
                  <Row key={h.customerId} striped={i % 2 === 1}>
                    <Cell className="font-medium text-ink">
                      <Link
                        href={`/accounts/ledger?customer=${h.customerId}`}
                        className="text-sm font-medium text-ink no-underline hover:text-brand"
                        title="The customer's ledger — every receipt behind this credit, with Edit and Reverse"
                      >
                        {h.customerName}
                      </Link>
                      <span className="mt-px block text-[13px] font-normal text-muted">
                        across {plural(h.receipts, "receipt")}
                      </span>
                    </Cell>
                    <Cell align="right" className="font-medium text-ink">
                      {money(h.amount)}
                    </Cell>
                    <Cell className={h.outstanding > 0 ? "text-danger" : "text-muted"}>
                      {h.outstanding > 0
                        ? `${money(h.outstanding)} still owed`
                        : "Nothing owed"}
                    </Cell>
                    <Cell className="text-muted">
                      {h.oldestOpenBillId
                        ? `${money(Math.min(h.amount, h.outstanding))} can go against open bills`
                        : "Offered against their next bill"}
                    </Cell>
                    <Cell align="right">
                      <span className="inline-flex items-center gap-2">
                      {/* A credit that is wrong — a mistyped figure, money on
                          the wrong customer — is fixed on the receipt that
                          made it, and the ledger is where the receipts are,
                          each with Edit payment and Reverse. */}
                      <Link
                        href={`/accounts/ledger?customer=${h.customerId}`}
                        className="h-7.5 rounded-[4px] border border-line-strong bg-surface px-3 text-[13px] leading-7 font-medium whitespace-nowrap text-body no-underline hover:bg-canvas"
                        title="Open the ledger to edit or reverse the receipt behind this credit"
                      >
                        Receipts
                      </Link>
                      <button
                        type="button"
                        onClick={() => setOpen({ holder: h, apply: false })}
                        className="h-7.5 cursor-pointer rounded-[4px] border border-line-strong bg-surface px-3 text-[13px] font-medium whitespace-nowrap text-body hover:bg-canvas"
                      >
                        Ledger
                      </button>
                      <button
                        type="button"
                        disabled={!can}
                        title={why}
                        onClick={() => setOpen({ holder: h, apply: true })}
                        className={cx(
                          "h-7.5 rounded-[4px] border px-3 text-[13px] font-medium whitespace-nowrap",
                          can
                            ? "cursor-pointer border-line-strong bg-surface text-body hover:bg-canvas"
                            : "cursor-not-allowed border-divider bg-surface text-line-strong",
                        )}
                      >
                        Apply to bills
                      </button>
                      </span>
                    </Cell>
                  </Row>
                );
              })}
            </Table>
          </div>
        )}
      </div>
      {open?.apply ? (
        <ApplyDialog
          key={open.holder.customerId}
          holder={open.holder}
          onClose={() => setOpen(null)}
          onDone={() => {
            setOpen(null);
            router.refresh();
          }}
        />
      ) : open ? (
        <LedgerDialog key={open.holder.customerId} holder={open.holder} onClose={() => setOpen(null)} />
      ) : null}
    </div>
  );
}

/** Four of the five options: it is on account already. */
const APPLY = ["oldest", "newest", "settle", "custom"] as const;

function ApplyDialog({ holder, onClose, onDone }: { holder: OnAccountHolder; onClose: () => void; onDone: () => void }) {
  const { run } = useToast();
  const read = useOpenBills(holder.customerId);
  const [pick, setPick] = React.useState<AllocationPick>(() => startingPick("oldest"));
  const [busy, go] = React.useTransition();
  const split = read ? previewPick(read.bills, holder.amount, pick, true) : null;
  const why = !split ? "Reading their open bills…" : (split.errors[0] ?? (split.allocated ? undefined : "Nothing open to apply it to"));
  return (
    <Modal
      open
      onClose={onClose}
      width={620}
      title={`Apply ${holder.customerName}’s ${money(holder.amount)}`}
      footer={
        <>
          <Button onClick={onClose}>Close</Button>
          <Button
            variant="primary"
            disabled={busy || !!why}
            title={why}
            onClick={() =>
              go(async () => {
                const { allocation, ...rest } = pickRequest(pick);
                if ((await run(applyOnAccountAction(holder.customerId, { mode: allocation, ...rest }))).ok) onDone();
              })
            }
          >
            {busy ? "Applying…" : split?.allocated ? `Apply ${money(split.allocated)}` : "Apply"}
          </Button>
        </>
      }
    >
      {read ? (
        <AllocationPicker bills={read.bills} amount={holder.amount} value={pick} onChange={setPick} allowOnAccount options={APPLY} leftOver="Stays on account" />
      ) : (
        <p className="m-0 text-sm text-muted">Reading their open bills…</p>
      )}
    </Modal>
  );
}

function LedgerDialog({ holder, onClose }: { holder: OnAccountHolder; onClose: () => void }) {
  const [rows, setRows] = React.useState<OnAccountEntry[] | { error: string } | null>(null);
  React.useEffect(() => {
    let live = true;
    onAccountLedgerAction(holder.customerId).then(
      (r) => live && setRows(r.ok ? r.data : { error: r.error }),
      () => live && setRows({ error: "Could not open it. Try again." }),
    );
    return () => {
      live = false;
    };
  }, [holder.customerId]);
  return (
    <Modal open onClose={onClose} width={720} title={`${holder.customerName} · ${money(holder.amount)} on account`} footer={<Button onClick={onClose}>Close</Button>}>
      {!rows ? (
        <p className="m-0 text-sm text-muted">Opening the ledger…</p>
      ) : "error" in rows ? (
        <p className="m-0 text-sm text-danger">{rows.error}</p>
      ) : (
        <div className="max-h-[52vh] overflow-y-auto">
          <Table
            minWidth={600}
            head={
              <>
                <HeadCell>Date</HeadCell>
                <HeadCell>What</HeadCell>
                <HeadCell>Reference or by whom</HeadCell>
                <HeadCell align="right">Held now</HeadCell>
                <HeadCell align="right">Applied</HeadCell>
              </>
            }
          >
            {rows.map((r, i) => (
              <Row key={i} striped={i % 2 === 1}>
                <Cell>{longDate(r.at)}</Cell>
                <Cell className="text-ink">{r.kind === "held" ? r.what : `Put against ${r.what}`}</Cell>
                <Cell className="text-muted">{r.detail ?? "—"}</Cell>
                <Cell align="right">{r.kind === "held" ? money(r.amount) : ""}</Cell>
                <Cell align="right">{r.kind === "applied" ? money(r.amount) : ""}</Cell>
              </Row>
            ))}
          </Table>
        </div>
      )}
    </Modal>
  );
}
