/* ---------------------------------------------------------------------------
 * THE SCAN SCREEN, DRAWN IN PIECES. A loader scans a label a second, and each
 * one changes the feed, the count and the floor data. So the camera, the top
 * line, the viewfinder and the buttons each read only what they draw and stay
 * still through a burst; only the band (`ScanBand`) and the strip under it
 * (`LorryStatus`) are drawn again. The camera is stopped behind a card, never
 * taken away: opening a camera again costs a second the loader does not have.
 * ------------------------------------------------------------------------- */
import type { ReactNode } from "react";
import { StyleSheet, View, type TextStyle } from "react-native";
import { type ScanResult, fillableLots, fillFromLot, isLorryTask, lotName, lotUnit, nf, packFromLot, shortDay, skuPackLine, taskName, taskTarget } from "@/lib/factory/rules";
import { art, ic } from "../art";
import { CameraScanner, GunInput, ScanField } from "../camera";
import { DEV } from "../logic/constants";
import { floor, speak, taskById, words } from "../logic/floor";
import { openFill, openPack } from "../logic/job";
import { lorryStickered } from "../logic/lorry";
import { acceptScan, camState, clearRefusal, intake, manualPick, scanInstead, scanLabels, submitTyped, submitTypedBox } from "../logic/scan";
import type { BoxOk, Scan, State } from "../model";
import { get, set, useApp } from "../state/store";
import { ArtWell, Avatar, Bit, Button, C, Field, Grid, IconTile, Press, RiseIn, Row, ScanLine, Scroller, shadow, Txt, ui } from "../ui";
import { AskOverride, Dropped, LorryAnswer, LorryStatus, MissedList, Over, PickLorry, ScanBand, ToDo } from "./lorry";
import { LotPick } from "./filling";
import { lotArt, taskArt, wordFor } from "./shared";

const GLASS = "rgba(255,255,255,0.12)", GLASS_LINE = "rgba(255,255,255,0.28)", PALE_AMBER = "#FFE7A8";

/** Change the open scan; nothing if it was closed meanwhile. */
const patch = (p: Partial<Scan>) => {
  const sc = get().scan;
  if (sc) set({ scan: { ...sc, ...p } });
};

/** The lorry being loaded, if a lorry is what is being loaded. */
const lorryKey = (s: State) => (s.scan?.purpose === "load" && s.flow && isLorryTask(s.flow.task) ? s.flow.task.item! : null);
const noCamera = (s: State) => s.cam === "none" || s.cam === "denied";

export function ScanScreen() {
  const { open, typing, loading, lorry, missed } = useApp((s) => ({
    open: !!s.scan,
    typing: s.scan?.typed != null,
    loading: s.scan?.purpose === "load",
    lorry: lorryKey(s),
    missed: s.lorry.missedOpen && !s.lorry.ask,
  }));
  if (!open) return null;
  return (
    <View style={st.page}>
      {!typing && <Camera />}
      {loading && !typing && <Gun />}
      <Top />
      {loading && <ScanBand />}
      {lorry != null && <LorryStatus k={lorry} dark />}
      {typing ? (
        <TypeMode />
      ) : (
        <>
          <Finder />
          <Ways />
        </>
      )}
      <Answer />
      <LorryAnswer />
      <AskOverride />
      {lorry != null && missed && <MissedList k={lorry} over />}
      <PickLorry />
    </View>
  );
}

/* ================================================================ the camera, and the gun */

/** Reads only the torch and whether something is waiting on the loader, so no scan ever redraws it. */
function Camera() {
  const { torch, paused } = useApp((s) => ({
    torch: !!s.scan?.torch,
    paused: !!s.scan?.res || !!s.sheet || !!s.lorry.res || !!s.lorry.pick || !!s.lorry.ask || s.lorry.missedOpen,
  }));
  return <CameraScanner torch={torch} paused={paused} onCode={intake} onState={camState} />;
}

