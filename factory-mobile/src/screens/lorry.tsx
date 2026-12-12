import type { ReactNode } from "react";
import { StyleSheet, View, type StyleProp, type ViewStyle } from "react-native";
import { inDept, lorryLeft, lorryName, nf, taskName } from "@/lib/factory/rules";
import { hhmm } from "@/lib/factory/time";
import type { Lorry, LorryBox, LorryHalf, LorryOverride, Task } from "@/lib/factory/types";
import { ic } from "../art";
import { floor, myDept, personName } from "../logic/floor";
import { clearMissed, lorryAsk, lorryDecide, lorryStickered, lorryUnloadBox, openLorry, scansWaiting, setHalf, setLorry } from "../logic/lorry";
import { clearRefusal, loadCount, openScan } from "../logic/scan";
import type { Feed, Missed } from "../model";
import { set, useApp } from "../state/store";
import { Bit, Button, C, Card, Field, IconTile, memoRow, Notice, Pill, Press, RiseIn, Row, Scroller, Txt, ui } from "../ui";

const NIGHT_55 = "rgba(14,16,22,0.55)";

/* ================================================================ Home: which lorry */

const LorryCard = memoRow(function LorryCard({ l, who }: { l: Lorry; who: string }) {
  const late = !!l.late && !l.sent;
  const sub = l.sent
    ? "Loaded · waiting for the office"
    : [l.items.length + " item" + (l.items.length > 1 ? "s" : ""), nf(lorryLeft(l)) + " to load", l.late ? l.late + " late" : "", l.name ? "" : "ask the office", who].filter(Boolean).join(" · ");
  return (
    <View style={l.sent && { opacity: 0.7 }}>
      <Press onPress={() => openLorry(l.key)} style={[ui.row, st.lorry, late && { borderColor: C.redLine }]}>
        <IconTile icon={l.sent ? "check" : "truck"} size={52} radius={14} bg={l.sent ? C.greenTint : C.violetTint} color={l.sent ? C.green : C.violet} iconSize={28} />
        <View style={ui.grow}>
          <Txt s={18} lh={23} w={700} c={l.name ? C.ink : C.amber}>{lorryName(l.name)}</Txt>
          <Txt s={14} lh={19} c={late ? C.red : C.mute} style={{ marginTop: 2 }}>{sub}</Txt>
        </View>
        <Txt s={17} w={700} lines={1} style={ui.shrink}>{nf(l.loaded) + "/" + nf(l.target)}</Txt>
        {ic("chev", 22, C.ink)}
      </Press>
    </View>
  );
});

const byNeed = (a: Lorry, b: Lorry) =>
  Number(!!a.sent) - Number(!!b.sent) || b.late - a.late || (a.due ?? "9999").localeCompare(b.due ?? "9999") || lorryName(a.name).localeCompare(lorryName(b.name));

/** Home: the transports with goods to load. The only place a transport is chosen. */
export function Lorries() {
  const { me, lorries } = useApp((s) => ({ me: s.me, lorries: s.db?.lorries, emp: s.db?.emp, dept: s.dept }));
  if (!me?.dispatch || !lorries || !inDept(me, myDept(), "dispatch")) return null;
  const list = Object.values(lorries).sort(byNeed);
  return (
    <View style={{ gap: 10 }}>
      <View style={st.listTitle}>
        <Txt s={20} w={700} style={ui.shrink}>Transports to load</Txt>
        <Txt s={14} c={C.mute} style={ui.shrink}>{String(list.filter((l) => !l.sent).length)}</Txt>
      </View>
      {!list.length && (
        <View style={st.noLorry}>
          <Txt c={C.mute} center>Nothing to load right now. Ready orders show here.</Txt>
        </View>
      )}
      {list.map((l) => <LorryCard key={l.key} l={l} who={!l.loader ? "" : l.loader === me.key ? "you are loading" : personName(l.loader) + " is loading"} />)}
    </View>
  );
}

/** The old call shape, for a screen not yet moved over. */
export const renderLorries = (): ReactNode => <Lorries />;

