import type { ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import { addRmDrum, clampBatches, lotUnit, mixDeviation, nf, removeRmDrum, rmPlan, stepBatches } from "@/lib/factory/rules";
import { CHECK_ITEMS, DOWN, type Draft, MIX_BATCH_MAX, REJ, type Task } from "@/lib/factory/types";
import { art, ic } from "../art";
import { type LotRow, ONE, type QField } from "../logic/constants";
import { floor, words } from "../logic/floor";
import { openKp, pickPhoto, setD } from "../logic/job";
import { openScan, rmKp } from "../logic/scan";
import { useApp } from "../state/store";
import { ArtWell, Button, C, Card, Grid, IconTile, Notice, Press, Row, Txt, ui } from "../ui";
import { BoxesOn } from "./shared";

type Step = { t: Task; d: Draft };

/* ================================================================ the parts a step is made of */

/** What to do on this step, in a sentence. */
const Sub = ({ children }: { children: string }) => <Txt s={15} lh={22} c={C.ink2}>{children}</Txt>;

type Fact = { l: string; v: string; warn?: boolean };

/** Small figures, two across. */
function Facts({ items }: { items: Fact[] }) {
  return (
    <Grid cols={2} gap={8}>
      {items.map((f) => (
        <View key={f.l} style={[st.fact, f.warn && { backgroundColor: C.amberTint }]}>
          <Txt s={12} c={C.mute}>{f.l}</Txt>
          <Txt s={18} lh={23} w={700} style={{ marginTop: 2 }}>{f.v}</Txt>
        </View>
      ))}
    </Grid>
  );
}

const BlockTitle = ({ children }: { children: string }) => <Txt s={15} w={700} c={C.ink2} style={{ marginBottom: 8 }}>{children}</Txt>;

/** How far a count has got, as a bar. */
function Progress({ l, v, done, color }: { l: string; v: string; done: number; color: string }) {
  return (
    <Card style={st.pad}>
      <View style={st.between}>
        <Txt s={15} w={600} c={C.ink2} style={ui.shrink}>{l}</Txt>
        <Txt s={15} w={700} style={ui.shrink}>{v}</Txt>
      </View>
      <View style={st.track}>
        <View style={[st.fill, { width: `${Math.round(done * 100)}%`, backgroundColor: color }]} />
      </View>
    </Card>
  );
}

/** One thing to scan: a drum, a tank, a pallet, a lot to load — and how much of it, where that is asked. */
export function LotCard({ o }: { o: LotRow }) {
  const T = words();
  return (
    <View style={[st.lot, { borderColor: o.err ? C.redLine : o.done ? C.greenLine : C.line }]}>
      <Row gap={12}>
        <ArtWell w={58} r={14}>{o.art}</ArtWell>
        <View style={ui.grow}>
          <Txt s={17} lh={22} w={700}>{o.name}</Txt>
          <Txt s={14} c={C.mute} style={{ marginTop: 1 }}>{o.need}</Txt>
        </View>
        {o.done && <IconTile icon="check" size={34} bg={C.green} color={C.white} iconSize={18} />}
      </Row>
      {!o.lot && (
        <Press onPress={o.scan} style={[ui.button, st.scan]}>
          {ic("qr", 22, C.white)}
          <Txt s={17} w={700} c={C.white} style={ui.shrink}>{o.scanL || T.scanLabel}</Txt>
        </Press>
      )}
      {!!o.lot && <Scanned o={o} lot={o.lot} />}
      {!!o.err && <Txt s={15} lh={21} w={700} c={C.red} style={{ marginTop: 10 }}>{o.err}</Txt>}
      {!!o.note && !o.err && <Txt s={14} lh={20} w={600} c={C.amber} style={st.note}>{o.note}</Txt>}
      {(o.add || o.remove) && (
        <View style={st.drums}>
          {o.add && (
            <Press onPress={o.add} style={[ui.middle, st.addDrum]}>
              {ic("plus", 20, C.violetInk)}
              <Txt s={16} w={700} c={C.violetInk} style={ui.shrink}>Add another drum</Txt>
            </Press>
          )}
          {o.remove && (
            <Press onPress={o.remove} style={[st.removeDrum, o.add ? { flexShrink: 0 } : { flex: 1 }]}>
              <Txt s={15} w={700} c={C.red} center>Remove this drum</Txt>
            </Press>
          )}
        </View>
      )}
    </View>
  );
}

/** The label that was scanned for a row, what is left in it, and how much was used. */
function Scanned({ o, lot }: { o: LotRow; lot: string }) {
  const T = words(), db = floor();
  const x = db.lots[lot];
  return (
    <View>
      <Row gap={8} style={st.label}>
        <Txt s={14} w={600} mono style={ui.shrink}>{lot}</Txt>
        {o.manual && <Txt s={11} w={700} c={C.amber} style={st.byPhoto}>By photo</Txt>}
        <Txt s={13} c={C.mute} style={st.left}>{x ? nf(x.avail) + " " + lotUnit(db, x) + " left" : ""}</Txt>
        {o.swapL ? (
          <Txt s={12} w={700} c={C.green} style={st.scannedTag}>{"✓ Scanned"}</Txt>
        ) : (
          <Press onPress={o.scan} style={st.change}>
            <Txt s={14} w={700} c={C.violetInk} center>{T.change}</Txt>
          </Press>
        )}
      </Row>
      {!!o.swapL && <Button kind="s" h={48} label={o.swapL} onPress={o.scan} style={{ marginTop: 10 }} />}
      {o.qtyOpen && (
        <Press onPress={o.qtyOpen} style={[ui.row, st.qty, { borderColor: o.err ? C.red : o.qtyDone ? C.grey : C.violet, backgroundColor: o.qtyDone ? C.white : C.violetTint2 }]}>
          <Txt s={13} c={C.mute} style={ui.shrink}>{o.qtyL}</Txt>
          <Txt s={28} w={700} style={ui.shrink}>{o.qtyV}</Txt>
        </Press>
      )}
    </View>
  );
}

/** One number to enter: the keypad opens on it, and some take one more or one less beside it. */
export function CountField({ f }: { f: QField }) {
  const has = f.v != null && f.v !== 0 ? true : f.v === 0 && f.l === "Bad / damaged";
  const side = (run: (() => void) | undefined, icon: string, label: string) => (
    <Press touch="pick" onPress={run} label={label} style={[ui.middle, st.side]}>{ic(icon, 24, C.ink)}</Press>
  );
  return (
    <Card style={st.pad}>
      <Txt s={16} w={700} c={C.ink2}>{f.l}</Txt>
      <View style={st.fieldRow}>
        {f.step && side(f.minus, "minus", "Less")}
        <Press onPress={f.open} style={[st.number, { borderColor: f.err ? C.red : has ? C.grey : C.violet, backgroundColor: has ? C.white : C.violetTint2 }]}>
          <Txt s={34} w={700} style={ui.shrink}>{f.v == null ? "—" : nf(f.v)}</Txt>
          <Txt s={16} c={C.mute} style={[ui.shrink, { marginLeft: 6 }]}>{f.unit}</Txt>
        </Press>
        {f.step && side(f.plus, "plus", "More")}
      </View>
      {!!f.sub && <Txt s={14} c={C.mute} style={{ marginTop: 8 }}>{f.sub}</Txt>}
      {!!f.err && <Txt s={15} lh={21} w={700} c={C.red} style={{ marginTop: 8 }}>{f.err}</Txt>}
    </Card>
  );
}

/** The old call shape, for a screen not yet moved over. */
export const fieldEl = (f: QField): ReactNode => <CountField key={f.l} f={f} />;

/** Did the machine stop, why, and for how long. */
function StopCard({ d }: { d: Draft }) {
  const T = words();
  const minutes = () =>
    openKp({
      l: "How many minutes did it stop?", unit: T.minutes, v: d.downMin, max: 480, maxL: "More than one shift — ask the supervisor",
      quick: [{ l: "15", v: 15 }, { l: "30", v: 30 }, { l: "60", v: 60 }],
      set: (v) => setD((z) => { z.downMin = v; }),
    });
  return (
    <Card style={st.pad}>
      <Txt s={16} w={700} c={C.ink2}>{T.stopped}</Txt>
      <View style={st.yesNo}>
        <Button kind={d.down === false ? "p" : "s"} h={54} label={T.noStop} onPress={() => setD((z) => { z.down = false; z.downR = null; z.downMin = null; })} style={st.one} />
        <Button kind={d.down ? "d" : "s"} h={54} label="Yes, it stopped" onPress={() => setD((z) => { z.down = true; })} style={st.one} />
      </View>
      {d.down && (
        <View>
          <View style={{ marginTop: 12 }}>
            <Grid cols={3} gap={8}>
              {DOWN.map(([l, icon]) => {
                const on = d.downR === l, fg = on ? C.red : C.ink2;
                return (
                  <Press key={l} touch="pick" selected={on} onPress={() => setD((z) => { z.downR = l; })} style={[ui.middle, st.why, on ? st.bad : st.plain]}>
                    {ic(icon, 24, fg)}
                    <Txt s={13} lh={16} w={700} c={fg}>{l}</Txt>
                  </Press>
                );
              })}
            </Grid>
          </View>
          <Press onPress={minutes} style={[ui.row, st.minutes, { borderColor: d.downMin ? C.grey : C.amberDot }]}>
            <Txt s={15} w={600} c={C.ink2} style={ui.shrink}>How long</Txt>
            <Txt s={24} w={700} style={ui.shrink}>{d.downMin ? d.downMin + " " + T.minutes : "Tap to enter"}</Txt>
          </Press>
        </View>
      )}
    </Card>
  );
}

/* ================================================================ mixing */

function MaterialsStep({ d }: Step) {
  const T = words(), db = floor();
  return (
    <>
      <Sub>Scan each drum. Then type how much you poured. If a drum runs out, add another drum for the rest.</Sub>
      {(d.rm ?? []).map((r, i) => {
        const x = r.lot ? db.lots[r.lot] : undefined;
        const p = rmPlan(d, i);
        const rm = db.rm[r.item];
        const err = x && (r.qty ?? 0) > x.avail ? "Only " + nf(x.avail) + " L left in this drum. Pour it all, then add another drum for the rest." : "";
        const short = p.last && p.poured < p.need ? p.need - p.poured : 0;
        const over = p.last && p.poured > p.need ? p.poured - p.need : 0;
        const exact = (n: number) => nf(Math.round(n * 1000) / 1000);
        const note = x && !r.qty && x.avail < p.rest
          ? "This drum has only " + nf(x.avail) + " L. Pour it all — then add another drum for the other " + nf(p.rest - x.avail) + " L."
          : short && r.qty
            ? nf(p.poured) + " of " + nf(p.need) + " L poured — " + exact(short) + " L still needed."
            : over ? exact(over) + " L more than the sheet. Type less." : "";
        const row: LotRow = {
          art: art("rm", rm?.col, rm?.code, 52),
          name: (rm?.n ?? r.item) + (r.extra ? " · next drum" : ""),
          need: r.extra ? "Still needed: " + nf(p.rest) + " L of " + nf(p.need) + " L" : (d.ownRecipe ? "Your recipe: " : "Sheet: ") + nf(p.need) + " L",
          lot: r.lot,
          manual: r.manual,
          scan: () => openScan("rm", { item: r.item, idx: i }),
          qtyL: T.used,
          qtyV: r.qty ? nf(r.qty) + " L" : "Tap to enter",
          qtyDone: !!r.qty,
          qtyOpen: () => rmKp(i),
          done: !!(x && r.qty && !err),
          err,
          note,
          add: p.last && r.lot && p.poured < p.need ? () => setD((z) => { z.rm = addRmDrum(z.rm!, i); }) : undefined,
          remove: r.extra ? () => setD((z) => { z.rm = removeRmDrum(z.rm!, i); }) : undefined,
        };
        return <LotCard key={i} o={row} />;
      })}
      <StopCard d={d} />
    </>
  );
}

function OutputStep({ t, d }: Step) {
  const db = floor(), sf = db.sfg[t.item!];
  const { exp, dev, over } = mixDeviation(db, t, d);
  const poured = (d.rm ?? []).reduce((a, r) => a + (r.qty || 0), 0);
  const litres: QField = {
    l: "Litres made",
    v: d.out ?? null,
    unit: "L",
    open: () => openKp({
      l: "How many litres of " + sf.short + " base were made?", unit: "L", v: d.out,
      max: Math.min(Math.round(exp * 1.2), Math.max(poured, 1)),
      maxL: poured && exp * 1.2 > poured ? "More than you poured (" + nf(poured) + " L). Check the tank again." : "Too much. Check the tank again.",
      quick: [{ l: nf(exp) + " L", v: exp }],
      set: (v) => setD((z) => { z.out = v; }),
    }),
    sub: "Read the tank gauge after mixing.",
  };
  return (
    <>
      <Facts items={[
        { l: "Expected", v: nf(exp) + " L" },
        { l: "Materials poured", v: nf(poured) + " L" },
        { l: "Difference", v: d.out ? (dev >= 0 ? "+" : "") + dev.toFixed(1) + "%" : "—", warn: over },
        { l: "Allowed", v: "±" + sf.tol + "%" },
      ]} />
      <CountField f={batchesField(d.batches ?? null)} />
      <CountField f={litres} />
      <StopCard d={d} />
      {over ? <Notice tone="warn" t="This is more or less than normal. You can send it. Your supervisor will check it." /> : !!d.out && <Notice tone="ok" t="This is normal." />}
    </>
  );
}

/** How many batches: the keypad, or half a batch at a time. */
export const batchesField = (v: number | null, sub?: string): QField => ({
  l: "Number of batches",
  v,
  unit: (v ?? 1) > 1 ? "batches" : "batch",
  open: () => openKp({ l: "Number of batches", unit: "", v, max: MIX_BATCH_MAX, decimals: true, set: (n) => setD((z) => { z.batches = clampBatches(n); }) }),
  step: true,
  minus: () => setD((z) => { z.batches = stepBatches(z.batches, -1); }),
  plus: () => setD((z) => { z.batches = stepBatches(z.batches, 1); }),
  sub,
});

/* ================================================================ filling */

function TankStep({ t, d }: Step) {
  const db = floor(), k = db.sku[d.sku!], base = db.sfg[k.sfg];
  const kept = !!d.fromLot && d.sfg === d.fromLot;
  return (
    <>
      <Sub>{kept ? "You scanned this tank to start the job." : t.sfg ? "Scan the tank you fill from. It should be " + t.sfg + "." : "Scan the " + (base?.short ?? "") + " base tank you fill from."}</Sub>
      <LotCard o={{
        art: art("tank", base?.col, base?.short, 52),
        name: base?.n ?? "",
        need: "Needed: about " + nf((t.target ?? 0) * k.l) + " L",
        lot: d.sfg ?? null,
        manual: d.sfgManual,
        scan: () => openScan("sfg"),
        done: !!d.sfg,
        ...(kept ? { swapL: "Scan a different tank" } : {}),
      }} />
    </>
  );
}

function CansStep({ t, d }: Step) {
  const db = floor(), sheet = db.sku[t.item!], k = db.sku[d.sku!];
  const sizes = Object.keys(db.sku).filter((x) => db.sku[x].sfg === sheet.sfg && db.sku[x].n === sheet.n);
  return (
    <>
      <View>
        <BlockTitle>Which size are you filling?</BlockTitle>
        <Grid cols={Math.min(3, sizes.length)} gap={8}>
          {sizes.map((x) => {
            const z = db.sku[x], on = d.sku === x;
            return (
              <Press key={x} touch="pick" selected={on} onPress={() => setD((q) => { if (q.sku !== x) { q.sku = x; q.pm = null; } })} style={[st.size, on ? st.sizeOn : st.plain]}>
                <View style={st.centre}>{art(z.kind, z.col, z.tag, 60)}</View>
                <Txt s={15} w={700} center style={{ marginTop: 4 }}>{z.size}</Txt>
                <Txt s={12} c={C.mute} center>{x === t.item ? "On task sheet" : "Not on sheet"}</Txt>
              </Press>
            );
          })}
        </Grid>
      </View>
      <LotCard o={{
        art: art(k.kind, C.faint, k.tag, 52),
        name: db.pm[k.pm] ?? "Empty " + k.kind + "s",
        need: "Needed: " + nf(t.target) + " pcs",
        lot: d.pm ?? null,
        manual: d.pmManual,
        scan: () => openScan("pm"),
        done: !!d.pm,
      }} />
      {d.sku !== t.item && <Notice tone="warn" t={"Your work sheet says " + sheet.size + ". Change it only if your supervisor tells you."} />}
    </>
  );
}

function CountStep({ t, d }: Step) {
  const db = floor(), k = db.sku[d.sku!];
  const unit = k.kind === "drum" ? "drums" : "cans";
  const litres = db.lots[d.sfg!]?.avail ?? 0, empties = db.lots[d.pm!]?.avail ?? 0;
  const good = Math.max(0, (d.filled || 0) - (d.rej || 0));
  const filled: QField = {
    l: unit === "drums" ? "Drums filled" : "Cans filled",
    v: d.filled ?? null,
    unit,
    open: () => openKp({
      l: "How many " + unit + " did you fill?", unit, v: d.filled,
      max: Math.min(empties, Math.floor(litres / k.l)), maxL: "Not enough base liquid or empty " + unit + " for that many",
      quick: [{ l: "Target " + nf(t.target), v: t.target ?? 0 }],
      set: (v) => setD((z) => { z.filled = v; }),
    }),
    sub: "Count every " + unit.slice(0, -1) + " you filled — good and bad.",
  };
  const bad: QField = {
    l: "Bad / damaged",
    v: d.rej ?? 0,
    unit,
    open: () => openKp({
      l: "How many are bad?", unit, v: d.rej, max: d.filled || 0, maxL: "Cannot be more than filled", quick: [{ l: "None", v: 0 }], allowZero: true,
      set: (v) => setD((z) => { z.rej = v; if (!v) z.rejR = null; }),
    }),
    step: true,
    minus: () => setD((z) => { z.rej = Math.max(0, (z.rej || 0) - 1); if (!z.rej) z.rejR = null; }),
    plus: () => setD((z) => { z.rej = Math.min(z.filled || 0, (z.rej || 0) + 1); }),
    err: (d.rej ?? 0) > (d.filled ?? 0) ? "More than filled" : "",
  };
  return (
    <>
      <Facts items={[
        { l: "Good " + unit, v: nf(good) },
        { l: "Good %", v: d.filled ? ((good / d.filled) * 100).toFixed(1) + "%" : "—" },
        { l: "Base liquid used", v: nf((d.filled || 0) * k.l) + " L" },
        { l: "Empty " + unit + " used", v: nf(d.filled || 0) },
      ]} />
      {(d.rej ?? 0) > 0 && (
        <View>
          <BlockTitle>Why were they damaged?</BlockTitle>
          <Grid cols={2} gap={8}>
            {REJ.map((r) => {
              const on = d.rejR === r;
              return (
                <Press key={r} touch="pick" selected={on} onPress={() => setD((z) => { z.rejR = r; })} style={[st.reason, on ? st.bad : st.plain]}>
                  <Txt s={15} w={700} c={on ? C.red : C.ink} center>{r}</Txt>
                </Press>
              );
            })}
          </Grid>
        </View>
      )}
      <CountField f={filled} />
      <CountField f={bad} />
      <StopCard d={d} />
    </>
  );
}

/* ================================================================ packing */

function PalletsStep({ d }: Step) {
  const T = words(), db = floor(), b = db.box[d.box!], k = db.sku[b.sku];
  const pallets = d.fg ?? [];
  const kept = !!d.fromLot && pallets.some((g) => g.lot === d.fromLot);
  const have = pallets.reduce((a, g) => a + (db.lots[g.lot]?.avail ?? 0), 0);
  const drop = (i: number) => setD((z) => { z.fg!.splice(i, 1); });
  return (
    <>
      <Sub>{kept ? "You scanned this pallet to start the job. Add another pallet if it runs short." : "Scan each pallet of filled " + k.size + " cans you pack from. You can add more than one."}</Sub>
      {pallets.length > 0 && <Facts items={[{ l: "Cans scanned", v: nf(have) }, { l: "Enough for", v: nf(Math.floor(have / b.cpb)) + " boxes" }]} />}
      {pallets.map((g, i) => {
        const started = g.lot === d.fromLot;
        return (
          <LotCard key={i} o={{
            art: art("can", k.col, k.tag, 52),
            name: "Pallet " + (i + 1),
            need: k.n + " " + k.size,
            lot: g.lot,
            manual: g.manual,
            done: true,
            scan: () => { drop(i); if (started) openScan("fg"); },
            ...(started ? { swapL: "Scan a different pallet" } : {}),
          }} />
        );
      })}
      <LotCard o={{
        art: art("can", C.grey, "+", 52),
        name: pallets.length ? "Add another pallet" : "First pallet",
        need: "Filled " + k.size + " cans",
        lot: null,
        scan: () => openScan("fg"),
        scanL: T.scanLabel,
      }} />
    </>
  );
}

function BoxesStep({ t, d }: Step) {
  const db = floor(), b = db.box[d.box!];
  const have = (d.fg ?? []).reduce((a, g) => a + (db.lots[g.lot]?.avail ?? 0), 0);
  const prior = t.carry || 0, total = prior + (d.boxes || 0);
  const full = Math.floor(total / b.batch), rem = total % b.batch;
  const packed: QField = {
    l: "Boxes packed",
    v: d.boxes ?? null,
    unit: "boxes",
    open: () => openKp({
      l: "How many full boxes did you pack?", unit: "boxes", v: d.boxes,
      max: Math.floor(have / b.cpb), maxL: "Not enough filled cans scanned for that many",
      quick: [{ l: "Target " + nf(t.target), v: t.target ?? 0 }],
      set: (v) => setD((z) => { z.boxes = v; }),
    }),
    sub: "Count only full, sealed boxes.",
  };
  return (
    <>
      <Facts items={[
        { l: "Cans per box", v: String(b.cpb) },
        { l: "Box type", v: b.type },
        { l: "Cans available", v: nf(have) },
        { l: "Cans needed", v: nf((d.boxes || 0) * b.cpb) },
      ]} />
      <CountField f={packed} />
      <Progress l="Next batch" v={rem + " / " + b.batch + " boxes"} done={rem / b.batch} color={rem ? C.amberDot : C.green} />
      <StopCard d={d} />
      {!!prior && <Notice t={prior + " boxes were packed before. They are added first."} />}
      {!!d.boxes && full > 0 && <Notice tone="ok" t={full + " full batch" + (full > 1 ? "es" : "") + " of " + b.batch + " boxes are ready to sell."} />}
      {!!d.boxes && rem > 0 && <Notice tone="warn" t={rem + " boxes wait for the next batch. They can be sold when it has " + b.batch + "."} />}
    </>
  );
}

/* ================================================================ one order's loading — an older page's job */

/** The picture of an order line: its box, or the can or drum itself. */
function lineArt(sku: string, size: number) {
  const db = floor(), b = db.box[sku], k = db.sku[b ? b.sku : sku];
  return b ? art("box", k?.col, b.cpb + "×" + k?.tag, size) : art(k?.kind ?? "can", k?.col, k?.tag, size);
}

function OrderStep({ t }: Step) {
  const ord = floor().orders[t.order!];
  return (
    <>
      {ord && <Facts items={[{ l: "Customer", v: ord.cust }, { l: "Town", v: ord.city }, { l: "Truck", v: ord.vehicle }, { l: "Transporter", v: ord.trans }]} />}
      {ord?.lines.map((ln, i) => (
        <Card key={i} style={st.line}>
          <ArtWell w={60} r={14}>{lineArt(ln.sku, 56)}</ArtWell>
          <View style={ui.grow}>
            <Txt s={16} lh={21} w={700}>{ln.label}</Txt>
            <Txt s={20} w={700} style={{ marginTop: 2 }}>{nf(ln.qty) + " " + ln.unit}</Txt>
            <Txt s={12} c={C.mute} mono style={{ marginTop: 2 }}>{ln.alloc.length ? ln.alloc.map((a) => a[0] + " × " + a[1]).join("   ") : "Lot found by scanning on the lorry"}</Txt>
          </View>
        </Card>
      ))}
      {!!ord?.blocked && <Notice tone="warn" t={ord.blocked} />}
      <Notice t="Load only the items shown here." />
    </>
  );
}

function LoadStep({ t, d }: Step) {
  const bd = useApp((s) => s.board);
  const db = floor(), ord = db.orders[t.order!];
  const boxed = new Set(bd && bd.order === t.order ? Object.keys(bd.perLot) : []);
  const rows: LotRow[] = [];
  let need = 0, got = 0;
  ord?.lines.forEach((ln) => {
    need += ln.qty;
    const short = ln.label.split(" · ")[0];
    ln.alloc.forEach(([lot, qty]) => {
      const v = d.loads?.[lot];
      got += v || 0;
      rows.push({
        art: lineArt(ln.sku, 52),
        name: lot,
        need: "Load " + qty + " " + ln.unit + " · " + short,
        lot: v !== undefined ? lot : null,
        scan: () => openScan("load"),
        qtyL: "Loaded",
        qtyV: v != null ? v + " " + (v === 1 ? ONE[ln.unit] ?? ln.unit : ln.unit) : "Tap to enter",
        qtyDone: v === qty,
        done: v === qty,
        /* Boxes scanned one by one are short until the last one: that is progress, not a mistake. */
        err: v != null && v !== qty && !(boxed.has(lot) && v < qty) ? (v > qty ? "Too many — the order takes " + qty : "Short by " + (qty - v) + ". Load " + qty + " or tell the dispatch head.") : "",
        qtyOpen: () => openKp({
          l: "How many did you load from " + lot + "?", unit: ln.unit, v, max: qty, maxL: "This order takes " + qty + " from this lot",
          quick: [{ l: "All " + qty, v: qty }],
          set: (q) => setD((z) => { z.loads = { ...(z.loads ?? {}), [lot]: q }; }),
        }),
      });
    });
    /* No lot given yet is not a wait: the label the loader scans is what
       gives the order its lot (the ERP's dispatch desk allocates it). */
    const left = ln.qty - ln.alloc.reduce((a, z) => a + z[1], 0);
    if (left <= 0) return;
    const byBox = !!db.box[ln.sku];
    rows.push({
      art: lineArt(ln.sku, 52),
      name: short,
      need: nf(left) + " " + ln.unit + " still to find. Scan the " + (byBox ? "box label" : "lot label") + " of what goes on the lorry.",
      lot: null,
      scan: () => openScan("load"),
      scanL: byBox ? "Scan a box" : "Scan the lot label",
    });
  });
  return (
    <>
      <Sub>Scan the label on each box as it goes on the lorry. Each box is counted in the office at once.</Sub>
      {rows.map((o, i) => <LotCard key={i} o={o} />)}
      <BoxesOn t={t} />
      <Progress l="Loaded" v={got + " / " + need} done={got / Math.max(1, need)} color={got === need ? C.green : C.violet} />
    </>
  );
}

function ChecksStep({ d }: Step) {
  return (
    <>
      {CHECK_ITEMS.map(([k, l]) => {
        const on = !!d.checks?.[k];
        return (
          <Press key={k} touch="pick" selected={on} onPress={() => setD((z) => { z.checks = { ...(z.checks ?? {}), [k]: !z.checks?.[k] }; })} style={[ui.row, st.check, { borderColor: on ? C.greenLine : C.line }]}>
            <View style={[ui.middle, st.tick, on ? { backgroundColor: C.green } : st.tickOff]}>{on && ic("check", 20, C.white)}</View>
            <View style={ui.grow}>
              <Txt s={16} lh={21} w={600}>{l}</Txt>
            </View>
          </Press>
        );
      })}
      <Press onPress={() => (d.photo ? setD((z) => { z.photo = null; z.photoId = null; }) : void pickPhoto())} style={[ui.row, st.check, { borderColor: d.photo ? C.greenLine : C.violetLine }]}>
        <View style={[ui.middle, st.tick, { backgroundColor: d.photo ? C.green : C.violetTint }]}>{ic("camera", 20, d.photo ? C.white : C.violetInk)}</View>
        <View style={ui.grow}>
          <Txt s={16} lh={21} w={600}>{d.photo ? "Photo taken · " + d.photo : "Take a photo of the loaded truck"}</Txt>
          <Txt s={13} c={C.mute} style={{ marginTop: 2 }}>The photo is kept as proof.</Txt>
        </View>
      </Press>
      <Notice t="This only says the truck is loaded right. The office will send the order." />
    </>
  );
}

/* ================================================================ which step */

const STEPS: Record<string, (p: Step) => ReactNode> = { materials: MaterialsStep, output: OutputStep, sfg: TankStep, pack: CansStep, count: CountStep, fglot: PalletsStep, boxes: BoxesStep, order: OrderStep, load: LoadStep, checklist: ChecksStep };

/** The form steps — materials, output, base liquid, can size, count, pallets, boxes, order, load, checks. */
export function FormStep({ k, t, d }: Step & { k: string }) {
  const One = STEPS[k];
  return One ? <One t={t} d={d} /> : null;
}

const st = StyleSheet.create({
  pad: { padding: 14 },
  one: { flex: 1 },
  centre: { flexDirection: "row", justifyContent: "center" },
  between: { flexDirection: "row", justifyContent: "space-between" },
  fact: { backgroundColor: C.white, borderWidth: 1, borderColor: C.line, borderRadius: 14, paddingVertical: 10, paddingHorizontal: 12 },
  track: { height: 12, borderRadius: 6, backgroundColor: C.line2, marginTop: 10, overflow: "hidden" },
  fill: { height: 12, borderRadius: 6 },
  plain: { borderWidth: 1, borderColor: C.line, backgroundColor: C.white },
  bad: { borderWidth: 2, borderColor: C.red, backgroundColor: C.redTint },

  lot: { backgroundColor: C.white, borderWidth: 1, borderRadius: 18, padding: 14 },
  scan: { marginTop: 12, height: 56, borderRadius: 14, backgroundColor: C.violet },
  note: { marginTop: 10, backgroundColor: C.amberTint, borderRadius: 12, paddingVertical: 8, paddingHorizontal: 12 },
  drums: { flexDirection: "row", gap: 8, marginTop: 10 },
  addDrum: { flex: 1, flexDirection: "row", gap: 8, height: 52, borderRadius: 14, borderWidth: 2, borderColor: C.violet, backgroundColor: C.violetTint2 },
  removeDrum: { height: 52, paddingHorizontal: 16, justifyContent: "center", borderRadius: 14, borderWidth: 1.5, borderColor: C.grey, backgroundColor: C.white },
  label: { marginTop: 12, backgroundColor: C.bg, borderRadius: 12, paddingVertical: 8, paddingLeft: 12, paddingRight: 6 },
  byPhoto: { flexShrink: 1, backgroundColor: C.amberTint, borderRadius: 8, paddingVertical: 2, paddingHorizontal: 6 },
  left: { flex: 1, textAlign: "right" },
  scannedTag: { flexShrink: 1, backgroundColor: C.greenTint, borderRadius: 9, paddingVertical: 2, paddingHorizontal: 8 },
  change: { flexShrink: 1, height: 36, paddingHorizontal: 8, justifyContent: "center" },
  qty: { width: "100%", marginTop: 10, minHeight: 68, borderRadius: 14, borderWidth: 2, justifyContent: "space-between", paddingHorizontal: 16 },

  fieldRow: { flexDirection: "row", gap: 10, marginTop: 10 },
  side: { width: 60, borderRadius: 14, borderWidth: 1.5, borderColor: C.grey, backgroundColor: C.white },
  number: { flex: 1, minHeight: 72, flexDirection: "row", alignItems: "baseline", justifyContent: "center", paddingVertical: 14, paddingHorizontal: 8, borderRadius: 14, borderWidth: 2 },

  yesNo: { flexDirection: "row", gap: 10, marginTop: 10 },
  why: { height: 78, borderRadius: 14, gap: 6, padding: 4 },
  minutes: { width: "100%", marginTop: 10, height: 60, borderRadius: 14, borderWidth: 1.5, backgroundColor: C.white, justifyContent: "space-between", paddingHorizontal: 16 },

  size: { paddingVertical: 10, paddingHorizontal: 6, borderRadius: 16, justifyContent: "center" },
  sizeOn: { borderWidth: 3, borderColor: C.violet, backgroundColor: C.violetTint2 },
  reason: { height: 54, borderRadius: 14, justifyContent: "center" },
  line: { padding: 14, flexDirection: "row", gap: 12, alignItems: "center" },

  check: { gap: 14, width: "100%", minHeight: 64, paddingVertical: 12, paddingHorizontal: 14, borderRadius: 16, borderWidth: 1, backgroundColor: C.white },
  tick: { width: 32, height: 32, borderRadius: 10 },
  tickOff: { borderWidth: 2, borderColor: C.grey, backgroundColor: C.white },
});
