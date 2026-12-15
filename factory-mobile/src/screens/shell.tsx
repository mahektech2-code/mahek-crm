import { StyleSheet, View } from "react-native";
import { myDepts } from "@/lib/factory/rules";
import { ic } from "../art";
import { refreshAll, updateLater, updateNow } from "../logic/app-update";
import { floor, showToast, words } from "../logic/floor";
import { openScan } from "../logic/scan";
import { set, useApp } from "../state/store";
import { Button, C, FadeIn, IconTile, Press, Pulse, RiseIn, Row, shadow, Spin, Txt, ui } from "../ui";
import { openInBrowser } from "../updater";
import { DeptPill, PersonAvatar, wordFor } from "./shared";

/** The line across the top: who this is, where, and whether their work has reached the office. */
export function TopBar() {
  const { me, net, waiting, refreshing } = useApp((s) => ({ me: s.me, net: s.net, waiting: s.queue.filter((x) => x.status === "pending").length, refreshing: s.refreshing, lang: s.lang, loc: s.db?.loc, shift: s.db?.shift }));
  if (!me) return null;
  const T = words(), db = floor(), head = !!me.head;
  const [bg, fg, dot] = waiting ? [C.amberTint, C.amber, C.amberDot] : net === "offline" ? [C.bg, C.ink2, C.mute] : net === "weak" ? [C.amberTint, C.amber, C.amberDot] : [C.greenTint, C.green, C.green];
  const areaWord = wordFor(me.area) ?? "";
  /* Several departments: the pill under the name says which one the screens are showing, and opens the switch. */
  const multi = myDepts(me).length > 1;
  return (
    <Row gap={10} style={st.bar}>
      <PersonAvatar who={me.key} ini={me.ini} size={44} label={T.settings} onPress={() => set({ sheet: null, route: "settings" })} />
      <View style={ui.grow}>
        <Txt s={17} lh={22} w={700} lines={1}>{me.n + (multi || (head && !me.scope) || !areaWord ? "" : " · " + areaWord)}</Txt>
        {multi ? <DeptPill /> : <Txt s={13} lh={17} c={C.mute} lines={1}>{db.loc + " · " + db.shift}</Txt>}
      </View>
      <Press onPress={() => void refreshAll()} label="Refresh" hitSlop={6} style={[ui.middle, st.refresh]}>
        <Spin on={refreshing}>{ic("sync", 20, C.violetInk)}</Spin>
      </Press>
      <Press onPress={() => set({ route: "sync" })} style={[ui.row, st.net, { backgroundColor: bg }]}>
        <Pulse on={waiting > 0} style={[st.dot, { backgroundColor: dot }]} />
        <Txt s={13} w={700} c={fg} lines={1}>{waiting ? waiting + " · " + T.pending : wordFor(net)}</Txt>
      </Press>
    </Row>
  );
}

/** A page reached from More or Settings keeps its tab lit. */
const TAB: Record<string, string> = { help: "settings", history: "more", stock: "more", qc: "more", lot: "more", req: "more", drum: "more", lr: "more" };
const tabOf = (route: string, head: boolean) => TAB[route] ?? (head && (route === "machines" || route === "sync") ? "more" : route);

export function BottomBar() {
  const { route, head, waiting, review } = useApp((s) => ({ route: s.route, head: !!s.me?.head, waiting: s.queue.filter((q) => q.status === "pending").length, review: s.db?.review.length ?? 0, lang: s.lang }));
  const T = words(), lit = tabOf(route, head);
  const tabs: [string, string, string, number?, string?][] = head
    ? [["today", "list", T.today], ["review", "alert", T.review, review, C.red], ["scan", "qr", T.scan], ["teams", "people", T.teams], ["more", "chart", T.more]]
    : [["home", "home", T.home], ["more", "list", T.more], ["scan", "qr", T.scan], ["sync", "sync", T.sync, waiting, C.amberDot], ["settings", "badge", T.settings]];
  return (
    <View style={st.nav}>
      {tabs.map(([k, icon, l, n, tint]) => {
        const on = lit === k, fg = on ? C.violetInk : C.mute, scan = k === "scan";
        return (
          <Press key={k} label={l} selected={on} touch={scan ? "tap" : "pick"} onPress={() => (scan ? openScan("home") : set({ route: k }))} style={st.tab}>
            <View style={scan ? [ui.middle, st.scan] : [ui.middle, st.tabIcon, on && { backgroundColor: C.violetTint }]}>
              {ic(icon, scan ? 28 : 24, scan ? C.white : fg)}
              {!!n && (
                <View style={[st.badge, { backgroundColor: tint }]}>
                  <Txt s={11} lh={18} w={700} c={C.white} center>{n}</Txt>
                </View>
              )}
            </View>
            <Txt s={12} w={600} c={fg} center>{l}</Txt>
          </Press>
        );
      })}
    </View>
  );
}

