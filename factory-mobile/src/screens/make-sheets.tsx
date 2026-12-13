import { StyleSheet, View } from "react-native";
import { batchLitres, emptyBoxShort, emptyPackHere, FILL_FROM_LOT_MAX, fillFromLot, fillStartQty, lotName, nf, PACK_FROM_LOT_MAX, packFromLot, packNeeds, packStartQty, recipeLines, recipeProblem, recipeRm, skuPackLine } from "@/lib/factory/rules";
import type { FactoryData } from "@/lib/factory/types";
import { art, ic } from "../art";
import { call } from "../api";
import { floor, showToast, words } from "../logic/floor";
import { openKp, setD, startTask } from "../logic/job";
import type { FillSheet as Fill, PackSheet as Pack, RecipeSheet as Recipe } from "../model";
import { get, set, useApp } from "../state/store";
import { Bit, Button, C, Field, Grid, LongList, memoRow, Notice, Press, Row, Txt, ui, type Tone } from "../ui";
import { Ask, ChoiceTile, closeSheet, SheetFrame, sheetInner, Stepper, useSheet } from "./sheet-frame";

/* ------------------------------------------------------------ the worker's own recipe */

const putRecipe = (p: Partial<Recipe>) => set((s) => (s.sheet?.type === "recipe" ? { sheet: { ...s.sheet, ...p } } : null));
const toRecipe = () => putRecipe({ adding: false, q: "" });

export function RecipeSheet() {
  const sh = useSheet("recipe");
  const { flow, db } = useApp((s) => ({ flow: s.flow, db: s.db, lang: s.lang }));
  if (!sh || !db) return null;
  if (!flow || flow.task.proc !== "mixing") {
    return (
      <SheetFrame title="Your recipe" acts={[{ l: words().back, run: closeSheet, h: 56, flex: 1 }]}>
        <Notice tone="warn" t="Open the mixing job again." />
      </SheetFrame>
    );
  }
  return sh.adding ? <MaterialPicker sh={sh} db={db} /> : <RecipeLines sh={sh} db={db} />;
}

type Pair = { key: string; title?: string; first: boolean; items: string[] };

/** The materials two to a line, each group's name over its first line: one list, so only what is on the screen is drawn. */
function pairs(groups: [string, string[]][]): Pair[] {
  const out: Pair[] = [];
  for (const [title, keys] of groups) {
    if (keys.length) out.push({ key: "t:" + title, title, first: !out.length, items: [] });
    for (let i = 0; i < keys.length; i += 2) out.push({ key: keys[i], first: i === 0, items: keys.slice(i, i + 2) });
  }
  return out;
}

const addMaterial = (item: string) => {
  const sh = get().sheet;
  if (sh?.type === "recipe") putRecipe({ adding: false, q: "", lines: [...sh.lines, { item, per: null }] });
};

const Material = memoRow(function Material({ k, name, code, col, sub, used }: { k: string; name: string; code: string; col: string; sub: string; used: boolean }) {
  const inside = (
    <>
      {art("rm", col, code, 40)}
      <View style={ui.grow}>
        <Txt s={15} lh={19} w={700}>{name}</Txt>
        <Txt s={12} c={C.mute} style={{ marginTop: 2 }}>{sub}</Txt>
      </View>
    </>
  );
  /* Greyed on the box round it: a Press sets its own opacity. */
  if (used) return <View style={[ui.row, st.material, { opacity: 0.45 }]}>{inside}</View>;
  return <Press onPress={() => addMaterial(k)} style={[ui.row, st.material]}>{inside}</Press>;
});