/* ================================================================ the Load step */

/** A tick once all of it is on, an empty circle until then. */
const OnMark = ({ done }: { done: boolean }) => <View style={[ui.middle, st.mark, done && { backgroundColor: C.greenTint }]}>{done && ic("check", 16, C.green)}</View>;

/** One item, or one order's stickers: how much of it is on the lorry. */
function LoadLine({ done, title, sub, subColor, count, style }: { done: boolean; title: string; sub: string; subColor: string; count: string; style?: StyleProp<ViewStyle> }) {
  return (
    <Row gap={10} style={[st.loadLine, style]}>
      <OnMark done={done} />
      <View style={ui.grow}>
        <Txt s={16} lh={21} w={700}>{title}</Txt>
        {!!sub && <Txt s={13} lh={18} c={subColor} style={{ marginTop: 2 }}>{sub}</Txt>}
      </View>
      <Txt s={16} w={700} lines={1} c={done ? C.green : C.ink} style={ui.shrink}>{count}</Txt>
    </Row>
  );
}

/** The Load step of a lorry: one scan button, progress, and the items — every order's goods added up. */
export function LorryStep({ t }: { t: Task }) {
  const key = t.item!;
  const { l, board: b, me, missed, stickered } = useApp((s) => ({ l: s.db?.lorries?.[key], board: s.lorry.board, me: s.me?.key, missed: s.lorry.missedOpen && !s.scan, stickered: lorryStickered() }));
  if (!l) return <Notice t="Nothing left to load for this transport. The office may have sent it already." />;
  const pct = Math.round((Math.min(l.loaded, l.target) / Math.max(1, l.target)) * 100);
  const asked = (b?.overrides ?? []).filter((o) => o.status === "Pending").length;
  return (
    <>
      <Press onPress={() => openScan("load")} style={[ui.button, st.scan]}>
        {ic("qr", 26, C.white)}
        <Txt s={18} w={700} c={C.white} style={ui.shrink}>{stickered ? "Scan box and sticker" : "Scan a box or lot label"}</Txt>
      </Press>
      <LorryStatus k={key} />
      {missed && <MissedList k={key} />}
      {stickered && <Notice t="Orders with QR dispatch stickers: scan each box and the dispatch sticker on it, either one first." />}
      <View>
        <View style={st.between}>
          <Txt s={16} w={700} style={ui.shrink}>{nf(l.loaded) + " of " + nf(l.target) + " loaded"}</Txt>
          <Txt s={14} c={C.mute} style={ui.shrink}>{l.items.length + " item" + (l.items.length > 1 ? "s" : "")}</Txt>
        </View>
        <View style={st.track}>
          <View style={[st.fill, { width: `${pct}%`, backgroundColor: l.loaded >= l.target ? C.green : C.violet }]} />
        </View>
      </View>
      <Card style={st.group}>
        {l.items.map((i, n) => {
          const done = i.loaded >= i.target;
          const state = done ? "All on" : i.byLot ? "No box labels: scan the lot label" : i.late ? "Late" : i.orders > 1 ? i.orders + " orders" : "";
          return <LoadLine key={i.sku} style={!n && { borderTopWidth: 0 }} done={done} title={i.label} sub={[state, i.notBilled && !done ? "not billed yet" : ""].filter(Boolean).join(" · ")} subColor={done ? C.green : i.late ? C.red : C.mute} count={nf(Math.min(i.loaded, i.target)) + " / " + nf(i.target) + " " + i.unit} />;
        })}
      </Card>
      {!!b?.stickers?.length && (
        <Card style={st.group}>
          <GroupTitle>Dispatch stickers</GroupTitle>
          {b.stickers.map((x) => {
            const done = x.loaded >= x.total, off = x.missing;
            const left = off.length > 8 ? off.slice(0, 8).join(", ") + " +" + (off.length - 8) : off.join(", ");
            return <LoadLine key={x.orderNo} style={{ paddingVertical: 11 }} done={done} title={"Order " + x.orderNo + (x.party ? " · " + x.party : "")} sub={done ? "Every sticker is on" : "Still off: " + left} subColor={done ? C.green : C.amber} count={x.loaded + " / " + x.total} />;
          })}
        </Card>
      )}
      <Press onPress={() => setLorry({ on: true })} style={[ui.row, st.onLorry]}>
        <Txt w={700} style={{ flex: 1 }}>{"On the lorry (" + (b?.boxes.length ?? 0) + ")"}</Txt>
        {asked > 0 && <Txt s={13} w={700} c={C.amber} style={ui.shrink}>{asked + " override" + (asked > 1 ? "s" : "") + " waiting"}</Txt>}
        {ic("chev", 22, C.ink)}
      </Press>
      {!!l.loader && l.loader !== me && <Notice t={personName(l.loader) + " is loading this lorry too. Your scans add to the same job."} />}
    </>
  );
}

