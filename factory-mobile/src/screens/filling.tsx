/* ---------------------------------------------------------------------------
 * THE FILLING JOB'S OWN STEPS (Dec 2026).
 *
 * A filling asks only what it cannot work out. "Is this correct?" holds
 * everything chosen on one page, and "Empty boxes for packing" only informs.
 * Empty cans carry no label, so nothing here scans for them: the oldest lot is
 * taken, the order the ERP draws them down in.
 * ------------------------------------------------------------------------- */
import { StyleSheet, View } from "react-native";
import { FILL_FROM_LOT_MAX, fillableLots, fillBoxOptions, fillBoxPlan, lotName, nf, shortDay } from "@/lib/factory/rules";
import type { Draft, Lot } from "@/lib/factory/types";
import { art, ic } from "../art";
import { floor } from "../logic/floor";
import { openKp, setD } from "../logic/job";
import { openScan } from "../logic/scan";
import { get } from "../state/store";
import { ArtWell, C, Card, Grid, Notice, Press, Row, Txt, ui } from "../ui";
import { CountField } from "./job-form";

type Fact = { l: string; v: string; code?: boolean; act?: { l: string; run: () => void } };

/** Rows on a white card, label left and figure right: the review's own look. */
function FactRows({ rows }: { rows: Fact[] }) {
  return (
    <Card style={st.facts}>
      {rows.map((r, i) => (
        <Row key={r.l} gap={10} style={[st.fact, i > 0 && st.rule]}>
          <Txt s={15} c={C.ink2} style={{ flex: 1 }}>{r.l}</Txt>
          <Txt s={r.code ? 15 : 17} w={700} mono={r.code} style={[ui.shrink, { textAlign: "right" }]}>{r.v}</Txt>
          {r.act && <Press onPress={r.act.run} style={st.act}><Txt s={15} w={700} c={C.violetInk} center>{r.act.l}</Txt></Press>}
        </Row>
      ))}
    </Card>
  );
}

/** One base-liquid lot to pick: name, code, the day it was made, and what is left. */
export function LotPick({ lot, onPick }: { lot: Lot; onPick: () => void }) {
  const base = floor().sfg[lot.item];
  return (
    <Press onPress={onPick} style={[ui.row, st.lot]}>
      <View style={[st.stripe, { backgroundColor: base?.col ?? "#2B5CBF" }]} />
      <View style={ui.grow}>
        <Txt w={700}>{base?.n ?? lot.item}</Txt>
        <Txt s={13} c={C.ink2} mono style={{ marginTop: 2 }}>{lot.code}</Txt>
        {!!lot.made && <Txt s={13} c={C.mute} style={{ marginTop: 2 }}>{"Made " + shortDay(lot.made)}</Txt>}
      </View>
      <View style={st.left}>
        <Txt s={18} w={700}>{nf(lot.avail) + " L"}</Txt>
        <Txt s={12} c={C.mute}>available</Txt>
      </View>
    </Press>
  );
}

/**
 * Everything chosen, on one page, before the team is asked. A job given by the
 * supervisor with no tank yet picks it here, oldest first; the cans can still
 * change; the empty cans are shown and never scanned.
 */
