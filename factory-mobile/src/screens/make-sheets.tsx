import type { CSSProperties, ReactNode } from "react";
import { FILL_FROM_LOT_MAX, PACK_FROM_LOT_MAX, batchLitres, emptyBoxShort, emptyPackHere, fillFromLot, fillStartQty, lotName, nf, packFromLot, packNeeds, packStartQty, recipeLines, recipeProblem, recipeRm, skuPackLine } from "@/lib/factory/rules";
import { Btn, Div, Input, Span } from "../web";
import type { FillSheet, PackSheet, RecipeSheet } from "../model";
import { type Msg, MsgBox, btn, msg } from "../kit";
import { art, ic } from "../art";
import { call } from "../api";
import { floor, showToast, words } from "../logic/floor";
import { get, set } from "../state/store";
import { openKp, setD, startTask } from "../logic/job";

export function recipeSheet(sh: RecipeSheet, out: (title: string, sub: string, body: ReactNode, acts: { l: string; run: () => void; style: CSSProperties }[]) => ReactNode): ReactNode {
  const T = words(), db = floor(), f = get().flow;
  const close = () => set({ sheet: null });
  if (!f || f.task.proc !== "mixing") return out("Your recipe", "", <MsgBox m={msg("Open the mixing job again.", "warn")} />, [{ l: T.back, run: close, style: { ...btn("s", 56), flex: 1 } }]);
  const t = f.task, d = f.d;
  const put = (p: Partial<RecipeSheet>) => set({ sheet: { ...sh, ...p } });
  const nb = d.batches ?? t.batches ?? 1;
  if (sh.adding) {
    const q = (sh.q ?? "").trim().toLowerCase();
    const used = new Set(sh.lines.map((l) => l.item));
    const here: Record<string, number> = {};
    for (const x of Object.values(db.lots)) if (x.type === "rm" && x.loc === db.loc && x.status === "ok" && x.avail > 0) here[x.item] = (here[x.item] ?? 0) + x.avail;
    const all = Object.keys(db.rm)
      .filter((k) => !q || db.rm[k].n.toLowerCase().includes(q) || db.rm[k].code.toLowerCase().includes(q))
      .sort((a, b) => db.rm[a].n.localeCompare(db.rm[b].n));
    const tile = (k: string) => {
      const inIt = used.has(k);
      return (
        <Btn key={k} onClick={() => (inIt ? undefined : put({ adding: false, q: "", lines: [...sh.lines, { item: k, per: null }] }))} style={{ display: "flex", alignItems: "center", gap: "8px", padding: "10px", borderRadius: "14px", border: "1px solid #DDE1E8", background: "#FFFFFF", cursor: inIt ? "default" : "pointer", textAlign: "left", opacity: inIt ? 0.45 : 1, minWidth: 0 }}>
          <Span style={{ flex: "none", display: "flex" }}>{art("rm", db.rm[k].col, db.rm[k].code, 40)}</Span>
          <Span style={{ flex: 1, minWidth: 0 }}>
            <Span style={{ display: "block", fontSize: "15px", fontWeight: 700, lineHeight: "19px" }}>{db.rm[k].n}</Span>
            <Span style={{ display: "block", fontSize: "12px", color: "#6B7385", marginTop: "2px" }}>{inIt ? "In your recipe" : here[k] ? nf(here[k]) + " L here" : "None here"}</Span>
          </Span>
        </Btn>
      );
    };
    const group = (title: string, keys: string[]) =>
      keys.length > 0 && (
        <Div>
          <Div style={{ fontSize: "13px", fontWeight: 700, color: "#6B7385", marginBottom: "8px" }}>{title}</Div>
          <Div style={{ display: "grid", gridTemplateColumns: "repeat(2,minmax(0,1fr))", gap: "8px" }}>{keys.map(tile)}</Div>
        </Div>
      );
    const inStock = all.filter((k) => here[k]), rest = all.filter((k) => !here[k]);
    const body = (
      <>
        <Input value={sh.q ?? ""} onChange={(e) => put({ q: String(e.target.value) })} autoFocus placeholder="Search materials" aria-label="Search materials" style={{ height: "52px", borderRadius: "14px", border: "2px solid #6835FB", background: "#F7F4FF", padding: "0 14px", fontSize: "17px", outline: "none", color: "#1A1E28" }} />
        {group("In stock here", inStock)}
        {group(inStock.length ? "Not at this godown" : "All materials", rest)}
        {!all.length && <MsgBox m={msg("No material matches \u201c" + (sh.q ?? "") + "\u201d.", "info")} />}
      </>
    );
    return out("Add a material", "Every raw material in the ERP. One already in your recipe is greyed out.", body, [{ l: T.back, run: () => put({ adding: false, q: "" }), style: { ...btn("s", 56), flex: 1 } }]);
  }
  const lines = sh.lines;
  const sheetLines = recipeLines(db, t, null);
  const onSheet = new Set(sheetLines.map((l) => l.item));
  const problem = recipeProblem(lines, db.rm);
  const total = batchLitres(lines), sheetTotal = batchLitres(sheetLines);
  const same = lines.length === sheetLines.length && lines.every((l, i) => l.item === sheetLines[i].item && l.per === sheetLines[i].per);
  const use = () => {
    if (problem) return showToast(problem, "warn");
    const done = lines as { item: string; per: number }[];
    set({ sheet: null });
    setD((z) => {
      z.rm = recipeRm(done);
      if (same) delete z.ownRecipe;
      else z.ownRecipe = true;
    });
    showToast(same ? "Back to the batch sheet" : "Your recipe is set for this batch");
  };
  const body = (
    <>
      <Div style={{ display: "flex", flexDirection: "column" }}>
        {lines.map((l, i) => {
          const m = db.rm[l.item];
          const nm = m?.n ?? l.item;
          return (
            <Div key={l.item} style={{ display: "flex", alignItems: "center", gap: "8px", padding: "10px 0", borderTop: i ? "1px solid #F3F4F7" : "none" }}>
              <Span style={{ width: "12px", height: "12px", borderRadius: "3px", flex: "none", background: m?.col ?? "#3D4453" }} />
              <Span style={{ flex: 1, minWidth: 0, fontSize: "16px", fontWeight: 600 }}>
                {nm}
                {!onSheet.has(l.item) && <Span style={{ marginLeft: "6px", fontSize: "11px", fontWeight: 700, color: "#8A5C05", background: "#FDF6E7", borderRadius: "8px", padding: "2px 6px" }}>added</Span>}
              </Span>
              <Btn
                onClick={() => openKp({ l: "Litres of " + nm + " for 1 batch", unit: "L", v: l.per, decimals: true, back: () => set({ sheet: sh }), set: (v) => set({ sheet: { ...sh, lines: lines.map((x, j) => (j === i ? { ...x, per: v } : x)) } }) })}
                style={{ flex: "none", minWidth: "84px", height: "40px", padding: "0 12px", borderRadius: "10px", border: "1.5px solid " + (l.per ? "#D9CCFF" : "#F6CFCF"), background: l.per ? "#F1ECFF" : "#FFFFFF", color: l.per ? "#1A1E28" : "#B3261E", fontSize: l.per ? "16px" : "14px", fontWeight: l.per ? 800 : 700, textAlign: "right", cursor: "pointer" }}
              >
                {l.per ? nf(l.per) + " L" : "Enter L"}
              </Btn>
              <Btn onClick={() => put({ lines: lines.filter((_, j) => j !== i) })} aria-label={"Take " + nm + " off"} style={{ flex: "none", width: "36px", height: "36px", borderRadius: "50%", border: "none", background: "#F7F8FA", display: "flex", alignItems: "center", justifyContent: "center", cursor: "pointer" }}>{ic("x", 18, "#6B7385")}</Btn>
            </Div>
          );
        })}
      </Div>
      <Btn onClick={() => put({ adding: true, q: "" })} style={{ height: "50px", borderRadius: "14px", border: "1.5px dashed #B9A5FF", background: "#FFFFFF", color: "#3D14A8", fontSize: "16px", fontWeight: 700, display: "flex", alignItems: "center", justifyContent: "center", gap: "6px", cursor: "pointer" }}>{ic("plus", 20, "#3D14A8")}Add a material</Btn>
      <Div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", background: "#F7F8FA", borderRadius: "14px", padding: "12px 14px" }}>
        <Span style={{ fontSize: "15px", color: "#3D4453" }}>One batch makes</Span>
        <Span style={{ fontSize: "16px", fontWeight: 700 }}>{nf(total) + " L"}<Span style={{ fontWeight: 500, color: "#6B7385" }}>{"  (sheet " + nf(sheetTotal) + " L)"}</Span></Span>
      </Div>
      {problem && <MsgBox m={msg(problem, "warn")} />}
    </>
  );
  return out("Your recipe", "Litres for 1 batch" + (nb !== 1 ? " — you are making " + nb + " batches" : "") + ". Your supervisor will see that you changed the recipe.", body, [
    { l: "Cancel", run: close, style: { ...btn("s", 58), flex: 1 } },
    { l: "Use this recipe", run: use, style: { ...btn(problem ? "off" : "p", 58), flex: 2 } },
  ]);
}