/** A scanning gun types into an unseen box — but not while somebody is writing in one of their own. */
function Gun() {
  const writing = useApp((s) => !!s.lorry.ask || s.lorry.missedOpen);
  return writing ? null : <GunInput onCode={intake} />;
}

/* ================================================================ the top line, the viewfinder and the ways round it */

/** What is being scanned, as a title. */
function titleOf(s: State): string {
  const T = words(), sc = s.scan!, f = s.flow;
  switch (sc.purpose) {
    case "badge": return T.scanBadge;
    case "rm": return s.db?.rm[sc.meta.item ?? ""]?.n || T.scanQR;
    case "fill":
    case "sfg": return "Base liquid";
    case "pm": return "Empty cans";
    case "fg": return "Filled cans";
    case "load": return (f && s.db ? (f.task.order ?? taskName(s.db, f.task)) : "") || T.scanQR;
    case "drum": return "Empty drum";
    case "lr": return "LR number";
    default: return T.scanQR;
  }
}

function Top() {
  const { title, typing, torch } = useApp((s) => ({ title: s.scan ? titleOf(s) : "", typing: s.scan?.typed != null, torch: !!s.scan?.torch, lang: s.lang }));
  return (
    <Row gap={10} style={st.top}>
      <Press onPress={() => set({ scan: null })} label="Close">
        <IconTile icon="x" size={48} bg={GLASS} color={C.white} iconSize={24} />
      </Press>
      <Txt s={17} w={700} c={C.white} center style={{ flex: 1 }}>{title}</Txt>
      {typing ? (
        <View style={st.noTorch} />
      ) : (
        <Press onPress={() => patch({ torch: !torch })} label="Torch" selected={torch}>
          <IconTile icon="torch" size={48} bg={torch ? C.lime : GLASS} color={C.white} iconSize={23} />
        </Press>
      )}
    </Row>
  );
}

/** What to hold the phone over. */
function hintOf(s: State): string {
  const rm = s.db?.rm[s.scan!.meta.item ?? ""]?.n ?? "";
  switch (s.scan!.purpose) {
    case "badge": return "Show your company badge";
    case "home": return "Scan a task sheet, order, lot or box label";
    case "fill": return "Scan the base-liquid tank you fill from";
    case "rm": return "Scan the " + rm + " drum";
    case "sfg": return "Scan the base-liquid tank";
    case "pm": return "Scan the empty-can stack";
    case "fg": return "Scan the filled-can pallet";
    case "load": return lorryStickered() ? "Scan each box and its dispatch sticker" : "Scan each box as it goes on";
    case "drum": return "Scan the GRN label on the empty drum";
    case "lr": return "Scan the barcode printed on the LR";
  }
}

function Finder() {
  const { hint, torch, denied } = useApp((s) => ({ hint: s.scan ? hintOf(s) : "", torch: !!s.scan?.torch, denied: s.cam === "denied", lang: s.lang }));
  return (
    <View style={st.finder}>
      <View style={[st.frame, torch && { backgroundColor: "rgba(198,255,52,0.10)" }]}>
        <View style={[st.corner, st.topLeft]} />
        <View style={[st.corner, st.topRight]} />
        <View style={[st.corner, st.bottomLeft]} />
        <View style={[st.corner, st.bottomRight]} />
        <ScanLine style={st.line} />
      </View>
      <Txt s={20} lh={26} w={700} c={C.white} center style={{ marginTop: 22 }}>{hint}</Txt>
      <Txt s={15} c={C.grey} center style={{ marginTop: 4 }}>{denied ? "The camera is off. Allow the camera for this app, or type the code." : words().scanHint}</Txt>
    </View>
  );
}

const BY_PHOTO = ["rm", "sfg", "pm", "fg", "load"];

