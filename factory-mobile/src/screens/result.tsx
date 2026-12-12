import { Old } from "./legacy";
import type { CSSProperties, ReactNode } from "react";
import { fillFromLot, packFromLot, stepsOf } from "@/lib/factory/rules";
import { Btn, Div, Span } from "../web";
import { btn, mono } from "../kit";
import { floor, speak, words } from "../logic/floor";
import { get, set } from "../state/store";
import { ic, qr } from "../art";
import { openFill, openPack, submit } from "../logic/job";

/* ---------------------------------------------------------------- result */
export function renderResult(): ReactNode {
  const st = get(), T = words(), r = st.result!;
  /* "failed" is amber, not red: it is never an error the worker is stuck
     with — it is one thing to check, with a way to finish either way. */
  const C2: Record<string, [string, string, string, string]> = { done: ["#E9F5EE", "#1D7A45", "check", T.completed], pending: ["#FDF6E7", "#8A5C05", "clock", T.pending], retry: ["#FDF6E7", "#8A5C05", "clock", T.pending], held: ["#FDF6E7", "#8A5C05", "people", "Sent to your supervisor"], failed: ["#FDF6E7", "#8A5C05", "alert", T.failed], sending: ["#F1ECFF", "#5223E0", "sync", T.sending] };
  const c = C2[r.kind];
  const next = () => set({ result: null, flow: null });
  const home = { l: T.nextTask, run: next, style: btn("p", 60), icon: null as ReactNode };
  let text = "", title = c[3], rows: { l: string; v: string }[] = [], label: { code: string; name: string; meta: string } | null = null;
  type Act = { l: string; run: () => void; style: CSSProperties; icon: ReactNode };
  let acts: Act[] = [];
  if (r.kind === "sending") text = "Please wait. Do not close the app.";
  if (r.kind === "done") {
    text = r.msg + (r.replay ? " (It was already saved — nothing was sent twice.)" : "");
    rows = r.rows.map((q) => ({ l: q[0], v: q[1] }));
    label = r.label;
    const fl = st.flow;
    const again = fl && fl.task.proc === "filling" && fl.d.fromLot ? fl.d.fromLot : null;
    const again2 = fl && fl.task.proc === "packing" && fl.d.fromLot ? fl.d.fromLot : null;
    const more: Act[] = again && fillFromLot(st.me!, floor(), again)?.ok
      ? [{ l: "Fill more from " + again, run: () => set({ result: null, flow: null }, () => openFill(again)), style: btn("s", 56), icon: null }]
      : again2 && packFromLot(st.me!, floor(), again2)?.ok
        ? [{ l: "Pack more from " + again2, run: () => set({ result: null, flow: null }, () => openPack(again2)), style: btn("s", 56), icon: null }]
        : [];
    acts = ([] as Act[]).concat([home], more, [{ l: T.listen, run: () => speak(T.completed + ". " + r.msg), style: { ...btn("s", 48), border: "none", color: "#5223E0" }, icon: ic("speaker", 20) }]);
  }
  if (r.kind === "held") {
    text = r.text;
    title = r.title;
    rows = [{ l: "Job", v: r.task }, { l: "ID", v: r.key }];
    acts = [home, { l: T.listen, run: () => speak(r.title + ". " + r.text), style: { ...btn("s", 48), border: "none", color: "#5223E0" }, icon: ic("speaker", 20) }];
  }
  if (r.kind === "pending" || r.kind === "retry") {
    text = "Saved on this phone only. It will send by itself when the network comes back.";
    rows = [{ l: "Job", v: r.kind === "pending" ? r.task : st.flow?.task.id ?? "—" }, { l: "ID", v: r.key }];
    acts = [{ l: "See waiting jobs", run: () => set({ result: null, route: "sync" }), style: btn("s", 56), icon: ic("sync", 22) }, home];
  }
  if (r.kind === "failed") {
    text = r.text;
    title = r.title;
    text = r.text.replace("Nothing was saved.", "Nothing is lost.") + " Fix it now, or send it to your supervisor.";
    rows = [{ l: "What to do", v: r.fix }];
    const f = st.flow;
    acts = [
      r.step && f
        ? { l: T.fixIt, run: () => set({ result: null, flow: { ...f, step: Math.max(0, stepsOf(f.task).indexOf(r.step!)) } }), style: btn("p", 60), icon: null }
        : f
          ? { l: T.retry, run: () => void submit(), style: btn("p", 60), icon: ic("sync", 22, "#FFFFFF") }
          : home,
      /* The way to finish without fixing anything: the work is received,
         kept as it is, and the Production Head decides. */
      ...(f ? [{ l: "Send to supervisor", run: () => void submit(true), style: btn("s", 56), icon: ic("people", 22) } as Act] : []),
      { l: T.listen, run: () => speak(r.title + ". " + r.fix), style: { ...btn("s", 48), border: "none", color: "#5223E0" }, icon: ic("speaker", 20) },
    ];
  }
  return (
    <Div style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column", background: "#FFFFFF" }}>
      <Div style={{ flex: 1, minHeight: 0, overflowY: "auto", padding: "28px 20px 12px 20px", display: "flex", flexDirection: "column", alignItems: "center", textAlign: "center", gap: "10px" }}>
        <Span style={{ width: "112px", height: "112px", borderRadius: "50%", background: c[0], display: "flex", alignItems: "center", justifyContent: "center", flex: "none", animation: r.kind === "sending" ? "fx-spin 1.2s linear infinite" : "none" }}>{ic(c[2], 56, c[1])}</Span>
        <Div style={{ fontSize: "28px", lineHeight: "34px", fontWeight: 700, color: c[1] }}>{title}</Div>
        <Div style={{ fontSize: "17px", lineHeight: "25px", color: "#3D4453", maxWidth: "320px" }}>{text}</Div>
        {rows.length > 0 && (
          <Div style={{ width: "100%", background: "#F7F8FA", borderRadius: "18px", padding: "2px 16px", marginTop: "6px", textAlign: "left" }}>
            {rows.map((q) => (
              <Div key={q.l} style={{ display: "flex", alignItems: "baseline", gap: "10px", padding: "11px 0", borderTop: "1px solid #EDEFF3" }}>
                <Span style={{ flex: 1, fontSize: "15px", color: "#3D4453" }}>{q.l}</Span>
                <Span style={{ fontSize: "17px", fontWeight: 700, textAlign: "right" }}>{q.v}</Span>
              </Div>
            ))}
          </Div>
        )}
        {label && (
          <Div style={{ width: "100%", border: "2px dashed #C2C8D2", borderRadius: "18px", padding: "14px", display: "flex", gap: "14px", alignItems: "center", textAlign: "left", marginTop: "4px" }}>
            <Span style={{ padding: "6px", background: "#FFFFFF", border: "1px solid #DDE1E8", borderRadius: "8px", flex: "none" }}>{qr(label.code, 88)}</Span>
            <Span style={{ flex: 1, minWidth: 0 }}>
              <Span style={{ display: "block", fontSize: "11px", fontWeight: 700, letterSpacing: "0.06em", color: "#6B7385" }}>MAHEK ONE · LOT LABEL</Span>
              <Span style={{ display: "block", ...mono, fontSize: "15px", fontWeight: 600, marginTop: "4px" }}>{label.code}</Span>
              <Span style={{ display: "block", fontSize: "14px", marginTop: "2px" }}>{label.name}</Span>
              <Span style={{ display: "block", fontSize: "13px", color: "#6B7385", marginTop: "2px" }}>{label.meta}</Span>
            </Span>
          </Div>
        )}
      </Div>
      <Div style={{ flex: "none", padding: "12px 20px 18px 20px", display: "flex", flexDirection: "column", gap: "10px" }}>
        {acts.map((a) => <Btn key={a.l} onClick={a.run} style={a.style}>{a.icon}{a.l}</Btn>)}
      </Div>
    </Div>
  );
}

export const ResultScreen = () => <Old draw={renderResult} />;