function MaterialPicker({ sh, db }: { sh: Recipe; db: FactoryData }) {
  const q = (sh.q ?? "").trim().toLowerCase();
  const used = new Set(sh.lines.map((l) => l.item));
  const here: Record<string, number> = {};
  for (const x of Object.values(db.lots)) if (x.type === "rm" && x.loc === db.loc && x.status === "ok" && x.avail > 0) here[x.item] = (here[x.item] ?? 0) + x.avail;
  const all = Object.keys(db.rm)
    .filter((k) => !q || db.rm[k].n.toLowerCase().includes(q) || db.rm[k].code.toLowerCase().includes(q))
    .sort((a, b) => db.rm[a].n.localeCompare(db.rm[b].n));
  const inStock = all.filter((k) => here[k]), rest = all.filter((k) => !here[k]);
  const tile = (k: string) => {
    const inIt = used.has(k), m = db.rm[k];
    return <Material key={k} k={k} name={m.n} code={m.code} col={m.col} used={inIt} sub={inIt ? "In your recipe" : here[k] ? nf(here[k]) + " L here" : "None here"} />;
  };
  return (
    <SheetFrame list title="Add a material" sub="Every raw material in the ERP. One already in your recipe is greyed out." acts={[{ l: words().back, run: toRecipe, h: 56, flex: 1 }]}>
      <LongList
        items={pairs([["In stock here", inStock], [inStock.length ? "Not at this godown" : "All materials", rest]])}
        id={(x) => x.key}
        style={ui.inSheet}
        inner={st.materials}
        head={<Field value={sh.q ?? ""} onChange={(v) => putRecipe({ q: v })} autoFocus placeholder="Search materials" label="Search materials" style={st.search} />}
        empty={<View style={{ marginTop: sheetInner.gap }}><Notice t={"No material matches “" + (sh.q ?? "") + "”."} /></View>}
        row={(x) =>
          x.title ? <Txt s={13} w={700} c={C.mute} style={{ marginTop: sheetInner.gap }}>{x.title}</Txt> : <View style={{ marginTop: 8 }}><Grid cols={2} gap={8}>{x.items.map(tile)}</Grid></View>
        }
      />
    </SheetFrame>
  );
}

/** One material of the recipe: its litres to type, and a way off. */
function RecipeLine({ sh, i, name, col, added }: { sh: Recipe; i: number; name: string; col?: string; added: boolean }) {
  const { per } = sh.lines[i];
  const askLitres = () =>
    openKp({
      l: "Litres of " + name + " for 1 batch", unit: "L", v: per, decimals: true,
      back: () => set({ sheet: sh }),
      set: (v) => set({ sheet: { ...sh, lines: sh.lines.map((x, j) => (j === i ? { ...x, per: v } : x)) } }),
    });
  return (
    <Row gap={8} style={[st.recipeLine, i > 0 && st.rule]}>
      <View style={[st.swatch, { backgroundColor: col ?? C.ink2 }]} />
      <Txt w={600} style={ui.grow}>
        {name}
        {added && <Bit s={11} w={700} c={C.amber} style={{ backgroundColor: C.amberTint }}>added</Bit>}
      </Txt>
      <Press onPress={askLitres} style={[st.litres, per ? st.litresSet : null]}>
        <Txt s={per ? 16 : 14} w={per ? 800 : 700} c={per ? C.ink : C.red} style={{ textAlign: "right" }}>{per ? nf(per) + " L" : "Enter L"}</Txt>
      </Press>
      <Press onPress={() => putRecipe({ lines: sh.lines.filter((_, j) => j !== i) })} label={"Take " + name + " off"} style={[ui.middle, st.off]}>{ic("x", 18, C.mute)}</Press>
    </Row>
  );
}