/** Type the code, or pick from photos where the label is torn. */
function Ways() {
  const { purpose, lorry } = useApp((s) => ({ purpose: s.scan?.purpose, lorry: lorryKey(s) != null, lang: s.lang }));
  const labels = useTestLabels(), T = words();
  if (!purpose) return null;
  return (
    <View style={st.ways}>
      {labels.length > 0 && (
        <>
          <Txt s={12} w={600} c={C.faint}>{T.testLabels}</Txt>
          <Scroller sheet style={st.labelBox} inner={st.labels}><TestLabels labels={labels} /></Scroller>
        </>
      )}
      <GlassButton icon="typeField" size={23} label={purpose === "lr" ? T.typeLr : T.typeCode} onPress={() => patch({ typed: "" })} top={labels.length ? 12 : 0} />
      {BY_PHOTO.includes(purpose) && !lorry && <GlassButton icon="picture" size={22} label={T.noLabel} onPress={manualPick} top={10} />}
    </View>
  );
}

function GlassButton({ icon, size, label, onPress, top }: { icon: string; size: number; label: string; onPress: () => void; top?: number }) {
  return (
    <Press onPress={onPress} style={[ui.button, st.glass, { marginTop: top }]}>
      {ic(icon, size, C.white)}
      <Txt w={700} c={C.white} style={ui.shrink}>{label}</Txt>
    </Press>
  );
}

/* ---------------------------------------------------------------- labels to tap, where there is no camera at all */

type Label = { code: string; what: string; good: boolean };

function useTestLabels(): Label[] {
  const show = useApp((s) => noCamera(s) && (DEV || s.cam === "none"));
  /* The floor and the job are read only where the labels are shown: on a phone with a camera a burst of scans redraws nothing here. */
  useApp((s) => (show ? { db: s.db, flow: s.flow, purpose: s.scan?.purpose, item: s.scan?.meta.item, queue: s.queue, dept: s.dept } : {}));
  return show && get().scan ? scanLabels() : [];
}

function TestLabels({ labels }: { labels: Label[] }) {
  return labels.map((b) => (
    <Press key={b.code} touch="none" onPress={() => intake(b.code)} style={[st.testLabel, { borderColor: b.good ? "rgba(198,255,52,0.45)" : "rgba(255,255,255,0.2)" }]}>
      <Txt s={13} w={600} c={C.white} mono>{b.code}</Txt>
      <Txt s={11} c={C.white} style={{ opacity: 0.75, marginTop: 1 }}>{b.what}</Txt>
    </Press>
  ));
}

/* ================================================================ Type mode */

/** What the box is waiting for, under its title. */
function lookingFor(s: State): string {
  const rm = s.db?.rm[s.scan!.meta.item ?? ""]?.n ?? "";
  switch (s.scan!.purpose) {
    case "badge": return "your company badge";
    case "home": return "a task sheet, order, lot or box label";
    case "fill":
    case "sfg": return "the base-liquid tank";
    case "rm": return "the " + rm + " drum";
    case "pm": return "the empty-can stack";
    case "fg": return "the filled-can pallet";
    case "load": return "the box label going on the lorry";
    case "drum": return "the GRN label on the empty drum";
    case "lr": return "the LR receipt";
  }
}

/**
 * A tank typed rather than scanned: the base liquid he can fill from here,
 * oldest first, narrowed as he types, to tap instead of copying the code. In
 * a job, only the base its product is made of.
 */