const GroupTitle = ({ children }: { children: string }) => <Txt s={15} w={700} style={st.groupTitle}>{children}</Txt>;

/* ================================================================ what is on the lorry */

const BoxRow = memoRow(function BoxRow({ x }: { x: LorryBox }) {
  return (
    <Row gap={10} style={st.boxRow}>
      <View style={ui.grow}>
        <Txt s={14} w={600} mono>{x.id}</Txt>
        <Txt s={13} c={C.mute}>{x.sku + " · lot " + x.lot + (x.sticker ? " · sticker " + x.sticker : "")}</Txt>
      </View>
      <Press onPress={() => void lorryUnloadBox(x.id)} style={st.takeOff}>
        <Txt s={14} w={700} c={C.red} center>Take off</Txt>
      </Press>
    </Row>
  );
});

const OVERRIDE_TONE: Record<string, string> = { Approved: C.green, Used: C.green, Declined: C.red };

/** A box asked for in place of another: what became of it, and for somebody who may decide, the two answers. */
function OverrideRow({ o, canDecide, note }: { o: LorryOverride; canDecide: boolean; note: string | null }) {
  const pending = o.status === "Pending", can = canDecide && pending && !o.mine;
  const line = (c: string, t: string) => <Txt s={13} lh={18} c={c} style={{ marginTop: 2 }}>{t}</Txt>;
  return (
    <View style={st.override}>
      <Row gap={8}>
        <Txt s={14} w={600} mono style={ui.grow}>{o.unit}</Txt>
        <Txt s={13} w={700} c={OVERRIDE_TONE[o.status] ?? C.amber} style={ui.shrink}>{pending ? "Waiting" : o.status}</Txt>
      </Row>
      <Txt s={14} lh={20} c={C.ink2} style={{ marginTop: 2 }}>{o.scanned + " in place of " + o.ordered}</Txt>
      {line(C.mute, "“" + o.reason + "” — " + (o.by ?? "—"))}
      {o.status === "Approved" && line(C.green, "Approved" + (o.decidedBy ? " by " + o.decidedBy : "") + ". Scan the box again to put it on.")}
      {o.status === "Declined" && line(C.red, "Declined" + (o.decidedBy ? " by " + o.decidedBy : "") + (o.note ? ": " + o.note : ""))}
      {pending && o.mine && line(C.mute, "You asked for this one; somebody else decides it.")}
      {can && note != null && <Field multiline value={note} onChange={(v) => setLorry({ decline: { id: o.id, note: v.slice(0, 300) } })} placeholder="Why it is declined" label="Why it is declined" style={[st.words, st.declineNote]} />}
      {can && (
        <View style={st.decide}>
          <Button kind="s" h={46} label="Decline" onPress={() => void lorryDecide(o.id, false)} style={{ flex: 1 }} />
          <Button h={46} label="Approve" onPress={() => void lorryDecide(o.id, true)} style={{ flex: 1 }} />
        </View>
      )}
    </View>
  );
}