/** What just happened, said for a moment. */
export function Toast() {
  const { toast, tone, up } = useApp((s) => ({ toast: s.toast, tone: s.toastTone, up: !!s.flow }));
  if (!toast) return null;
  const warn = tone === "warn";
  return (
    <RiseIn key={toast} ms={150} style={[st.toast, { bottom: up ? 132 : 92, backgroundColor: warn ? C.amber : C.violetDeep }]}>
      <View accessibilityLiveRegion="polite" style={[ui.row, { gap: 10 }]}>
        <IconTile icon={warn ? "alert" : "check"} size={24} bg={warn ? "rgba(255,231,168,0.25)" : "rgba(198,255,52,0.2)"} color={warn ? "#FFE7A8" : C.lime} iconSize={15} />
        <Txt s={15} lh={20} c={C.white} style={ui.grow}>{toast}</Txt>
      </View>
    </RiseIn>
  );
}

/** A newer app is out: take it now, or be asked again in three hours. */
export function UpdatePopup() {
  const { u, p } = useApp((s) => ({ u: s.update, p: s.updPop }));
  if (!u || !p) return null;
  const busy = p.progress != null;
  return (
    <FadeIn style={st.updateBack}>
      <View style={st.update}>
        <IconTile icon="sync" size={56} bg={C.violetTint} color={C.violetInk} iconSize={28} />
        <Txt s={21} lh={27} w={700}>A new version of the app is ready</Txt>
        <Txt s={15} lh={22} c={C.ink2}>
          {p.failed
            ? "The download did not finish. Check the network and try again, or download it in the browser."
            : busy
              ? "Downloading " + u.version + "… Keep the app open. Android will ask you to install it."
              : "Version " + u.version + " is out. Your saved work stays on the phone."}
        </Txt>
        {busy && (
          <View style={{ height: 10, borderRadius: 5, backgroundColor: C.line2, overflow: "hidden" }}>
            <View style={{ height: 10, width: `${Math.round((p.progress ?? 0) * 100)}%`, backgroundColor: C.violet, borderRadius: 5 }} />
          </View>
        )}
        {!busy && <Button h={56} icon="sync" label={p.failed ? "Try again" : "Update now"} onPress={() => void updateNow()} />}
        {!busy && p.failed && <Button kind="s" h={52} label="Download in the browser" onPress={() => void openInBrowser(u.url).then((ok) => (ok ? set({ updPop: null }) : showToast("Could not open the browser", "warn")))} />}
        {!busy && <Button kind="plain" h={52} label="Update later" onPress={updateLater} />}
      </View>
    </FadeIn>
  );
}

const st = StyleSheet.create({
  bar: { flexShrink: 0, paddingTop: 8, paddingBottom: 10, paddingHorizontal: 16, backgroundColor: C.white, borderBottomWidth: 1, borderBottomColor: C.line2 },
  refresh: { width: 36, height: 36, borderRadius: 18, backgroundColor: C.violetTint },
  net: { height: 36, paddingHorizontal: 12, borderRadius: 18, gap: 6, flexShrink: 0 },
  dot: { width: 8, height: 8, borderRadius: 4 },
  nav: { flexShrink: 0, height: 78, backgroundColor: C.white, borderTopWidth: 1, borderTopColor: C.line2, flexDirection: "row", alignItems: "center", justifyContent: "space-around", paddingHorizontal: 6, paddingBottom: 8 },
  tab: { flex: 1, height: 70, alignItems: "center", justifyContent: "center", gap: 4 },
  /* Always a colour, the bar's own when not lit: Android drops the round corners of a background added later. */
  tabIcon: { width: 48, height: 30, borderRadius: 15, backgroundColor: C.white },
  scan: { width: 58, height: 58, marginTop: -22, borderRadius: 29, backgroundColor: C.violet, ...shadow("rgba(104,53,251,0.35)", 6, 16) },
  badge: { position: "absolute", top: -4, right: -8, minWidth: 18, height: 18, paddingHorizontal: 5, borderRadius: 9 },
  toast: { position: "absolute", left: 16, right: 16, zIndex: 60, borderRadius: 14, paddingVertical: 14, paddingHorizontal: 16, ...shadow("rgba(26,30,40,0.25)", 8, 24) },
  updateBack: { position: "absolute", top: 0, left: 0, right: 0, bottom: 0, zIndex: 80, backgroundColor: "rgba(14,16,22,0.55)", alignItems: "center", justifyContent: "center", padding: 24 },
  update: { width: "100%", maxWidth: 420, backgroundColor: C.white, borderRadius: 22, paddingTop: 22, paddingHorizontal: 20, paddingBottom: 18, gap: 12 },
});