function Tanks({ purpose, typed }: { purpose: string; typed: string }) {
  const { db, me, sku, find } = useApp((s) => ({ db: s.db, me: s.me, sku: s.flow?.d.sku, find: s.scan?.find ?? "" }));
  if (!db || !me) return null;
  const base = purpose === "sfg" && sku ? db.sku[sku]?.sfg : undefined;
  const tanks = fillableLots(me, db, typed, base, find);
  /* The search is offered where there is a list to search: a job's own base is a lot or two. */
  const searchable = find.trim() !== "" || fillableLots(me, db, typed, base).length > 3;
  const narrowed = [typed.trim(), find.trim()].filter(Boolean).join(" · ");
  return (
    <>
      <Row style={{ justifyContent: "space-between", alignItems: "baseline", marginTop: 6 }}>
        <Txt s={15} w={700} c={C.white} style={ui.shrink}>Base liquid you can fill from</Txt>
        <Txt s={13} c={C.grey}>{tanks.length + (tanks.length === 1 ? " lot" : " lots")}</Txt>
      </Row>
      {searchable && (
        <Row gap={10} style={st.search}>
          {ic("search", 20, C.grey)}
          <Field value={find} onChange={(v) => patch({ find: v.slice(0, 40) })} placeholder="Search by name, e.g. M5x4" label="Search base liquid by name" style={st.searchBox} />
          {find !== "" && (
            <Press onPress={() => patch({ find: "" })} label="Clear the search">
              {ic("x", 18, C.grey)}
            </Press>
          )}
        </Row>
      )}
      {tanks.map((l) => <LotPick key={l.code} lot={l} onPick={() => intake(l.code)} />)}
      {!tanks.length && <Txt s={14} lh={20} c={C.grey}>{narrowed ? "No base liquid here matches " + narrowed + "." : "No base liquid here is ready to fill. Ask your supervisor."}</Txt>}
    </>
  );
}

/** Type mode: the camera is off, the box takes the whole screen and the keyboard opens on it. */
function TypeMode() {
  const { purpose, what, typed, cam, card } = useApp((s) => ({
    purpose: s.scan?.purpose,
    what: s.scan ? lookingFor(s) : "",
    typed: s.scan?.typed ?? "",
    cam: s.cam,
    card: !!s.scan?.res || !!s.lorry.res,
    lang: s.lang,
  }));
  const labels = useTestLabels(), T = words();
  if (!purpose) return null;
  const lr = purpose === "lr", denied = cam === "denied", name = lr ? T.typeLr : T.typeCode;
  /* Under the box in either way of typing: an example of a code, and the button that checks it. */
  const under = (ready: boolean, check: () => void) => (
    <>
      <Txt s={13} lh={18} c={C.faint}>{lr ? T.typeLrEg : T.typeEg}</Txt>
      <Press onPress={check} touch={purpose === "load" || !ready ? "none" : "tap"} style={[ui.button, st.check, ready && { backgroundColor: C.lime }]}>
        {ic("enterKey", 20, ready ? C.night : C.faint)}
        <Txt s={17} w={800} c={ready ? C.night : C.faint} style={ui.shrink}>{lr ? T.checkLr : T.checkCode}</Txt>
      </Press>
    </>
  );
  return (
    <Scroller inner={st.typing}>
      {(denied || cam === "none") && <Txt s={14} lh={20} c={PALE_AMBER} style={st.camOff}>{denied ? T.camOffType : T.noCamType}</Txt>}
      <Txt s={22} lh={28} w={700} c={C.white}>{lr ? T.typeLr : T.typeTitle}</Txt>
      <Txt s={15} c={C.grey}>{T.lookingFor + ": " + what}</Txt>
      {purpose === "load" ? (
        /* Loading: a scanning gun types here: the box keeps its own text, sends each code the moment the gun stops, and takes the focus back once a card is closed. */
        <ScanField keyName={card ? "card" : "type"} label={name} onCode={submitTyped} style={st.box} button={under} />
      ) : (
        <>
          <Field value={typed} onChange={(v) => patch({ typed: v.toUpperCase().slice(0, 60) })} onEnter={submitTypedBox} autoFocus label={name} style={st.box} />
          {under(!!typed.trim(), submitTypedBox)}
        </>
      )}
      {(purpose === "fill" || purpose === "sfg") && <Tanks purpose={purpose} typed={typed} />}
      <GlassButton icon={denied ? "camOn" : "scanFrame"} size={22} label={denied ? T.camOn : T.scanInstead} onPress={() => scanInstead(true)} />
      {labels.length > 0 && (
        <>
          <Txt s={12} w={600} c={C.faint} style={{ marginTop: 6 }}>{T.testLabels}</Txt>
          <View style={st.labels}><TestLabels labels={labels} /></View>
        </>
      )}
    </Scroller>
  );
}

/* ================================================================ what was scanned */

