import { CHECK_ITEMS, DOWN, type Draft, MIX_BATCH_MAX, REJ, type Task } from "@/lib/factory/types";
import type { CSSProperties, ReactNode } from "react";
import { addRmDrum, clampBatches, lotUnit, mixDeviation, nf, removeRmDrum, rmPlan, stepBatches } from "@/lib/factory/rules";
import { Btn, Div, Span } from "../web";
import { type LotRow, ONE, type QField } from "../logic/constants";
import { type Msg, MsgBox, artWell, btn, card, mono, msg } from "../kit";
import { art, ic } from "../art";
import { boxesEl } from "./legacy";
import { floor, words } from "../logic/floor";
import { get } from "../state/store";
import { openKp, pickPhoto, setD } from "../logic/job";
import { openScan, rmKp } from "../logic/scan";

/* The form steps — materials, output, base liquid, can size, count, pallets, boxes, order, load, checks. */
export function stepForm(key: string, t: Task, d: Draft): ReactNode {
  const T = words(), db = floor();
  const info: { l: string; v: string; style?: CSSProperties }[] = [];
  const lines: { art: ReactNode; title: string; qty: string; lots: string }[] = [];
  const tiles: { title: string; cols: number; items: { l: string; sub?: string; art: ReactNode; pick: () => void; style: CSSProperties }[] }[] = [];
  const lots: LotRow[] = [];
  const fields: QField[] = [];
  const checks: { l: string; sub?: string; mark: ReactNode; flip: () => void; box: CSSProperties; style: CSSProperties }[] = [];
  const msgs: Msg[] = [];
  let sub = "", bar: { l: string; v: string; fill: CSSProperties } | null = null, down = false;
  let boxes: ReactNode = null;
  const infoCard = (l: string, v: string, warn?: boolean) => ({ l, v, style: { background: warn ? "#FDF6E7" : "#FFFFFF", border: "1px solid #DDE1E8", borderRadius: "14px", padding: "10px 12px" } });

  if (key === "materials") {
    sub = "Scan each drum. Then type how much you poured. If a drum runs out, add another drum for the rest.";
    (d.rm ?? []).forEach((r, i) => {
      const x = r.lot ? db.lots[r.lot] : undefined;
      const p = rmPlan(d, i);
      const nm = db.rm[r.item]?.n ?? r.item;
      const err = x && (r.qty ?? 0) > x.avail ? "Only " + nf(x.avail) + " L left in this drum. Pour it all, then add another drum for the rest." : "";
      const short = p.last && p.poured < p.need ? p.need - p.poured : 0;
      const over = p.last && p.poured > p.need ? p.poured - p.need : 0;
      lots.push({
        art: art("rm", db.rm[r.item]?.col, db.rm[r.item]?.code, 52), name: nm + (r.extra ? " · next drum" : ""),
        need: r.extra ? "Still needed: " + nf(p.rest) + " L of " + nf(p.need) + " L" : (d.ownRecipe ? "Your recipe: " : "Sheet: ") + nf(p.need) + " L",
        lot: r.lot, manual: r.manual,
        scan: () => openScan("rm", { item: r.item, idx: i }), qtyL: T.used, qtyV: r.qty ? nf(r.qty) + " L" : "Tap to enter", qtyDone: !!r.qty, done: !!(x && r.qty && !err), err,
        qtyOpen: () => rmKp(i),
        note: x && !r.qty && x.avail < p.rest ? "This drum has only " + nf(x.avail) + " L. Pour it all — then add another drum for the other " + nf(p.rest - x.avail) + " L." : short && r.qty ? nf(p.poured) + " of " + nf(p.need) + " L poured — " + nf(Math.round(short * 1000) / 1000) + " L still needed." : over ? nf(Math.round(over * 1000) / 1000) + " L more than the sheet. Type less." : "",
        add: p.last && r.lot && p.poured < p.need ? () => setD((z) => { z.rm = addRmDrum(z.rm!, i); }) : undefined,
        remove: r.extra ? () => setD((z) => { z.rm = removeRmDrum(z.rm!, i); }) : undefined,
      });
    });
    down = true;
  }
  if (key === "output") {
    const sf = db.sfg[t.item!];
    const { exp, dev, over } = mixDeviation(db, t, d);
    const inp = (d.rm ?? []).reduce((a, r) => a + (r.qty || 0), 0);
    fields.push(
      { l: "Number of batches", v: d.batches ?? null, unit: (d.batches ?? 1) > 1 ? "batches" : "batch", open: () => openKp({ l: "Number of batches", unit: "", v: d.batches, max: MIX_BATCH_MAX, decimals: true, set: (v) => setD((z) => { z.batches = clampBatches(v); }) }), step: true, minus: () => setD((z) => { z.batches = stepBatches(z.batches, -1); }), plus: () => setD((z) => { z.batches = stepBatches(z.batches, 1); }) },
      { l: "Litres made", v: d.out ?? null, unit: "L", open: () => openKp({ l: "How many litres of " + sf.short + " base were made?", unit: "L", v: d.out, max: Math.min(Math.round(exp * 1.2), Math.max(inp, 1)), maxL: inp && exp * 1.2 > inp ? "More than you poured (" + nf(inp) + " L). Check the tank again." : "Too much. Check the tank again.", quick: [{ l: nf(exp) + " L", v: exp }], set: (v) => setD((z) => { z.out = v; }) }), sub: "Read the tank gauge after mixing." },
    );
    info.push(infoCard("Expected", nf(exp) + " L"), infoCard("Materials poured", nf(inp) + " L"), infoCard("Difference", d.out ? (dev >= 0 ? "+" : "") + dev.toFixed(1) + "%" : "—", over), infoCard("Allowed", "±" + sf.tol + "%"));
    if (over) msgs.push(msg("This is more or less than normal. You can send it. Your supervisor will check it.", "warn"));
    else if (d.out) msgs.push(msg("This is normal.", "ok"));
    down = true;
  }
  if (key === "sfg") {
    const k = db.sku[d.sku!];
    const kept = !!d.fromLot && d.sfg === d.fromLot;
    sub = kept ? "You scanned this tank to start the job." : t.sfg ? "Scan the tank you fill from. It should be " + t.sfg + "." : "Scan the " + (db.sfg[k.sfg]?.short ?? "") + " base tank you fill from.";
    lots.push({ art: art("tank", db.sfg[k.sfg]?.col, db.sfg[k.sfg]?.short, 52), name: db.sfg[k.sfg]?.n ?? "", need: "Needed: about " + nf((t.target ?? 0) * k.l) + " L", lot: d.sfg ?? null, manual: d.sfgManual, scan: () => openScan("sfg"), done: !!d.sfg, ...(kept ? { swapL: "Scan a different tank" } : {}) });
  }
  if (key === "pack") {
    const base = db.sku[t.item!].sfg;
    const opts = Object.keys(db.sku).filter((k) => db.sku[k].sfg === base && db.sku[k].n === db.sku[t.item!].n);
    tiles.push({
      title: "Which size are you filling?", cols: Math.min(3, opts.length),
      items: opts.map((k) => ({ l: db.sku[k].size, sub: k === t.item ? "On task sheet" : "Not on sheet", art: art(db.sku[k].kind, db.sku[k].col, db.sku[k].tag, 60), pick: () => setD((z) => { if (z.sku !== k) { z.sku = k; z.pm = null; } }), style: { padding: "10px 6px", borderRadius: "16px", border: d.sku === k ? "3px solid #6835FB" : "1px solid #DDE1E8", background: d.sku === k ? "#F7F4FF" : "#FFFFFF", cursor: "pointer" } })),
    });
    if (d.sku !== t.item) msgs.push(msg("Your work sheet says " + db.sku[t.item!].size + ". Change it only if your supervisor tells you.", "warn"));
    const k = db.sku[d.sku!];
    lots.push({ art: art(k.kind, "#9BA3B2", k.tag, 52), name: db.pm[k.pm] ?? "Empty " + k.kind + "s", need: "Needed: " + nf(t.target) + " pcs", lot: d.pm ?? null, manual: d.pmManual, scan: () => openScan("pm"), done: !!d.pm });
  }
  if (key === "count") {
    const k = db.sku[d.sku!];
    const unit = k.kind === "drum" ? "drums" : "cans";
    const sfgL = db.lots[d.sfg!]?.avail ?? 0, pmN = db.lots[d.pm!]?.avail ?? 0;
    fields.push(
      { l: unit === "drums" ? "Drums filled" : "Cans filled", v: d.filled ?? null, unit, open: () => openKp({ l: "How many " + unit + " did you fill?", unit, v: d.filled, max: Math.min(pmN, Math.floor(sfgL / k.l)), maxL: "Not enough base liquid or empty " + unit + " for that many", quick: [{ l: "Target " + nf(t.target), v: t.target ?? 0 }], set: (v) => setD((z) => { z.filled = v; }) }), sub: "Count every " + unit.slice(0, -1) + " you filled — good and bad." },
      { l: "Bad / damaged", v: d.rej ?? 0, unit, open: () => openKp({ l: "How many are bad?", unit, v: d.rej, max: d.filled || 0, maxL: "Cannot be more than filled", quick: [{ l: "None", v: 0 }], allowZero: true, set: (v) => setD((z) => { z.rej = v; if (!v) z.rejR = null; }) }), step: true, minus: () => setD((z) => { z.rej = Math.max(0, (z.rej || 0) - 1); if (!z.rej) z.rejR = null; }), plus: () => setD((z) => { z.rej = Math.min(z.filled || 0, (z.rej || 0) + 1); }), err: (d.rej ?? 0) > (d.filled ?? 0) ? "More than filled" : "" },
    );
    if ((d.rej ?? 0) > 0)
      tiles.push({ title: "Why were they damaged?", cols: 2, items: REJ.map((r) => ({ l: r, art: null, pick: () => setD((z) => { z.rejR = r; }), style: { height: "54px", borderRadius: "14px", border: d.rejR === r ? "2px solid #B3261E" : "1px solid #DDE1E8", background: d.rejR === r ? "#FCECEC" : "#FFFFFF", color: d.rejR === r ? "#B3261E" : "#1A1E28", cursor: "pointer" } })) });
    const good = Math.max(0, (d.filled || 0) - (d.rej || 0));
    info.push(infoCard("Good " + unit, nf(good)), infoCard("Good %", d.filled ? ((good / d.filled) * 100).toFixed(1) + "%" : "—"), infoCard("Base liquid used", nf((d.filled || 0) * k.l) + " L"), infoCard("Empty " + unit + " used", nf(d.filled || 0)));
    down = true;
  }
  if (key === "fglot") {
    const b = db.box[d.box!], k = db.sku[b.sku];
    const kept = !!d.fromLot && (d.fg ?? []).some((g) => g.lot === d.fromLot);
    sub = kept ? "You scanned this pallet to start the job. Add another pallet if it runs short." : "Scan each pallet of filled " + k.size + " cans you pack from. You can add more than one.";
    (d.fg ?? []).forEach((g, i) =>
      lots.push(
        g.lot === d.fromLot
          ? { art: art("can", k.col, k.tag, 52), name: "Pallet " + (i + 1), need: k.n + " " + k.size, lot: g.lot, manual: g.manual, scan: () => { setD((z) => { z.fg!.splice(i, 1); }); openScan("fg"); }, done: true, swapL: "Scan a different pallet" }
          : { art: art("can", k.col, k.tag, 52), name: "Pallet " + (i + 1), need: k.n + " " + k.size, lot: g.lot, manual: g.manual, scan: () => setD((z) => { z.fg!.splice(i, 1); }), done: true },
      ),
    );
    lots.push({ art: art("can", "#C2C8D2", "+", 52), name: (d.fg ?? []).length ? "Add another pallet" : "First pallet", need: "Filled " + k.size + " cans", lot: null, scan: () => openScan("fg"), scanL: T.scanLabel });
    const have = (d.fg ?? []).reduce((a, g) => a + (db.lots[g.lot]?.avail ?? 0), 0);
    if ((d.fg ?? []).length) info.push(infoCard("Cans scanned", nf(have)), infoCard("Enough for", nf(Math.floor(have / b.cpb)) + " boxes"));
  }
  if (key === "boxes") {
    const b = db.box[d.box!];
    const have = (d.fg ?? []).reduce((a, g) => a + (db.lots[g.lot]?.avail ?? 0), 0);
    const prior = t.carry || 0;
    const total = prior + (d.boxes || 0);
    const full = Math.floor(total / b.batch), rem = total % b.batch;
    info.push(infoCard("Cans per box", String(b.cpb)), infoCard("Box type", b.type), infoCard("Cans available", nf(have)), infoCard("Cans needed", nf((d.boxes || 0) * b.cpb)));
    fields.push({ l: "Boxes packed", v: d.boxes ?? null, unit: "boxes", open: () => openKp({ l: "How many full boxes did you pack?", unit: "boxes", v: d.boxes, max: Math.floor(have / b.cpb), maxL: "Not enough filled cans scanned for that many", quick: [{ l: "Target " + nf(t.target), v: t.target ?? 0 }], set: (v) => setD((z) => { z.boxes = v; }) }), sub: "Count only full, sealed boxes." });
    bar = { l: "Next batch", v: rem + " / " + b.batch + " boxes", fill: { height: "12px", width: Math.round((rem / b.batch) * 100) + "%", background: rem ? "#B77B08" : "#1D7A45", borderRadius: "6px" } };
    if (prior) msgs.push(msg(prior + " boxes were packed before. They are added first.", "info"));
    if (d.boxes) {
      if (full) msgs.push(msg(full + " full batch" + (full > 1 ? "es" : "") + " of " + b.batch + " boxes are ready to sell.", "ok"));
      if (rem) msgs.push(msg(rem + " boxes wait for the next batch. They can be sold when it has " + b.batch + ".", "warn"));
    }
    down = true;
  }
  if (key === "order") {
    const ord = db.orders[t.order!];
    if (ord) {
      info.push(infoCard("Customer", ord.cust), infoCard("Town", ord.city), infoCard("Truck", ord.vehicle), infoCard("Transporter", ord.trans));
      ord.lines.forEach((ln) => {
        const b = db.box[ln.sku], k = db.sku[b ? b.sku : ln.sku];
        lines.push({ art: b ? art("box", k?.col, b.cpb + "×" + k?.tag, 56) : art(k?.kind ?? "can", k?.col, k?.tag, 56), title: ln.label, qty: nf(ln.qty) + " " + ln.unit, lots: ln.alloc.length ? ln.alloc.map((a) => a[0] + " × " + a[1]).join("   ") : "Lot found by scanning on the lorry" });
      });
      if (ord.blocked) msgs.push(msg(ord.blocked, "warn"));
    }
    msgs.push(msg("Load only the items shown here.", "info"));
  }
  if (key === "load") {
    const ord = db.orders[t.order!];
    const bd = get().board;
    const boxed = new Set(bd && bd.order === t.order ? Object.keys(bd.perLot) : []);
    let need = 0, got = 0;
    ord?.lines.forEach((ln) => {
      need += ln.qty;
      ln.alloc.forEach((a) => {
        const v = d.loads?.[a[0]];
        got += v || 0;
        const b = db.box[ln.sku], k = db.sku[b ? b.sku : ln.sku];
        lots.push({
          art: b ? art("box", k?.col, b.cpb + "×" + k?.tag, 52) : art(k?.kind ?? "can", k?.col, k?.tag, 52), name: a[0], need: "Load " + a[1] + " " + ln.unit + " · " + ln.label.split(" · ")[0],
          lot: v !== undefined ? a[0] : null, scan: () => openScan("load"), qtyL: "Loaded", qtyV: v != null ? v + " " + (v === 1 ? ONE[ln.unit] ?? ln.unit : ln.unit) : "Tap to enter", qtyDone: v === a[1], done: v === a[1],
          /* Boxes scanned one by one are short until the last one: that is progress, not a mistake. */
          err: v != null && v !== a[1] && !(boxed.has(a[0]) && v < a[1]) ? (v > a[1] ? "Too many — the order takes " + a[1] : "Short by " + (a[1] - v) + ". Load " + a[1] + " or tell the dispatch head.") : "",
          qtyOpen: () => openKp({ l: "How many did you load from " + a[0] + "?", unit: ln.unit, v, max: a[1], maxL: "This order takes " + a[1] + " from this lot", quick: [{ l: "All " + a[1], v: a[1] }], set: (q) => setD((z) => { z.loads = { ...(z.loads ?? {}), [a[0]]: q }; }) }),
        });
      });
      /* No lot given yet is not a wait: the label the loader scans is what
         gives the order its lot (the ERP's dispatch desk allocates it). */
      const left = ln.qty - ln.alloc.reduce((a, z) => a + z[1], 0);
      if (left > 0) {
        const b = db.box[ln.sku], k = db.sku[b ? b.sku : ln.sku];
        lots.push({
          art: b ? art("box", k?.col, b.cpb + "×" + k?.tag, 52) : art(k?.kind ?? "can", k?.col, k?.tag, 52), name: ln.label.split(" · ")[0],
          need: nf(left) + " " + ln.unit + " still to find. Scan the " + (b ? "box label" : "lot label") + " of what goes on the lorry.",
          lot: null, scan: () => openScan("load"), scanL: b ? "Scan a box" : "Scan the lot label",
        });
      }
    });
    bar = { l: "Loaded", v: got + " / " + need, fill: { height: "12px", width: Math.round((got / Math.max(1, need)) * 100) + "%", background: got === need ? "#1D7A45" : "#6835FB", borderRadius: "6px" } };
    sub = "Scan the label on each box as it goes on the lorry. Each box is counted in the office at once.";
    boxes = boxesEl(t);
  }
  if (key === "checklist") {
    CHECK_ITEMS.forEach(([k, l]) => {
      const on = !!d.checks?.[k];
      checks.push({ l, mark: on ? ic("check", 20, "#FFFFFF") : null, flip: () => setD((z) => { z.checks = { ...(z.checks ?? {}), [k]: !z.checks?.[k] }; }), box: { width: "32px", height: "32px", borderRadius: "10px", flex: "none", border: on ? "none" : "2px solid #C2C8D2", background: on ? "#1D7A45" : "#FFFFFF", display: "flex", alignItems: "center", justifyContent: "center" }, style: { display: "flex", alignItems: "center", gap: "14px", width: "100%", minHeight: "64px", padding: "12px 14px", borderRadius: "16px", border: "1px solid " + (on ? "#BFE3CD" : "#DDE1E8"), background: "#FFFFFF", cursor: "pointer" } });
    });
    checks.push({
      l: d.photo ? "Photo taken · " + d.photo : "Take a photo of the loaded truck", sub: "The photo is kept as proof.", mark: ic("camera", 20, d.photo ? "#FFFFFF" : "#5223E0"),
      flip: () => (d.photo ? setD((z) => { z.photo = null; z.photoId = null; }) : void pickPhoto()),
      box: { width: "32px", height: "32px", borderRadius: "10px", flex: "none", background: d.photo ? "#1D7A45" : "#F1ECFF", display: "flex", alignItems: "center", justifyContent: "center" },
      style: { display: "flex", alignItems: "center", gap: "14px", width: "100%", minHeight: "64px", padding: "12px 14px", borderRadius: "16px", border: "1px solid " + (d.photo ? "#BFE3CD" : "#DDD2FF"), background: "#FFFFFF", cursor: "pointer" },
    });
    msgs.push(msg("This only says the truck is loaded right. The office will send the order.", "info"));
  }

  return (
    <Div style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
      {sub && <Div style={{ fontSize: "15px", lineHeight: "22px", color: "#3D4453" }}>{sub}</Div>}
      {info.length > 0 && (
        <Div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "8px" }}>
          {info.map((f) => (
            <Div key={f.l} style={f.style}>
              <Div style={{ fontSize: "12px", color: "#6B7385" }}>{f.l}</Div>
              <Div style={{ fontSize: "18px", lineHeight: "23px", fontWeight: 700, marginTop: "2px" }}>{f.v}</Div>
            </Div>
          ))}
        </Div>
      )}
      {lines.map((ln, i) => (
        <Div key={i} style={{ ...card, padding: "14px", display: "flex", gap: "12px", alignItems: "center" }}>
          <Span style={artWell(60, 14)}>{ln.art}</Span>
          <Span style={{ flex: 1, minWidth: 0 }}>
            <Span style={{ display: "block", fontSize: "16px", fontWeight: 700, lineHeight: "21px" }}>{ln.title}</Span>
            <Span style={{ display: "block", fontSize: "20px", fontWeight: 700, marginTop: "2px" }}>{ln.qty}</Span>
            <Span style={{ display: "block", ...mono, fontSize: "12px", color: "#6B7385", marginTop: "2px" }}>{ln.lots}</Span>
          </Span>
        </Div>
      ))}
      {tiles.map((tg) => (
        <Div key={tg.title}>
          <Div style={{ fontSize: "15px", fontWeight: 700, color: "#3D4453", marginBottom: "8px" }}>{tg.title}</Div>
          <Div style={{ display: "grid", gridTemplateColumns: "repeat(" + tg.cols + ",minmax(0,1fr))", gap: "8px" }}>
            {tg.items.map((it) => (
              <Btn key={it.l} onClick={it.pick} style={it.style}>
                {it.art && <Span style={{ display: "flex", justifyContent: "center" }}>{it.art}</Span>}
                <Span style={{ display: "block", fontSize: "15px", fontWeight: 700, marginTop: it.art ? "4px" : 0 }}>{it.l}</Span>
                {it.sub && <Span style={{ display: "block", fontSize: "12px", color: "#6B7385" }}>{it.sub}</Span>}
              </Btn>
            ))}
          </Div>
        </Div>
      ))}
      {lots.map((r, i) => lotRowEl(r, i))}
      {boxes}
      {fields.map((f) => fieldEl(f))}
      {bar && (
        <Div style={{ ...card, padding: "14px" }}>
          <Div style={{ display: "flex", justifyContent: "space-between", fontSize: "15px" }}>
            <Span style={{ color: "#3D4453", fontWeight: 600 }}>{bar.l}</Span>
            <Span style={{ fontWeight: 700 }}>{bar.v}</Span>
          </Div>
          <Div style={{ height: "12px", borderRadius: "6px", background: "#EDEFF3", marginTop: "10px", overflow: "hidden" }}><Div style={bar.fill} /></Div>
        </Div>
      )}
      {checks.map((c, i) => (
        <Btn key={i} onClick={c.flip} style={c.style}>
          <Span style={c.box}>{c.mark}</Span>
          <Span style={{ flex: 1, textAlign: "left" }}>
            <Span style={{ display: "block", fontSize: "16px", fontWeight: 600, lineHeight: "21px" }}>{c.l}</Span>
            {c.sub && <Span style={{ display: "block", fontSize: "13px", color: "#6B7385", marginTop: "2px" }}>{c.sub}</Span>}
          </Span>
        </Btn>
      ))}
      {down && downEl(d)}
      {msgs.map((m, i) => <MsgBox key={i} m={m} />)}
    </Div>
  );
}

