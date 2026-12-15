import { StyleSheet, View } from "react-native";
import { inDept, isLorryTask, myDepts, nf, startsOwnBatch, startsOwnFill, taskName, taskTarget } from "@/lib/factory/rules";
import { clock12 } from "@/lib/factory/time";
import type { FactoryData, Task } from "@/lib/factory/types";
import { ic } from "../art";
import { refreshAll } from "../logic/app-update";
import { PC } from "../logic/constants";
import { floor, myDept, myTasks, words } from "../logic/floor";
import { defaultAsg } from "../logic/head";
import { startTask } from "../logic/job";
import { openScan } from "../logic/scan";
import { get, set, useApp } from "../state/store";
import { ArtWell, Button, C, IconTile, memoRow, Notice, Press, Row, Scroller, shadow, Txt, ui } from "../ui";
import { Lorries } from "./lorry";
import { DeptChips, taskArt, wordFor } from "./shared";

/** One job of theirs that is not finished. */
const JobCard = memoRow(function JobCard({ t, db, late, started, lang }: { t: Task; db: FactoryData; late: boolean; started: boolean; lang: string }) {
  const T = words();
  void lang; /* drawn again when the language changes */
  const blocked = t.status === "blocked", held = t.status === "held";
  const pend = t.status === "pending" || held;
  return (
    <View style={[st.job, late && { borderColor: C.redLine, borderLeftWidth: 4, borderLeftColor: C.red }]}>
      <Row gap={14}>
        <ArtWell w={76} r={16}>{taskArt(t, 64)}</ArtWell>
        <View style={ui.grow}>
          <Row gap={5} style={st.tag}>
            {ic(PC[t.proc], 15, C.violetDeep)}
            <Txt s={12} w={700} c={C.violetDeep} style={ui.shrink}>{wordFor(t.proc) + " · " + t.id}</Txt>
          </Row>
          <Txt s={18} lh={23} w={700} style={{ marginTop: 6 }}>{taskName(db, t)}</Txt>
          <Txt s={15} c={C.ink2} style={{ marginTop: 2 }}>{taskTarget(db, t)}</Txt>
          <Txt s={14} w={late ? 700 : 500} c={late ? C.red : C.mute} style={{ marginTop: 2 }}>{(late ? "Late · due at " : "Do by ") + clock12(t.due)}</Txt>
        </View>
      </Row>
      {(blocked || pend) && (
        <View style={[st.why, { backgroundColor: blocked ? C.bg : C.amberTint }]}>
          <Txt s={14} lh={20} c={blocked ? C.ink2 : C.amber}>{blocked ? db.orders[t.order!]?.blocked : held ? "With your supervisor. You do not need to do it again." : "Saved on this phone. It will send when the network comes back."}</Txt>
        </View>
      )}
      <Button kind={blocked || pend ? "off" : "p"} h={56} style={{ marginTop: 12 }} onPress={() => !blocked && !pend && startTask(t.id)} label={blocked ? "Waiting" : held ? "With supervisor" : pend ? T.pending : started ? T.cont : T.start} />
    </View>
  );
});

/** A job somebody begins without being given it. */
function StartOwn({ icon, tint, color, title, sub, onPress }: { icon: string; tint: string; color: string; title: string; sub: string; onPress: () => void }) {
  return (
    <Press onPress={onPress} style={[ui.row, st.own]}>
      <IconTile icon={icon} size={48} radius={14} bg={tint} color={color} iconSize={28} />
      <View style={ui.grow}>
        <Txt s={19} lh={24} w={700} c={C.violetDeep}>{title}</Txt>
        <Txt s={14} c={C.mute} style={{ marginTop: 2 }}>{sub}</Txt>
      </View>
      {ic("chev", 24, C.violetDeep)}
    </Press>
  );
}

