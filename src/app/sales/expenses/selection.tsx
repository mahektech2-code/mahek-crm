"use client";

import React from "react";
import { useRouter } from "next/navigation";
import { approveExpenses } from "@/lib/actions/sales";
import { Button } from "@/components/console/parts";
import { Modal } from "@/components/ui/overlays";
import { checkboxClass } from "@/components/ui/primitives";
import { plural } from "@/components/console/words";
import { downloadCsv, toCsv } from "@/lib/csv";
import { inrExact } from "./labels";

/**
 * Ticking rows on the Expenses table.
 *
 * The table stays server-rendered; only the boxes and the bar above it are
 * client. A tick is offered on every row — export works for all of them — and
 * Approve reaches only the ticked rows still waiting, because an allowance and
 * a decided expense have nothing left to approve.
 */
export type SelectableRow = {
  id: string;
  who: string;
  day: string;
  what: string;
  claimedPaise: number;
  status: string;
  pending: boolean;
  overPolicy: boolean;
};

const Selection = React.createContext<{
  rows: SelectableRow[];
  picked: Set<string>;
  toggle: (id: string) => void;
  setAll: (on: boolean) => void;
} | null>(null);

function useSelection() {
  const s = React.useContext(Selection);
  if (!s) throw new Error("Selection is used outside SelectableExpenses");
  return s;
}

export function SelectableExpenses({
  rows,
  canDecide,
  children,
}: {
  rows: SelectableRow[];
  canDecide: boolean;
  children: React.ReactNode;
}) {
  const [ids, setIds] = React.useState<Set<string>>(new Set());
  /* Only what is still on the screen counts as ticked. */
  const picked = new Set(rows.filter((r) => ids.has(r.id)).map((r) => r.id));
  const toggle = (id: string) =>
    setIds((was) => {
      const next = new Set(was);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  const setAll = (on: boolean) => setIds(new Set(on ? rows.map((r) => r.id) : []));

  return (
    <Selection.Provider value={{ rows, picked, toggle, setAll }}>
      <SelectionBar canDecide={canDecide} />
      <div className="[&_tbody_tr:has(input:checked)]:bg-brand-soft">{children}</div>
    </Selection.Provider>
  );
}

export function SelectBox({ id, label }: { id: string; label: string }) {
  const { picked, toggle } = useSelection();
  return (
    <input
      type="checkbox"
      className={checkboxClass}
      aria-label={label}
      checked={picked.has(id)}
      onChange={() => toggle(id)}
    />
  );
}

export function SelectAllBox() {
  const { rows, picked, setAll } = useSelection();
  const all = rows.length > 0 && picked.size === rows.length;
  const some = picked.size > 0 && !all;
  return (
    <input
      type="checkbox"
      className={checkboxClass}
      aria-label="Select every row"
      ref={(el) => {
        if (el) el.indeterminate = some;
      }}
      checked={all}
      onChange={() => setAll(!all)}
    />
  );
}

function SelectionBar({ canDecide }: { canDecide: boolean }) {
  const { rows, picked, setAll } = useSelection();
  const router = useRouter();
  const [confirm, setConfirm] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  if (!picked.size) return null;

  const chosen = rows.filter((r) => picked.has(r.id));
  const waiting = chosen.filter((r) => r.pending);
  const over = waiting.filter((r) => r.overPolicy).length;
  const sum = (list: SelectableRow[]) => list.reduce((n, r) => n + r.claimedPaise, 0);

  const exportCsv = () =>
    downloadCsv(
      "expenses",
      toCsv(
        ["Salesman", "Day", "What", "Amount (Rs)", "Status"],
        chosen.map((r) => [r.who, r.day, r.what, (r.claimedPaise / 100).toFixed(2), r.status]),
      ),
    );

  const approve = async () => {
    setBusy(true);
    setError(null);
    const r = await approveExpenses({ expenseIds: waiting.map((w) => w.id) });
    setBusy(false);
    router.refresh();
    if (!r.ok) {
      setError(r.error ?? "That did not save.");
      return;
    }
    setConfirm(false);
    setAll(false);
  };

  return (
    <div className="mb-3 flex flex-wrap items-center gap-3 rounded-card border border-brand bg-brand-soft px-4 py-2">
      <span className="text-sm font-semibold text-ink">{plural(chosen.length, "row")} selected</span>
      <span className="text-sm text-body tabular-nums">{inrExact(sum(chosen))}</span>
      <span className="ml-auto flex flex-wrap items-center gap-2">
        {canDecide && waiting.length ? (
          <Button
            tone="primary"
            size="sm"
            onClick={() => {
              setError(null);
              setConfirm(true);
            }}
          >
            Approve {waiting.length}
          </Button>
        ) : null}
        <Button size="sm" onClick={exportCsv}>
          Export CSV
        </Button>
        <Button size="sm" tone="quiet" onClick={() => setAll(false)}>
          Clear
        </Button>
      </span>

      <Modal
        open={confirm}
        onClose={() => setConfirm(false)}
        title={`Approve ${plural(waiting.length, "expense")}?`}
        width={440}
      >
        <p className="text-sm text-body">
          {inrExact(sum(waiting))} as logged. Each salesman is told.
          {over ? ` ${over} of these ${over === 1 ? "is" : "are"} over the policy.` : ""}
        </p>
        {error ? <p className="mt-2 text-[13px] text-danger">{error}</p> : null}
        <div className="mt-4 flex justify-end gap-2">
          <Button tone="quiet" onClick={() => setConfirm(false)}>
            Cancel
          </Button>
          <Button tone="primary" disabled={busy} onClick={() => void approve()}>
            {busy ? "Saving…" : "Approve"}
          </Button>
        </div>
      </Modal>
    </div>
  );
}
