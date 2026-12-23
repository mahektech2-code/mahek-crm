import { StyleSheet, View } from "react-native";
import { addDays } from "@/lib/business-date";
import { boxesLoaded, EMPTY_TAB, firstTab, HISTORY_TABS, madeOn, tabCount, tabTotal, type HistoryTab } from "@/lib/factory/history-view";
import { nf } from "@/lib/factory/rules";
import { clock12, clockText, dayLine, hhmm } from "@/lib/factory/time";
import { HISTORY_DAYS, type HistoryItem, type HistoryKind, type HistoryMade, type HistoryOrder } from "@/lib/factory/types";
import { art, ic, type ArtKind } from "../art";
import { words } from "../logic/floor";
import { openHistory } from "../logic/history";
import { get, set, useApp } from "../state/store";
import { C, Card, Grid, IconTile, LongList, memoRow, Press, Row, Txt, ui } from "../ui";
import { Blank } from "./page-parts";
import { PageHead } from "./shared";

const ICON: Record<HistoryKind, string> = { in: "badge", job: "check", work: "list", load: "truck", stock: "chart", buy: "cart", problem: "alert" };

/** What is counted at the top of a day, one and many. */
const COUNTED = [
  ["job", "job sent", "jobs sent"],
  ["load", "loaded or unloaded", "loaded or unloaded"],
  ["stock", "count", "counts"],
  ["buy", "requirement", "requirements"],
  ["problem", "problem reported", "problems reported"],
] as const;

function daySums(items: HistoryItem[]): string {
  return COUNTED.map(([kind, one, many]) => ({ n: items.filter((i) => i.kind === kind).length, one, many }))
    .filter((x) => x.n > 0)
    .map((x) => x.n + " " + (x.n === 1 ? x.one : x.many))
    .join(" · ");
}

const longDay = (day: string) => dayLine(new Date(day + "T12:00:00Z"));
const time = (iso: string) => clock12(hhmm(new Date(iso)));
const BLUE = "#2B5CBF";
const PICTURE: Record<HistoryMade["proc"], ArtKind> = { mixing: "drum", filling: "can", packing: "box" };

const openCard = (open: string | null) => {
  const h = get().hist;
  if (h) set({ hist: { ...h, open } });
};

/** A fact and its value, one to a line. */
function Line({ l, v }: { l: string; v: string }) {
  return (
    <View style={st.line}>
      <Txt s={15} lh={21} c={C.mute}>{l}</Txt>
      <Txt s={15} lh={21} w={700} style={st.lineValue}>{v}</Txt>
    </View>
  );
}

function MadeCard({ m }: { m: HistoryMade }) {
  return (
    <Press onPress={() => openCard("m:" + m.id)} label={m.name + ", " + nf(m.qty) + " " + m.unit} style={[ui.card, st.tile]}>
      {art(PICTURE[m.proc], C.violet, "", 56)}
      <Txt s={15} lh={20} w={700} center>{m.name}</Txt>
      <Txt s={22} lh={28} w={700} c={C.violetInk} center>{nf(m.qty) + " " + m.unit}</Txt>
      {!!m.lot && <Txt s={13} lh={18} c={C.mute} center>{"Lot " + m.lot}</Txt>}
      {!!m.status && <Txt s={13} lh={18} w={700} c={m.status === "Approved" ? C.green : m.status === "Rejected" ? C.red : C.amber} center>{m.status === "Approved" ? "✓ Approved" : m.status}</Txt>}
      <Txt s={12} lh={17} c={C.mute} center>{time(m.at)}</Txt>
    </Press>
  );
}