function RecipeLines({ sh, db }: { sh: Recipe; db: FactoryData }) {
  const f = get().flow!, t = f.task, lines = sh.lines;
  const batches = f.d.batches ?? t.batches ?? 1;
  const sheet = recipeLines(db, t, null);
  const onSheet = new Set(sheet.map((l) => l.item));
  const problem = recipeProblem(lines, db.rm);
  const same = lines.length === sheet.length && lines.every((l, i) => l.item === sheet[i].item && l.per === sheet[i].per);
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
  return (
    <SheetFrame
      title="Your recipe"
      sub={"Litres for 1 batch" + (batches !== 1 ? " — you are making " + batches + " batches" : "") + ". Your supervisor will see that you changed the recipe."}
      acts={[{ l: "Cancel", run: closeSheet, flex: 1 }, { l: "Use this recipe", run: use, kind: problem ? "off" : "p", flex: 2 }]}
    >
      <View>
        {lines.map((l, i) => <RecipeLine key={l.item} sh={sh} i={i} name={db.rm[l.item]?.n ?? l.item} col={db.rm[l.item]?.col} added={!onSheet.has(l.item)} />)}
      </View>
      <Press onPress={() => putRecipe({ adding: true, q: "" })} style={[ui.row, st.add]}>
        {ic("plus", 20, C.violetDeep)}
        <Txt w={700} c={C.violetDeep} center style={ui.shrink}>Add a material</Txt>
      </Press>
      <Row style={st.makes}>
        <Txt s={15} c={C.ink2} style={ui.shrink}>One batch makes</Txt>
        <Txt w={700} style={ui.shrink}>{nf(batchLitres(lines)) + " L"}<Bit w={500} c={C.mute}>{"  (sheet " + nf(batchLitres(sheet)) + " L)"}</Bit></Txt>
      </Row>
      {!!problem && <Notice tone="warn" t={problem} />}
    </SheetFrame>
  );
}

/* ------------------------------------------------------------ a filling from the tank just scanned */

const putFill = (p: Partial<Fill>) => set((s) => (s.sheet?.type === "fill" ? { sheet: { ...s.sheet, ...p } } : null));

const pickSku = (sku: string) => {
  const sh = get().sheet;
  if (sh?.type !== "fill") return;
  const db = floor();
  putFill({ sku, qty: fillStartQty(db.sku[sku].l, db.lots[sh.lot]?.avail ?? 0) });
};

/** More than the tank holds cannot be started. */
const fillOver = (sh: Fill, db: FactoryData) => !!sh.sku && sh.qty * db.sku[sh.sku].l > (db.lots[sh.lot]?.avail ?? 0);

async function startFill(sh: Fill) {
  if (get().busy || !sh.sku || fillOver(sh, floor())) return;
  set({ busy: true });
  try {
    const r = await call("startFill", { lot: sh.lot, item: sh.sku, qty: sh.qty });
    if (!r.ok) return showToast(r.error);
    set({ db: r.data, sheet: null }, () => startTask(r.id, { sfg: sh.lot, sfgManual: false, fromLot: sh.lot }));
  } catch {
    showToast("No network. Try again when it is back.");
  } finally {
    set({ busy: false });
  }
}

