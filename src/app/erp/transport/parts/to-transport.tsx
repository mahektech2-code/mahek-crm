"use client";

import { useMemo, useState } from "react";
import { Button, Card, checkboxClass, controlClass, cx } from "@/components/ui/primitives";
import { Badge } from "../../_ui/badge";
import { gridHeadClass, LinkButton, SubTitle } from "../../_ui/look";
import { erpLogisticsAtTransport, erpLogisticsDeliveredBy, erpLogisticsDue, erpLogisticsPackages, erpLogisticsReachAsk } from "@/lib/actions/erp-logistics";
import { addDays, MAHEK_VEHICLE, shortDay } from "@/lib/erp/engines/logistics";
import type { Consignment, ReachRequest } from "@/lib/erp/logistics";
import { BillRef, CallLink, DuePill, Empty, plural, sumLitres, sumPackages, useAct, useTicks, vehicleWords } from "./common";
import { cleanWhole, stamp } from "@/lib/format";
import { nf } from "@/lib/erp/ui";

/**
 * STEP 1 AND 2. Bills that have left the factory and are on their way to the
 * transporter's godown at Bhiwandi, grouped by transporter — the way the team
 * follows them, one call per transporter. Say when each will reach (today,
 * tomorrow, a day), confirm the box count, and mark it reached when the
 * transporter has it; it then waits for its LR on the LR desk.
 */