function OrderCard({ o }: { o: HistoryOrder }) {
  return (
    <Press onPress={() => openCard("o:" + o.order)} label={"Order " + o.order + ", " + o.boxes.length + " boxes"} style={[ui.card, st.order]}>
      <IconTile icon="truck" size={48} radius={14} bg={C.violetTint} color={BLUE} iconSize={24} />
      <View style={ui.grow}>
        <Txt s={16} lh={22} w={700}>{o.transporter ?? "No transporter named"}</Txt>
        <Txt s={13} lh={18} c={C.mute}>{(o.city ? o.city + " · " : "") + "Order " + o.order}</Txt>
        <Txt s={13} lh={18} c={C.mute}>{time(o.from) === time(o.at) ? time(o.at) : time(o.from) + " – " + time(o.at)}</Txt>
      </View>
      <Txt s={18} lh={24} w={700} c={BLUE}>{o.boxes.length + (o.boxes.length === 1 ? " box" : " boxes")}</Txt>
    </Press>
  );
}

/** One card, opened: everything the job or the order holds. */
function Opened({ made, order }: { made?: HistoryMade; order?: HistoryOrder }) {
  const title = made ? made.name : order!.transporter ?? "No transporter named";
  const sub = made ? (made.lot ? "Lot " + made.lot : undefined) : (order!.city ? order!.city + " · " : "") + "Order " + order!.order;
  return (
    <LongList
      items={[made ? "made" : "order"]}
      id={(x) => x}
      gap={10}
      inner={st.page}
      head={<View style={st.head}><PageHead title={title} sub={sub} onBack={() => openCard(null)} /></View>}
      row={() => (
        <View style={st.head}>
          {made && (
            <>
              <Card style={st.total}>
                <Txt s={30} lh={36} w={700} c={C.violetInk} center>{nf(made.qty) + " " + made.unit}</Txt>
                {!!made.status && <Txt s={14} lh={19} w={700} c={made.status === "Approved" ? C.green : made.status === "Rejected" ? C.red : C.amber} center>{made.status}</Txt>}
              </Card>
              <Card style={st.box}>{made.facts.map(([l, v]) => <Line key={l} l={l} v={v} />)}</Card>
              {!!made.used.length && (
                <Card style={st.box}>
                  <Txt s={16} lh={22} w={700}>What was used</Txt>
                  {made.used.map((u, i) => (
                    <View key={i} style={st.used}>
                      <View style={ui.grow}>
                        <Txt s={15} lh={21} w={600}>{u.name}</Txt>
                        <Txt s={13} lh={18} c={C.mute}>{"Lot " + u.lot}</Txt>
                      </View>
                      {!!u.qty && <Txt s={15} lh={21} w={700}>{u.qty}</Txt>}
                    </View>
                  ))}
                </Card>
              )}
              <Card style={st.box}>
                <Txt s={16} lh={22} w={700}>Time</Txt>
                {made.times.map(([l, at]) => <Line key={l} l={l} v={time(at)} />)}
              </Card>
            </>
          )}
          {order && (
            <Card style={st.box}>
              <Txt s={16} lh={22} w={700}>{order.boxes.length + (order.boxes.length === 1 ? " box loaded" : " boxes loaded")}</Txt>
              {order.boxes.map((b, i) => (
                <View key={b.code} style={st.used}>
                  <View style={ui.grow}>
                    <Txt s={15} lh={21} w={600}>{b.code}</Txt>
                    <Txt s={13} lh={18} c={C.mute}>{"Box " + (i + 1) + " of " + order.boxes.length + (b.sticker ? " · Sticker " + b.sticker : "")}</Txt>
                  </View>
                  <Txt s={13} lh={18} w={700} c={C.mute}>{time(b.at)}</Txt>
                </View>
              ))}
            </Card>
          )}
        </View>
      )}
    />
  );
}

/** One thing done, with when. */
const Done = memoRow(function Done({ it, dim }: { it: HistoryItem; dim: boolean }) {
  const bad = it.kind === "problem";
  return (
    <Card style={[st.done, dim && st.dim]}>
      <IconTile icon={ICON[it.kind]} size={40} radius={12} bg={bad ? C.redTint : C.violetTint} color={bad ? C.red : C.violetInk} iconSize={20} />
      <View style={ui.grow}>
        <Txt s={13} lh={18} w={700} c={C.mute}>{clock12(hhmm(new Date(it.at)))}</Txt>
        <Txt s={16} lh={22} style={st.what}>{clockText(it.text)}</Txt>
      </View>
    </Card>
  );
});

