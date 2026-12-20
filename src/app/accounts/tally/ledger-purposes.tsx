"use client";

import * as React from "react";
import { Button, cx } from "@/components/ui/primitives";
import { useToast } from "@/components/ui/toast";
import { confirmTallyLedgers, type LedgerPurposeInput } from "@/lib/actions/tally";
import { LEDGER_KINDS, type LedgerKind } from "@/lib/tally/ledger-map";

type Row = { guid: string; name: string; group: string | null; payments: number; kind: LedgerKind; subcategory: string | null; confirmed: string | null };
type Sub = { code: string; name: string; category: string };
type Show = "waiting" | "pick" | "confirmed";

const th = "border-b border-line bg-[#fafbfc] px-3 py-[9px] text-left text-[11px] font-bold tracking-[0.06em] whitespace-nowrap text-muted uppercase";
const td = "border-b border-divider px-3 py-2 text-[12.8px] text-body";
const input = "h-8 rounded-[8px] border border-line bg-surface px-2 text-[12.5px] outline-none focus:border-brand disabled:opacity-60";

/** One list for both answers: an expense is picked by its subcategory, anything else by what it is. */
const valueOf = (r: { kind: string; subcategory: string | null }) => (r.kind === "expense" ? (r.subcategory ?? "") : r.kind === "unknown" ? "" : `kind:${r.kind}`);
const inputOf = (guid: string, v: string): LedgerPurposeInput => (v.startsWith("kind:") ? { guid, kind: v.slice(5), subcategory: null } : { guid, kind: "expense", subcategory: v });

/**
 * WHAT EACH TALLY LEDGER IS FOR. The suggestion is already picked; Confirm
 * keeps it. A confirmed ledger can still be changed, and every entry on it
 * follows.
 */
export function LedgerPurposes({ company, rows, subs, canConfirm }: { company: string; rows: Row[]; subs: Sub[]; canConfirm: boolean }) {
  const { run } = useToast();
  const [picked, setPicked] = React.useState<Record<string, string>>({});
  const [show, setShow] = React.useState<Show>("waiting");
  const [q, setQ] = React.useState("");
  const [busy, start] = React.useTransition();

  const chosen = (r: Row) => picked[r.guid] ?? valueOf(r);
  const groups: Record<Show, Row[]> = {
    waiting: rows.filter((r) => !r.confirmed && valueOf(r)),
    pick: rows.filter((r) => !r.confirmed && !valueOf(r)),
    confirmed: rows.filter((r) => r.confirmed),
  };
  const want = q.trim().toLowerCase();
  const shown = groups[show].filter((r) => !want || r.name.toLowerCase().includes(want) || (r.group ?? "").toLowerCase().includes(want));
  const ready = shown.filter((r) => chosen(r));
  const byCategory = new Map<string, Sub[]>();
  for (const s of subs) byCategory.set(s.category, [...(byCategory.get(s.category) ?? []), s]);

  const save = (list: Row[]) =>
    start(async () => {
      const res = await run(confirmTallyLedgers(company, list.map((r) => inputOf(r.guid, chosen(r)))));
      if (!res.ok) return;
      const saved = new Set(list.map((r) => r.guid));
      setPicked((p) => Object.fromEntries(Object.entries(p).filter(([guid]) => !saved.has(guid))));
    });
  const why = canConfirm ? undefined : "Only someone who records payments in Accounts can do this.";

  return (
    <div className="overflow-x-auto rounded-[12px] border border-line bg-surface">
      <div className="flex flex-wrap items-center gap-2 border-b border-divider px-3 py-2.5">
        {(
          [
            ["waiting", "Check these"],
            ["pick", "Needs an answer"],
            ["confirmed", "Confirmed"],
          ] as Array<[Show, string]>
        ).map(([k, label]) => (
          <button
            key={k}
            type="button"
            onClick={() => setShow(k)}
            className={cx("rounded-full border px-3 py-1 text-[12.5px] font-[650]", show === k ? "border-brand bg-[#f3f1ff] text-brand-deep" : "border-line text-muted hover:text-ink")}
          >
            {label} {groups[k].length}
          </button>
        ))}
        <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Ledger or group…" aria-label="Search ledgers" className={cx(input, "w-[220px]")} />
        {show === "waiting" && shown.length ? (
          <Button className="ml-auto" variant="primary" disabled={!canConfirm || busy} title={why} onClick={() => save(ready)}>
            Confirm all {ready.length}
          </Button>
        ) : null}
      </div>
      <table className="w-full border-collapse">
        <thead>
          <tr>
            <th className={th}>Tally ledger</th>
            <th className={cx(th, "text-right")}>Bank and cash entries</th>
            <th className={th}>What it is for</th>
            <th className={th} />
          </tr>
        </thead>
        <tbody>
          {shown.map((r) => {
            const v = chosen(r);
            return (
              <tr key={r.guid}>
                <td className={td}>
                  <b className="font-[650] text-ink">{r.name}</b>
                  <div className="text-[11.5px] text-muted">{r.group}</div>
                </td>
                <td className={cx(td, "text-right tabular-nums")}>{r.payments || "—"}</td>
                <td className={td}>
                  <select
                    aria-label={`What ${r.name} is for`}
                    value={v}
                    disabled={!canConfirm || busy}
                    title={why}
                    onChange={(e) => setPicked((p) => ({ ...p, [r.guid]: e.target.value }))}
                    className={cx(input, "w-full max-w-[360px]", !v && "border-warn")}
                  >
                    <option value="" disabled>
                      Choose…
                    </option>
                    <optgroup label="Not an expense">
                      {(Object.keys(LEDGER_KINDS) as LedgerKind[])
                        .filter((k) => !["expense", "unknown", "money"].includes(k))
                        .map((k) => (
                          <option key={k} value={`kind:${k}`}>
                            {LEDGER_KINDS[k]}
                          </option>
                        ))}
                    </optgroup>
                    {[...byCategory].map(([category, list]) => (
                      <optgroup key={category} label={category}>
                        {list.map((s) => (
                          <option key={s.code} value={s.code}>
                            {s.name}
                          </option>
                        ))}
                      </optgroup>
                    ))}
                  </select>
                </td>
                <td className={cx(td, "whitespace-nowrap")}>
                  {r.confirmed && v === valueOf(r) ? (
                    <span className="text-[11.5px] text-muted">{r.confirmed}</span>
                  ) : (
                    <Button size="sm" disabled={!canConfirm || busy || !v} title={why ?? (v ? undefined : "Choose what it is for first.")} onClick={() => save([r])}>
                      {r.confirmed ? "Save" : "Confirm"}
                    </Button>
                  )}
                </td>
              </tr>
            );
          })}
          {shown.length === 0 ? (
            <tr>
              <td className={cx(td, "py-6 text-center text-muted")} colSpan={4}>
                Nothing here.
              </td>
            </tr>
          ) : null}
        </tbody>
      </table>
    </div>
  );
}