export function ToTransport({ rows, asks = [], today, canWrite }: { rows: Consignment[]; asks?: ReachRequest[]; today: string; canWrite: boolean }) {
  const { run, pending } = useAct();
  const { ticked, toggle, setMany, clear } = useTicks();
  const [day, setDay] = useState(addDays(today, 2));

  const groups = useMemo(() => {
    const m = new Map<string, Consignment[]>();
    for (const r of rows) m.set(r.transporter ?? "No transporter named", [...(m.get(r.transporter ?? "No transporter named") ?? []), r]);
    return [...m.entries()].sort((a, b) => b[1].length - a[1].length);
  }, [rows]);

  const sel = [...ticked].filter((id) => rows.some((r) => r.id === id));
  const due = (d: string) => run(() => erpLogisticsDue(sel, d), (r) => r.ok && clear());
  const reached = (ids: string[]) => run(() => erpLogisticsAtTransport(ids), (r) => r.ok && clear());

  if (!rows.length && !asks.length) return <Card><Empty>Nothing is on its way to a transporter. A bill appears here the moment it is dispatch-verified.</Empty></Card>;

  return (
    <div className="space-y-5">
      {asks.length ? <ReachAsks asks={asks} canWrite={canWrite} /> : null}
      {canWrite ? (
        <div className={cx("sticky top-0 z-10 flex flex-wrap items-center gap-2 rounded-card border px-4 py-2.5", sel.length ? "border-brand bg-brand-soft" : "border-line bg-surface")}>
          <span className="mr-2 text-sm font-medium text-ink">{sel.length ? `${plural(sel.length, "bill")} ticked` : "Tick bills to plan them"}</span>
          <Button size="sm" disabled={!sel.length || pending} onClick={() => due(today)}>
            Reaches today
          </Button>
          <Button size="sm" disabled={!sel.length || pending} onClick={() => due(addDays(today, 1))}>
            Reaches tomorrow
          </Button>
          <span className="flex items-center gap-1">
            <span className="w-36">
              <input type="date" value={day} min={today} onChange={(e) => setDay(e.target.value)} className={controlClass({ className: "h-8.5" })} />
            </span>
            <Button size="sm" disabled={!sel.length || pending || !day} onClick={() => due(day)}>
              Set day
            </Button>
          </span>
          <span className="mx-1 h-5 w-px bg-line" />
          <Button size="sm" variant="primary" disabled={!sel.length || pending} onClick={() => reached(sel)}>
            Reached transporter
          </Button>
          <Button size="sm" variant="ghost" disabled={!sel.length || pending} onClick={() => run(() => erpLogisticsDeliveredBy(sel, MAHEK_VEHICLE), (r) => r.ok && clear())} title="These go in our own vehicle instead — no LR; the customer-signed copy closes them">
            Send in a Mahek Vehicle
          </Button>
          {sel.length ? (
            <LinkButton tone="muted" className="ml-auto text-meta" onClick={clear}>
              Clear
            </LinkButton>
          ) : null}
        </div>
      ) : null}

      {groups.map(([transporter, bills]) => {
        const ids = bills.map((b) => b.id);
        const all = ids.every((id) => ticked.has(id));
        const boxes = sumPackages(bills);
        const dueToday = bills.filter((b) => b.transportDueOn && b.transportDueOn <= today).length;
        return (
          <Card key={transporter} className="overflow-clip">
            <div className="flex flex-wrap items-center gap-3 border-b border-divider bg-canvas px-4 py-2.5">
              {canWrite ? <input type="checkbox" checked={all} onChange={() => setMany(ids, !all)} className={checkboxClass} aria-label={`Tick every bill for ${transporter}`} /> : null}
              <div className="min-w-0">
                <SubTitle className="mb-0">{transporter}</SubTitle>
                <div className="text-meta text-muted">
                  {plural(bills.length, "bill")} · {boxes != null ? plural(boxes, "box", "boxes") : "boxes not counted"} · {nf(sumLitres(bills))} L{dueToday ? ` · ${dueToday} due today or late` : ""}
                </div>
              </div>
              <div className="ml-auto flex items-center gap-3">
                <CallLink phone={bills[0].transporterPhone} name={bills[0].transporter} />
                {canWrite ? (
                  <Button size="sm" disabled={pending} onClick={() => reached(ids)}>
                    All reached
                  </Button>
                ) : null}
              </div>
            </div>
            <div className={cx("grid grid-cols-[28px_minmax(120px,1fr)_minmax(160px,1.6fr)_110px_96px_90px_130px] gap-3 px-4 py-1.5", gridHeadClass)}>
              <span />
              <span>Bill</span>
              <span>Goes to</span>
              <span>Left factory</span>
              <span>Boxes</span>
              <span>Litres</span>
              <span>Reaches transporter</span>
            </div>
            {bills.map((b) => (
              <div key={b.id} className={cx("grid grid-cols-[28px_minmax(120px,1fr)_minmax(160px,1.6fr)_110px_96px_90px_130px] items-center gap-3 border-b border-divider px-4 py-2 text-sm last:border-0", ticked.has(b.id) && "bg-brand-soft/40")}>
                {canWrite ? <input type="checkbox" checked={ticked.has(b.id)} onChange={() => toggle(b.id)} className={checkboxClass} aria-label={`Tick ${b.billNo ?? b.orderNo}`} /> : <span />}
                <span className="min-w-0">
                  <BillRef c={b} />
                  <span className="block truncate text-meta text-muted">Order {b.orderNo}{b.godown ? ` · ${b.godown}` : ""}</span>
                  <span className={cx("block truncate text-2xs", b.vehicleNo ? "text-muted" : "text-warn")}>{vehicleWords(b)}</span>
                </span>
                <span className="min-w-0">
                  <span className="block truncate font-medium text-ink">{b.party}</span>
                  <span className="block truncate text-meta text-muted">{b.area ?? b.partyCity ?? "—"}{b.deliveryParty !== b.party ? ` · delivered to ${b.deliveryParty}` : ""}</span>
                </span>
                <span className="text-meta text-body">{b.billDate ? shortDay(b.billDate) : "—"}</span>
                <span>{canWrite ? <BoxInput id={b.id} value={b.packages} /> : (b.packages ?? "—")}</span>
                <span className="tabular-nums text-meta">{b.litres == null ? "—" : nf(b.litres)}</span>
                <span>{b.transportDueOn ? <DuePill day={b.transportDueOn} today={today} /> : <Badge label="Not planned" tone="muted" />}</span>
              </div>
            ))}
          </Card>
        );
      })}
    </div>
  );
}