/** The boxes on the lorry, with Take off, and the overrides — opened from the Load step, not a step of its own. */
export function OnLorry({ t }: { t: Task }) {
  const { b, dec } = useApp((s) => ({ b: s.lorry.board, dec: s.lorry.decline }));
  const close = () => setLorry({ on: false, decline: null });
  return (
    <View style={st.page}>
      <Row gap={8} style={st.head}>
        <Press onPress={close} label="Back">
          <IconTile icon="back" size={48} bg={C.bg} color={C.ink} iconSize={24} />
        </Press>
        <View style={ui.grow}>
          <Txt s={13} c={C.mute}>{"Loading · " + taskName(floor(), t)}</Txt>
          <Txt s={20} lh={26} w={700}>On the lorry</Txt>
        </View>
      </Row>
      {/* A Scroller, not a LongList: the note for a decline sits under the boxes and has to come up over the keyboard. */}
      <Scroller inner={st.body}>
        <Card style={st.group}>
          <GroupTitle>{"Boxes (" + (b?.boxes.length ?? 0) + ")"}</GroupTitle>
          {!b?.boxes.length && <Txt s={15} c={C.mute} style={st.nothing}>Nothing scanned on yet.</Txt>}
          {b?.boxes.map((x) => <BoxRow key={x.id} x={x} />)}
        </Card>
        <Card style={st.group}>
          <GroupTitle>Overrides</GroupTitle>
          {!b?.overrides.length && <Txt s={15} c={C.mute} style={st.nothing}>None asked for.</Txt>}
          {b?.overrides.map((o) => <OverrideRow key={o.id} o={o} canDecide={!!b.canDecide} note={dec?.id === o.id ? dec.note : null} />)}
        </Card>
      </Scroller>
      <View style={st.foot}>
        <Button kind="s" h={56} label="Back to loading" onPress={close} />
      </View>
    </View>
  );
}

/* ================================================================ over the camera */

/** The last thing a scan did: half a pair waiting for the other, or the band that says what went on. */
export function ScanBand() {
  const { half, feed } = useApp((s) => ({ half: s.lorry.half, feed: s.scan?.feed ?? null }));
  if (half) return <HalfBand key={half.code} h={half} />;
  return feed ? <FeedBand key={feed.at} fd={feed} /> : null;
}

/**
 * Half a pair, over the camera: which of the two is read, which is wanted
 * next, and a way to drop it — the wrong box picked up is put down, not
 * forced through.
 */
function HalfBand({ h }: { h: LorryHalf }) {
  const boxFirst = h.kind === "box";
  const step = (read: boolean, l: string) => (
    <Row gap={6} style={[st.half, { backgroundColor: read ? "rgba(255,255,255,0.22)" : "rgba(255,255,255,0.10)" }]}>
      {read && ic("check", 15, C.white)}
      <Txt s={14} w={700} c={C.white} style={ui.shrink}>{l}</Txt>
    </Row>
  );
  return (
    <RiseIn ms={160} style={[st.band, { backgroundColor: C.violet, paddingTop: 12, paddingRight: 14, paddingBottom: 14, paddingLeft: 16 }]}>
      <Row gap={8}>
        {step(boxFirst, "Box")}
        <View style={{ opacity: 0.7 }}>{ic("chev", 16, C.white)}</View>
        {step(!boxFirst, "Dispatch sticker")}
        <View style={{ flex: 1 }} />
        <Press onPress={() => setHalf(null)} style={st.cancelHalf}>
          <Txt s={14} w={700} c={C.white} center>Cancel</Txt>
        </Press>
      </Row>
      <Txt s={21} lh={27} w={800} c={C.white} style={{ marginTop: 10 }}>{h.says}</Txt>
      <Txt s={14} w={600} c={C.white} mono style={{ marginTop: 2, opacity: 0.85 }}>{(boxFirst ? "Box " : "Sticker ") + h.code}</Txt>
    </RiseIn>
  );
}

