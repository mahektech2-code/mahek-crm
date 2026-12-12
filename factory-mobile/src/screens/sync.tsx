import { useEffect, useState } from "react";
import { StyleSheet, View } from "react-native";
import { taskName } from "@/lib/factory/rules";
import { clock12 } from "@/lib/factory/time";
import { OFFLINE_HOURS, type FactoryData } from "@/lib/factory/types";
import { refreshAll } from "../logic/app-update";
import { floor, showToast, words } from "../logic/floor";
import { flushQueue } from "../logic/job";
import type { Net, QItem } from "../model";
import { get, set, useApp } from "../state/store";
import { ArtWell, Button, C, IconTile, LongList, memoRow, Pill, Press, Row, Txt, ui } from "../ui";
import { taskArt } from "./shared";

/** The time now, kept fresh while the page is open: it says how long work has waited. */
function useNow() {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(t);
  }, []);
  return now;
}

/** How long it has waited, said plainly: past two days it goes to the supervisor rather than straight in. */
function waitedFor(x: QItem, now: number) {
  const h = x.savedIso ? (now - Date.parse(x.savedIso)) / 3_600_000 : 0;
  if (x.status !== "pending" || h < 1) return "";
  return " · waiting " + (h >= 24 ? Math.floor(h / 24) + " d " + Math.floor(h % 24) + " h" : Math.floor(h) + " h") + (h > OFFLINE_HOURS ? " — your supervisor will check it" : "");
}

/** Where the phone stands: its colours, its picture and what it says. */
function standing(net: Net, waiting: number) {
  const T = words();
  if (waiting && net === "offline") return { bg: C.amberTint, fg: C.amber, icon: "wifioff", title: waiting + " " + T.waitingSend, text: "No network. They will send by themselves when the network comes back." };
  if (waiting) return { bg: C.violetTint, fg: C.violetDeep, icon: "sync", title: "Sending now", text: "The network is back." };
  if (net === "offline") return { bg: C.bg, fg: C.ink2, icon: "wifioff", title: T.offline, text: "You can keep working. New jobs will wait here until the network comes back." };
  return { bg: C.greenTint, fg: C.green, icon: "check", title: T.allSaved, text: net === "weak" ? "The network is weak. Sending may take longer." : "Connected." };
}

/** A job the office refused opens again where it was left; the others only say where they are. */
function reopen(key: string) {
  const { queue } = get();
  const x = queue.find((z) => z.key === key);
  if (x?.status === "failed" && x.result) set({ flow: x.flow, result: x.result, queue: queue.filter((z) => z.key !== key) });
}

const SentRow = memoRow(function SentRow({ x, db, waited, lang }: { x: QItem; db: FactoryData; waited: string; lang: string }) {
  void lang; /* drawn again when the language changes */
  const T = words(), t = x.flow.task, done = x.status === "done";
  const word = done ? T.completed : x.status === "held" ? "With supervisor" : x.status === "failed" ? "Check it" : T.pending;
  return (
    <Press disabled={x.status !== "failed"} onPress={() => reopen(x.key)} style={[ui.row, ui.card, st.row]}>
      <ArtWell w={56} r={14}>{taskArt(t, 48)}</ArtWell>
      <View style={ui.grow}>
        <Txt w={700}>{taskName(db, t)}</Txt>
        <Txt s={13} c={C.mute}>{t.id + " · saved on phone " + clock12(x.at) + waited + (x.doneAt ? " · sent " + clock12(x.doneAt) : "") + " · " + x.key}</Txt>
      </View>
      <Pill l={word} bg={done ? C.greenTint : C.amberTint} fg={done ? C.green : C.amber} />
    </Press>
  );
});

/** Sending: what this phone still holds, and what the office has. */
export function SyncScreen() {
  const { db, queue, net, refreshing, lang } = useApp((s) => ({ db: s.db, queue: s.queue, net: s.net, refreshing: s.refreshing, lang: s.lang }));
  const now = useNow();
  if (!db) return null;
  const waiting = queue.filter((x) => x.status === "pending").length;
  const c = standing(net, waiting);
  return (
    <LongList
      items={queue.slice().reverse()}
      id={(x) => x.key}
      gap={12}
      inner={st.page}
      pull={{ on: refreshing, run: () => void refreshAll() }}
      row={(x) => <SentRow x={x} db={floor()} waited={waitedFor(x, now)} lang={lang} />}
      head={
        <View style={st.parts}>
          <Row gap={14} style={[st.standing, { backgroundColor: c.bg }]}>
            <IconTile icon={c.icon} size={56} bg="rgba(255,255,255,0.7)" color={c.fg} iconSize={30} />
            <View style={ui.grow}>
              <Txt s={20} w={700} c={c.fg}>{c.title}</Txt>
              <Txt s={15} lh={21} c={c.fg} style={{ marginTop: 2 }}>{c.text}</Txt>
            </View>
          </Row>
          {!queue.length && <Txt s={15} lh={21} c={C.mute} center style={{ paddingVertical: 6 }}>Nothing is waiting to send.</Txt>}
        </View>
      }
      foot={
        <View style={st.parts}>
          {waiting > 0 && <Button h={56} icon="sync" label={words().retry} onPress={() => (net === "offline" ? showToast("Still no network. They will send by themselves.") : void flushQueue())} />}
          <Txt s={14} lh={20} c={C.mute} style={{ paddingHorizontal: 4 }}>Work waiting here is not saved yet. It will send by itself. It is sent only once, even if you tap many times.</Txt>
        </View>
      }
    />
  );
}

const st = StyleSheet.create({
  page: { padding: 16 },
  parts: { gap: 12 },
  standing: { padding: 16, borderRadius: 18 },
  row: { gap: 12, width: "100%", padding: 14 },
});