/** The box count, saved when the person leaves the box. */
export function BoxInput({ id, value }: { id: string; value: number | null }) {
  const { run, pending } = useAct();
  const [v, setV] = useState(value == null ? "" : String(value));
  const save = () => {
    const n = v.trim() === "" ? null : Number(v);
    if (n === value || (n != null && !Number.isFinite(n))) return;
    void run(() => erpLogisticsPackages(id, n));
  };
  return (
    <span className="block w-16">
      <input
      value={v}
      inputMode="numeric"
      disabled={pending}
      onChange={(e) => setV(cleanWhole(e.target.value))}
      onBlur={save}
      onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
      className={controlClass({ className: "h-8.5 tabular-nums" })}
      aria-label="Boxes"
      />
    </span>
  );
}

const mapHref = (lat: number, lng: number) => `https://www.google.com/maps?q=${lat.toFixed(6)},${lng.toFixed(6)}`;
const metres = (m: number) => (m < 1000 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(1)} km`);

/**
 * Loaders standing at a transporter's godown whose phone said "not there" —
 * further than the radius from its pin, or a godown nobody had pinned. The
 * desk looks at the two places on a map and decides: the loader was right and
 * the pin moves (the bills are marked), the bills reached but the pin stays,
 * or neither.
 */
function ReachAsks({ asks, canWrite }: { asks: ReachRequest[]; canWrite: boolean }) {
  const { run, pending } = useAct();
  const answer = (id: string, d: "pin_and_mark" | "mark" | "dismiss") => run(() => erpLogisticsReachAsk(id, d));
  return (
    <Card className="overflow-clip border-warn-line">
      <div className="border-b border-divider bg-warn-soft px-4 py-2.5">
        <SubTitle className="mb-0">Loaders asking from a transporter&apos;s godown</SubTitle>
        <div className="text-meta text-muted">The factory app would not let them mark these reached: the phone was not within reach of the godown&apos;s pin. Check the two places, then decide.</div>
      </div>
      {asks.map((a) => {
        const waiting = a.bills.filter((b) => b.waiting);
        return (
          <div key={a.id} className="flex flex-wrap items-start gap-4 border-b border-divider px-4 py-3 last:border-0">
            <div className="min-w-0 flex-1 space-y-1">
              <div className="text-sm font-medium text-ink">
                {a.transporter}
                {a.godown ? <span className="text-muted"> · {a.godown}</span> : null}
              </div>
              <div className="text-meta text-body">
                {a.by} · {stamp(a.at)} ·{" "}
                {a.distanceM != null ? `${metres(a.distanceM)} from the pin` : "no pin to compare with"} · GPS ±{Math.round(a.accuracyM)} m
              </div>
              {a.note ? <div className="text-meta text-body">&ldquo;{a.note}&rdquo;</div> : null}
              <div className="text-meta text-muted">
                {waiting.length ? waiting.map((b) => `${b.billNo ?? `Order ${b.orderNo}`} · ${b.party}`).join(", ") : "Its bills have already moved on."}
              </div>
              <div className="flex gap-3 text-meta">
                <a className="text-brand underline-offset-2 hover:underline" href={mapHref(a.lat, a.lng)} target="_blank" rel="noreferrer">Where the phone was</a>
                {a.godownPin ? <a className="text-brand underline-offset-2 hover:underline" href={mapHref(a.godownPin.lat, a.godownPin.lng)} target="_blank" rel="noreferrer">Where the pin is</a> : null}
              </div>
            </div>
            {canWrite ? (
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  size="sm"
                  variant="primary"
                  disabled={pending || !a.transporterId}
                  title={a.transporterId ? "The loader is right: the pin moves to where the phone was, and the bills are marked reached" : "Not on Transporters yet, so there is no godown to pin — add it there first"}
                  onClick={() => answer(a.id, "pin_and_mark")}
                >
                  Move pin here &amp; mark reached
                </Button>
                <Button size="sm" disabled={pending || !waiting.length} title={waiting.length ? "The bills reached; the pin stays where it is" : "Nothing left to mark"} onClick={() => answer(a.id, "mark")}>
                  Mark reached only
                </Button>
                <Button size="sm" variant="ghost" disabled={pending} onClick={() => answer(a.id, "dismiss")}>
                  Set aside
                </Button>
              </div>
            ) : null}
          </div>
        );
      })}
    </Card>
  );
}