/** The last box that went on, as a band over the camera: green on, amber already on. It stays until the next scan replaces it. */
function FeedBand({ fd }: { fd: Feed }) {
  const count = useApp(loadCount);
  const ok = fd.tone === "ok", bad = fd.tone === "bad";
  return (
    <RiseIn ms={160} style={[st.band, st.feed, { backgroundColor: ok ? C.green : bad ? C.red : C.amberDot }]}>
      <Row gap={10}>
        <Txt s={22} lh={28} w={800} c={C.white} style={ui.grow}>{(ok ? "✓ " : bad ? "✕ " : "↺ ") + fd.title}</Txt>
        {!!count && <Txt s={15} w={800} c={C.white} style={st.count}>{count}</Txt>}
      </Row>
      <Txt s={14} w={600} c={C.white} mono style={{ marginTop: 2, opacity: 0.9 }}>{fd.code}</Txt>
      <Txt s={15} lh={21} c={C.white} style={{ marginTop: 4 }}>{fd.text}</Txt>
    </RiseIn>
  );
}

/**
 * What is still on the phone and what was not counted, for one lorry. On the
 * camera it is one dark strip that never covers the viewfinder; tapping the
 * red half opens the list over it.
 */
export function LorryStatus({ k, dark }: { k: string; dark?: boolean }) {
  const { left, missed, offline } = useApp((s) => ({ left: scansWaiting(k), missed: s.lorry.missed.filter((m) => m.key === k).length, offline: s.net === "offline" }));
  if (!left && !missed) return null;
  const fg = dark ? C.grey : C.ink2;
  return (
    <View style={[st.status, dark && st.statusDark]}>
      {left > 0 && (
        <Row gap={6} style={[st.sending, { backgroundColor: dark ? "rgba(255,255,255,0.10)" : C.line3 }]}>
          {ic("sync", 16, fg)}
          <Txt s={14} w={700} c={fg} style={ui.shrink}>{left + (offline ? " saved on phone · no network" : " sending…")}</Txt>
        </Row>
      )}
      {missed > 0 && (
        <Press onPress={() => setLorry({ missedOpen: true })} style={st.missedButton}>
          <Txt s={14} w={800} c={C.white} center>{missed + " not counted — see"}</Txt>
        </Press>
      )}
    </View>
  );
}

/* ================================================================ cards that rise over the scanner */

/** The dark over the whole screen, with a card at the foot of it. */
export const Over = ({ z, children }: { z: number; children: ReactNode }) => <View style={[st.over, { zIndex: z }]}>{children}</View>;

/** Scans that came in behind a refusal: said, so nobody believes they were counted. */
export function Dropped({ n }: { n: number }) {
  if (!n) return null;
  return <Txt s={15} lh={22} w={700} c={C.red} style={st.dropped}>{n + (n === 1 ? " scan after this one was" : " scans after this one were") + " not counted. Scan " + (n === 1 ? "it" : "them") + " again."}</Txt>;
}

type Items = { sku: string; label: string }[];
/** Opens the override question for a box, with its item already picked where there is only one. */
const askFor = (code: string, items: Items) => setLorry({ missedOpen: false, ask: { code, items, sku: items.length === 1 ? items[0].sku : null, reason: "", busy: false, err: "" } });

/** The answer to a scan on the lorry, shown big over the camera. */
export function LorryAnswer() {
  const { r, dropped } = useApp((s) => ({ r: s.lorry.res, dropped: s.scan?.dropped ?? 0 }));
  if (!r) return null;
  const items = r.override ?? [];
  return (
    <Over z={6}>
      <View style={st.answer}>
        <View style={[st.answerTop, { backgroundColor: r.tone === "ok" ? C.green : r.tone === "warn" ? C.amberDot : C.red }]}>
          <Txt s={20} lh={26} w={800} c={C.white}>{(r.tone === "ok" ? "✓ " : r.tone === "warn" ? "↺ " : "✕ ") + r.title}</Txt>
        </View>
        <View style={st.answerBody}>
          <Txt s={13} c={C.mute} mono>{r.code}</Txt>
          <Txt s={17} lh={24} style={{ marginTop: 6 }}>{r.text}</Txt>
          {!!r.fix && <ToDo t={r.fix} />}
          <Dropped n={dropped} />
          <View style={st.answerActs}>
            {items.length > 0 && <Button kind="s" h={58} label="Ask for an override" onPress={() => askFor(r.code, items)} style={{ flex: 1 }} />}
            <Button h={58} label={r.tone === "bad" ? "OK, scan next" : "Scan next"} onPress={clearRefusal} style={{ flex: 1 }} />
          </View>
        </View>
      </View>
    </Over>
  );
}