export function lotRowEl(o: LotRow, i: number): ReactNode {
  const T = words(), db = floor();
  const x = o.lot ? db.lots[o.lot] : undefined;
  const scanned = !!o.lot;
  return (
    <Div key={i} style={{ background: "#FFFFFF", border: "1px solid " + (o.err ? "#F6CFCF" : o.done ? "#BFE3CD" : "#DDE1E8"), borderRadius: "18px", padding: "14px" }}>
      <Div style={{ display: "flex", gap: "12px", alignItems: "center" }}>
        <Span style={artWell(58, 14)}>{o.art}</Span>
        <Span style={{ flex: 1, minWidth: 0 }}>
          <Span style={{ display: "block", fontSize: "17px", lineHeight: "22px", fontWeight: 700 }}>{o.name}</Span>
          <Span style={{ display: "block", fontSize: "14px", color: "#6B7385", marginTop: "1px" }}>{o.need}</Span>
        </Span>
        {o.done && <Span style={{ width: "34px", height: "34px", borderRadius: "50%", background: "#1D7A45", display: "flex", alignItems: "center", justifyContent: "center", flex: "none" }}>{ic("check", 18, "#FFFFFF")}</Span>}
      </Div>
      {!scanned && <Btn onClick={o.scan} style={{ marginTop: "12px", width: "100%", height: "56px", border: "none", borderRadius: "14px", background: "#6835FB", color: "#FFFFFF", fontSize: "17px", fontWeight: 700, display: "flex", alignItems: "center", justifyContent: "center", gap: "8px", cursor: "pointer" }}>{ic("qr", 22)}{o.scanL || T.scanLabel}</Btn>}
      {scanned && (
        <Div>
          <Div style={{ display: "flex", alignItems: "center", gap: "8px", marginTop: "12px", background: "#F7F8FA", borderRadius: "12px", padding: "8px 6px 8px 12px" }}>
            <Span style={{ ...mono, fontSize: "14px", fontWeight: 600 }}>{o.lot}</Span>
            {o.manual && <Span style={{ fontSize: "11px", fontWeight: 700, color: "#8A5C05", background: "#FDF6E7", borderRadius: "8px", padding: "2px 6px" }}>By photo</Span>}
            <Span style={{ flex: 1, fontSize: "13px", color: "#6B7385", textAlign: "right" }}>{x ? nf(x.avail) + " " + lotUnit(db, x) + " left" : ""}</Span>
            {o.swapL ? <Span style={{ fontSize: "12px", fontWeight: 700, color: "#1D7A45", background: "#E9F5EE", borderRadius: "9px", padding: "2px 8px" }}>{"✓ Scanned"}</Span> : <Btn onClick={o.scan} style={{ height: "36px", border: "none", background: "transparent", color: "#5223E0", fontSize: "14px", fontWeight: 700, cursor: "pointer", padding: "0 8px" }}>{T.change}</Btn>}
          </Div>
          {o.swapL && <Btn onClick={o.scan} style={{ ...btn("s", 48), width: "100%", marginTop: "10px" }}>{o.swapL}</Btn>}
          {o.qtyOpen && (
            <Btn onClick={o.qtyOpen} style={{ width: "100%", marginTop: "10px", minHeight: "68px", borderRadius: "14px", border: "2px solid " + (o.err ? "#B3261E" : o.qtyDone ? "#C2C8D2" : "#6835FB"), background: o.qtyDone ? "#FFFFFF" : "#F7F4FF", display: "flex", alignItems: "center", justifyContent: "space-between", padding: "0 16px", cursor: "pointer" }}>
              <Span style={{ display: "block", fontSize: "13px", color: "#6B7385" }}>{o.qtyL}</Span>
              <Span style={{ fontSize: "28px", fontWeight: 700, color: "#1A1E28" }}>{o.qtyV}</Span>
            </Btn>
          )}
        </Div>
      )}
      {o.err && <Div style={{ marginTop: "10px", fontSize: "15px", lineHeight: "21px", fontWeight: 700, color: "#B3261E" }}>{o.err}</Div>}
      {o.note && !o.err && <Div style={{ marginTop: "10px", fontSize: "14px", lineHeight: "20px", fontWeight: 600, color: "#8A5C05", background: "#FDF6E7", borderRadius: "12px", padding: "8px 12px" }}>{o.note}</Div>}
      {(o.add || o.remove) && (
        <Div style={{ display: "flex", gap: "8px", marginTop: "10px" }}>
          {o.add && <Btn onClick={o.add} style={{ flex: 1, height: "52px", borderRadius: "14px", border: "2px solid #6835FB", background: "#F7F4FF", color: "#5223E0", fontSize: "16px", fontWeight: 700, display: "flex", alignItems: "center", justifyContent: "center", gap: "8px", cursor: "pointer" }}>{ic("plus", 20)}Add another drum</Btn>}
          {o.remove && <Btn onClick={o.remove} style={{ flex: o.add ? "none" : 1, height: "52px", padding: "0 16px", borderRadius: "14px", border: "1.5px solid #C2C8D2", background: "#FFFFFF", color: "#B3261E", fontSize: "15px", fontWeight: 700, cursor: "pointer" }}>Remove this drum</Btn>}
        </Div>
      )}
    </Div>
  );
}

