import { Old } from "./legacy";
import type { CSSProperties, ReactNode } from "react";
import type { QcLot } from "@/lib/factory/types";
import { nf } from "@/lib/factory/rules";
import { Btn, Div, Input, Span } from "../web";
import { Pill, btn, card, mono } from "../kit";
import { get } from "../state/store";
import { ic } from "../art";
import { loadQc, pickQc, qcBack, saveQc, setQc } from "../logic/qc";
import { words } from "../logic/floor";

export function renderQc(): ReactNode {
  const st = get(), T = words(), s = st.qc;
  const fact = (l: string, v: string, tone?: string) => (
    <Div key={l} style={{ display: "flex", justifyContent: "space-between", gap: "12px", padding: "10px 0", borderBottom: "1px solid #EDEFF3" }}>
      <Span style={{ fontSize: "15px", color: "#6B7385" }}>{l}</Span>
      <Span style={{ fontSize: "15px", fontWeight: 700, color: tone ?? "#1A1E28", textAlign: "right", flex: 1 }}>{v}</Span>
    </Div>
  );
  const errBox = (e: { title: string; text: string; fix: string }) => (
    <Div style={{ padding: "14px", borderRadius: "14px", background: "#FCECEC" }}>
      <Div style={{ fontSize: "17px", fontWeight: 700, color: "#B3261E" }}>{e.title}</Div>
      <Div style={{ fontSize: "15px", lineHeight: "22px", color: "#1A1E28", marginTop: "6px" }}>{e.text}</Div>
      <Div style={{ fontSize: "15px", lineHeight: "22px", color: "#1A1E28", marginTop: "6px" }}><Span style={{ fontWeight: 700 }}>What to do: </Span>{e.fix}</Div>
    </Div>
  );
  const round = { width: "44px", height: "44px", borderRadius: "50%", border: "none", background: "#F1ECFF", display: "flex", alignItems: "center", justifyContent: "center", cursor: "pointer" } as CSSProperties;
  const head = (
    <Div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
      <Btn onClick={() => qcBack()} aria-label={T.back} style={round}>{ic("back", 22, "#5223E0")}</Btn>
      <Span style={{ flex: 1 }}>
        <Span style={{ display: "block", fontSize: "20px", fontWeight: 700 }}>Quality check</Span>
        <Span style={{ display: "block", fontSize: "13px", color: "#6B7385" }}>Base liquid lots, tested before filling</Span>
      </Span>
      {!s?.pick && <Btn onClick={() => void loadQc()} aria-label="Refresh" style={round}>{ic("sync", 22, "#5223E0")}</Btn>}
    </Div>
  );
  const wrap = (kids: ReactNode) => <Div style={{ flex: 1, minHeight: 0, overflowY: "auto", padding: "16px", display: "flex", flexDirection: "column", gap: "14px" }}>{head}{kids}</Div>;
  if (!s) return wrap(null);
  const tone = (v: QcLot["status"]) => (v === "Approved" ? { bg: "#E9F5EE", fg: "#1D7A45" } : v === "Rejected" ? { bg: "#FCECEC", fg: "#B3261E" } : { bg: "#FDF6E7", fg: "#8A5C05" });
  const word = (v: QcLot["status"]) => (v === "Pending" ? "Waiting for QC" : v);
  const p = s.pick;

  /* ---- the answer */
  if (p && s.saved) {
    const sv = s.saved.lot, ok = sv.status === "Approved";
    return wrap(
      <>
        <Div style={{ ...card, padding: "16px", border: "2px solid " + (ok ? "#BFE3CC" : "#F6CFCF") }}>
          <Div style={{ display: "flex", alignItems: "center", gap: "12px" }}>
            <Span style={{ width: "52px", height: "52px", flex: "none", borderRadius: "50%", background: ok ? "#E9F5EE" : "#FCECEC", display: "flex", alignItems: "center", justifyContent: "center" }}>{ic(ok ? "check" : "alert", 28, ok ? "#1D7A45" : "#B3261E")}</Span>
            <Span style={{ flex: 1 }}>
              <Span style={{ display: "block", fontSize: "22px", fontWeight: 700, color: ok ? "#1D7A45" : "#B3261E" }}>{ok ? "Approved" : "Rejected"}</Span>
              <Span style={{ display: "block", fontSize: "15px", color: "#6B7385" }}>{sv.lot + " · " + sv.product}</Span>
            </Span>
          </Div>
          {Object.entries(sv.tests).map(([t, r]) => fact(t, r, r === "Pass" ? "#1D7A45" : "#B3261E"))}
          {!!sv.note && fact("Note", sv.note)}
          <Div style={{ marginTop: "10px", fontSize: "14px", lineHeight: "20px", color: "#3D4453" }}>{ok ? "The filling team can use it now." : "It cannot be filled. The mixing team will see why."}</Div>
        </Div>
        <Btn onClick={() => qcBack()} style={btn("p", 58)}>Check the next lot</Btn>
      </>,
    );
  }

  /* ---- deciding one lot */
  if (p) {
    const tt = tone(p.status);
    const answered = s.tests.filter((t) => s.results[t]).length;
    const allPass = s.tests.every((t) => s.results[t] === "Pass");
    const anyFail = s.tests.some((t) => s.results[t] === "Fail");
    const canApprove = allPass && !s.saving && p.status !== "Approved";
    const canReject = !!s.note.trim() && !s.saving && p.status !== "Rejected";
    const inputStyle: CSSProperties = { width: "100%", height: "48px", minHeight: "48px", boxSizing: "border-box", border: "1.5px solid #DDE1E8", borderRadius: "12px", padding: "0 12px", fontSize: "17px", color: "#1A1E28", background: "#FFFFFF" };
    const choice = (t: string, r: "Pass" | "Fail") => {
      const on = s.results[t] === r, good = r === "Pass";
      return (
        <Btn key={r} onClick={() => setQc({ results: { ...s.results, [t]: r }, err: null })} aria-label={t + " " + r} style={{ flex: 1, height: "48px", borderRadius: "12px", border: "2px solid " + (on ? (good ? "#1D7A45" : "#B3261E") : "#DDE1E8"), background: on ? (good ? "#E9F5EE" : "#FCECEC") : "#FFFFFF", color: on ? (good ? "#1D7A45" : "#B3261E") : "#3D4453", fontSize: "16px", fontWeight: 700, cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center" }}>{r}</Btn>
      );
    };
    return wrap(
      <>
        <Div style={{ ...card, padding: "16px" }}>
          <Span style={{ display: "block", fontSize: "21px", lineHeight: "26px", fontWeight: 700 }}>{p.product}</Span>
          <Span style={{ display: "block", ...mono, fontSize: "14px", fontWeight: 600, color: "#3D4453", marginTop: "2px" }}>{p.lot}</Span>
          {fact("Made", p.made)}
          {fact("In stock", nf(p.litres) + " L · " + p.godown)}
          {fact("Now", word(p.status), tt.fg)}
          {p.status !== "Pending" && !!p.by && fact("Decided by", p.by)}
        </Div>
        <Div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between" }}>
          <Span style={{ fontSize: "18px", fontWeight: 700 }}>Tests</Span>
          <Span style={{ fontSize: "14px", color: "#6B7385" }}>{answered + " of " + s.tests.length + " answered"}</Span>
        </Div>
        {s.tests.length ? s.tests.map((t) => (
          <Div key={t} style={{ ...card, padding: "12px 14px", display: "flex", flexDirection: "column", gap: "8px" }}>
            <Span style={{ fontSize: "16px", fontWeight: 700 }}>{t}</Span>
            <Div style={{ display: "flex", gap: "8px" }}>{choice(t, "Pass")}{choice(t, "Fail")}</Div>
          </Div>
        )) : <Div style={{ ...card, padding: "16px", fontSize: "15px", lineHeight: "21px", color: "#6B7385" }}>No tests are on the Testing list. The office sets them in ERP → Settings → Reference lists.</Div>}
        <Div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
          <Span style={{ fontSize: "15px", color: "#6B7385" }}>{anyFail ? "Why it failed (needed to reject)" : "Note (optional — needed to reject)"}</Span>
          <Input value={s.note} onChange={(e) => setQc({ note: String(e.target.value).slice(0, 500), err: null })} maxLength={500} placeholder={anyFail ? "What was wrong with it" : "Anything the next person should know"} aria-label="Note" style={inputStyle} />
        </Div>
        {s.err && errBox(s.err)}
        {anyFail && <Div style={{ fontSize: "14px", lineHeight: "20px", color: "#B3261E" }}>A lot that fails a test is rejected, not approved.</Div>}
        <Btn onClick={() => void saveQc("Approved")} style={btn(canApprove ? "p" : "off", 60)}>{s.saving ? "Saving…" : p.status === "Approved" ? "Already approved" : allPass ? "Approve — it may be filled" : "Approve (every test must pass)"}</Btn>
        <Btn onClick={() => void saveQc("Rejected")} style={btn(canReject ? "s" : "off", 54)}>{p.status === "Rejected" ? "Already rejected" : "Reject"}</Btn>
      </>,
    );
  }

  /* ---- the list */
  const row = (l: QcLot) => {
    const tt = tone(l.status);
    return (
      <Btn key={l.lot} onClick={() => pickQc(l)} style={{ ...card, padding: "14px 16px", display: "flex", flexDirection: "column", alignItems: "stretch", gap: "6px", textAlign: "left", cursor: "pointer" }}>
        <Div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
          <Span style={{ fontSize: "17px", fontWeight: 700, flex: 1 }}>{l.product}</Span>
          <Span style={{ ...mono, fontSize: "13px", color: "#6B7385" }}>{l.lot}</Span>
        </Div>
        <Span style={{ fontSize: "14px", color: "#3D4453" }}>{"Made " + l.made + " · " + nf(l.litres) + " L · " + l.godown}</Span>
        <Div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}><Pill l={word(l.status)} bg={tt.bg} fg={tt.fg} /></Div>
      </Btn>
    );
  };
  return wrap(
    <>
      {s.err && errBox(s.err)}
      {s.err && <Btn onClick={() => void loadQc()} style={btn("s", 54)}>Try again</Btn>}
      {s.loading && !s.waiting.length && !s.err && <Div style={{ fontSize: "15px", color: "#6B7385" }}>Loading…</Div>}
      {!s.loading && !s.err && (
        <>
          <Span style={{ fontSize: "18px", fontWeight: 700 }}>{"Waiting for QC" + (s.waiting.length ? " · " + s.waiting.length : "")}</Span>
          {s.waiting.length ? s.waiting.map(row) : <Div style={{ ...card, padding: "20px", fontSize: "15px", lineHeight: "21px", color: "#6B7385", textAlign: "center" }}>Nothing is waiting. Every base liquid in stock has been checked.</Div>}
          {s.decided.length > 0 && <Span style={{ fontSize: "18px", fontWeight: 700 }}>Decided this week</Span>}
          {s.decided.map(row)}
        </>
      )}
    </>,
  );
}

export const QcScreen = () => <Old draw={renderQc} />;
