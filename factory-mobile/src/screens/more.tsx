import { StyleSheet, View } from "react-native";
import type { Lang } from "@/lib/factory/i18n";
import { APP_BUILD } from "../api";
import { ic } from "../art";
import { DEV, HELP, REQ_WORD } from "../logic/constants";
import { openDrum } from "../logic/drum";
import { showToast, speak, words } from "../logic/floor";
import { openHistory } from "../logic/history";
import { openLot } from "../logic/lot-testing";
import { openLr } from "../logic/lr";
import { openQc } from "../logic/qc";
import { openRt } from "../logic/reach";
import { openReq } from "../logic/requirement";
import { askSignOut, pickLanguage, setNet } from "../logic/session";
import { openStock } from "../logic/stock";
import { get, set, useApp } from "../state/store";
import { C, Card, IconTile, Press, Row, Scroller, Txt, ui } from "../ui";
import { MenuRow, PageHead, PersonAvatar, SectionLabel, wordFor } from "./shared";

/** More: what somebody does on the floor besides their tasks. Each line is there only for whoever does it. */
export function MoreScreen() {
  const { me, waiting } = useApp((s) => ({ me: s.me, waiting: s.queue.filter((q) => q.status === "pending").length, lang: s.lang }));
  if (!me) return null;
  const T = words();
  const anyTool = me.counts || me.qc || me.lots || me.reach || me.drums || me.dispatch;
  return (
    <Scroller inner={st.menu}>
      <PageHead title={T.more} sub="Work besides your tasks" />
      {!!me.reqs?.length && (
        <>
          <SectionLabel>Purchase</SectionLabel>
          <MenuRow title="Purchase requirement" sub={"Ask the office to buy what " + (me.reqs.length > 1 ? "your departments need" : REQ_WORD[me.reqs[0]] + " needs") + ", and track it"} icon="cart" onPress={() => openReq()} />
        </>
      )}
      <SectionLabel>Work</SectionLabel>
      {me.counts && <MenuRow title="Stock check" sub="Count any stock and check it against the book" icon="chart" onPress={() => openStock()} />}
      {me.qc && <MenuRow title="Quality check" sub="Test base liquid lots and approve or reject them" icon="flask" onPress={() => openQc()} />}
      {me.lots && <MenuRow title="Lot testing" sub="Test chemical lots that came in, and verify them" icon="flask" onPress={() => openLot()} />}
      {me.reach && <MenuRow title="Reached transporter" sub="At the transporter's godown: mark the bills you handed over" icon="truck" onPress={() => openRt()} />}
      {me.drums && <MenuRow title="Empty drum entry" sub="Scan and weigh a drum once it is empty" icon="box" onPress={() => openDrum()} />}
      {me.dispatch && <MenuRow title="Upload LR or signed copy" sub="Photos only — the office checks them" icon="truck" onPress={() => void openLr()} />}
      {!anyTool && <Card style={{ padding: 20 }}><Txt s={15} lh={21} c={C.mute} center>Nothing else to do here. Your tasks are on Home.</Txt></Card>}
      {me.head && <MenuRow title={T.machines} sub="Machines and stoppages on the floor" icon="wrench" onPress={() => set({ route: "machines" })} />}
      {me.head && <MenuRow title={T.sync} sub={waiting ? waiting + " waiting to send" : "Everything is sent"} icon="sync" onPress={() => set({ route: "sync" })} badge={waiting} />}
      <SectionLabel>Me</SectionLabel>
      <MenuRow title="My history" sub="What you did today, and on earlier days" icon="clock" onPress={() => openHistory()} />
      {me.head && <SectionLabel>{T.settings}</SectionLabel>}
      {me.head && <MenuRow title={T.settings} sub="Language, PIN, help and sign out" icon="badge" onPress={() => set({ route: "settings" })} />}
    </Scroller>
  );
}

const LANG_NAME: Record<Lang, string> = { en: "English", hi: "हिन्दी", mr: "मराठी" };
const NEXT_NET = { online: "weak", weak: "offline", offline: "online" } as const;