/** What puts a refused scan right. */
export const ToDo = ({ t }: { t: string }) => <Txt s={15} lh={22} style={st.todo}><Bit w={700}>What to do: </Bit>{t}</Txt>;

const MissedRow = memoRow(function MissedRow({ m }: { m: Missed }) {
  return (
    <View style={st.missed}>
      <View style={st.between}>
        <Txt w={800} c={C.red} style={ui.shrink}>{m.title}</Txt>
        <Txt s={12} c={C.mute} lines={1} style={ui.shrink}>{(m.late ? "office · " : "") + hhmm(new Date(m.at))}</Txt>
      </View>
      <Txt s={13} c={C.ink2} mono style={{ marginTop: 2 }}>{m.code}</Txt>
      {!!m.text && <Txt s={14} lh={20} style={{ marginTop: 4 }}>{m.text}</Txt>}
      {!!m.fix && <Txt s={14} lh={20} w={700} style={{ marginTop: 2 }}>{m.fix}</Txt>}
      {!!m.override?.length && <Button kind="s" h={44} label="Ask for an override" onPress={() => askFor(m.code, m.override!)} style={{ marginTop: 8 }} />}
    </View>
  );
});

/** The not-counted list: each label, why, and what to do — and one tap once they are set aside. On the Load step, or `over` the camera. */
export function MissedList({ k, over }: { k: string; over?: boolean }) {
  const all = useApp((s) => s.lorry.missed);
  const missed = all.filter((m) => m.key === k);
  const body = (
    <>
      <Txt s={20} lh={26} w={800}>{missed.length + " not counted"}</Txt>
      <Txt s={15} lh={21} c={C.ink2}>{"These are NOT on the lorry's count. Take them off or keep them aside."}</Txt>
      {missed.map((m) => <MissedRow key={m.id} m={m} />)}
      <View style={st.missedActs}>
        <Button kind="s" h={56} label="Close" onPress={() => setLorry({ missedOpen: false })} style={{ flex: 1 }} />
        <Button h={56} label="All set aside" onPress={() => clearMissed(k)} style={{ flex: 2 }} />
      </View>
    </>
  );
  if (!over) return <Card style={st.missedCard}>{body}</Card>;
  return <Over z={7}><Scroller sheet style={st.sheet} inner={st.sheetBody}>{body}</Scroller></Over>;
}

/** Asking for an override: which item still short on this lorry the box goes in place of, and why. */
export function AskOverride() {
  const a = useApp((s) => s.lorry.ask);
  if (!a) return null;
  return (
    <Over z={7}>
      <Scroller sheet style={st.sheet} inner={st.sheetBody}>
        <Txt s={20} lh={26} w={800}>Ask for an override</Txt>
        <Txt s={13} c={C.mute} mono>{a.code}</Txt>
        <Txt s={15} w={700}>In place of which item?</Txt>
        {a.items.map((i) => (
          <Press key={i.sku} touch="pick" selected={a.sku === i.sku} onPress={() => setLorry({ ask: { ...a, sku: i.sku, err: "" } })} style={[ui.row, st.item, a.sku === i.sku && st.itemOn]}>
            <Txt w={600} style={ui.shrink}>{i.label}</Txt>
          </Press>
        ))}
        <Txt s={15} w={700} style={{ marginTop: 4 }}>Why must this box go?</Txt>
        <Field multiline value={a.reason} onChange={(v) => setLorry({ ask: { ...a, reason: v.slice(0, 500), err: "" } })} placeholder="Who agreed, and what the customer was told" label="Why must this box go" style={[st.words, st.askWhy]} />
        {!!a.err && <Txt s={14} lh={20} w={600} c={C.red}>{a.err}</Txt>}
        <View style={st.askActs}>
          <Button kind="s" h={58} label="Cancel" onPress={() => setLorry({ ask: null })} style={{ flex: 1 }} />
          <Button kind={a.busy ? "off" : "p"} h={58} label={a.busy ? "Asking…" : "Request override"} onPress={() => void lorryAsk()} style={{ flex: 2 }} />
        </View>
      </Scroller>
    </Over>
  );
}