export function FillSheet() {
  const sh = useSheet("fill");
  const { me, db, busy } = useApp((s) => ({ me: s.me, db: s.db, busy: s.busy, lang: s.lang }));
  if (!sh || !me || !db) return null;
  const T = words(), f = fillFromLot(me, db, sh.lot), lot = db.lots[sh.lot];
  const k = sh.sku ? db.sku[sh.sku] : null;
  const unit = k?.kind === "drum" ? "drums" : "cans";
  const most = k ? Math.max(1, Math.min(FILL_FROM_LOT_MAX, Math.floor((lot?.avail ?? 0) / k.l))) : FILL_FROM_LOT_MAX;
  const empty = k ? emptyPackHere(db, k.pm) : null, over = fillOver(sh, db);
  const askQty = () => openKp({ l: "How many " + unit + "?", unit, v: sh.qty, max: most, maxL: "This lot fills " + nf(most) + " " + unit + " at most.", set: (v) => set({ sheet: { ...sh, qty: v } }) });
  return (
    <SheetFrame
      title="New filling"
      sub={"From " + sh.lot + " · " + lotName(db, lot) + " · " + nf(lot?.avail) + " L left"}
      acts={[{ l: T.back, run: closeSheet, flex: 1 }, { l: busy ? T.sending : "Start filling", run: () => void startFill(sh), kind: k && !over && !busy ? "p" : "off", flex: 2 }]}
    >
      <View>
        <Ask>What are you filling?</Ask>
        <Grid cols={3} gap={8}>
          {(f?.ok ? f.skus : []).map((key) => {
            const s = db.sku[key];
            return <ChoiceTile key={key} small v={key} l={s.n + " " + s.size} sub={skuPackLine(db, key)} kind={s.kind} col={s.pm ? s.col : C.faint} tag={s.tag} on={sh.sku === key} onPick={pickSku} />;
          })}
        </Grid>
      </View>
      {k && <Stepper ask={"How many " + unit + "?"} v={nf(sh.qty)} onLess={() => putFill({ qty: Math.max(1, sh.qty - 1) })} onMore={() => putFill({ qty: Math.min(most, sh.qty + 1) })} onType={askQty} />}
      {k && <Notice tone={over ? "warn" : "info"} t={nf(sh.qty) + " × " + k.size + " = " + nf(sh.qty * k.l) + " L of the " + nf(lot?.avail) + " L in this lot." + (empty != null ? " Empty " + k.size + " " + unit + " here: " + nf(empty) + "." : "")} />}
    </SheetFrame>
  );
}

/* ------------------------------------------------------------ packing from the pallet just scanned */

const putPack = (p: Partial<Pack>) => set((s) => (s.sheet?.type === "pack" ? { sheet: { ...s.sheet, ...p } } : null));

const pickBox = (box: string) => {
  const sh = get().sheet;
  if (sh?.type !== "pack") return;
  const db = floor();
  putPack({ box, qty: packStartQty(db.box[box].cpb, db.lots[sh.lot]?.avail ?? 0) });
};

/** What so many boxes need, said to the worker. `short`: there are not the empty boxes for it, so it cannot start. */
function packSays(sh: Pack, db: FactoryData): { says: { t: string; tone: Tone }[]; short: boolean } {
  const b = sh.box ? db.box[sh.box] : null;
  if (!b) return { says: [], short: false };
  const need = packNeeds(db, sh.box!, sh.qty);
  if (!need) return { says: [], short: false };
  const have = db.lots[sh.lot]?.avail ?? 0;
  const short = emptyBoxShort(need.emptyNeed, need.emptyHave, need.newBatches, b.batch, b.type, db.loc);
  const says: { t: string; tone: Tone }[] = [{ tone: "info", t: nf(sh.qty) + " × " + b.cpb + " = " + nf(need.cans) + " cans of the " + nf(have) + " in this lot." + (need.emptyHave != null ? " Empty " + b.type + " here: " + nf(need.emptyHave) + "." : "") }];
  if (need.cans > have) says.push({ tone: "warn", t: nf(sh.qty) + " boxes need " + nf(need.cans) + " cans; " + sh.lot + " has " + nf(have) + ". You can start. In the job, scan another pallet for the other " + nf(need.cans - have) + "." });
  if (need.open && need.intoOpen > 0) says.push({ tone: "warn", t: "Batch " + need.open.code + " is open with " + nf(need.open.have) + " of " + nf(need.open.of) + " boxes. These go in it first." });
  if (short) says.push({ tone: "warn", t: short + " Get more empty boxes, or pack fewer." });
  return { says, short: !!short };
}

async function startPack(sh: Pack) {
  if (get().busy || !sh.box || packSays(sh, floor()).short) return;
  set({ busy: true });
  try {
    const r = await call("startPack", { lot: sh.lot, item: sh.box, qty: sh.qty });
    if (!r.ok) return showToast(r.error);
    set({ db: r.data, sheet: null }, () => startTask(r.id, { fg: [{ lot: sh.lot }], fromLot: sh.lot }));
  } catch {
    showToast("No network. Try again when it is back.");
  } finally {
    set({ busy: false });
  }
}