/** Settings: who they are, the language, the PIN, help and signing out. */
export function SettingsScreen() {
  const { me, db, lang, net } = useApp((s) => ({ me: s.me, db: s.db, lang: s.lang, net: s.net }));
  if (!me || !db) return null;
  const T = words(), emp = db.emp[me.key];
  /* Role and badge, each once: "Production Head · production head · —" was three ways of saying one thing. */
  const role = [emp?.role, emp?.id].filter((x): x is string => !!x && x !== "—" && x !== "-").filter((x, i, a) => a.findIndex((y) => y.toLowerCase() === x.toLowerCase()) === i).join(" · ");
  const switchNet = () => {
    const next = NEXT_NET[net];
    setNet(next);
    showToast(wordFor(next));
  };
  return (
    <Scroller inner={st.menu}>
      <PageHead title={T.settings} />
      <Card style={[ui.row, { padding: 16, gap: 14 }]}>
        <PersonAvatar who={me.key} ini={me.ini} size={56} />
        <View style={ui.grow}>
          <Txt s={19} lh={24} w={700}>{me.n}</Txt>
          {!!role && <Txt s={14} lh={19} c={C.mute} style={{ marginTop: 2 }}>{role}</Txt>}
          <Txt s={14} lh={19} c={C.mute} style={{ marginTop: 2 }}>{db.loc + " · " + db.shift.split(" · ")[0]}</Txt>
        </View>
      </Card>
      <SectionLabel>App</SectionLabel>
      <MenuRow title={T.language} sub={LANG_NAME[lang]} icon="globe" onPress={() => pickLanguage()} />
      <MenuRow title="Change my PIN" sub="4 numbers you sign in with" icon="badge" onPress={() => set({ signStep: "newpin", newPin: "", newPin1: "", pinErr: "" })} />
      {DEV && <MenuRow title="Network (preview only)" sub={wordFor(net) + " — tap to change"} icon={net === "offline" ? "wifioff" : "wifi"} onPress={switchNet} />}
      <MenuRow title={T.help} sub="Short videos and audio" icon="help" onPress={() => set({ route: "help" })} />
      <SectionLabel>Account</SectionLabel>
      <MenuRow title={T.signOut} sub="Unsent work stays on this phone" icon="out" onPress={() => askSignOut()} danger />
      <Txt s={12} lh={16} c={C.faint} center style={{ marginTop: 8 }}>{"Mahek One Factory · " + APP_BUILD}</Txt>
    </Scroller>
  );
}

type Lesson = (typeof HELP)[number];

function PlayButton({ icon, label, onPress, main }: { icon: string; label: string; onPress: () => void; main?: boolean }) {
  const fg = main ? C.white : C.ink;
  return (
    <Press onPress={onPress} label={label} style={[ui.row, st.play, main ? { backgroundColor: C.violet } : st.second]}>
      {ic(icon, 20, fg)}
      <Txt w={700} c={fg} center style={ui.shrink}>{label}</Txt>
    </Press>
  );
}

/** One lesson, with its own place in the playing: the others do not draw while it runs. */
function LessonCard({ h, mine }: { h: Lesson; mine: boolean }) {
  const { p } = useApp((s) => ({ p: s.play?.id === h[0] ? s.play : null, lang: s.lang }));
  const at = p ? Math.min(h[4].length - 1, Math.floor((p.t / Math.max(1, p.dur)) * h[4].length)) : 0;
  const playing = !!p?.on;
  const play = () => {
    const now = get().play, cur = now?.id === h[0] ? now : null;
    set({ play: cur?.on ? { ...cur, on: false } : { id: h[0], t: cur && cur.t < cur.dur ? cur.t : 0, dur: 9, on: true } });
    if (!cur?.on) speak(h[4][at]);
  };
  return (
    <Card style={{ padding: 14 }}>
      <Row gap={12}>
        <IconTile icon={h[3]} size={64} radius={16} bg={C.violetTint} color={C.violetInk} iconSize={28} />
        <View style={ui.grow}>
          <Txt s={17} lh={22} w={700}>{h[1]}</Txt>
          <Txt s={13} c={C.mute} style={{ marginTop: 2 }}>{"Video · " + h[2] + (mine ? " · for your work" : "")}</Txt>
        </View>
      </Row>
      {p && (
        <View style={{ marginTop: 12 }}>
          <View style={st.track}><View style={{ height: 8, width: `${Math.round((p.t / p.dur) * 100)}%`, backgroundColor: C.violet }} /></View>
          <View style={st.line}><Txt lh={23} w={600} c={C.violetDeep}>{h[4][at]}</Txt></View>
        </View>
      )}
      <View style={st.two}>
        <PlayButton icon={playing ? "pause" : "play"} label={playing ? "Pause" : p && p.t >= p.dur ? "Play again" : "Play video"} onPress={play} main />
        <PlayButton icon="speaker" label={words().listen} onPress={() => speak(h[1] + ". " + h[4].join(" "))} />
      </View>
    </Card>
  );
}

/** Help: the lessons for their own work first, then the rest. */
export function HelpScreen() {
  const { area } = useApp((s) => ({ area: s.me?.area, lang: s.lang }));
  if (!area) return null;
  const first = (h: Lesson) => h[0] === "scan" || h[0] === "sync" || area === "head" || h[0] === area;
  return (
    <Scroller inner={st.help}>
      <PageHead title={words().help} sub="Short videos and audio" onBack={() => set({ route: "settings" })} />
      {[...HELP.filter(first), ...HELP.filter((h) => !first(h))].map((h) => <LessonCard key={h[0]} h={h} mine={h[0] === area} />)}
    </Scroller>
  );
}

const st = StyleSheet.create({
  menu: { padding: 16, paddingBottom: 24, gap: 10 },
  help: { padding: 16, gap: 12 },
  track: { height: 8, borderRadius: 4, backgroundColor: C.line2, overflow: "hidden" },
  line: { marginTop: 10, padding: 12, borderRadius: 12, backgroundColor: C.violetTint2 },
  play: { flex: 1, height: 50, borderRadius: 16, justifyContent: "center", gap: 8 },
  second: { borderWidth: 1.5, borderColor: C.grey, backgroundColor: C.white },
  two: { flexDirection: "row", gap: 8, marginTop: 12 },
});
