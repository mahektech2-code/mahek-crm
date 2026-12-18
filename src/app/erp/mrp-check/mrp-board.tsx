"use client";

import * as React from "react";
import Link from "next/link";
import { Button, Input, Th, Td, Tr, buttonClass, cx } from "@/components/ui/primitives";
import { fd, nf } from "@/lib/erp/ui";
import type { MrpBoardOrder } from "@/lib/erp/screens/order-hub";
import { clock } from "@/lib/format";
import { PRODUCTION_MODES, type ProductionMode } from "@/lib/erp/engines/order-hub";
import { BoardHeader, BoardTabs, Pill } from "../_ui/board";
import type { ActionSpec } from "@/lib/erp/ui";
import { useErpUi } from "../_ui/erp-ui";
import { useKit } from "../_ui/kit";
import { Eyebrow } from "../_ui/look";

/* ---------------------------------------------------------------------------
 * THE MRP CHECK BOARD: the orders waiting for the Production Head on the left,
 * the chosen one's answer on the right. Clear for production and Hold are the
 * MRP list's own actions on the server (`mrpActions`). The On hold tab lists
 * the production holds, and Release clears an order straight to Under Process.
 * ------------------------------------------------------------------------- */

const SCREEN = "mrpCheck";

/** An order on the MRP check's On hold tab. Release clears it straight to Under Process. */
export type MrpHoldRow = { id: string; title: string; reason: string; note: string | null; held: string; internal: boolean; release: ActionSpec | null };

/** A cleared order left for later, on the Scheduled tab. */
export type MrpScheduledRow = { id: string; title: string; goods: string; due: string | null; cleared: string; start: ActionSpec | null };

type MrpTab = "pending" | "scheduled" | "hold";

export function MrpBoard({
  orders,
  scheduled,
  holds,
  initialTab,
  initialOpen,
  orderLinks,
  toHoldHref,
  readOnly,
}: {
  orders: MrpBoardOrder[];
  scheduled: MrpScheduledRow[];
  holds: MrpHoldRow[];
  initialTab: MrpTab;
  initialOpen: string | null;
  orderLinks: Record<number, string>;
  toHoldHref: string;
  readOnly: boolean;
}) {
  const [openId, setOpenId] = React.useState<string | null>(initialOpen ?? orders.find((o) => !o.held)?.id ?? orders[0]?.id ?? null);
  const open = orders.find((o) => o.id === openId) ?? null;
  const [tab, setTab] = React.useState<MrpTab>(initialTab);
  const tabs = (
    <BoardTabs<MrpTab>
      value={tab}
      onChange={setTab}
      tabs={[
        { key: "pending", label: "Pending checks", count: orders.length },
        { key: "scheduled", label: "Scheduled", count: scheduled.length },
        { key: "hold", label: "On hold", count: holds.length },
      ]}
    />
  );
  if (tab === "hold") return <MrpHolds holds={holds} tabs={tabs} readOnly={readOnly} />;
  if (tab === "scheduled") return <MrpScheduled rows={scheduled} tabs={tabs} readOnly={readOnly} />;
  return (
    <div className="flex min-h-full flex-col">
      <div className="px-6 pt-6">{tabs}</div>
    <div className="flex min-h-0 flex-1">
      <aside className="w-[290px] flex-none border-r border-line bg-surface">
        <div className="px-4 pt-6 pb-3">
          <div role="heading" aria-level={1} className="text-lg leading-7 font-semibold text-ink">
            MRP check
          </div>
          <span className="text-meta text-body">Approved by accounts, waiting for you</span>
        </div>
        {orders.length ? (
          <ul>
            {orders.map((o) => {
              const on = o.id === openId;
              return (
                <li key={o.id}>
                  <button
                    type="button"
                    onClick={() => setOpenId(o.id)}
                    className={cx("block w-full cursor-pointer border-b border-l-[3px] border-b-divider px-4 py-3 text-left", on ? "border-l-success bg-success-soft/60" : "border-l-transparent hover:bg-canvas")}
                  >
                    <span className="block text-sm font-semibold text-ink">
                      Order {o.orderNo} · {o.party}
                    </span>
                    <span className="block text-meta text-muted">
                      {nf(o.litres)} L{o.accountsAt ? ` · accounts approved ${clock(new Date(o.accountsAt))}` : ""}
                    </span>
                    <span className={cx("block text-sm font-medium", o.verdict.tone === "short" ? "text-danger" : "text-success")}>{o.verdict.text}</span>
                  </button>
                </li>
              );
            })}
          </ul>
        ) : (
          <p className="px-4 py-6 text-sm text-muted">Nothing waiting. An order comes here once Accounts approve it.</p>
        )}
      </aside>
      <div className="min-w-0 flex-1 px-6 pt-6 pb-10">
        {open ? <MrpDetail key={open.id} o={open} orderHref={orderLinks[open.orderNo]} toHoldHref={toHoldHref} readOnly={readOnly} /> : null}
      </div>
    </div>
    </div>
  );
}