type Found = Extract<ScanResult, { ok: true }> & { manual?: boolean };
type Refused = Extract<ScanResult, { ok: false }>;
type Fact = { l: string; v: string };

/** The card that rises with the answer to a scan. */
function Answer() {
  const r = useApp((s) => s.scan?.res ?? null);
  if (!r) return null;
  return (
    <Over z={5}>
      <RiseIn style={st.card}>{!r.ok ? <RefusedCard r={r} /> : r.kind === "box" ? <BoxCard r={r} /> : <FoundCard r={r as Found} />}</RiseIn>
    </Over>
  );
}

/** The picture, the name and the code of what was found. */
function FoundHead({ picture, name, code }: { picture: ReactNode; name: string; code: string }) {
  return (
    <Row gap={14}>
      <ArtWell w={96} r={18}>{picture}</ArtWell>
      <View style={ui.grow}>
        <Row gap={4} style={st.found}>
          {ic("check", 14, C.green)}
          <Txt s={13} w={700} c={C.green} style={ui.shrink}>{words().found}</Txt>
        </Row>
        <Txt s={20} lh={25} w={700} style={{ marginTop: 6 }}>{name}</Txt>
        <Txt s={14} w={600} c={C.ink2} mono style={{ marginTop: 2 }}>{code}</Txt>
      </View>
    </Row>
  );
}

function Facts({ items, size }: { items: Fact[]; size: number }) {
  return (
    <Grid cols={2} gap={8}>
      {items.map((x) => (
        <View key={x.l} style={st.fact}>
          <Txt s={12} c={C.mute}>{x.l}</Txt>
          <Txt s={size} w={700} c={x.l !== "QC" ? C.ink : x.v === "Approved" ? C.green : C.red} style={{ marginTop: 2 }}>{x.v}</Txt>
        </View>
      ))}
    </Grid>
  );
}

/** A box label the server judged. */
function BoxCard({ r }: { r: BoxOk }) {
  const load = useApp((s) => s.scan?.purpose === "load");
  return (
    <View>
      <FoundHead picture={art("box", C.violetInk, "BX", 80)} name={r.name} code={r.code} />
      <Txt lh={23} style={{ marginTop: 12 }}>{r.text}</Txt>
      {r.facts.length > 0 && <View style={{ marginTop: 12 }}><Facts items={r.facts} size={17} /></View>}
      <View style={st.acts}>
        {load && <Button kind="s" h={58} label="Done" onPress={() => set({ scan: null })} style={st.one} />}
        <Button h={58} label={load ? "Scan the next box" : words().ok} onPress={acceptScan} style={st.two} />
      </View>
    </View>
  );
}

/** A label that cannot be used here: why, and what to do. */
function RefusedCard({ r }: { r: Refused }) {
  const { purpose, typing, dropped } = useApp((s) => ({ purpose: s.scan?.purpose, typing: s.scan?.typed != null, dropped: s.scan?.dropped ?? 0, lang: s.lang }));
  const T = words(), load = purpose === "load";
  const again = load ? "OK, scan next" : purpose === "fill" ? "Scan another tank" : typing ? T.retry : T.scanAgain;
  return (
    <View>
      <View style={st.refused}>
        <IconTile icon="alertRound" size={52} bg={C.redTint} color={C.red} iconSize={30} />
        <View style={{ flex: 1 }}>
          <Txt s={20} lh={25} w={700} c={C.red}>{r.title}</Txt>
          <Txt s={13} c={C.mute} mono style={{ marginTop: 2 }}>{r.code}</Txt>
        </View>
      </View>
      <Txt lh={23} style={{ marginTop: 12 }}>{r.text}</Txt>
      <ToDo t={r.fix} />
      <Dropped n={dropped} />
      <View style={st.acts}>
        <Press onPress={() => speak(r.title + ". " + r.fix)} label={T.listen} style={[ui.button, st.say]}>{ic("speaker", 20, C.ink)}</Press>
        <Button h={58} label={again} onPress={() => (load ? clearRefusal() : patch({ res: null }))} style={st.two} />
      </View>
    </View>
  );
}