function DayStep({ icon, label, can, onPress }: { icon: string; label: string; can: boolean; onPress: () => void }) {
  return (
    <Press onPress={() => can && onPress()} label={label} touch={can ? "tap" : "none"}>
      <IconTile icon={icon} size={48} bg={can ? C.violetTint : "#F3F4F6"} color={can ? C.violetInk : C.grey} iconSize={22} />
    </Press>
  );
}

/** Somebody's own work, one day at a time: what they made and loaded, from the office's record of it. */
export function HistoryScreen() {
  const { h, pending } = useApp((s) => ({ h: s.hist, pending: s.queue.filter((q) => q.status === "pending").length, lang: s.lang }));
  const T = words();
  const got = h?.got && h.got.ok ? h.got : null;
  const loading = !!h?.loading;
  const items = got?.items ?? [];
  /* The floor's own day, from the server: the phone's clock may be wrong. */
  const today = got?.today ?? null;
  const day = got?.day ?? h?.day ?? today;
  const isToday = day === today;
  const oldest = today ? addDays(today, -HISTORY_DAYS) : null;
  const canBack = !!day && !!oldest && day > oldest && !loading;
  const canNext = !!day && !!today && day < today && !loading;
  const step = (n: number) => day && void openHistory(addDays(day, n));
  const dayWords = (d: string) => (d === today ? T.today : today && d === addDays(today, -1) ? "Yesterday" : longDay(d));
  /* An older server sends only the lines, and they are listed as they always were. */
  const work = got?.work ?? null;
  const tab: HistoryTab = h?.tab ?? (work ? firstTab(work) : "mixing");
  const sums = work ? "" : daySums(items);
  const made = work && h?.open?.startsWith("m:") ? work.made.find((m) => "m:" + m.id === h.open) : undefined;
  const order = work && h?.open?.startsWith("o:") ? work.orders.find((o) => "o:" + o.order === h.open) : undefined;
  if (made || order) return <Opened made={made} order={order} />;
  const rows = work ? work.other : items;
  const [totalLabel, total] = work ? tabTotal(work, tab) : ["", ""];

  const head = (
    <View style={st.head}>
      <PageHead title="My history" sub="Everything you did in the app" onBack={() => set({ route: "more", hist: null })} />
      <Card style={[ui.row, st.day]}>
        <DayStep icon="back" label="Day before" can={canBack} onPress={() => step(-1)} />
        <View style={ui.grow}>
          <Txt s={19} lh={24} w={700} center>{day ? dayWords(day) : T.today}</Txt>
          {!!day && !isToday && <Txt s={13} lh={18} c={C.mute} center>{longDay(day)}</Txt>}
        </View>
        <DayStep icon="chev" label="Next day" can={canNext} onPress={() => step(1)} />
      </Card>
      {!!day && !!today && !isToday && (
        <Press onPress={() => void openHistory(null)} style={st.toToday}>
          <Txt s={15} w={700} c={C.violetInk} center>Back to today</Txt>
        </Press>
      )}
      {isToday && pending > 0 && (
        <Press onPress={() => set({ route: "sync" })} style={[ui.row, ui.card, st.pending]}>
          {ic("sync", 22, "#8A5A00")}
          <Txt s={15} lh={21} w={600} c="#6B4500" style={ui.grow}>{pending + (pending === 1 ? " job is" : " jobs are") + " still on this phone. They show here once sent."}</Txt>
        </Press>
      )}
      {!!h?.err && <Txt s={15} lh={21} w={600} c={C.red}>{h.err}</Txt>}
      {loading && !items.length && <Blank>Loading…</Blank>}
      {got && !loading && !items.length && <Blank lh={21}>{isToday ? "Nothing yet today." : "You did nothing in the app on this day."}</Blank>}
      {!!sums && <Txt s={15} lh={21} w={600} c={C.violetDeep} style={st.sums}>{sums}</Txt>}
      {!!work && !!items.length && (
        <View style={[st.head, loading && st.dim]}>
          <View style={st.tabs}>
            {HISTORY_TABS.map(([t, l]) => {
              const on = t === tab;
              const n = tabCount(work, t);
              return (
                <Press key={t} onPress={() => h && set({ hist: { ...h, tab: t } })} selected={on} style={[st.tab, on && { backgroundColor: t === "transport" ? BLUE : C.violetInk, borderColor: t === "transport" ? BLUE : C.violetInk }]}>
                  <Txt s={13} lh={18} w={700} c={on ? "#FFFFFF" : C.ink2} center>{l}</Txt>
                  <Txt s={12} lh={16} w={700} c={on ? "#FFFFFF" : C.mute} center>{String(n)}</Txt>
                </Press>
              );
            })}
          </View>
          <Card style={st.total}>
            <Txt s={13} lh={18} w={700} c={C.mute} center>{totalLabel + (isToday ? " today" : "")}</Txt>
            <Txt s={30} lh={36} w={700} c={tab === "transport" ? BLUE : C.violetInk} center>{total}</Txt>
          </Card>
          {tab === "transport"
            ? boxesLoaded(work)
              ? work.orders.map((o) => <OrderCard key={o.order} o={o} />)
              : <Blank>{EMPTY_TAB.transport}</Blank>
            : madeOn(work, tab).length
              ? <Grid cols={2} gap={10}>{madeOn(work, tab).map((m) => <MadeCard key={m.id} m={m} />)}</Grid>
              : <Blank>{EMPTY_TAB[tab]}</Blank>}
          {!!work.other.length && <Txt s={16} lh={22} w={700} style={st.sums}>{isToday ? "Other work today" : "Other work"}</Txt>}
        </View>
      )}
    </View>
  );
  return (
    <LongList
      items={rows.map((it, i) => ({ id: it.at + i, it }))}
      id={(x) => x.id}
      row={(x) => <Done it={x.it} dim={loading} />}
      gap={10}
      inner={st.page}
      head={head}
      foot={got?.more ? <Txt s={13} lh={18} c={C.mute} center>{"Showing the latest " + items.length + ". Earlier ones from this day are not shown."}</Txt> : undefined}
    />
  );
}

