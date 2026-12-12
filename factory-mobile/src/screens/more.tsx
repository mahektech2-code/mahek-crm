import type { Lang } from "@/lib/factory/i18n";
import type { ReactNode } from "react";
import { APP_BUILD } from "../api";
import { Btn, Div, Span } from "../web";
import { DEV, HELP, REQ_WORD } from "../logic/constants";
import { askSignOut, pickLanguage, setNet } from "../logic/session";
import { btn, card } from "../kit";
import { floor, showToast, speak, words } from "../logic/floor";
import { get, set } from "../state/store";
import { ic } from "../art";
import { Old, menuRow, pageHead, personAvatar, sectionLabel } from "./legacy";
import { openDrum } from "../logic/drum";
import { openHistory } from "../logic/history";
import { openLot } from "../logic/lot-testing";
import { openLr } from "../logic/lr";
import { openQc } from "../logic/qc";
import { openReq } from "../logic/requirement";
import { openRt } from "../logic/reach";
import { openStock } from "../logic/stock";

export function renderMore(): ReactNode {
  const st = get(), T = words(), me = st.me!;
  const pendN = st.queue.filter((q) => q.status === "pending").length;
  const tools: ReactNode[] = [];
  if (me.counts) tools.push(menuRow("Stock check", "Count any stock and check it against the book", "chart", () => openStock()));
  if (me.qc) tools.push(menuRow("Quality check", "Test base liquid lots and approve or reject them", "flask", () => openQc()));
  if (me.lots) tools.push(menuRow("Lot testing", "Test chemical lots that came in, and verify them", "flask", () => openLot()));
  const buy = me.reqs?.length ? menuRow("Purchase requirement", "Ask the office to buy what " + (me.reqs.length > 1 ? "your departments need" : REQ_WORD[me.reqs[0]] + " needs") + ", and track it", "cart", () => openReq()) : null;
  if (me.reach) tools.push(menuRow("Reached transporter", "At the transporter's godown: mark the bills you handed over", "truck", () => openRt()));
  if (me.drums) tools.push(menuRow("Empty drum entry", "Scan and weigh a drum once it is empty", "box", () => openDrum()));
  if (me.dispatch) tools.push(menuRow("Upload LR or signed copy", "Photos only — the office checks them", "truck", () => void openLr()));
  return (
    <Div style={{ flex: 1, minHeight: 0, overflowY: "auto", padding: "16px 16px 24px 16px", display: "flex", flexDirection: "column", gap: "10px" }}>
      {pageHead(T.more, "Work besides your tasks")}
      {buy && sectionLabel("Purchase")}
      {buy}
      {sectionLabel("Work")}
      {tools.length ? tools : <Div style={{ ...card, padding: "20px", fontSize: "15px", lineHeight: "21px", color: "#6B7385", textAlign: "center" }}>Nothing else to do here. Your tasks are on Home.</Div>}
      {me.head && menuRow(T.machines, "Machines and stoppages on the floor", "wrench", () => set({ route: "machines" }))}
      {me.head && menuRow(T.sync, pendN ? pendN + " waiting to send" : "Everything is sent", "sync", () => set({ route: "sync" }), undefined, pendN)}
      {sectionLabel("Me")}
      {menuRow("My history", "What you did today, and on earlier days", "clock", () => openHistory())}
      {me.head && sectionLabel(T.settings)}
      {me.head && menuRow(T.settings, "Language, PIN, help and sign out", "badge", () => set({ route: "settings" }))}
    </Div>
  );
}