export function PackSheet() {
  const sh = useSheet("pack");
  const { me, db, busy } = useApp((s) => ({ me: s.me, db: s.db, busy: s.busy, lang: s.lang }));
  if (!sh || !me || !db) return null;
  const T = words(), f = packFromLot(me, db, sh.lot), lot = db.lots[sh.lot];
  const b = sh.box ? db.box[sh.box] : null, k = b ? db.sku[b.sku] : null;
  const { says, short } = packSays(sh, db);
  const askQty = () => openKp({ l: "How many boxes?", unit: "boxes", v: sh.qty, max: PACK_FROM_LOT_MAX, maxL: "At most " + nf(PACK_FROM_LOT_MAX) + " boxes.", set: (v) => set({ sheet: { ...sh, qty: v } }) });
  return (
    <SheetFrame
      title="New packing batch"
      sub={"From " + sh.lot + " · " + (k ? k.n + " " + k.size : lotName(db, lot)) + " · " + nf(lot?.avail ?? 0) + " cans"}
      acts={[{ l: T.back, run: closeSheet, flex: 1 }, { l: busy ? T.sending : "Start packing", run: () => void startPack(sh), kind: b && !short && !busy ? "p" : "off", flex: 2 }]}
    >
      <View>
        <Ask>Which box?</Ask>
        <Grid cols={2} gap={8}>
          {(f?.ok ? f.boxes : []).map((key) => {
            const x = db.box[key], s = db.sku[x.sku];
            return <ChoiceTile key={key} small v={key} l={x.cpb + " cans / box"} sub={"Batch of " + x.batch + " boxes"} kind="box" col={s?.col} tag={x.cpb + "×" + (s?.tag ?? "")} on={sh.box === key} onPick={pickBox} />;
          })}
        </Grid>
      </View>
      {b && <Stepper ask="How many boxes?" v={nf(sh.qty)} onLess={() => putPack({ qty: Math.max(1, sh.qty - 1) })} onMore={() => putPack({ qty: Math.min(PACK_FROM_LOT_MAX, sh.qty + 1) })} onType={askQty} />}
      {says.map((m, i) => <Notice key={i} tone={m.tone} t={m.t} />)}
    </SheetFrame>
  );
}

const st = StyleSheet.create({
  materials: { paddingTop: sheetInner.paddingTop, paddingHorizontal: sheetInner.paddingHorizontal, paddingBottom: sheetInner.paddingBottom },
  search: { height: 52, paddingHorizontal: 14, borderRadius: 14, borderWidth: 2, borderColor: C.violet, backgroundColor: C.violetTint2, fontSize: 17 },
  material: { gap: 8, padding: 10, borderRadius: 14, borderWidth: 1, borderColor: C.line, backgroundColor: C.white },
  recipeLine: { paddingVertical: 10 },
  rule: { borderTopWidth: 1, borderTopColor: C.line3 },
  swatch: { width: 12, height: 12, borderRadius: 3, flexShrink: 0 },
  litres: { flexShrink: 0, minWidth: 84, height: 40, paddingHorizontal: 12, borderRadius: 10, borderWidth: 1.5, borderColor: C.redLine, backgroundColor: C.white, justifyContent: "center" },
  litresSet: { borderColor: "#D9CCFF", backgroundColor: C.violetTint },
  off: { width: 36, height: 36, borderRadius: 18, backgroundColor: C.bg },
  add: { height: 50, gap: 6, justifyContent: "center", borderRadius: 14, borderWidth: 1.5, borderStyle: "dashed", borderColor: "#B9A5FF", backgroundColor: C.white },
  makes: { justifyContent: "space-between", paddingVertical: 12, paddingHorizontal: 14, borderRadius: 14, backgroundColor: C.bg },
});
