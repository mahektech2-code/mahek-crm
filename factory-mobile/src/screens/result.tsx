import { useEffect } from "react";
import { StyleSheet, View } from "react-native";
import { fillFromLot, packFromLot, stepsOf } from "@/lib/factory/rules";
import { ic, qr } from "../art";
import { floor, speak, words } from "../logic/floor";
import { openFill, openPack, submit } from "../logic/job";
import type { Flow, Res } from "../model";
import { get, set, useApp } from "../state/store";
import { Button, C, feel, Press, Scroller, Spin, Txt, ui } from "../ui";

type Line = { l: string; v: string };
type Act = { l: string; run: () => void; kind: "p" | "s" | "listen"; h: number; icon?: string };
type Said = { text: string; title?: string; rows: Line[]; acts: Act[] };

/**
 * The badge at the top. "failed" is amber, not red: it is never an error the
 * worker is stuck with — it is one thing to check, with a way to finish either way.
 */
function look(kind: Res["kind"]): { bg: string; fg: string; icon: string; title: string } {
  const T = words(), amber = { bg: C.amberTint, fg: C.amber };
  if (kind === "done") return { bg: C.greenTint, fg: C.green, icon: "check", title: T.completed };
  if (kind === "sending") return { bg: C.violetTint, fg: C.violetInk, icon: "sync", title: T.sending };
  if (kind === "held") return { ...amber, icon: "people", title: "Sent to your supervisor" };
  if (kind === "failed") return { ...amber, icon: "alert", title: T.failed };
  return { ...amber, icon: "clock", title: T.pending };
}

const close = () => set({ result: null, flow: null });

/** More from the same tank or pallet, while there is still something in it. */
function moreFrom(f: Flow | null): Act[] {
  const me = get().me, lot = f?.d.fromLot;
  if (!f || !me || !lot) return [];
  if (f.task.proc === "filling" && fillFromLot(me, floor(), lot)?.ok) return [{ l: "Fill more from " + lot, run: () => set({ result: null, flow: null }, () => openFill(lot)), kind: "s", h: 56 }];
  if (f.task.proc === "packing" && packFromLot(me, floor(), lot)?.ok) return [{ l: "Pack more from " + lot, run: () => set({ result: null, flow: null }, () => openPack(lot)), kind: "s", h: 56 }];
  return [];
}

/** What the answer says, and what can be done about it. */
function say(r: Res, f: Flow | null): Said {
  const T = words();
  const home: Act = { l: T.nextTask, run: close, kind: "p", h: 60 };
  const listen = (words: string): Act => ({ l: T.listen, run: () => speak(words), kind: "listen", h: 48, icon: "speaker" });
  switch (r.kind) {
    case "sending":
      return { text: "Please wait. Do not close the app.", rows: [], acts: [] };
    case "done":
      return {
        text: r.msg + (r.replay ? " (It was already saved — nothing was sent twice.)" : ""),
        rows: r.rows.map(([l, v]) => ({ l, v })),
        acts: [home, ...moreFrom(f), listen(T.completed + ". " + r.msg)],
      };
    case "held":
      return { text: r.text, title: r.title, rows: [{ l: "Job", v: r.task }, { l: "ID", v: r.key }], acts: [home, listen(r.title + ". " + r.text)] };
    case "failed":
      return {
        text: r.text.replace("Nothing was saved.", "Nothing is lost.") + " Fix it now, or send it to your supervisor.",
        title: r.title,
        rows: [{ l: "What to do", v: r.fix }],
        acts: [
          r.step && f
            ? { l: T.fixIt, run: () => set({ result: null, flow: { ...f, step: Math.max(0, stepsOf(f.task).indexOf(r.step!)) } }), kind: "p", h: 60 }
            : f ? { l: T.retry, run: () => void submit(), kind: "p", h: 60, icon: "sync" } : home,
          /* The way to finish without fixing anything: the work is received,
             kept as it is, and the Production Head decides. */
          ...(f ? [{ l: "Send to supervisor", run: () => void submit(true), kind: "s", h: 56, icon: "people" } as Act] : []),
          listen(r.title + ". " + r.fix),
        ],
      };
    default:
      return {
        text: "Saved on this phone only. It will send by itself when the network comes back.",
        rows: [{ l: "Job", v: r.kind === "pending" ? r.task : f?.task.id ?? "—" }, { l: "ID", v: r.key }],
        acts: [{ l: "See waiting jobs", run: () => set({ result: null, route: "sync" }), kind: "s", h: 56, icon: "sync" }, home],
      };
  }
}