/** A box scanned on Home that more than one lorry needs: the one time a transport is asked about again. */
export function PickLorry() {
  const p = useApp((s) => s.lorry.pick);
  if (!p) return null;
  const go = (key: string) => {
    setLorry({ pick: null });
    set({ scan: null });
    openLorry(key, p.code);
  };
  return (
    <Over z={6}>
      <View style={[st.sheetCard, st.sheetBody]}>
        <Pill l="Found" bg={C.greenTint} fg={C.green} />
        <Txt s={20} lh={25} w={700}>{p.name}</Txt>
        <Txt s={13} c={C.mute} mono>{p.code}</Txt>
        <Txt s={15} w={700} style={{ marginTop: 4 }}>Load onto</Txt>
        {p.lorries.map((l) => (
          <Press key={l.key} onPress={() => go(l.key)} style={[ui.row, st.pick]}>
            <View style={ui.grow}>
              <Txt w={700}>{lorryName(l.name)}</Txt>
              <Txt s={13} c={C.mute}>{"needs " + nf(l.need) + " more of this"}</Txt>
            </View>
            <Txt s={14} w={700} c={C.violetInk} style={ui.shrink}>Load →</Txt>
          </Press>
        ))}
        <Button kind="s" h={56} label="OK" onPress={() => setLorry({ pick: null })} style={{ marginTop: 6 }} />
      </View>
    </Over>
  );
}