export function fieldEl(f: QField): ReactNode {
  const has = f.v != null && f.v !== 0 ? true : f.v === 0 && f.l === "Bad / damaged";
  const sq = (onClick: (() => void) | undefined, icn: string, label: string) => (
    <Btn onClick={onClick} aria-label={label} style={{ width: "60px", borderRadius: "14px", border: "1.5px solid #C2C8D2", background: "#FFFFFF", cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center", flex: "none" }}>{ic(icn, 24)}</Btn>
  );
  return (
    <Div key={f.l} style={{ ...card, padding: "14px" }}>
      <Div style={{ fontSize: "16px", fontWeight: 700, color: "#3D4453" }}>{f.l}</Div>
      <Div style={{ display: "flex", alignItems: "stretch", gap: "10px", marginTop: "10px" }}>
        {f.step && sq(f.minus, "minus", "Less")}
        <Btn onClick={f.open} style={{ flex: 1, minHeight: "72px", borderRadius: "14px", border: "2px solid " + (f.err ? "#B3261E" : has ? "#C2C8D2" : "#6835FB"), background: has ? "#FFFFFF" : "#F7F4FF", display: "flex", alignItems: "baseline", justifyContent: "center", padding: "14px 8px", cursor: "pointer" }}>
          <Span style={{ fontSize: "34px", fontWeight: 700, color: "#1A1E28" }}>{f.v == null ? "—" : nf(f.v)}</Span>
          <Span style={{ fontSize: "16px", color: "#6B7385", marginLeft: "6px" }}>{f.unit}</Span>
        </Btn>
        {f.step && sq(f.plus, "plus", "More")}
      </Div>
      {f.sub && <Div style={{ fontSize: "14px", color: "#6B7385", marginTop: "8px" }}>{f.sub}</Div>}
      {f.err && <Div style={{ fontSize: "15px", lineHeight: "21px", color: "#B3261E", marginTop: "8px", fontWeight: 700 }}>{f.err}</Div>}
    </Div>
  );
}

export function downEl(d: Draft): ReactNode {
  const T = words();
  return (
    <Div style={{ ...card, padding: "14px" }}>
      <Div style={{ fontSize: "16px", fontWeight: 700, color: "#3D4453" }}>{T.stopped}</Div>
      <Div style={{ display: "flex", gap: "10px", marginTop: "10px" }}>
        <Btn onClick={() => setD((z) => { z.down = false; z.downR = null; z.downMin = null; })} style={{ ...btn(d.down === false ? "p" : "s", 54), flex: 1 }}>{T.noStop}</Btn>
        <Btn onClick={() => setD((z) => { z.down = true; })} style={{ ...btn(d.down ? "d" : "s", 54), flex: 1 }}>Yes, it stopped</Btn>
      </Div>
      {d.down && (
        <Div>
          <Div style={{ display: "grid", gridTemplateColumns: "repeat(3,minmax(0,1fr))", gap: "8px", marginTop: "12px" }}>
            {DOWN.map(([l, icn]) => (
              <Btn key={l} onClick={() => setD((z) => { z.downR = l; })} style={{ height: "78px", borderRadius: "14px", border: d.downR === l ? "2px solid #B3261E" : "1px solid #DDE1E8", background: d.downR === l ? "#FCECEC" : "#FFFFFF", color: d.downR === l ? "#B3261E" : "#3D4453", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: "6px", cursor: "pointer", padding: "4px" }}>
                {ic(icn, 24)}<Span style={{ fontSize: "13px", fontWeight: 700, lineHeight: "16px" }}>{l}</Span>
              </Btn>
            ))}
          </Div>
          <Btn onClick={() => openKp({ l: "How many minutes did it stop?", unit: T.minutes, v: d.downMin, max: 480, maxL: "More than one shift — ask the supervisor", quick: [{ l: "15", v: 15 }, { l: "30", v: 30 }, { l: "60", v: 60 }], set: (v) => setD((z) => { z.downMin = v; }) })} style={{ width: "100%", marginTop: "10px", height: "60px", borderRadius: "14px", border: "1.5px solid " + (d.downMin ? "#C2C8D2" : "#B77B08"), background: "#FFFFFF", display: "flex", alignItems: "center", justifyContent: "space-between", padding: "0 16px", cursor: "pointer" }}>
            <Span style={{ fontSize: "15px", color: "#3D4453", fontWeight: 600 }}>How long</Span>
            <Span style={{ fontSize: "24px", fontWeight: 700 }}>{d.downMin ? d.downMin + " " + T.minutes : "Tap to enter"}</Span>
          </Btn>
        </Div>
      )}
    </Div>
  );
}