export function renderSettings(): ReactNode {
  const st = get(), T = words(), me = st.me!, db = floor();
  const emp = db.emp[me.key];
  const LN: Record<Lang, string> = { en: "English", hi: "हिन्दी", mr: "मराठी" };
  /* Role and badge, each once: "Production Head · production head · —" was three ways of saying one thing. */
  const role = [emp?.role, emp?.id].filter((x): x is string => !!x && x !== "—" && x !== "-").filter((x, i, a) => a.findIndex((y) => y.toLowerCase() === x.toLowerCase()) === i).join(" · ");
  return (
    <Div style={{ flex: 1, minHeight: 0, overflowY: "auto", padding: "16px 16px 24px 16px", display: "flex", flexDirection: "column", gap: "10px" }}>
      {pageHead(T.settings)}
      <Div style={{ ...card, padding: "16px", display: "flex", alignItems: "center", gap: "14px" }}>
        <Span style={personAvatar(me.key, 56)}>{me.ini}</Span>
        <Span style={{ flex: 1, minWidth: 0 }}>
          <Span style={{ display: "block", fontSize: "19px", lineHeight: "24px", fontWeight: 700 }}>{me.n}</Span>
          {!!role && <Span style={{ display: "block", fontSize: "14px", lineHeight: "19px", color: "#6B7385", marginTop: "2px" }}>{role}</Span>}
          <Span style={{ display: "block", fontSize: "14px", lineHeight: "19px", color: "#6B7385", marginTop: "2px" }}>{db.loc + " · " + db.shift.split(" · ")[0]}</Span>
        </Span>
      </Div>
      {sectionLabel("App")}
      {menuRow(T.language, LN[st.lang], "globe", () => pickLanguage())}
      {menuRow("Change my PIN", "4 numbers you sign in with", "badge", () => set({ signStep: "newpin", newPin: "", newPin1: "", pinErr: "" }))}
      {DEV && menuRow("Network (preview only)", (T as Record<string, string>)[st.net] + " — tap to change", st.net === "offline" ? "wifioff" : "wifi", () => { const nx = ({ online: "weak", weak: "offline", offline: "online" } as const)[st.net]; setNet(nx); showToast((T as Record<string, string>)[nx]); })}
      {menuRow(T.help, "Short videos and audio", "help", () => set({ route: "help" }))}
      {sectionLabel("Account")}
      {menuRow(T.signOut, "Unsent work stays on this phone", "out", () => askSignOut(), "danger")}
      <Div style={{ fontSize: "12px", lineHeight: "16px", color: "#9BA3B2", textAlign: "center", marginTop: "8px" }}>{"Mahek One Factory · " + APP_BUILD}</Div>
    </Div>
  );
}

export function renderHelp(): ReactNode {
  const st = get(), T = words(), area = st.me!.area;
  const list = HELP.filter((h) => ["scan", "sync"].indexOf(h[0]) > -1 || area === "head" || h[0] === area).concat(HELP.filter((h) => ["scan", "sync"].indexOf(h[0]) < 0 && h[0] !== area && area !== "head"));
  const p = st.play;
  return (
    <Div style={{ flex: 1, minHeight: 0, overflowY: "auto", padding: "16px", display: "flex", flexDirection: "column", gap: "12px" }}>
      {pageHead(T.help, "Short videos and audio", () => set({ route: "settings" }))}
      {list.map((h) => {
        const on = !!p && p.id === h[0];
        const i = on ? Math.min(h[4].length - 1, Math.floor((p!.t / Math.max(1, p!.dur)) * h[4].length)) : 0;
        const playL = on && p!.on ? "Pause" : on && p!.t >= p!.dur ? "Play again" : "Play video";
        return (
          <Div key={h[0]} style={{ ...card, padding: "14px" }}>
            <Div style={{ display: "flex", gap: "12px", alignItems: "center" }}>
              <Span style={{ width: "64px", height: "64px", borderRadius: "16px", background: "#F1ECFF", display: "flex", alignItems: "center", justifyContent: "center", flex: "none" }}>{ic(h[3], 28, "#5223E0")}</Span>
              <Span style={{ flex: 1, minWidth: 0 }}>
                <Span style={{ display: "block", fontSize: "17px", lineHeight: "22px", fontWeight: 700 }}>{h[1]}</Span>
                <Span style={{ display: "block", fontSize: "13px", color: "#6B7385", marginTop: "2px" }}>{"Video · " + h[2] + (h[0] === area ? " · for your work" : "")}</Span>
              </Span>
            </Div>
            {on && (
              <Div style={{ marginTop: "12px" }}>
                <Div style={{ height: "8px", borderRadius: "4px", background: "#EDEFF3", overflow: "hidden" }}><Div style={{ height: "8px", width: Math.round((p!.t / p!.dur) * 100) + "%", background: "#6835FB" }} /></Div>
                <Div style={{ fontSize: "16px", lineHeight: "23px", fontWeight: 600, marginTop: "10px", padding: "12px", borderRadius: "12px", background: "#F7F4FF", color: "#3D14A8" }}>{h[4][i]}</Div>
              </Div>
            )}
            <Div style={{ display: "flex", gap: "8px", marginTop: "12px" }}>
              <Btn onClick={() => { set({ play: on && p!.on ? { ...p!, on: false } : { id: h[0], t: on && p!.t < p!.dur ? p!.t : 0, dur: 9, on: true } }); if (!(on && p!.on)) speak(h[4][i]); }} style={{ ...btn("p", 50), flex: 1, fontSize: "16px" }}>{ic(on && p!.on ? "pause" : "play", 20, "#FFFFFF")}{playL}</Btn>
              <Btn onClick={() => speak(h[1] + ". " + h[4].join(" "))} style={{ ...btn("s", 50), flex: 1, fontSize: "16px" }}>{ic("speaker", 20)}{T.listen}</Btn>
            </Div>
          </Div>
        );
      })}
    </Div>
  );
}

export const MoreScreen = () => <Old draw={renderMore} />;
export const SettingsScreen = () => <Old draw={renderSettings} />;
export const HelpScreen = () => <Old draw={renderHelp} />;