const st = StyleSheet.create({
  between: { flexDirection: "row", justifyContent: "space-between", gap: 8 },

  listTitle: { flexDirection: "row", alignItems: "baseline", justifyContent: "space-between", marginTop: 4 },
  noLorry: { backgroundColor: C.white, borderWidth: 1, borderColor: C.line, borderRadius: 16, paddingVertical: 22, paddingHorizontal: 20 },
  lorry: { gap: 12, width: "100%", padding: 14, backgroundColor: C.white, borderWidth: 1, borderColor: C.line, borderRadius: 18 },

  scan: { height: 60, gap: 10, backgroundColor: C.violet },
  track: { height: 12, borderRadius: 6, backgroundColor: C.line2, marginTop: 8, overflow: "hidden" },
  fill: { height: 12, borderRadius: 6 },
  group: { paddingVertical: 4, paddingHorizontal: 14 },
  groupTitle: { paddingTop: 12, paddingBottom: 6 },
  mark: { width: 28, height: 28, borderRadius: 14, backgroundColor: C.bg },
  loadLine: { paddingVertical: 12, borderTopWidth: 1, borderTopColor: C.line3 },
  onLorry: { gap: 10, width: "100%", minHeight: 56, paddingVertical: 12, paddingHorizontal: 14, backgroundColor: C.white, borderWidth: 1, borderColor: C.line, borderRadius: 16 },

  page: { flex: 1, minHeight: 0, backgroundColor: C.bg },
  head: { flexShrink: 0, backgroundColor: C.white, borderBottomWidth: 1, borderBottomColor: C.line2, paddingTop: 6, paddingHorizontal: 12, paddingBottom: 12 },
  body: { paddingTop: 14, paddingHorizontal: 16, paddingBottom: 20, gap: 12 },
  foot: { flexShrink: 0, backgroundColor: C.white, borderTopWidth: 1, borderTopColor: C.line2, paddingTop: 10, paddingHorizontal: 16, paddingBottom: 16 },
  nothing: { paddingTop: 6, paddingBottom: 14 },
  boxRow: { paddingVertical: 10, borderTopWidth: 1, borderTopColor: C.line3 },
  takeOff: { flexShrink: 0, height: 40, paddingHorizontal: 14, justifyContent: "center", borderRadius: 20, backgroundColor: C.redTint },
  override: { paddingVertical: 10, borderTopWidth: 1, borderTopColor: C.line3 },
  decide: { flexDirection: "row", gap: 8, marginTop: 8 },
  words: { width: "100%", borderWidth: 1.5, borderColor: C.line, borderRadius: 12, backgroundColor: C.white },
  declineNote: { minHeight: 64, marginTop: 8, paddingVertical: 10, paddingHorizontal: 12, lineHeight: 22 },

  band: { flexShrink: 0, marginHorizontal: 12, marginBottom: 4, borderRadius: 18, zIndex: 2 },
  half: { flexShrink: 1, paddingVertical: 5, paddingHorizontal: 10, borderRadius: 14 },
  cancelHalf: { flexShrink: 1, height: 36, paddingHorizontal: 14, justifyContent: "center", borderRadius: 18, borderWidth: 1.5, borderColor: "rgba(255,255,255,0.5)" },
  feed: { overflow: "hidden", paddingVertical: 12, paddingHorizontal: 16 },
  count: { flexShrink: 0, backgroundColor: "rgba(255,255,255,0.18)", borderRadius: 12, paddingVertical: 4, paddingHorizontal: 10 },

  status: { flexShrink: 0, flexDirection: "row", gap: 8, zIndex: 2 },
  statusDark: { marginHorizontal: 12, marginBottom: 4 },
  sending: { flex: 1, paddingVertical: 8, paddingHorizontal: 12, borderRadius: 14 },
  missedButton: { flex: 1, height: 40, paddingHorizontal: 12, justifyContent: "center", borderRadius: 14, backgroundColor: C.red },

  over: { position: "absolute", left: 0, right: 0, top: 0, bottom: 0, backgroundColor: NIGHT_55, justifyContent: "flex-end" },
  sheetCard: { width: "100%", backgroundColor: C.white, borderTopLeftRadius: 26, borderTopRightRadius: 26 },
  sheet: { width: "100%", maxHeight: "92%", backgroundColor: C.white, borderTopLeftRadius: 26, borderTopRightRadius: 26 },
  sheetBody: { paddingTop: 18, paddingHorizontal: 18, paddingBottom: 20, gap: 10 },

  answer: { width: "100%", backgroundColor: C.white, borderTopLeftRadius: 26, borderTopRightRadius: 26, overflow: "hidden" },
  answerTop: { paddingVertical: 14, paddingHorizontal: 18 },
  answerBody: { paddingTop: 14, paddingHorizontal: 18, paddingBottom: 20 },
  answerActs: { flexDirection: "row", gap: 10, marginTop: 16 },
  todo: { marginTop: 12, paddingVertical: 12, paddingHorizontal: 14, borderRadius: 12, backgroundColor: C.bg },
  dropped: { marginTop: 10, paddingVertical: 12, paddingHorizontal: 14, borderRadius: 12, backgroundColor: C.redTint },

  missed: { borderWidth: 1, borderColor: C.redLine, backgroundColor: C.redTint, borderRadius: 14, paddingVertical: 12, paddingHorizontal: 14 },
  missedCard: { padding: 16, gap: 10 },
  missedActs: { flexDirection: "row", gap: 10, marginTop: 4 },

  item: { width: "100%", minHeight: 52, paddingVertical: 10, paddingHorizontal: 12, borderRadius: 14, borderWidth: 1, borderColor: C.line, backgroundColor: C.white },
  itemOn: { borderWidth: 2, borderColor: C.violet, backgroundColor: C.violetTint },
  askWhy: { minHeight: 84, padding: 12, fontSize: 17, lineHeight: 23 },
  askActs: { flexDirection: "row", gap: 10, marginTop: 6 },
  pick: { gap: 10, width: "100%", minHeight: 56, paddingVertical: 10, paddingHorizontal: 12, borderRadius: 14, borderWidth: 1, borderColor: C.line, backgroundColor: C.white },
});