/** What became of a job that was sent. */
export function ResultScreen() {
  const { r, flow } = useApp((s) => ({ r: s.result, flow: s.flow, me: s.me, db: s.db, lang: s.lang }));
  /* Felt once for each answer, not again when the screen draws again. */
  const kind = r?.kind, key = r?.key;
  useEffect(() => {
    if (kind === "done") feel.done();
    if (kind === "failed") feel.refused();
  }, [kind, key]);
  if (!r) return null;
  const top = look(r.kind), said = say(r, flow);
  const label = r.kind === "done" ? r.label : null;
  return (
    <View style={st.page}>
      <Scroller inner={st.body}>
        <Spin on={r.kind === "sending"} style={[ui.middle, st.badge, { backgroundColor: top.bg }]}>{ic(top.icon, 56, top.fg)}</Spin>
        <Txt s={28} lh={34} w={700} c={top.fg} center>{said.title ?? top.title}</Txt>
        <Txt s={17} lh={25} c={C.ink2} center style={{ maxWidth: 320 }}>{said.text}</Txt>
        {said.rows.length > 0 && (
          <View style={st.rows}>
            {said.rows.map((q) => (
              <View key={q.l} style={st.row}>
                <Txt s={15} c={C.ink2} style={{ flex: 1 }}>{q.l}</Txt>
                <Txt s={17} w={700} style={st.value}>{q.v}</Txt>
              </View>
            ))}
          </View>
        )}
        {label && (
          <View style={st.label}>
            <View style={st.qr}>{qr(label.code, 88)}</View>
            <View style={ui.grow}>
              <Txt s={11} w={700} ls={0.66} c={C.mute}>MAHEK ONE · LOT LABEL</Txt>
              <Txt s={15} w={600} mono style={{ marginTop: 4 }}>{label.code}</Txt>
              <Txt s={14} style={{ marginTop: 2 }}>{label.name}</Txt>
              <Txt s={13} c={C.mute} style={{ marginTop: 2 }}>{label.meta}</Txt>
            </View>
          </View>
        )}
      </Scroller>
      <View style={st.foot}>
        {said.acts.map((a) =>
          a.kind === "listen" ? (
            <Press key={a.l} onPress={a.run} style={[ui.button, { height: a.h, backgroundColor: C.white }]}>
              {ic("speaker", 20, C.violetInk)}
              <Txt s={18} w={700} c={C.violetInk} style={ui.shrink}>{a.l}</Txt>
            </Press>
          ) : (
            <Button key={a.l} kind={a.kind} h={a.h} icon={a.icon} label={a.l} onPress={a.run} />
          ),
        )}
      </View>
    </View>
  );
}

const st = StyleSheet.create({
  page: { flex: 1, minHeight: 0, backgroundColor: C.white },
  body: { alignItems: "center", gap: 10, paddingTop: 28, paddingHorizontal: 20, paddingBottom: 12 },
  badge: { width: 112, height: 112, borderRadius: 56 },
  rows: { width: "100%", backgroundColor: C.bg, borderRadius: 18, paddingVertical: 2, paddingHorizontal: 16, marginTop: 6 },
  row: { flexDirection: "row", alignItems: "baseline", gap: 10, paddingVertical: 11, borderTopWidth: 1, borderTopColor: C.line2 },
  value: { flexShrink: 1, textAlign: "right" },
  label: { width: "100%", flexDirection: "row", alignItems: "center", gap: 14, marginTop: 4, padding: 14, borderRadius: 18, borderWidth: 2, borderStyle: "dashed", borderColor: C.grey },
  qr: { flexShrink: 0, padding: 6, backgroundColor: C.white, borderWidth: 1, borderColor: C.line, borderRadius: 8 },
  foot: { flexShrink: 0, gap: 10, paddingTop: 12, paddingHorizontal: 20, paddingBottom: 18 },
});