/** A worker's own start: scan, then the jobs that are theirs. */
export function HomeScreen() {
  const { me, waiting, started, refreshing, clock, lang } = useApp((s) => ({ me: s.me, db: s.db, dept: s.dept, queue: s.queue, waiting: s.queue.filter((x) => x.status === "pending").length, started: s.started, refreshing: s.refreshing, clock: s.clock, lang: s.lang }));
  if (!me || !get().db) return null;
  const T = words(), db = floor();
  /* Every department of theirs, or the one picked at the top. */
  const d = myDept();
  const mine = myTasks().filter((t) => inDept(me, d, t.proc));
  /* A lorry's loading is on the Transports list, not here. */
  const open = mine.filter((t) => t.status !== "done" && !isLorryTask(t));
  const done = mine.filter((t) => t.status === "done");
  return (
    <Scroller inner={ui.page} pull={{ on: refreshing, run: () => void refreshAll() }}>
      {waiting > 0 && (
        <Press onPress={() => set({ route: "sync" })} style={[ui.row, st.waiting]}>
          {ic("clock", 22, C.amber)}
          <Txt s={15} w={600} c={C.amber} style={ui.grow}>{waiting + " " + T.waitingSend}</Txt>
          {ic("chev", 24, C.amber)}
        </Press>
      )}
      <Press onPress={() => openScan("home")} style={[ui.row, st.scan]}>
        <IconTile icon="qr" size={76} radius={18} bg="rgba(255,255,255,0.14)" color={C.white} iconSize={44} />
        <View style={ui.shrink}>
          <Txt s={26} lh={30} w={700} c={C.white}>{T.scanQR}</Txt>
          <Txt s={15} c={C.violetLine} style={{ marginTop: 4 }}>{T.scanAny}</Txt>
        </View>
      </Press>
      {startsOwnBatch(me) && <StartOwn icon="flask" tint={C.violetTint} color={C.violet} title="Start a mixing batch" sub="Pick the base. The recipe opens with it." onPress={() => set({ sheet: { type: "start" }, asg: defaultAsg("mixing") })} />}
      {startsOwnFill(me) && <StartOwn icon="fill" tint={C.amberTint} color={C.amber} title="Start a filling" sub="Scan the tank. Then pick the product." onPress={() => openScan("fill")} />}
      <Lorries />
      <View style={{ flexDirection: "row", alignItems: "baseline", justifyContent: "space-between", marginTop: 4 }}>
        <Txt s={20} w={700}>{T.myTasks}</Txt>
        <Txt s={14} c={C.mute}>{open.length + " / " + mine.length}</Txt>
      </View>
      <DeptChips />
      {!open.length && (
        <View style={st.none}>
          <Txt c={C.mute} center>You have no work right now. New work will show here.</Txt>
        </View>
      )}
      {!open.length && !me.head && myDepts(me).includes("packing") && <Notice t="Scan a pallet of filled cans to start packing from it." />}
      {open.map((t) => <JobCard key={t.id} t={t} db={db} late={t.due < clock && t.status === "ready"} started={!!started[t.id]} lang={lang} />)}
      {done.length > 0 && (
        <>
          <Txt s={15} w={600} c={C.mute} style={{ marginTop: 6 }}>{T.done + " · " + done.length}</Txt>
          <View style={st.done}>
            {done.map((t) => (
              <Row key={t.id} gap={12} style={st.doneRow}>
                <IconTile icon="check" size={32} bg={C.greenTint} color={C.green} iconSize={18} />
                <View style={ui.grow}>
                  <Txt s={15} w={600}>{taskName(db, t)}</Txt>
                  <Txt s={13} c={C.mute}>{t.id + " · " + nf(t.out?.good) + " " + (t.out?.unit ?? "") + (t.out?.rej ? " good · " + t.out.rej + " rejected" : "") + " · " + clock12(t.out?.at ?? "")}</Txt>
                </View>
              </Row>
            ))}
          </View>
        </>
      )}
    </Scroller>
  );
}

const st = StyleSheet.create({
  waiting: { gap: 10, paddingVertical: 12, paddingHorizontal: 14, borderWidth: 1, borderColor: C.amberLine, backgroundColor: C.amberTint, borderRadius: 14 },
  scan: { gap: 16, minHeight: 112, paddingVertical: 18, paddingHorizontal: 20, borderRadius: 20, backgroundColor: C.violet, ...shadow("rgba(104,53,251,0.28)", 8, 20) },
  own: { gap: 14, minHeight: 76, paddingVertical: 14, paddingHorizontal: 18, borderRadius: 20, borderWidth: 2, borderColor: C.violet, backgroundColor: C.white },
  none: { backgroundColor: C.white, borderWidth: 1, borderColor: C.line, borderRadius: 16, paddingVertical: 28, paddingHorizontal: 20 },
  job: { backgroundColor: C.white, borderWidth: 1, borderColor: C.line, borderRadius: 20, padding: 14 },
  tag: { alignSelf: "flex-start", height: 24, paddingHorizontal: 9, borderRadius: 12, backgroundColor: C.violetTint },
  why: { marginTop: 12, paddingVertical: 10, paddingHorizontal: 12, borderRadius: 12 },
  done: { backgroundColor: C.white, borderWidth: 1, borderColor: C.line, borderRadius: 16, overflow: "hidden" },
  doneRow: { paddingVertical: 12, paddingHorizontal: 14, borderTopWidth: 1, borderTopColor: C.line3 },
});
