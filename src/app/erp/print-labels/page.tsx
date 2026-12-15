import { NavLink } from "@/components/shell/nav-link";
import { redirect } from "next/navigation";
import { getConfig } from "@/lib/config/store";
import { erpContext } from "@/lib/erp/access";
import { copiesOf, LABEL_MM, MAX_COPIES, PRINTABLE_UNIT_STATUSES, unitEventWord, type LabelKind } from "@/lib/erp/engines/labels";
import { UNIT_STATUS_LABEL, type UnitStatus } from "@/lib/erp/engines/trace";
import { boxHistory, boxLabels, dispatchLabels, type BoxEvent, type BoxLabelRow, purchaseLabel, sfgLabel, unlabelledStock, type Unlabelled } from "@/lib/erp/label-data";
import type { PrinterSetup } from "@/lib/erp/engines/tspl";
import { erpDispatchHref, erpLabelsHref, erpTraceHref, orderTraceCode } from "@/lib/erp/trace-links";
import { stamp } from "@/lib/format";
import { Badge, Button, Input } from "@/components/ui/primitives";
import { Page } from "../_ui/page-head";
import { linkClass, SectionTitle, toggleClass } from "../_ui/look";
import { LABEL_CSS } from "./label-css";
import { BoxLabelView, DispatchLabelView, PurchaseLabelView, SfgLabelView } from "./labels";
import { GiveIds } from "./give-ids";
import { LabelPrinter } from "./printer";

/**
 * EVERY LABEL THE ERP PRINTS, drawn from the record rather than typed: the
 * label printer never receives free text.
 *
 *   ?batch=FP40NA     box labels, 50 × 50 mm — the boxes of a packing batch
 *                     that are still here (one packed before box ids is
 *                     offered ids for the boxes still in stock, which is what
 *                     it then prints). &all=1 adds the rest of the batch as a
 *                     read-only record — status, order and history of every
 *                     box that has left — and prints none of it
 *   ?lot=FG12NA       box labels for the labelled loose units of an FG lot
 *                     (and cans still unlabelled are offered ids)
 *   ?ids=BX-…,BX-…    box labels for a selection
 *   ?sfg=12ASTOL1     the SFG lot's label, 80 × 80 mm (&godown= picks the godown)
 *   ?purchase=<id>    the purchased lot's label, 80 × 80 mm, one per drum
 *   ?purchases=a,b    several lots' drum labels in one print, each one a drum
 *                     — what Drum labels' "Print n labels" opens
 *   ?order=1256       dispatch labels, 80 × 80 mm — one per box or can on
 *                     every line of the order
 *   ?orders=1256,1260 the same for several orders, one after another — what
 *                     a transporter's group on the Stickers tab prints
 *   &copies=3         how many of an SFG or purchase label
 *
 * The page draws the labels; `LabelPrinter` sends them to the label printer
 * as printer commands, saves those commands as a file, or opens the print
 * dialog. All three print what is drawn here.
 */
export const dynamic = "force-dynamic";

/* Who prints which label: whoever holds the screen its record is listed on. */
const SCREENS: Record<LabelKind, string[]> = {
  box: ["units", "dispatch", "packBatches", "stock", "orders"],
  sfg: ["sfgBatches", "stock"],
  /* Goods in too: the GRN's What's next prints a lot's drum labels the moment it is in the register. */
  purchase: ["barcode", "register", "stock", "inward"],
  dispatch: ["orders", "dispatch"],
};