export function fillSheet(sh: FillSheet, out: (title: string, sub: string, body: ReactNode, acts: { l: string; run: () => void; style: CSSProperties }[]) => ReactNode): ReactNode {
  const st = get(), T = words(), db = floor();
  const f = fillFromLot(st.me!, db, sh.lot);
  const lot = db.lots[sh.lot];
  const skus = f && f.ok ? f.skus : [];
  const k = sh.sku ? db.sku[sh.sku] : null;
  const unit = k?.kind === "drum" ? "drums" : "cans";
  const most = k ? Math.max(1, Math.min(FILL_FROM_LOT_MAX, Math.floor((lot?.avail ?? 0) / k.l))) : FILL_FROM_LOT_MAX;
  const patch = (p: Partial<FillSheet>) => set({ sheet: { ...sh, ...p } });
  const tile = (on: boolean): CSSProperties => ({ padding: "10px 6px", borderRadius: "14px", border: on ? "3px solid #6835FB" : "1px solid #DDE1E8", background: on ? "#F7F4FF" : "#FFFFFF", cursor: "pointer", textAlign: "center" });
  const sq: CSSProperties = { width: "58px", height: "58px", borderRadius: "14px", border: "none", background: "#F1ECFF", color: "#5223E0", fontSize: "30px", fontWeight: 700, cursor: "pointer", flex: "none" };
  const empty = k ? emptyPackHere(db, k.pm) : null;
  const over = !!k && sh.qty * k.l > (lot?.avail ?? 0);
  const start = async () => {
    if (st.busy || !k || over) return;
    set({ busy: true });
    try {
      const r = await call("startFill", { lot: sh.lot, item: sh.sku!, qty: sh.qty });
      if (!r.ok) return showToast(r.error);
      set({ db: r.data, sheet: null }, () => startTask(r.id, { sfg: sh.lot, sfgManual: false, fromLot: sh.lot }));
    } catch {
      showToast("No network. Try again when it is back.");
    } finally {
      set({ busy: false });
    }
  };
  const body = (
    <>
      <Div>
        <Div style={{ fontSize: "14px", fontWeight: 700, color: "#3D4453", marginBottom: "8px" }}>What are you filling?</Div>
        <Div style={{ display: "grid", gridTemplateColumns: "repeat(3,minmax(0,1fr))", gap: "8px" }}>
          {skus.map((key) => {
            const s = db.sku[key];
            return (
              <Btn key={key} onClick={() => patch({ sku: key, qty: fillStartQty(s.l, lot?.avail ?? 0) })} style={tile(sh.sku === key)}>
                <Span style={{ display: "flex", justifyContent: "center" }}>{art(s.kind, s.pm ? s.col : "#9BA3B2", s.tag, 44)}</Span>
                <Span style={{ display: "block", fontSize: "13px", fontWeight: 700, lineHeight: "17px", marginTop: "4px" }}>{s.n + " " + s.size}</Span>
                <Span style={{ display: "block", fontSize: "11px", color: "#6B7385", marginTop: "2px" }}>{skuPackLine(db, key)}</Span>
              </Btn>
            );
          })}
        </Div>
      </Div>
      {k && (
        <Div>
          <Div style={{ fontSize: "14px", fontWeight: 700, color: "#3D4453", marginBottom: "8px" }}>{"How many " + unit + "?"}</Div>
          <Div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
            <Btn onClick={() => patch({ qty: Math.max(1, sh.qty - 1) })} style={sq}>−</Btn>
            <Btn onClick={() => openKp({ l: "How many " + unit + "?", unit, v: sh.qty, max: most, maxL: "This lot fills " + nf(most) + " " + unit + " at most.", set: (v) => set({ sheet: { ...sh, qty: v } }) })} style={{ flex: 1, height: "58px", borderRadius: "14px", border: "2px solid #6835FB", background: "#FFFFFF", fontSize: "26px", fontWeight: 800, cursor: "pointer" }}>{nf(sh.qty)}</Btn>
            <Btn onClick={() => patch({ qty: Math.min(most, sh.qty + 1) })} style={sq}>+</Btn>
          </Div>
        </Div>
      )}
      {k && <MsgBox m={msg(nf(sh.qty) + " × " + k.size + " = " + nf(sh.qty * k.l) + " L of the " + nf(lot?.avail) + " L in this lot." + (empty != null ? " Empty " + k.size + " " + unit + " here: " + nf(empty) + "." : ""), over ? "warn" : "info")} />}
    </>
  );
  return out("New filling", "From " + sh.lot + " · " + lotName(db, lot) + " · " + nf(lot?.avail) + " L left", body, [
    { l: T.back, run: () => set({ sheet: null }), style: { ...btn("s", 58), flex: 1 } },
    { l: st.busy ? T.sending : "Start filling", run: () => void start(), style: { ...btn(k && !over && !st.busy ? "p" : "off", 58), flex: 2 } },
  ]);
}

