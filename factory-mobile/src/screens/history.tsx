import { StyleSheet, View } from "react-native";
import { addDays } from "@/lib/business-date";
import { clock12, clockText, dayLine, hhmm } from "@/lib/factory/time";
import { HISTORY_DAYS, type HistoryItem, type HistoryKind } from "@/lib/factory/types";
import { ic } from "../art";
import { words } from "../logic/floor";
import { openHistory } from "../logic/history";
import { set, useApp } from "../state/store";
import { C, Card, IconTile, LongList, memoRow, Press, Row, Txt, ui } from "../ui";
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

/** Somebody's own work, one day at a time, from the office's record of it. */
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
  const sums = daySums(items);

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
    </View>
  );
  return (
    <LongList
      items={items.map((it, i) => ({ id: it.at + i, it }))}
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
});
