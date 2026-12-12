/* ---------------------------------------------------------------------------
 * THE FACTORY APP — its screens, and how they stand on each other.
 *
 * THE STATE DECIDES WHAT IS OPEN, AND THE PHONE'S OWN STACK SHOWS IT. A job, a
 * scan or a result is open because the store says so (`flow`, `scan`,
 * `result`), and the list of open screens below is read off it on every
 * change. The stack is Android's and iOS's own (react-native-screens), so a
 * screen slides the way every other app on the phone does, and the screen
 * under it stays where it was left, scrolled where it was scrolled. There is
 * no second list of open screens to fall out of step with the first: closing
 * one is writing the state, and the phone's back button is `logic/back.ts`.
 * ------------------------------------------------------------------------- */
import { useEffect, type ReactNode } from "react";
import { KeyboardAvoidingView, StyleSheet, View } from "react-native";
import { StatusBar } from "expo-status-bar";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { ScreenStack, ScreenStackItem, type StackAnimationTypes } from "react-native-screens";
import { onBack } from "./logic/back";
import { start } from "./logic/lifecycle";
import { reqFullScreen } from "./logic/requirement";
import { DrumScreen } from "./screens/drum";
import { MachinesScreen, ReviewScreen, TeamsScreen, TodayScreen } from "./screens/head";
import { HistoryScreen } from "./screens/history";
import { HomeScreen } from "./screens/home";
import { JobScreen } from "./screens/job";
import { LotTestingScreen } from "./screens/lot-testing";
import { LrScreen } from "./screens/lr";
import { HelpScreen, MoreScreen, SettingsScreen } from "./screens/more";
import { QcScreen } from "./screens/qc";
import { ReachScreen } from "./screens/reach";
import { RequirementScreen } from "./screens/requirement";
import { ResultScreen } from "./screens/result";
import { ScanScreen } from "./screens/scan";
import { Sheets } from "./screens/sheets";
import { BottomBar, Toast, TopBar, UpdatePopup } from "./screens/shell";
import { SignInScreen } from "./screens/sign-in";
import { StockScreen } from "./screens/stock";
import { SyncScreen } from "./screens/sync";
import { useApp } from "./state/store";
import { C } from "./ui";
import { lessMotion } from "./ui/motion";

/** The bar's own pages: changing between them is a change of tab, not a screen on top. */
const TABS: Record<string, () => ReactNode> = { home: HomeScreen, today: TodayScreen, review: ReviewScreen, teams: TeamsScreen, more: MoreScreen, sync: SyncScreen, settings: SettingsScreen };
/** Pages opened from More or Settings: they slide in over it, under the same bars. */
const PAGES: Record<string, { Page: () => ReactNode; from: string }> = {
  help: { Page: HelpScreen, from: "settings" },
  history: { Page: HistoryScreen, from: "more" },
  stock: { Page: StockScreen, from: "more" },
  qc: { Page: QcScreen, from: "more" },
  rt: { Page: ReachScreen, from: "more" },
  lot: { Page: LotTestingScreen, from: "more" },
  req: { Page: RequirementScreen, from: "more" },
  drum: { Page: DrumScreen, from: "more" },
  lr: { Page: LrScreen, from: "more" },
  machines: { Page: MachinesScreen, from: "more" },
};
const HEAD_ONLY = new Set(["today", "review", "teams", "machines"]);

type Open = { id: string; Page: () => ReactNode; bg: string; how: StackAnimationTypes };

function Stack({ open, pad }: { open: Open[]; pad?: { paddingTop: number; paddingBottom: number } }) {
  return (
    <ScreenStack style={st.fill}>
      {open.map(({ id, Page, bg, how }, i) => (
        <ScreenStackItem key={id} screenId={id} activityState={2} headerConfig={{ hidden: true }} stackAnimation={lessMotion() ? "none" : how} transitionDuration={260} gestureEnabled={i > 0} style={StyleSheet.absoluteFill} contentStyle={{ backgroundColor: bg }} onDismissed={() => void onBack()}>
          <View style={[st.fill, { backgroundColor: bg }, pad]}>
            <Page />
          </View>
        </ScreenStackItem>
      ))}
    </ScreenStack>
  );
}

/** The pages between the two bars. */
function Shell() {
  const { route, head, full } = useApp((s) => ({ route: s.route, head: !!s.me?.head, req: s.req, full: s.route === "req" && reqFullScreen() }));
  const page = PAGES[route];
  let tab = page ? page.from : route;
  if (!TABS[tab] || (HEAD_ONLY.has(tab) && !head)) tab = head ? "today" : "home";
  const open: Open[] = [{ id: "tab:" + tab, Page: TABS[tab], bg: C.bg, how: "fade" }];
  if (page && !(HEAD_ONLY.has(route) && !head)) open.push({ id: "page:" + route, Page: page.Page, bg: C.bg, how: "slide_from_right" });
  return (
    <View style={st.fill}>
      {!full && <TopBar />}
      <View style={st.fill}><Stack open={open} /></View>
      {!full && <BottomBar />}
    </View>
  );
}

export function FactoryApp() {
  useEffect(start, []);
  const ins = useSafeAreaInsets();
  const { signing, scan, result, flow, sheet } = useApp((s) => ({ signing: !s.me || s.signStep === "newpin", scan: !!s.scan, result: !!s.result, flow: s.flow?.task.id ?? null, sheet: !!s.sheet && !!s.me }));
  const open: Open[] = [signing ? { id: "signin", Page: SignInScreen, bg: C.white, how: "fade" } : { id: "shell", Page: Shell, bg: C.bg, how: "fade" }];
  if (!signing && flow) open.push({ id: "job", Page: JobScreen, bg: C.bg, how: "slide_from_right" });
  if (!signing && result) open.push({ id: "result", Page: ResultScreen, bg: C.white, how: "fade_from_bottom" });
  if (scan) open.push({ id: "scan", Page: ScanScreen, bg: C.night, how: "fade" });
  return (
    <View style={[st.fill, { backgroundColor: scan ? C.night : C.white }]}>
      <StatusBar style={scan ? "light" : "dark"} />
      {/* Drawn edge to edge, the window no longer shrinks for the keyboard by itself, and a sheet's own OK button sat behind it. It measures the overlap, so a phone that does shrink is not padded twice. */}
      <KeyboardAvoidingView behavior="padding" style={st.fill}>
        {/* A box of its own: what is laid over the screens ignores the padding round it, and would stay behind the keyboard. */}
        <View style={st.fill}>
          <Stack open={open} pad={{ paddingTop: ins.top, paddingBottom: ins.bottom }} />
          {/* Over every screen, edge to edge. */}
          <View pointerEvents="box-none" style={StyleSheet.absoluteFill}>
            {sheet && <Sheets />}
            <UpdatePopup />
            <Toast />
          </View>
        </View>
      </KeyboardAvoidingView>
    </View>
  );
}

const st = StyleSheet.create({ fill: { flex: 1, minHeight: 0 } });