export function packSheet(sh: PackSheet, out: (title: string, sub: string, body: ReactNode, acts: { l: string; run: () => void; style: CSSProperties }[]) => ReactNode): ReactNode {
  const st = get(), T = words(), db = floor();
  const f = packFromLot(st.me!, db, sh.lot);
  const lot = db.lots[sh.lot];
  const boxes = f && f.ok ? f.boxes : [];
  const b = sh.box ? db.box[sh.box] : null;
  const k = b ? db.sku[b.sku] : null;
  const patch = (p: Partial<PackSheet>) => set({ sheet: { ...sh, ...p } });
  const tile = (on: boolean): CSSProperties => ({ padding: "10px 6px", borderRadius: "14px", border: on ? "3px solid #6835FB" : "1px solid #DDE1E8", background: on ? "#F7F4FF" : "#FFFFFF", cursor: "pointer", textAlign: "center" });
  const sq: CSSProperties = { width: "58px", height: "58px", borderRadius: "14px", border: "none", background: "#F1ECFF", color: "#5223E0", fontSize: "30px", fontWeight: 700, cursor: "pointer", flex: "none" };
  const need = b ? packNeeds(db, sh.box!, sh.qty) : null;
  const have = lot?.avail ?? 0;
  const short = b && need ? emptyBoxShort(need.emptyNeed, need.emptyHave, need.newBatches, b.batch, b.type, db.loc) : null;
  const msgs: Msg[] = [];
  if (b && need) {
    msgs.push(msg(nf(sh.qty) + " × " + b.cpb + " = " + nf(need.cans) + " cans of the " + nf(have) + " in this lot." + (need.emptyHave != null ? " Empty " + b.type + " here: " + nf(need.emptyHave) + "." : ""), "info"));
    if (need.cans > have) msgs.push(msg(nf(sh.qty) + " boxes need " + nf(need.cans) + " cans; " + sh.lot + " has " + nf(have) + ". You can start. In the job, scan another pallet for the other " + nf(need.cans - have) + ".", "warn"));
    if (need.open && need.intoOpen > 0) msgs.push(msg("Batch " + need.open.code + " is open with " + nf(need.open.have) + " of " + nf(need.open.of) + " boxes. These go in it first.", "warn"));
    if (short) msgs.push(msg(short + " Get more empty boxes, or pack fewer.", "warn"));
  }
  const can = !!b && !short && !st.busy;
  const start = async () => {
    if (!can) return;
    set({ busy: true });
    try {
      const r = await call("startPack", { lot: sh.lot, item: sh.box!, qty: sh.qty });
      if (!r.ok) return showToast(r.error);
      set({ db: r.data, sheet: null }, () => startTask(r.id, { fg: [{ lot: sh.lot }], fromLot: sh.lot }));
    } catch {
      showToast("No network. Try again when it is back.");
    } finally {
      set({ busy: false });
    }
  };
  const body = (
    <>
      <Div>
        <Div style={{ fontSize: "14px", fontWeight: 700, color: "#3D4453", marginBottom: "8px" }}>Which box?</Div>
        <Div style={{ display: "grid", gridTemplateColumns: "repeat(2,minmax(0,1fr))", gap: "8px" }}>
          {boxes.map((key) => {
            const x = db.box[key], s = db.sku[x.sku];
            return (
              <Btn key={key} onClick={() => patch({ box: key, qty: packStartQty(x.cpb, have) })} style={tile(sh.box === key)}>
                <Span style={{ display: "flex", justifyContent: "center" }}>{art("box", s?.col, x.cpb + "×" + (s?.tag ?? ""), 44)}</Span>
                <Span style={{ display: "block", fontSize: "13px", fontWeight: 700, lineHeight: "17px", marginTop: "4px" }}>{x.cpb + " cans / box"}</Span>
                <Span style={{ display: "block", fontSize: "11px", color: "#6B7385", marginTop: "2px" }}>{"Batch of " + x.batch + " boxes"}</Span>
              </Btn>
            );
          })}
        </Div>
      </Div>
      {b && (
        <Div>
          <Div style={{ fontSize: "14px", fontWeight: 700, color: "#3D4453", marginBottom: "8px" }}>How many boxes?</Div>
          <Div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
            <Btn onClick={() => patch({ qty: Math.max(1, sh.qty - 1) })} style={sq}>−</Btn>
            <Btn onClick={() => openKp({ l: "How many boxes?", unit: "boxes", v: sh.qty, max: PACK_FROM_LOT_MAX, maxL: "At most " + nf(PACK_FROM_LOT_MAX) + " boxes.", set: (v) => set({ sheet: { ...sh, qty: v } }) })} style={{ flex: 1, height: "58px", borderRadius: "14px", border: "2px solid #6835FB", background: "#FFFFFF", fontSize: "26px", fontWeight: 800, cursor: "pointer" }}>{nf(sh.qty)}</Btn>
            <Btn onClick={() => patch({ qty: Math.min(PACK_FROM_LOT_MAX, sh.qty + 1) })} style={sq}>+</Btn>
          </Div>
        </Div>
      )}
      {msgs.map((m, i) => <MsgBox key={i} m={m} />)}
    </>
  );
  return out("New packing batch", "From " + sh.lot + " · " + (k ? k.n + " " + k.size : lotName(db, lot)) + " · " + nf(have) + " cans", body, [
    { l: T.back, run: () => set({ sheet: null }), style: { ...btn("s", 58), flex: 1 } },
    { l: st.busy ? T.sending : "Start packing", run: () => void start(), style: { ...btn(can ? "p" : "off", 58), flex: 2 } },
  ]);
}