export function FillConfirm({ d }: { d: Draft }) {
  const db = floor(), me = get().me;
  const k = d.sku ? db.sku[d.sku] : undefined;
  if (!k || !me) return null;
  const unit = k.kind === "drum" ? "drums" : "cans";
  const lot = d.sfg ? db.lots[d.sfg] : undefined, base = db.sfg[k.sfg];
  const most = lot ? Math.max(1, Math.min(FILL_FROM_LOT_MAX, Math.floor(lot.avail / k.l))) : FILL_FROM_LOT_MAX;
  const setCans = (v: number) => setD((z) => { z.filled = Math.max(1, Math.min(most, Math.round(v))); });
  const lots = lot ? [] : fillableLots(me, db, "", k.sfg);
  const plan = fillBoxPlan(db, d.fbox, d.filled ?? 0);
  return (
    <>
      <Txt s={15} lh={21} c={C.ink2}>Read it once. If anything is wrong, change it here or tap Back.</Txt>
      <Card style={st.product}>
        <ArtWell w={72} r={16}>{art(k.kind, k.pm ? k.col : C.faint, k.tag, 56)}</ArtWell>
        <View style={ui.grow}>
          <Txt s={19} lh={24} w={700}>{k.n + " " + k.size}</Txt>
          <Txt s={14} c={C.mute} style={{ marginTop: 2 }}>{nf(d.filled) + " " + unit}</Txt>
        </View>
      </Card>
      {lot ? (
        <FactRows rows={[
          { l: "Base liquid", v: base?.n ?? lotName(db, lot) },
          { l: "Lot code", v: lot.code, code: true, act: { l: "Change", run: () => openScan("sfg") } },
          { l: "Base liquid used", v: nf((d.filled ?? 0) * k.l) + " of " + nf(lot.avail) + " L" },
          { l: "Can size", v: k.size },
        ]} />
      ) : (
        <View style={{ gap: 8 }}>
          <Txt s={15} w={700}>{"Pick the " + (base?.short ?? "") + " base liquid"}</Txt>
          {lots.map((l) => <LotPick key={l.code} lot={l} onPick={() => setD((z) => { z.sfg = l.code; z.sfgManual = false; })} />)}
          {!lots.length && <Notice tone="warn" t={"No " + (base?.n ?? "base liquid") + " here is ready to fill. Ask your supervisor."} />}
          <Press onPress={() => openScan("sfg")} style={[ui.button, st.scan]}>
            {ic("scanFrame", 22, C.ink)}
            <Txt s={18} w={700} style={ui.shrink}>Scan the tank label</Txt>
          </Press>
        </View>
      )}
      <CountField f={{
        l: unit === "drums" ? "Drums to fill" : "Cans to fill",
        v: d.filled ?? null,
        unit,
        open: () => openKp({ l: "How many " + unit + "?", unit, v: d.filled, max: most, maxL: lot ? "This lot fills " + nf(most) + " " + unit + " at most." : undefined, set: setCans }),
        step: true,
        minus: () => setCans((d.filled ?? 1) - 1),
        plus: () => setCans((d.filled ?? 0) + 1),
      }} />
      {!!k.pm && <FactRows rows={[{ l: "Empty " + unit, v: "Oldest first" }, { l: "From lot", v: d.pm ?? "None here", code: !!d.pm }]} />}
      {plan && plan.boxes > 0 && <FactRows rows={[{ l: "Boxes for packing", v: nf(plan.boxes) + (plan.boxes === 1 ? " box of " : " boxes of ") + plan.cpb }]} />}
      {!!k.pm && <Notice t={"Empty " + unit + " have no label to scan. The app takes the oldest stock first."} />}
    </>
  );
}

/**
 * The box the cans go into, how many boxes that is (it follows the cans) and
 * the oldest lot of that box here. The ERP's fill takes no boxes: packing
 * draws them, oldest first, which is why this lot is the one named.
 */