export default async function ErpLabels({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const ctx = await erpContext();
  const sp = await searchParams;
  const one = (k: string) => (typeof sp[k] === "string" ? (sp[k] as string).trim() : "");
  const batch = one("batch");
  const all = one("all") === "1" && !!batch;
  const lot = one("lot");
  const ids = one("ids").split(",").map((x) => x.trim()).filter(Boolean);
  const sfg = one("sfg");
  const purchase = one("purchase");
  const purchases = [...new Set(one("purchases").split(",").map((x) => x.trim()).filter(Boolean))].slice(0, 200);
  const order = /^\d+$/.test(one("order")) ? Number(one("order")) : null;
  /* The order list, or the one order: each printed whole, in the order named. */
  const orders = order != null ? [order] : [...new Set(one("orders").split(",").map((x) => x.trim()).filter((x) => /^\d+$/.test(x)).map(Number))];

  const kind: LabelKind = orders.length ? "dispatch" : sfg ? "sfg" : purchase || purchases.length ? "purchase" : "box";
  if (!SCREENS[kind].some((s) => ctx.screens.has(s))) redirect("/erp");

  const config = await getConfig();
  const setup: PrinterSetup = {
    dotsPerMm: config["erp.labels.dotsPerMm"],
    gapMm: config["erp.labels.gapMm"],
    shiftMm: config["erp.labels.shiftMm"],
    direction: config["erp.labels.direction"] === 0 ? 0 : 1,
  };
  const mm = LABEL_MM[kind];

  let title = "Labels";
  let empty = "Nothing to print here.";
  let fileName = "labels.prn";
  let unitIds: string[] = [];
  let copiesShown: number | null = null;
  let unlabelled: Unlabelled[] = [];
  /* The boxes of the batch that are not on the shelf, drawn apart from the sheet: nothing in here is printed or sent to the printer. */
  let left: BoxLabelRow[] = [];
  let history = new Map<string, BoxEvent[]>();
  /* Purchased lots printed here, with the labels each takes: every print of them is recorded (`erp_label_prints`). */
  let lots: { id: string; copies: number }[] = [];
  const views: React.ReactNode[] = [];

  if (kind === "dispatch") {
    const many = orders.length > 1;
    title = many ? `Dispatch stickers · ${orders.length} orders` : `Dispatch stickers · order ${orders[0]}`;
    empty = many
      ? "No dispatch stickers for these orders. They are printed once a line is under process or ready, and not after it has left."
      : "No dispatch stickers for this order. They are printed once a line is under process or ready, and not after it has left.";
    fileName = many ? `dispatch-orders-${orders[0]}-and-${orders.length - 1}-more.prn` : `dispatch-order-${orders[0]}.prn`;
    /* Printing gives each piece its own sticker id — the same ids on every reprint. A preview ("View the ERP as") gives none. */
    for (const o of orders)
      for (const r of await dispatchLabels(o, ctx.viewingAs ? undefined : ctx.actor.id))
        for (let i = 0; i < r.copies; i++) {
          const s = r.stickers[i];
          views.push(s ? <DispatchLabelView key={s.label.sticker!.id} l={s.label} qr={s.qr} lineId={r.lineId} /> : <DispatchLabelView key={`${r.lineId}:${i}`} l={r.label} qr={null} lineId={r.lineId} copy={i + 1} />);
        }
  } else if (kind === "sfg") {
    title = `SFG label · lot ${sfg}`;
    empty = `No SFG lot ${sfg} was found. Open it from Stock → Semi-finished.`;
    fileName = `sfg-${sfg}.prn`;
    const r = await sfgLabel(sfg, one("godown") || null);
    if (r) {
      copiesShown = copiesOf(one("copies"), 1);
      for (let i = 0; i < copiesShown; i++) views.push(<SfgLabelView key={i} l={r.label} qr={r.qr} copy={i + 1} />);
    }
  } else if (kind === "purchase" && purchases.length) {
    title = `Drum labels · ${purchases.length} lot${purchases.length === 1 ? "" : "s"}`;
    empty = "None of those lots was found. Open them from Purchase → Drum labels.";
    fileName = `drum-labels-${purchases.length}-lots.prn`;
    for (const id of purchases) {
      const r = await purchaseLabel(id);
      if (!r) continue;
      const copies = copiesOf(null, r.label.drums ?? 1);
      lots.push({ id, copies });
      for (let i = 0; i < copies; i++) views.push(<PurchaseLabelView key={`${id}:${i}`} l={r.label} qr={r.qr} copy={i + 1} />);
    }
  } else if (kind === "purchase") {
    title = "Purchase label";
    empty = "That purchase was not found. Open it from Purchases → Drum labels.";
    const r = await purchaseLabel(purchase);
    if (r) {
      title = `Purchase label · lot ${r.label.lot}`;
      fileName = `purchase-${r.label.lot}.prn`;
      /* A label goes on a drum, so a lot of four drums starts at four. */
      copiesShown = copiesOf(one("copies"), r.label.drums ?? 1);
      lots = [{ id: purchase, copies: copiesShown }];
      for (let i = 0; i < copiesShown; i++) views.push(<PurchaseLabelView key={i} l={r.label} qr={r.qr} copy={i + 1} />);
    }
  } else {
    const [every, short] = await Promise.all([
      batch ? boxLabels({ batch, all }) : lot ? boxLabels({ lot }) : ids.length ? boxLabels({ ids }) : Promise.resolve([]),
      batch ? unlabelledStock({ batch }) : lot ? unlabelledStock({ lot }) : Promise.resolve([]),
    ]);
    const onShelf = (s: string) => (PRINTABLE_UNIT_STATUSES as readonly string[]).includes(s);
    /* A selection by id is what somebody chose: it prints as chosen. The batch is what is still here. */
    const rows = batch && all ? every.filter((r) => onShelf(r.status)) : every;
    left = batch && all ? every.filter((r) => !onShelf(r.status)) : [];
    if (left.length) history = await boxHistory(left.map((r) => r.label.id));
    unlabelled = short;
    title = batch ? `Box labels · batch ${batch}` : lot ? `Loose labels · lot ${lot}` : "Box labels";
    if (batch) empty = `No box of batch ${batch} carries an id${short.length ? " yet" : ", and none is in stock to give one"}.`;
    if (lot) empty = `No can of lot ${lot} on the shelf carries its own id${short.length ? " yet" : ", and none is in stock to give one"}.`;
    fileName = `box-labels-${batch || lot || "selection"}.prn`;
    unitIds = rows.map((r) => r.label.id);
    for (const r of rows) views.push(<BoxLabelView key={r.label.id} l={r.label} qr={r.qr} />);
  }

  const n = views.length;
  const what = "label";
  const sub = !n
    ? empty
    : kind === "box"
      ? `${n} ${what}${n === 1 ? "" : "s"}, ${mm} × ${mm} mm. Each QR carries the unit's own id; scan it in Trace for the lot and the batch.`
      : kind === "dispatch"
        ? `${n} ${what}${n === 1 ? "" : "s"}, ${mm} × ${mm} mm: one for every box or can on ${orders.length > 1 ? `orders ${orders.join(", ")}` : "the order"}. The lot size on each is the pieces on the whole order.`
        : `${n} ${what}${n === 1 ? "" : "s"}, ${mm} × ${mm} mm. The QR carries the lot; scan it in Trace.`;

  return (
    <Page
      title={title}
      sub={sub}
      actions={
        <div className="flex flex-wrap items-center justify-end gap-3 no-print">
          {order != null ? <NavLink href={erpDispatchHref(order)} className={linkClass("brand", "text-meta")}>
              Dispatch desk
            </NavLink> : null}
          {copiesShown != null ? (
            <form method="get" className="flex items-center gap-2 text-meta">
              {sfg ? <input type="hidden" name="sfg" value={sfg} /> : null}
              {one("godown") ? <input type="hidden" name="godown" value={one("godown")} /> : null}
              {purchase ? <input type="hidden" name="purchase" value={purchase} /> : null}
              <label htmlFor="copies" className="text-muted">
                Copies
              </label>
              <Input id="copies" name="copies" type="number" min={1} max={MAX_COPIES} defaultValue={copiesShown} className="h-9 w-[72px]" />
              <Button type="submit">Set</Button>
            </form>
          ) : null}
          {n ? <LabelPrinter ids={unitIds} lots={ctx.viewingAs ? [] : lots} count={n} what={what} mm={mm} setup={setup} fileName={fileName} /> : null}
        </div>
      }
    >
      <style>{`
        ${LABEL_CSS}
        .label-sheet { display: grid; grid-template-columns: repeat(auto-fill, ${mm}mm); gap: 4mm; }
        /* On screen each label gets an edge so it reads as a label; on paper the die-cut is the edge. */
        .label-sheet .lb { outline: 1px solid #c9ced8; border-radius: 1.5mm; break-inside: avoid; page-break-inside: avoid; }
        @media print {
          /* One label a page, the size of the label, no margin: what a label
             printer loaded with this stock feeds, one at a time. */
          @page { size: ${mm}mm ${mm}mm; margin: 0; }
          body * { visibility: hidden !important; }
          .label-sheet, .label-sheet * { visibility: visible !important; }
          .label-sheet { position: absolute; left: 0; top: 0; display: block; }
          .label-sheet .lb { outline: none; border-radius: 0; break-after: page; page-break-after: always; }
          .label-sheet .lb:last-child { break-after: auto; page-break-after: auto; }
          .no-print { display: none !important; }
        }
      `}</style>
      {unlabelled.map((u) =>
        batch ? (
          <GiveIds key={`${u.godownId}:${u.room}`} kind="batch" code={batch} godownId={u.godownId} godown={u.godown} room={u.room} can={!ctx.viewingAs && (ctx.screens.has("packStock") || ctx.screens.has("packBatches"))} />
        ) : (
          <GiveIds
            key={`${u.godownId}:${u.room}`}
            kind="lot"
            code={lot}
            godownId={u.godownId}
            godown={u.godown}
            room={u.room}
            can={!ctx.viewingAs && (ctx.screens.has("fgStock") || ctx.screens.has("fgFill"))}
            finishedGoodId={u.finishedGoodId!}
            sku={u.sku}
          />
        ),
      )}
      {batch ? (
        <div className="no-print mb-3 flex flex-wrap items-center gap-2">
          <NavLink href={erpLabelsHref({ batch })} className={toggleClass(!all)}>
            In stock now
          </NavLink>
          <NavLink href={`${erpLabelsHref({ batch })}&all=1`} className={toggleClass(all)}>
            All boxes of this batch
          </NavLink>
          <span className="text-meta text-muted">
            {all
              ? "Every box this batch made. Only the ones in stock are printed; the rest stay here as a record."
              : "Only the boxes still in stock, the same as Stock on hand. Boxes that have left are under All boxes."}
          </span>
        </div>
      ) : null}
      <div className="label-sheet">{views}</div>
      {left.length ? (
        <div className="no-print mt-6">
          <SectionTitle aside="Not printed">
            Not in stock · {left.length} box{left.length === 1 ? "" : "es"}
          </SectionTitle>
          <div className="grid gap-4" style={{ gridTemplateColumns: `repeat(auto-fill, minmax(${mm * 3.78 + 24}px, 1fr))` }}>
            {left.map((r) => {
              const s = r.status as UnitStatus;
              const events = history.get(r.label.id) ?? [];
              return (
                <div key={r.label.id} className="flex flex-col gap-2 rounded-card border border-line bg-surface p-3">
                  <div className="opacity-50" aria-hidden>
                    <BoxLabelView l={r.label} qr={r.qr} />
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge tone={s === "dispatched" ? "neutral" : "warn"}>{UNIT_STATUS_LABEL[s] ?? r.status}</Badge>
                    {r.orderNo != null ? (
                      <NavLink href={erpTraceHref(orderTraceCode(r.orderNo))} className={linkClass("brand", "text-meta")}>
                        Order {r.orderNo}
                      </NavLink>
                    ) : null}
                  </div>
                  <details className="text-meta text-body">
                    <summary className="cursor-pointer text-muted">History</summary>
                    <ul className="mt-1 flex flex-col gap-1">
                      {events.length ? (
                        events.map((e, i) => (
                          <li key={i}>
                            <span className="text-muted">{stamp(e.at)}</span> · {unitEventWord(e.event, e.orderNo, e.note)}
                            {e.by ? <span className="text-muted"> · {e.by}</span> : null}
                          </li>
                        ))
                      ) : (
                        <li className="text-muted">No history recorded for this box.</li>
                      )}
                    </ul>
                  </details>
                </div>
              );
            })}
          </div>
        </div>
      ) : null}
    </Page>
  );
}