function MrpScheduled({ rows, tabs, readOnly }: { rows: MrpScheduledRow[]; tabs: React.ReactNode; readOnly: boolean }) {
  const ui = useErpUi();
  return (
    <div className="px-6 pt-6 pb-10">
      {tabs}
      {rows.length ? (
        <ul className="divide-y divide-divider rounded-card border border-line bg-surface">
          {rows.map((r) => (
            <li key={r.id} className="flex flex-wrap items-center gap-3 px-4 py-3">
              <span className="min-w-0 flex-1">
                <span className="block text-sm font-semibold text-ink">{r.title}</span>
                <span className="block text-meta whitespace-pre-line text-body">{r.goods}</span>
                <span className="block text-meta text-muted">
                  {[r.due ? `due ${fd(r.due)}` : "", r.cleared ? `cleared ${r.cleared}` : ""].filter(Boolean).join(" · ")}
                </span>
              </span>
              {r.start && !readOnly ? (
                <Button variant="success" size="sm" disabled={!!r.start.why} title={r.start.why || undefined} onClick={() => ui.act("mrpScheduled", r.start!, r.id)}>
                  Move to Under Process
                </Button>
              ) : null}
            </li>
          ))}
        </ul>
      ) : (
        <p className="rounded-card border border-line bg-surface px-5 py-10 text-center text-sm text-muted">Nothing scheduled for later.</p>
      )}
      <p className="mt-3 text-meta text-muted">These stay off the day&apos;s production plan until you move them to Under Process.</p>
    </div>
  );
}

function MrpHolds({ holds, tabs, readOnly }: { holds: MrpHoldRow[]; tabs: React.ReactNode; readOnly: boolean }) {
  const ui = useErpUi();
  return (
    <div className="px-6 pt-6 pb-10">
      {tabs}
      {holds.length ? (
        <ul className="divide-y divide-divider rounded-card border border-line bg-surface">
          {holds.map((h) => (
            <li key={h.id} className="flex flex-wrap items-center gap-3 px-4 py-3">
              <span className="min-w-0 flex-1">
                <span className="block text-sm font-semibold text-ink">{h.title}</span>
                <span className="block text-meta text-body">
                  {h.reason}
                  {h.note ? ` · ${h.note}` : ""} · {h.held}
                </span>
              </span>
              {h.internal ? <Pill tone="muted">Internal</Pill> : null}
              {h.release && !readOnly ? (
                <Button variant="success" size="sm" disabled={!!h.release.why} title={h.release.why || undefined} onClick={() => ui.act("mrpHold", h.release!, h.id)}>
                  Release
                </Button>
              ) : null}
            </li>
          ))}
        </ul>
      ) : (
        <p className="rounded-card border border-line bg-surface px-5 py-10 text-center text-sm text-muted">Nothing on hold.</p>
      )}
      <p className="mt-3 text-meta text-muted">Release clears an order: it goes straight to Under Process, and the person who took it is told.</p>
    </div>
  );
}