export function FillBoxes({ d }: { d: Draft }) {
  const db = floor(), k = d.sku ? db.sku[d.sku] : undefined;
  if (!k) return null;
  const opts = fillBoxOptions(db, d.sku);
  if (!opts.length) return <Notice t={k.kind === "drum" ? "Drums are not boxed. Nothing to do here — tap Next." : "This product is sold loose. No boxes are needed — tap Next."} />;
  const pick = d.fbox && opts.includes(d.fbox) ? d.fbox : opts[0];
  const plan = fillBoxPlan(db, pick, d.filled ?? 0)!;
  const b = db.box[pick];
  const facts: Fact[] = [
    { l: "Box lot", v: plan.lot ?? (plan.have == null ? "Not counted" : "None here"), code: !!plan.lot },
    { l: "Picked by", v: "Oldest first" },
  ];
  if (plan.lotLeft != null) facts.push({ l: "Boxes left in this lot", v: nf(plan.lotLeft) });
  return (
    <>
      <Card style={st.product}>
        <ArtWell w={64} r={16}>{art("box", k.col, b.cpb + "×" + k.tag, 48)}</ArtWell>
        <View style={ui.grow}>
          <Txt s={13} c={C.mute}>Box category</Txt>
          <Txt s={18} lh={23} w={700}>{k.n + " " + k.size}</Txt>
          <Txt s={14} c={C.ink2} style={{ marginTop: 2 }}>{"Box of " + b.cpb + " " + (k.kind === "drum" ? "drums" : "cans") + (b.type ? " · " + b.type : "")}</Txt>
        </View>
      </Card>
      {opts.length > 1 && (
        <Grid cols={Math.min(3, opts.length)} gap={8}>
          {opts.map((o) => (
            <Press key={o} touch="pick" selected={o === pick} onPress={() => setD((z) => { z.fbox = o; })} style={[ui.middle, st.option, o === pick ? st.on : st.off]}>
              <Txt s={15} w={700} center>{db.box[o].cpb + " / box"}</Txt>
            </Press>
          ))}
        </Grid>
      )}
      <Card style={{ padding: 14 }}>
        <View style={st.between}>
          <Txt s={15} w={700} style={ui.shrink}>Number of boxes</Txt>
          <Txt s={13} w={600} c={C.green} style={st.tag}>Worked out</Txt>
        </View>
        <View style={st.big}>
          <Txt s={40} lh={44} w={700}>{nf(plan.boxes)}</Txt>
          <Txt c={C.ink2}>boxes</Txt>
        </View>
        <Txt s={14} lh={20} c={C.mute} style={{ marginTop: 4 }}>{nf(d.filled) + " ÷ " + plan.cpb + " per box" + (plan.loose ? ", " + nf(plan.loose) + " left over" : "") + ". It changes when the cans change."}</Txt>
      </Card>
      <FactRows rows={facts} />
      {plan.have != null && plan.need > plan.have
        ? <Notice tone="warn" t={"Only " + nf(plan.have) + " empty boxes here; packing needs " + nf(plan.need) + ". Tell your supervisor."} />
        : <Notice tone="ok" t="Empty boxes go first in, first out. Nothing to scan here." />}
    </>
  );
}

const st = StyleSheet.create({
  facts: { paddingVertical: 2, paddingHorizontal: 16 },
  fact: { paddingVertical: 12 },
  rule: { borderTopWidth: 1, borderTopColor: C.line3 },
  act: { flexShrink: 0, height: 40, paddingHorizontal: 4, justifyContent: "center" },
  product: { padding: 14, flexDirection: "row", gap: 14, alignItems: "center" },
  lot: { gap: 12, width: "100%", paddingVertical: 12, paddingHorizontal: 14, backgroundColor: C.white, borderWidth: 1, borderColor: C.line, borderRadius: 16 },
  stripe: { width: 10, height: 40, borderRadius: 5, flexShrink: 0 },
  left: { flexShrink: 0, alignItems: "flex-end" },
  scan: { height: 54, backgroundColor: C.white, borderWidth: 1.5, borderColor: C.grey },
  option: { height: 54, borderRadius: 14 },
  on: { borderWidth: 3, borderColor: C.violet, backgroundColor: C.violetTint2 },
  off: { borderWidth: 1, borderColor: C.line, backgroundColor: C.white },
  between: { flexDirection: "row", justifyContent: "space-between", alignItems: "baseline", gap: 8 },
  tag: { flexShrink: 1, backgroundColor: C.greenTint, paddingVertical: 3, paddingHorizontal: 10, borderRadius: 12 },
  big: { flexDirection: "row", alignItems: "baseline", gap: 8, marginTop: 8 },
});
