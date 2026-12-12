import { Old } from "./legacy";
import { OFFLINE_HOURS } from "@/lib/factory/types";
import type { ReactNode } from "react";
import { clock12 } from "@/lib/factory/time";
import { taskName } from "@/lib/factory/rules";
import { Btn, Div, Span } from "../web";
import { Pill, artWell, btn, card } from "../kit";
import { floor, showToast, words } from "../logic/floor";
import { flushQueue } from "../logic/job";
import { get, set } from "../state/store";
import { ic } from "../art";
import { taskArt } from "./shared";

/* ---------------------------------------------------------------- sync + help */
export function renderSync(): ReactNode {
  const st = get(), T = words(), db = floor();
  const q = st.queue;
  const pend = q.filter((x) => x.status === "pending");
  const n = st.net;
  const c: [string, string, string, string, string] = pend.length
    ? n === "offline" ? ["#FDF6E7", "#8A5C05", "wifioff", pend.length + " " + T.waitingSend, "No network. They will send by themselves when the network comes back."] : ["#F1ECFF", "#3D14A8", "sync", "Sending now", "The network is back."]
    : n === "offline" ? ["#F7F8FA", "#3D4453", "wifioff", T.offline, "You can keep working. New jobs will wait here until the network comes back."] : ["#E9F5EE", "#1D7A45", "check", T.allSaved, n === "weak" ? "The network is weak. Sending may take longer." : "Connected."];
  return (
    <Div style={{ flex: 1, minHeight: 0, overflowY: "auto", padding: "16px", display: "flex", flexDirection: "column", gap: "12px" }}>
      <Div style={{ display: "flex", gap: "14px", alignItems: "center", padding: "16px", borderRadius: "18px", background: c[0], color: c[1] }}>
        <Span style={{ width: "56px", height: "56px", borderRadius: "50%", background: "rgba(255,255,255,0.7)", display: "flex", alignItems: "center", justifyContent: "center", flex: "none" }}>{ic(c[2], 30, c[1])}</Span>
        <Span style={{ flex: 1 }}>
          <Span style={{ display: "block", fontSize: "20px", fontWeight: 700 }}>{c[3]}</Span>
          <Span style={{ display: "block", fontSize: "15px", lineHeight: "21px", marginTop: "2px" }}>{c[4]}</Span>
        </Span>
      </Div>
      {!q.length && <Div style={{ fontSize: "15px", lineHeight: "21px", color: "#6B7385", textAlign: "center", padding: "6px 0" }}>Nothing is waiting to send.</Div>}
      {q.slice().reverse().map((x) => {
        const t = x.flow.task;
        const badge = x.status === "done" ? ["#E9F5EE", "#1D7A45", T.completed] : x.status === "held" ? ["#FDF6E7", "#8A5C05", "With supervisor"] : x.status === "failed" ? ["#FDF6E7", "#8A5C05", "Check it"] : ["#FDF6E7", "#8A5C05", T.pending];
        /* How long it has waited, said plainly: past two days it goes to the supervisor rather than straight in. */
        const ageH = x.savedIso ? (Date.now() - Date.parse(x.savedIso)) / 3_600_000 : 0;
        const ageL = x.status === "pending" && ageH >= 1 ? " · waiting " + (ageH >= 24 ? Math.floor(ageH / 24) + " d " + Math.floor(ageH % 24) + " h" : Math.floor(ageH) + " h") + (ageH > OFFLINE_HOURS ? " — your supervisor will check it" : "") : "";
        return (
          <Btn key={x.key} onClick={() => x.status === "failed" && x.result && set({ flow: x.flow, result: x.result, queue: st.queue.filter((z) => z.key !== x.key) })} style={{ ...card, padding: "14px", display: "flex", gap: "12px", alignItems: "center", width: "100%", textAlign: "left", cursor: x.status === "failed" ? "pointer" : "default" }}>
            <Span style={artWell(56, 14)}>{taskArt(t, 48)}</Span>
            <Span style={{ flex: 1, minWidth: 0 }}>
              <Span style={{ display: "block", fontSize: "16px", fontWeight: 700 }}>{taskName(db, t)}</Span>
              <Span style={{ display: "block", fontSize: "13px", color: "#6B7385" }}>{t.id + " · saved on phone " + clock12(x.at) + ageL + (x.doneAt ? " · sent " + clock12(x.doneAt) : "") + " · " + x.key}</Span>
            </Span>
            <Pill l={badge[2]} bg={badge[0]} fg={badge[1]} />
          </Btn>
        );
      })}
      {pend.length > 0 && <Btn onClick={() => (st.net === "offline" ? showToast("Still no network. They will send by themselves.") : void flushQueue())} style={btn("p", 56)}>{ic("sync", 22, "#FFFFFF")}{T.retry}</Btn>}
      <Div style={{ fontSize: "14px", lineHeight: "20px", color: "#6B7385", padding: "0 4px" }}>Work waiting here is not saved yet. It will send by itself. It is sent only once, even if you tap many times.</Div>
    </Div>
  );
}

export const SyncScreen = () => <Old draw={renderSync} />;