type Card = { picture: ReactNode; name: string; code: string; facts: Fact[]; yes: string; go?: Go | null };
/** What the card offers after a Home scan: a filling from an SFG tank, a packing from a pallet of filled cans. */
type Go = { r: NonNullable<ReturnType<typeof fillFromLot> | ReturnType<typeof packFromLot>>; l: string; open: () => void };

/** What a good label is, in a picture, a name and a few figures. */
function cardOf(r: Found, home: boolean): Card | null {
  const st = get(), T = words(), db = floor();
  if (r.kind === "emp") {
    const who = st.pinFor;
    return {
      picture: <Avatar at={who ? who.key.length : 0} ini={who?.ini ?? ""} size={80} />,
      name: who?.n ?? "",
      code: r.code,
      facts: [{ l: "Employee ID", v: r.code }, { l: "Work", v: "Factory" }],
      yes: "Yes, this is me",
    };
  }
  if (r.kind === "task") {
    const t = taskById(r.task);
    if (!t) return null;
    return { picture: taskArt(t, 80), name: taskName(db, t), code: t.id, facts: [{ l: "Work", v: wordFor(t.proc) }, { l: "Target", v: taskTarget(db, t).split(" · ")[0] }], yes: T.start };
  }
  const x = db.lots[r.lot];
  if (!x) return null;
  const facts = [{ l: "Available", v: nf(x.avail) + " " + lotUnit(db, x) }, { l: "Where", v: x.loc.replace(" Plant", "") }];
  let go: Go | null = null;
  if (home && x.type === "sfg") {
    facts.push({ l: "QC", v: x.status === "hold" ? "Pending" : x.status === "used" ? "Used up" : "Approved" }, { l: "Made", v: shortDay(x.made) });
    const fill = fillFromLot(st.me!, db, r.lot);
    go = fill && { r: fill, l: "Fill from this lot →", open: () => openFill(r.code) };
  }
  if (home && x.type === "fg") {
    facts.push({ l: "Filled", v: shortDay(x.made) }, { l: "Boxed as", v: skuPackLine(db, x.item) || "—" });
    const pack = packFromLot(st.me!, db, r.lot);
    go = pack && { r: pack, l: "Pack from this lot →", open: () => openPack(r.code) };
  }
  return { picture: lotArt(x, 80), name: lotName(db, x), code: r.code, facts, yes: home ? T.ok : T.yes, go };
}

function FoundCard({ r }: { r: Found }) {
  const { home } = useApp((s) => ({ home: s.scan?.purpose === "home", db: s.db, me: s.me, who: s.pinFor, lang: s.lang }));
  const c = cardOf(r, home), T = words();
  if (!c) return null;
  const go = c.go, can = !!go?.r.ok;
  const why = go && !go.r.ok && go.r.show ? go.r : null;
  return (
    <View>
      <FoundHead picture={c.picture} name={c.name} code={c.code} />
      <View style={{ marginTop: 14 }}><Facts items={c.facts} size={18} /></View>
      {r.manual && <Txt s={14} lh={20} w={600} c={C.amber} style={st.warn}>{T.manualWarn}</Txt>}
      {why && <Txt s={14} lh={20} c={C.amber} style={st.warn}><Bit w={700}>{why.title}.</Bit> {why.text}</Txt>}
      {go && (can || why) ? (
        <View style={st.acts}>
          <Button kind={can ? "s" : "p"} h={58} label={T.ok} onPress={acceptScan} style={st.one} />
          <Button kind={can ? "p" : "off"} h={58} label={go.l} onPress={() => can && go.open()} style={st.two} />
        </View>
      ) : (
        <View style={st.acts}>
          <Button kind="s" h={58} label={T.wrong} onPress={() => patch({ res: null })} style={st.one} />
          <Button h={58} label={c.yes} onPress={acceptScan} style={st.two} />
        </View>
      )}
    </View>
  );
}