const st = StyleSheet.create({
  page: { paddingHorizontal: 16, paddingTop: 16, paddingBottom: 24 },
  head: { gap: 10 },
  day: { padding: 8, gap: 8 },
  toToday: { alignSelf: "center", height: 40, justifyContent: "center" },
  pending: { paddingVertical: 12, paddingHorizontal: 14, gap: 10, backgroundColor: "#FFF8E6", borderColor: "#F3D9A4" },
  sums: { paddingVertical: 2, paddingHorizontal: 4 },
  done: { flexDirection: "row", alignItems: "flex-start", gap: 12, paddingVertical: 12, paddingHorizontal: 14 },
  dim: { opacity: 0.5 },
  what: { marginTop: 2 },
  tabs: { flexDirection: "row", gap: 6 },
  tab: { flex: 1, minHeight: 52, alignItems: "center", justifyContent: "center", borderRadius: 14, borderWidth: 1, borderColor: C.line, backgroundColor: "#FFFFFF" },
  total: { paddingVertical: 14, paddingHorizontal: 16, gap: 2 },
  tile: { alignItems: "center", gap: 4, paddingVertical: 14, paddingHorizontal: 10 },
  order: { flexDirection: "row", alignItems: "center", gap: 12, paddingVertical: 14, paddingHorizontal: 14 },
  box: { paddingVertical: 14, paddingHorizontal: 16, gap: 10 },
  line: { flexDirection: "row", justifyContent: "space-between", gap: 12 },
  lineValue: { flexShrink: 1, textAlign: "right" },
  used: { flexDirection: "row", alignItems: "center", gap: 12, paddingTop: 10, borderTopWidth: 1, borderTopColor: C.line2 },
});