function MrpDetail({ o, orderHref, toHoldHref, readOnly }: { o: MrpBoardOrder; orderHref: string; toHoldHref: string; readOnly: boolean }) {
  const ui = useErpUi();
  const kit = useKit();
  const [mode, setMode] = React.useState<ProductionMode | null>(null);
  const [note, setNote] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const clear = o.actions.find((a) => a.id === "clear");
  const hold = o.actions.find((a) => a.id === "hold");

  async function doClear() {
    setBusy(true);
    try {
      const res = await kit.runAction(SCREEN, "clear", o.id, { capacity: mode ?? "", note });
      if (res.ok) ui.toast(res.message ?? "Cleared");
      else ui.toast(res.fieldErrors?.[0]?.message ?? res.error, "error");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-5">
      <BoardHeader
        title={`Order ${o.orderNo}`}
        sub={[o.toNo ? `from TO-${o.toNo}` : null, o.party, o.dispatchOn ? `due ${fd(o.dispatchOn)}` : null].filter(Boolean).join(" · ")}
        actions={
          <Link href={orderHref} className={buttonClass({ variant: "secondary" })}>
            Edit order
          </Link>
        }
      />
      {o.held ? (
        <div className="rounded-card bg-danger-soft px-4 py-3 text-sm text-danger">
          On hold · {o.held.department}: {o.held.reason}
          {o.held.note ? ` — ${o.held.note}` : ""}.{" "}
          <Link href={toHoldHref} className="font-medium underline">
            Open To Hold
          </Link>
        </div>
      ) : null}

      <section>
        <Eyebrow className="mb-2">1 · Finished goods</Eyebrow>
        <div className="overflow-hidden rounded-card border border-line bg-surface">
          <table className="w-full">
            <thead>
              <tr>
                <Th>Product</Th>
                <Th align="right">Needed</Th>
                <Th align="right">On shelf (free)</Th>
                <Th align="right">To make</Th>
                <Th>Base in tank</Th>
              </tr>
            </thead>
            <tbody>
              {o.goods.map((g, i) => (
                <Tr key={i}>
                  <Td className="text-ink">{g.sku}</Td>
                  <Td align="right" className="text-ink">
                    {g.need}
                  </Td>
                  <Td align="right" className="text-ink">
                    {g.onShelf}
                  </Td>
                  <Td align="right" className="text-ink">
                    {g.toMake}
                  </Td>
                  <Td className={cx("font-medium", g.base.tone === "short" ? "text-danger" : g.base.tone === "ok" ? "text-success" : "text-muted")}>{g.base.text}</Td>
                </Tr>
              ))}
            </tbody>
          </table>
        </div>
        {o.unknown.length ? <p className="mt-2 text-meta text-muted">{o.unknown.join(", ")}: the product names no base, so its making cannot be checked.</p> : null}
      </section>

      {o.materials.length ? (
        <section>
          <Eyebrow className="mb-2">2 · {o.batchLine ?? "Materials"}</Eyebrow>
          <div className="overflow-hidden rounded-card border border-line bg-surface">
            <table className="w-full">
              <thead>
                <tr>
                  <Th>Material</Th>
                  <Th align="right">Needed</Th>
                  <Th align="right">In stock</Th>
                  <Th>Answer</Th>
                </tr>
              </thead>
              <tbody>
                {o.materials.map((m, i) => (
                  <Tr key={i}>
                    <Td className="text-ink">{m.name}</Td>
                    <Td align="right" className="text-ink">
                      {m.need}
                    </Td>
                    <Td align="right" className="text-ink">
                      {m.stock}
                    </Td>
                    <Td className={cx("font-medium", m.short ? "text-danger" : "text-success")}>{m.answer}</Td>
                  </Tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      ) : null}

      {!o.held && !readOnly ? (
        <>
          <div className="grid gap-4 md:grid-cols-2">
            <div className="rounded-card border border-line bg-surface px-4 py-3.5">
              <Eyebrow className="mb-2 flex items-center gap-2">
                {o.materials.length ? "3" : "2"} · Capacity
              </Eyebrow>
              <div role="radiogroup" aria-label="Capacity" className="grid gap-2">
                {PRODUCTION_MODES.map((m) => (
                  <label key={m.code} className="flex cursor-pointer items-start gap-2.5 text-sm text-ink">
                    <input type="radio" name={`mode-${o.id}`} className="mt-1 accent-brand" checked={mode === m.code} onChange={() => setMode(m.code)} />
                    <span>
                      <span className="block font-semibold">{m.label}</span>
                      <span className="block text-meta text-muted">{m.hint}</span>
                    </span>
                  </label>
                ))}
              </div>
            </div>
            <div className="rounded-card border border-line bg-surface px-4 py-3.5">
              <Eyebrow className="mb-2">Note</Eyebrow>
              <Input value={note} onChange={(e) => setNote(e.target.value)} placeholder={o.materials.some((m) => m.short) ? "When the short material arrives" : "Optional"} />
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <span className="text-meta text-muted">Clear even with a shortage when you know it will arrive. It is recorded.</span>
            <span className="ml-auto flex gap-2">
              {hold ? (
                <Button variant="dangerOutline" disabled={!!hold.why} title={hold.why || undefined} onClick={() => ui.act(SCREEN, hold, o.id)}>
                  Hold
                </Button>
              ) : null}
              {clear ? (
                <Button variant="success" disabled={busy || !mode || !!clear.why} title={clear.why || (!mode ? "Pick when the floor can start" : undefined)} onClick={doClear}>
                  {busy ? "Clearing…" : "Clear"}
                </Button>
              ) : null}
            </span>
          </div>
        </>
      ) : null}
    </div>
  );
}