/** The box a code is typed into, the same for a worker's fingers and for a gun. */
const typeBox: TextStyle = {
  width: "100%", height: 64, minHeight: 64, marginTop: 6, paddingHorizontal: 16, paddingVertical: 0,
  borderRadius: 16, borderWidth: 2, borderColor: C.lime, backgroundColor: "rgba(255,255,255,0.06)",
  color: C.white, fontFamily: "monospace", fontSize: 24, fontWeight: "600", letterSpacing: 1,
};

const st = StyleSheet.create({
  page: { flex: 1, minHeight: 0, backgroundColor: C.night },
  one: { flex: 1 },
  two: { flex: 2 },

  top: { flexShrink: 0, paddingVertical: 8, paddingHorizontal: 12 },
  noTorch: { width: 48, height: 48, flexShrink: 0 },

  finder: { flex: 1, minHeight: 0, alignItems: "center", justifyContent: "center", paddingHorizontal: 24 },
  frame: { width: 240, height: 240, borderRadius: 24, backgroundColor: "rgba(255,255,255,0.03)" },
  corner: { position: "absolute", width: 44, height: 44, borderColor: C.lime },
  topLeft: { left: 0, top: 0, borderLeftWidth: 5, borderTopWidth: 5, borderTopLeftRadius: 20 },
  topRight: { right: 0, top: 0, borderRightWidth: 5, borderTopWidth: 5, borderTopRightRadius: 20 },
  bottomLeft: { left: 0, bottom: 0, borderLeftWidth: 5, borderBottomWidth: 5, borderBottomLeftRadius: 20 },
  bottomRight: { right: 0, bottom: 0, borderRightWidth: 5, borderBottomWidth: 5, borderBottomRightRadius: 20 },
  line: { position: "absolute", left: 14, right: 14, height: 3, borderRadius: 2, backgroundColor: C.lime, ...shadow(C.lime, 0, 14) },

  ways: { flexShrink: 0, backgroundColor: C.ink, borderTopLeftRadius: 22, borderTopRightRadius: 22, paddingTop: 14, paddingHorizontal: 16, paddingBottom: 18 },
  glass: { height: 54, borderRadius: 14, borderWidth: 1.5, borderColor: GLASS_LINE },
  labelBox: { marginTop: 10, maxHeight: 150 },
  labels: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  testLabel: { flexShrink: 1, justifyContent: "center", paddingVertical: 8, paddingHorizontal: 12, borderRadius: 12, borderWidth: 1, backgroundColor: "rgba(255,255,255,0.06)" },

  typing: { gap: 10, paddingTop: 14, paddingHorizontal: 16, paddingBottom: 18 },
  camOff: { paddingVertical: 10, paddingHorizontal: 12, borderRadius: 12, backgroundColor: "rgba(255,231,168,0.12)" },
  box: typeBox,
  check: { height: 56, marginTop: 6, borderRadius: 14, backgroundColor: GLASS },
  search: { height: 52, paddingHorizontal: 14, borderRadius: 14, borderWidth: 1.5, borderColor: GLASS_LINE, backgroundColor: "rgba(255,255,255,0.06)" },
  searchBox: { flex: 1, height: 52, color: C.white, fontSize: 17 },

  card: { width: "100%", backgroundColor: C.white, borderTopLeftRadius: 26, borderTopRightRadius: 26, paddingTop: 18, paddingHorizontal: 18, paddingBottom: 20 },
  found: { alignSelf: "flex-start", height: 24, paddingHorizontal: 10, borderRadius: 12, backgroundColor: C.greenTint },
  fact: { backgroundColor: C.bg, borderRadius: 12, paddingVertical: 10, paddingHorizontal: 12 },
  refused: { flexDirection: "row", gap: 12, alignItems: "flex-start" },
  warn: { marginTop: 12, paddingVertical: 10, paddingHorizontal: 12, borderRadius: 12, backgroundColor: C.amberTint },
  acts: { flexDirection: "row", gap: 10, marginTop: 16 },
  say: { width: 64, height: 58, borderWidth: 1.5, borderColor: C.grey, backgroundColor: C.white },
});
