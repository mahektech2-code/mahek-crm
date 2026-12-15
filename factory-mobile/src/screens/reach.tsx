import type { ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import { distanceWords, judgeReach, nearestFirst, pinsOfGodowns, reachMatches, type ReachJudgement } from "@/lib/factory/reach-rules";
import { nf } from "@/lib/factory/rules";
import type { RtBill, RtGroup, RtKit } from "@/lib/factory/types";
import { ic } from "../art";
import { openDirections } from "../geo";
import { askRt, loadRt, markRt, pickRt, rtBack, rtGroup, rtLocate, rtToggle, setRt } from "../logic/reach";
import type { RtEntry } from "../model";
import { useApp } from "../state/store";
import { Button, C, Card, Field, IconTile, LongList, memoRow, Pill, Press, Row, Scroller, Txt, ui } from "../ui";
import { Blank, OK_LINE, page as shape, PageTop, Problem } from "./page-parts";

type Kit = Extract<RtKit, { ok: true }>;

/** As many transporters as the list shows at once; the search finds the rest. */
const LIMIT = 60;

const plural = (n: number, w: string) => nf(n) + " " + w + (n === 1 ? "" : "s");
const boxesOf = (g: RtGroup) => g.bills.reduce((a, b) => a + (b.boxes ?? 0), 0);
const pinsOf = (g: RtGroup) => pinsOfGodowns(g.godowns);

const Caps = ({ children, c = C.mute, mt }: { children: string; c?: string; mt?: number }) => <Txt s={12} w={700} ls={0.72} c={c} style={mt ? { marginTop: mt } : undefined}>{children}</Txt>;

const BANNER = {
  ok: [C.greenTint, C.green],
  bad: [C.redTint, C.red],
  warn: [C.amberTint, C.amber],
  info: [C.violetTint, C.violetInk],
} as const;

function Banner({ tone, icon, title, sub }: { tone: keyof typeof BANNER; icon: string; title: string; sub: string }) {
  const [bg, fg] = BANNER[tone];
  return (
    <Card style={[ui.row, st.banner]}>
      <IconTile icon={icon} size={44} bg={bg} color={fg} iconSize={24} />
      <View style={ui.grow}>
        <Txt s={17} lh={22} w={700} c={fg}>{title}</Txt>
        <Txt s={14} lh={20} c={C.ink2} style={st.under}>{sub}</Txt>
      </View>
    </Card>
  );
}

function Tick({ on }: { on: boolean }) {
  return <View style={[ui.middle, st.tick, on && st.tickOn]}>{on && ic("check", 18, C.white)}</View>;
}

/* ---------------------------------------------------------------- done */

function Done({ s, g, kit, d }: { s: RtEntry; g: RtGroup; kit: Kit; d: NonNullable<RtEntry["done"]> }) {
  const others = kit.groups.filter((x) => x.key !== g.key && x.bills.length);
  const next = nearestFirst(others, s.fix, pinsOf).find((x) => x.distanceM != null);
  return (
    <>
      <Card style={st.done}>
        <IconTile icon="check" size={72} bg={C.green} color={C.white} iconSize={38} />
        <Txt s={22} lh={28} w={800} center>{d.msg}</Txt>
        {d.distanceM != null && (
          <View style={st.verified}>
            <Txt s={14} w={700} c={C.green} center>{"Verified at " + (d.godown ?? "the godown") + " · " + distanceWords(d.distanceM)}</Txt>
          </View>
        )}
        {d.pinned && <Txt s={14} lh={20} c={C.ink2} center>{"The godown's location is saved. Next time anyone marking here is checked against it."}</Txt>}
        {!d.marked && <Txt s={14} lh={20} c={C.ink2} center>Nothing more to do — they were marked before you.</Txt>}
      </Card>
      {next && (
        <Card style={[ui.row, st.banner]}>
          <View style={ui.grow}>
            <Caps>NEXT NEAREST</Caps>
            <Txt w={700} style={st.under}>{next.name}</Txt>
            <Txt s={13} c={C.mute}>{distanceWords(next.distanceM!) + " · " + plural(next.bills.length, "bill")}</Txt>
          </View>
          <Button h={48} s={16} label="Go" onPress={() => pickRt(next)} style={st.go} />
        </Card>
      )}
      <Button kind="s" h={54} label="Back to the list" onPress={rtBack} />
    </>
  );
}

/* ---------------------------------------------------------------- one transporter: the check */

/** Is the phone at the godown — in words, with the way out where it is not. */
function Verdict({ s, g, kit, j }: { s: RtEntry; g: RtGroup; kit: Kit; j: ReachJudgement | null }) {
  if (s.locErr)
    return (
      <>
        <Banner tone="bad" icon="alert" title="Location not found" sub={s.locErr} />
        <Button kind="s" h={50} label="Try again" onPress={rtLocate} />
      </>
    );
  if (!s.fix || !j) return <Banner tone="info" icon="pin" title="Finding where you are…" sub="Stand still for a few seconds. Outdoors or near the door works best." />;
  if (!g.transporterId) return <Banner tone="warn" icon="alert" title="This transporter is not on the office's list" sub="It is typed on the bills but has no godown saved, so the phone cannot check you. Send it to the supervisor." />;
  const gps = "GPS ±" + nf(s.fix.accuracyM) + " m";
  if (j.kind === "weak") return <Banner tone="info" icon="pin" title={"Getting an exact fix · ±" + nf(j.accuracyM) + " m"} sub={"Needs ±" + j.needM + " m or better. Step outside and stand still."} />;
  if (j.kind === "inside") return <Banner tone="ok" icon="check" title="You're at the godown" sub={j.pin.label + " · " + distanceWords(j.distanceM) + " from its pin · " + gps} />;
  if (j.kind === "noPin") return <Banner tone="warn" icon="pin" title="No location saved for this godown yet" sub={"Stand at the godown gate and save this spot. Everyone after you is checked against it. " + gps + " — good enough to save."} />;
  return (
    <>
      <Banner tone="bad" icon="pin" title={"You're " + distanceWords(j.distanceM) + " from the godown"} sub={"Bills can be marked reached only within " + kit.radiusM + " m of " + j.pin.label + ". Go closer and it updates by itself."} />
      <Press onPress={() => openDirections(j.pin.lat, j.pin.lng)} style={[ui.button, st.directions]}>
        {ic("route", 20, C.ink)}
        <Txt s={18} w={700} center style={ui.shrink}>Directions to the godown</Txt>
      </Press>
    </>
  );
}

/** Saving where the phone stands as a godown's place, for a transporter that has none. */
function PinForm({ s, g }: { s: RtEntry; g: RtGroup }) {
  const unpinned = g.godowns.filter((d) => d.lat == null);
  const choices = [...unpinned.map((d) => ({ id: d.id, l: d.label })), { id: "new", l: unpinned.length ? "Another godown" : "Main godown" }];
  return (
    <Card style={st.form}>
      <Caps>WHICH GODOWN</Caps>
      <View style={shape.wrap}>
        {choices.map(({ id, l }) => {
          const on = s.pinGodown === id;
          return (
            <Press key={id} onPress={() => setRt({ pinGodown: id })} touch="pick" selected={on} style={[st.godown, { borderColor: on ? C.violet : C.line, backgroundColor: on ? C.violetTint : C.white }]}>
              <Txt s={15} w={700} c={on ? C.violetInk : C.ink2} center>{l}</Txt>
            </Press>
          );
        })}
      </View>
      {s.pinGodown === "new" && unpinned.length > 0 && <Field value={s.pinLabel} onChange={(v) => setRt({ pinLabel: v.slice(0, 80) })} maxLength={80} placeholder="Its name, e.g. Booking office" label="Godown name" style={shape.line} />}
      <Press onPress={() => setRt({ sure: !s.sure })} touch="pick" selected={s.sure} label="I am standing at the godown" style={[ui.row, st.sure]}>
        <Tick on={s.sure} />
        <Txt s={15} lh={21} style={ui.grow}>{"I am standing at " + g.name + "'s godown"}</Txt>
      </Press>
    </Card>
  );
}

const BillRow = memoRow(function BillRow({ b, on, last }: { b: RtBill; on: boolean; last: boolean }) {
  return (
    <Press onPress={() => rtToggle(b.id)} touch="pick" selected={on} label={"Tick " + (b.billNo ?? "order " + b.orderNo)} style={[ui.row, st.bill, !last && st.ruled]}>
      <Tick on={on} />
      <View style={ui.grow}>
        <Txt s={14} w={600} c={C.violetInk} mono>{b.billNo ?? "Order " + b.orderNo}</Txt>
        <Txt s={14} c={C.ink2}>{b.party + (b.city ? " · " + b.city : "")}</Txt>
      </View>
      <Txt s={15} w={700} style={ui.shrink}>{b.boxes == null ? "—" : nf(b.boxes) + (b.boxes === 1 ? " box" : " boxes")}</Txt>
    </Press>
  );
});

function Bills({ s, g }: { s: RtEntry; g: RtGroup }) {
  const all = s.sel.length === g.bills.length;
  return (
    <Card style={st.bills}>
      <Row style={[st.billsHead, st.ruled]}>
        <View style={ui.grow}><Caps>{"BILLS HANDED OVER · " + s.sel.length + " OF " + g.bills.length}</Caps></View>
        <Press onPress={() => setRt({ sel: all ? [] : g.bills.map((b) => b.id) })} style={st.all}>
          <Txt s={14} w={700} c={C.violetInk}>{all ? "None" : "All"}</Txt>
        </Press>
      </Row>
      {g.bills.map((b, i) => <BillRow key={b.id} b={b} on={s.sel.includes(b.id)} last={i === g.bills.length - 1} />)}
    </Card>
  );
}

/** The phone says no and the loader says yes: the office looks, with where they stand. */
function AskOffice({ s }: { s: RtEntry }) {
  if (!s.asking)
    return (
      <View style={st.no}>
        <Txt s={15} w={700}>Standing at the godown but it says no?</Txt>
        <Txt s={14} lh={20} c={C.mute}>The saved location may be wrong, or this is a second godown. Send it to the office with where you are — they can move the pin and mark the bills.</Txt>
        <Button kind="s" h={50} fg={C.amber} label="Send to supervisor" onPress={() => setRt({ asking: true })} style={st.send} />
      </View>
    );
  return (
    <Card style={st.form}>
      <Txt s={15} w={700}>Send to supervisor</Txt>
      <Field value={s.note} onChange={(v) => setRt({ note: v.slice(0, 300) })} maxLength={300} placeholder="Anything to add (optional)" label="Note for the office" style={shape.line} />
      <Button kind={s.saving ? "off" : "p"} h={54} label={s.saving ? "Sending…" : "Send with my location"} onPress={() => void askRt()} />
      <Button kind="s" h={48} label="Cancel" onPress={() => setRt({ asking: false })} />
    </Card>
  );
}

function Check({ s, g, kit }: { s: RtEntry; g: RtGroup; kit: Kit }) {
  const j = s.fix ? judgeReach(pinsOf(g), s.fix, kit) : null;
  const n = s.sel.length, listed = !!g.transporterId;
  const inside = j?.kind === "inside", pinning = listed && j?.kind === "noPin";
  const ready = n > 0 && !s.saving;
  const askable = !!s.fix && !s.asked && (!listed || j?.kind === "outside");
  return (
    <>
      <Verdict s={s} g={g} kit={kit} j={j} />
      {pinning && <PinForm s={s} g={g} />}
      <Bills s={s} g={g} />
      {s.refused && <Problem e={s.refused} />}
      {pinning ? (
        <Button kind={s.sure && ready ? "p" : "off"} label={s.saving ? "Saving…" : !s.sure ? "Tick that you are at the godown" : "Save location & mark " + plural(n, "bill") + " reached"} onPress={() => void markRt(true)} />
      ) : (
        <Button kind={inside && ready ? "g" : "off"} label={s.saving ? "Saving…" : inside ? "Mark " + plural(n, "bill") + " reached" : !s.fix ? "Checking your location…" : "Mark reached (only at the godown)"} onPress={() => void markRt(false)} />
      )}
      {!!s.asked && <Banner tone="info" icon="check" title="Sent to the office" sub={s.asked} />}
      {askable && <AskOffice s={s} />}
    </>
  );
}

/* ---------------------------------------------------------------- the list, nearest first */

type RowItem = { g: RtGroup; distanceM: number | null; near: boolean };

const GroupRow = memoRow(
  function GroupRow({ g, distanceM, near }: RowItem) {
    const noPin = !!g.transporterId && !g.godowns.some((d) => d.lat != null);
    return (
      <Press onPress={() => pickRt(g)} style={[ui.card, ui.row, st.group, near && st.near]}>
        <View style={st.far}>
          <Txt s={15} w={800} c={near ? C.green : C.ink} center>{distanceM == null ? "—" : distanceWords(distanceM)}</Txt>
          <Txt s={11} w={600} c={C.mute} center>{distanceM == null ? "no pin" : "away"}</Txt>
        </View>
        <View style={ui.grow}>
          <Txt lh={21} w={700}>{g.name}</Txt>
          <Txt s={13} c={C.mute}>{plural(g.bills.length, "bill") + " · " + nf(boxesOf(g)) + " boxes"}</Txt>
        </View>
        {g.asked ? <Pill l="Sent to office" bg={C.violetTint} fg={C.violetInk} /> : noPin || !g.transporterId ? <Pill l={noPin ? "No pin" : "Not on list"} bg={C.amberTint} fg={C.amber} /> : null}
      </Press>
    );
  },
  /* A fix every second moves the metres, not the words: a row is drawn again when what it says changes. */
  (a, b) => a.g === b.g && a.near === b.near && a.distanceM == null === (b.distanceM == null) && (a.distanceM == null || distanceWords(a.distanceM) === distanceWords(b.distanceM!)),
);

function Where({ s, kit }: { s: RtEntry; kit: Kit }) {
  if (s.locErr)
    return (
      <Row gap={10} style={st.lost}>
        <Txt s={14} lh={20} c={C.amber} style={ui.grow}>{s.locErr}</Txt>
        <Button kind="s" h={40} s={14} label="Try again" onPress={rtLocate} style={st.again} />
      </Row>
    );
  const bills = kit.groups.reduce((a, x) => a + x.bills.length, 0);
  return <Txt s={13} c={C.mute}>{(s.fix ? "Nearest first · GPS ±" + nf(s.fix.accuracyM) + " m" : "Finding where you are…") + " · " + plural(bills, "bill") + " · " + plural(kit.groups.length, "transporter")}</Txt>;
}

function ListTop() {
  return (
    <PageTop
      title="Reached transporter"
      sub="Bills on their way to a transporter"
      onBack={rtBack}
      onRefresh={() => {
        void loadRt();
        rtLocate();
      }}
    />
  );
}

function Groups({ s, kit }: { s: RtEntry; kit: Kit }) {
  const found = (x: RtGroup) => reachMatches(s.q, [x.name, ...x.bills.flatMap((b) => [b.billNo ?? "", String(b.orderNo), b.party, b.city ?? ""])]);
  /* The group itself travels with its distance: `nearestFirst` copies what it is given, and a copy would draw every row again. */
  const sorted = nearestFirst(kit.groups.filter(found).map((g) => ({ g, name: g.name, bills: g.bills })), s.fix, (x) => pinsOf(x.g));
  const rows: RowItem[] = sorted.map(({ g, distanceM }) => ({ g, distanceM, near: distanceM != null && distanceM <= kit.radiusM }));
  const here = rows.filter((x) => x.near), rest = rows.filter((x) => !x.near);
  const items: (RowItem | string)[] = [...(here.length ? ["YOU ARE HERE", ...here] : []), ...(here.length && rest.length ? ["FURTHER AWAY"] : []), ...rest.slice(0, LIMIT)];
  const head = (
    <View style={st.head}>
      <ListTop />
      <Row gap={10} style={st.search}>
        {ic("search", 20, C.mute)}
        <Field value={s.q} onChange={(v) => setRt({ q: v.slice(0, 60) })} placeholder="Transporter, bill or customer" label="Search" style={st.searchField} />
      </Row>
      <Where s={s} kit={kit} />
      {!kit.groups.length && <Blank lh={21}>Nothing from this godown is on its way to a transporter.</Blank>}
      {!!kit.groups.length && !rows.length && <Blank>Nothing matches that.</Blank>}
    </View>
  );
  return (
    <LongList
      items={items}
      id={(x) => (typeof x === "string" ? x : x.g.key)}
      row={(x) => (typeof x === "string" ? <Caps c={x === "YOU ARE HERE" ? C.green : C.mute} mt={x === "FURTHER AWAY" ? 4 : undefined}>{x}</Caps> : <GroupRow {...x} />)}
      gap={12}
      inner={shape.list}
      head={head}
      foot={rest.length > LIMIT ? <Txt s={14} c={C.mute} center style={st.more}>{nf(rest.length - LIMIT) + " more — search to find them"}</Txt> : undefined}
    />
  );
}

/** At the transporter's godown: the bills handed over, marked only where the phone can see it is there. */
export function ReachScreen() {
  const s = useApp((x) => x.rt);
  const g = rtGroup();
  if (s && !s.err && s.kit && !g) return <Groups s={s} kit={s.kit} />;
  let body: ReactNode = null;
  if (s?.err) body = <><Problem e={s.err} /><Button h={56} label="Try again" onPress={() => void loadRt()} /></>;
  else if (s && !s.kit) body = <Blank>Loading the bills…</Blank>;
  else if (s?.kit && g) body = s.done ? <Done s={s} g={g} kit={s.kit} d={s.done} /> : <Check s={s} g={g} kit={s.kit} />;
  return (
    <Scroller inner={st.page}>
      {g ? <PageTop title={g.name} sub={s?.done ? "Marked reached" : "At the transporter's godown"} onBack={rtBack} /> : <ListTop />}
      {body}
    </Scroller>
  );
}

const st = StyleSheet.create({
  page: { padding: 16, gap: 12 },
  head: { gap: 12 },
  under: { marginTop: 2 },
  ruled: { borderBottomWidth: 1, borderBottomColor: C.line2 },
  banner: { padding: 14, gap: 12 },
  tick: { width: 26, height: 26, borderRadius: 8, borderWidth: 2, borderColor: C.faint, backgroundColor: C.white },
  tickOn: { borderColor: C.violet, backgroundColor: C.violet },
  /* done */
  done: { paddingVertical: 24, paddingHorizontal: 16, alignItems: "center", gap: 8, borderWidth: 2, borderColor: OK_LINE },
  verified: { paddingVertical: 4, paddingHorizontal: 12, borderRadius: 14, backgroundColor: C.greenTint },
  go: { width: "auto", paddingHorizontal: 18 },
  /* the check */
  directions: { height: 50, backgroundColor: C.white, borderWidth: 1.5, borderColor: C.grey },
  form: { padding: 14, gap: 10 },
  godown: { height: 44, paddingHorizontal: 14, borderRadius: 12, borderWidth: 2, justifyContent: "center" },
  sure: { gap: 10, paddingVertical: 10 },
  bills: { paddingVertical: 4, paddingHorizontal: 14 },
  billsHead: { paddingVertical: 10 },
  all: { minHeight: 36, justifyContent: "center", flexShrink: 0 },
  bill: { width: "100%", gap: 12, paddingVertical: 10 },
  no: { borderTopWidth: 1, borderTopColor: C.line, paddingTop: 12, gap: 8 },
  send: { backgroundColor: C.amberTint, borderWidth: 0 },
  /* the list */
  search: { height: 48, borderRadius: 14, backgroundColor: C.white, borderWidth: 1.5, borderColor: C.line, paddingHorizontal: 14 },
  searchField: { flex: 1, height: 44 },
  lost: { paddingVertical: 12, paddingHorizontal: 14, borderRadius: 18, backgroundColor: C.amberTint },
  again: { width: "auto", paddingHorizontal: 12 },
  group: { gap: 12, paddingVertical: 12, paddingHorizontal: 14 },
  near: { borderWidth: 2, borderColor: C.green },
  far: { width: 58, flexShrink: 0 },
  more: { padding: 8 },
});
