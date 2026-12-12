import { Old } from "./legacy";
import type { CSSProperties, ReactNode } from "react";
import { type ScanResult, fillFromLot, isLorryTask, lotName, lotUnit, nf, packFromLot, shortDay, skuPackLine, taskName, taskTarget } from "@/lib/factory/rules";
import type { BoxOk } from "../model";
import { Btn, Div, Input, Span } from "../web";
import { CameraScanner, GunInput, ScanField } from "../camera";
import { DEV } from "../logic/constants";
import { acceptScan, camState, clearRefusal, intake, manualPick, scanInstead, scanLabels, submitTyped, submitTypedBox } from "../logic/scan";
import { art, ic } from "../art";
import { artWell, avStyle, btn, mono } from "../kit";
import { droppedNote, renderFeed, renderHalf, renderLorryAsk, renderLorryPick, renderLorryRes, renderLorryStatus, renderMissed } from "./lorry";
import { floor, speak, taskById, words } from "../logic/floor";
import { get, set } from "../state/store";
import { lorryStickered } from "../logic/lorry";
import { lotArt, taskArt } from "./shared";
import { openFill, openPack } from "../logic/job";

export function renderBoxOk(r: BoxOk): ReactNode {
  const T = words(), P = get().scan?.purpose;
  return (
    <Div>
      <Div style={{ display: "flex", gap: "14px", alignItems: "center" }}>
        <Span style={artWell(96, 18)}>{art("box", "#5223E0", "BX", 80)}</Span>
        <Span style={{ flex: 1, minWidth: 0 }}>
          <Span style={{ display: "inline-flex", alignItems: "center", gap: "4px", height: "24px", padding: "0 10px", borderRadius: "12px", background: "#E9F5EE", color: "#1D7A45", fontSize: "13px", fontWeight: 700 }}>{ic("check", 14, "#1D7A45")}{T.found}</Span>
          <Span style={{ display: "block", fontSize: "20px", lineHeight: "25px", fontWeight: 700, marginTop: "6px" }}>{r.name}</Span>
          <Span style={{ display: "block", ...mono, fontSize: "14px", fontWeight: 600, color: "#3D4453", marginTop: "2px" }}>{r.code}</Span>
        </Span>
      </Div>
      <Div style={{ fontSize: "16px", lineHeight: "23px", color: "#1A1E28", marginTop: "12px" }}>{r.text}</Div>
      {r.facts.length > 0 && (
        <Div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "8px", marginTop: "12px" }}>
          {r.facts.map((x) => (
            <Div key={x.l} style={{ background: "#F7F8FA", borderRadius: "12px", padding: "10px 12px" }}>
              <Div style={{ fontSize: "12px", color: "#6B7385" }}>{x.l}</Div>
              <Div style={{ fontSize: "17px", fontWeight: 700, marginTop: "2px" }}>{x.v}</Div>
            </Div>
          ))}
        </Div>
      )}
      <Div style={{ display: "flex", gap: "10px", marginTop: "16px" }}>
        {P === "load" && <Btn onClick={() => set({ scan: null })} style={{ ...btn("s", 58), flex: 1 }}>Done</Btn>}
        <Btn onClick={() => acceptScan()} style={{ ...btn("p", 58), flex: 2 }}>{P === "load" ? "Scan the next box" : T.ok}</Btn>
      </Div>
    </Div>
  );
}

/** Type mode: the camera is off, the box takes the whole screen and the keyboard opens on it. */
export function renderTyping(labels: { code: string; what: string; good: boolean }[]): ReactNode {
  const st = get(), T = words(), sc = st.scan!, P = sc.purpose, m = sc.meta, db = st.db;
  const rmName = m.item && db?.rm[m.item] ? db.rm[m.item].n : "";
  const what = { badge: "your company badge", home: "a task sheet, order, lot or box label", fill: "the base-liquid tank", rm: "the " + rmName + " drum", sfg: "the base-liquid tank", pm: "the empty-can stack", fg: "the filled-can pallet", load: "the box label going on the lorry", drum: "the GRN label on the empty drum", lr: "the LR receipt" }[P];
  const typed = sc.typed ?? "", ready = !!typed.trim();
  const noCam = st.cam === "none" || st.cam === "denied";
  const lr = P === "lr";
  return (
    <Div style={{ flex: 1, minHeight: 0, overflowY: "auto", display: "flex", flexDirection: "column", gap: "10px", padding: "14px 16px 18px 16px" }}>
      {noCam && <Div style={{ padding: "10px 12px", borderRadius: "12px", background: "rgba(255,231,168,0.12)", color: "#FFE7A8", fontSize: "14px", lineHeight: "20px" }}>{st.cam === "denied" ? T.camOffType : T.noCamType}</Div>}
      <Div style={{ fontSize: "22px", lineHeight: "28px", fontWeight: 700 }}>{lr ? T.typeLr : T.typeTitle}</Div>
      {!!what && <Div style={{ fontSize: "15px", color: "#C2C8D2" }}>{T.lookingFor + ": " + what}</Div>}
      {P !== "load" ? (
        <>
          <Input value={typed} onChange={(e) => set({ scan: { ...sc, typed: String(e.target.value).toUpperCase().slice(0, 60) } })} onKeyDown={(e) => e.key === "Enter" && submitTypedBox()} autoFocus autoComplete="off" aria-label={lr ? T.typeLr : T.typeCode} style={{ width: "100%", height: "64px", minHeight: "64px", boxSizing: "border-box", marginTop: "6px", borderRadius: "16px", border: "2px solid #C6FF34", background: "rgba(255,255,255,0.06)", color: "#FFFFFF", padding: "0 16px", ...mono, fontSize: "24px", fontWeight: 600, letterSpacing: "1px", outline: "none" }} />
          <Div style={{ fontSize: "13px", lineHeight: "18px", color: "#9BA3B2" }}>{lr ? T.typeLrEg : T.typeEg}</Div>
          <Btn onClick={() => submitTypedBox()} style={{ width: "100%", height: "56px", marginTop: "6px", border: "none", borderRadius: "14px", background: ready ? "#C6FF34" : "rgba(255,255,255,0.12)", color: ready ? "#0E1016" : "#9BA3B2", fontSize: "17px", fontWeight: 800, display: "flex", alignItems: "center", justifyContent: "center", gap: "8px", cursor: ready ? "pointer" : "default" }}>{ic("enterKey", 20, ready ? "#0E1016" : "#9BA3B2")}{lr ? T.checkLr : T.checkCode}</Btn>
        </>
      ) : (
      /* Loading: a scanning gun types here: the box keeps its own text, sends each code the moment the gun stops, and takes the focus back once a card is closed. */
      <ScanField
        keyName={sc.res || st.lorry.res ? "card" : "type"}
        label={lr ? T.typeLr : T.typeCode}
        onCode={(c) => submitTyped(c)}
        style={{ width: "100%", height: 64, minHeight: 64, marginTop: 6, borderRadius: 16, borderWidth: 2, borderColor: "#C6FF34", backgroundColor: "rgba(255,255,255,0.06)", color: "#FFFFFF", paddingHorizontal: 16, paddingVertical: 0, fontFamily: String(mono.fontFamily), fontSize: 24, fontWeight: "600", letterSpacing: 1 }}
        button={(ready, send) => (
          <>
            <Div style={{ fontSize: "13px", lineHeight: "18px", color: "#9BA3B2" }}>{lr ? T.typeLrEg : T.typeEg}</Div>
            <Btn onClick={send} style={{ width: "100%", height: "56px", marginTop: "6px", border: "none", borderRadius: "14px", background: ready ? "#C6FF34" : "rgba(255,255,255,0.12)", color: ready ? "#0E1016" : "#9BA3B2", fontSize: "17px", fontWeight: 800, display: "flex", alignItems: "center", justifyContent: "center", gap: "8px", cursor: ready ? "pointer" : "default" }}>{ic("enterKey", 20, ready ? "#0E1016" : "#9BA3B2")}{lr ? T.checkLr : T.checkCode}</Btn>
          </>
        )}
      />
      )}
      <Btn onClick={() => scanInstead(true)} style={{ width: "100%", height: "54px", border: "1.5px solid rgba(255,255,255,0.28)", background: "transparent", borderRadius: "14px", color: "#FFFFFF", fontSize: "16px", fontWeight: 700, display: "flex", alignItems: "center", justifyContent: "center", gap: "8px", cursor: "pointer" }}>{ic(st.cam === "denied" ? "camOn" : "scanFrame", 22, "#FFFFFF")}{st.cam === "denied" ? T.camOn : T.scanInstead}</Btn>
      {labels.length > 0 && (
        <>
          <Div style={{ fontSize: "12px", fontWeight: 600, color: "#9BA3B2", marginTop: "6px" }}>{T.testLabels}</Div>
          <Div style={{ display: "flex", flexWrap: "wrap", gap: "8px" }}>
            {labels.map((b) => (
              <Btn key={b.code} onClick={() => intake(b.code)} style={{ padding: "8px 12px", borderRadius: "12px", border: "1px solid " + (b.good ? "rgba(198,255,52,0.45)" : "rgba(255,255,255,0.2)"), background: "rgba(255,255,255,0.06)", color: "#FFFFFF", textAlign: "left", cursor: "pointer" }}>
                <Span style={{ display: "block", ...mono, fontSize: "13px", fontWeight: 600 }}>{b.code}</Span>
                <Span style={{ display: "block", fontSize: "11px", opacity: 0.75, marginTop: "1px" }}>{b.what}</Span>
              </Btn>
            ))}
          </Div>
        </>
      )}
    </Div>
  );
}

export function renderScan(): ReactNode {
  const st = get(), T = words(), sc = st.scan!, f = st.flow, m = sc.meta, P = sc.purpose, r = sc.res;
  const typing = sc.typed != null;
  const db = st.db;
  const rmName = m.item && db?.rm[m.item] ? db.rm[m.item].n : "";
  const title = { badge: T.scanBadge, home: T.scanQR, fill: "Base liquid", rm: rmName, sfg: "Base liquid", pm: "Empty cans", fg: "Filled cans", load: f ? (f.task.order ?? taskName(floor(), f.task)) : "", drum: "Empty drum", lr: "LR number" }[P] || T.scanQR;
  const hint = { badge: "Show your company badge", home: "Scan a task sheet, order, lot or box label", fill: "Scan the base-liquid tank you fill from", rm: "Scan the " + rmName + " drum", sfg: "Scan the base-liquid tank", pm: "Scan the empty-can stack", fg: "Scan the filled-can pallet", load: lorryStickered() ? "Scan each box and its dispatch sticker" : "Scan each box as it goes on", drum: "Scan the GRN label on the empty drum", lr: "Scan the barcode printed on the LR" }[P];
  const hasManual = ["rm", "sfg", "pm", "fg", "load"].indexOf(P) > -1 && !(P === "load" && f && isLorryTask(f.task));
  const noCam = st.cam === "none" || st.cam === "denied";
  const labels = noCam && (DEV || st.cam === "none") ? scanLabels() : [];
  const corner = (pos: CSSProperties, b: string, rad: string): ReactNode => <Span style={{ position: "absolute", width: "44px", height: "44px", ...pos, [b.split("|")[0]]: "5px solid #C6FF34", [b.split("|")[1]]: "5px solid #C6FF34", borderRadius: rad } as CSSProperties} />;
  return (
    <Div style={{ flex: 1, minHeight: 0, background: "#0E1016", color: "#FFFFFF", display: "flex", flexDirection: "column", position: "relative" }}>
      {!r && !typing && <CameraScanner torch={sc.torch} paused={!!r || !!st.sheet || !!st.lorry.res || !!st.lorry.pick || !!st.lorry.ask || st.lorry.missedOpen} onCode={(c) => intake(c)} onState={(s) => camState(s)} />}
      {P === "load" && !typing && !st.lorry.ask && !st.lorry.missedOpen && <GunInput onCode={(c) => intake(c)} />}
      <Div style={{ flex: "none", display: "flex", alignItems: "center", gap: "10px", padding: "8px 12px", position: "relative" }}>
        <Btn onClick={() => set({ scan: null })} aria-label="Close" style={{ width: "48px", height: "48px", borderRadius: "50%", border: "none", background: "rgba(255,255,255,0.12)", display: "flex", alignItems: "center", justifyContent: "center", cursor: "pointer" }}>{ic("x", 24, "#FFFFFF")}</Btn>
        <Span style={{ flex: 1, fontSize: "17px", fontWeight: 700, textAlign: "center" }}>{title}</Span>
        {typing ? <Span style={{ width: "48px", height: "48px", flex: "none" }} /> : <Btn onClick={() => set({ scan: { ...sc, torch: !sc.torch } })} aria-label="Torch" style={{ width: "48px", height: "48px", borderRadius: "50%", border: "none", background: sc.torch ? "#C6FF34" : "rgba(255,255,255,0.12)", display: "flex", alignItems: "center", justifyContent: "center", cursor: "pointer" }}>{ic("torch", 23, "#FFFFFF")}</Btn>}
      </Div>
      {P === "load" && (st.lorry.half ? renderHalf(st.lorry.half) : !!sc.feed && renderFeed(sc.feed))}
      {P === "load" && f && isLorryTask(f.task) && renderLorryStatus(f.task.item!, true)}
      {typing ? renderTyping(labels) : (
        <>
      <Div style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", padding: "0 24px", position: "relative" }}>
        <Div style={{ position: "relative", width: "240px", height: "240px", borderRadius: "24px", background: sc.torch ? "rgba(198,255,52,0.10)" : "rgba(255,255,255,0.03)" }}>
          {corner({ left: 0, top: 0 }, "borderLeft|borderTop", "20px 0 0 0")}
          {corner({ right: 0, top: 0 }, "borderRight|borderTop", "0 20px 0 0")}
          {corner({ left: 0, bottom: 0 }, "borderLeft|borderBottom", "0 0 0 20px")}
          {corner({ right: 0, bottom: 0 }, "borderRight|borderBottom", "0 0 20px 0")}
          <Span style={{ position: "absolute", left: "14px", right: "14px", height: "3px", borderRadius: "2px", background: "#C6FF34", boxShadow: "0 0 14px #C6FF34", animation: "fx-scan 2.4s ease-in-out infinite" }} />
        </Div>
        <Div style={{ fontSize: "20px", lineHeight: "26px", fontWeight: 700, marginTop: "22px", textAlign: "center" }}>{hint}</Div>
        <Div style={{ fontSize: "15px", color: "#C2C8D2", marginTop: "4px", textAlign: "center" }}>{st.cam === "denied" ? "The camera is off. Allow the camera for this app, or type the code." : T.scanHint}</Div>
      </Div>
        <Div style={{ flex: "none", background: "#1A1E28", borderRadius: "22px 22px 0 0", padding: "14px 16px 18px 16px", position: "relative" }}>
          {labels.length > 0 && (
            <>
              <Div style={{ fontSize: "12px", fontWeight: 600, color: "#9BA3B2" }}>{T.testLabels}</Div>
              <Div style={{ display: "flex", flexWrap: "wrap", gap: "8px", marginTop: "10px", maxHeight: "150px", overflowY: "auto" }}>
                {labels.map((b) => (
                  <Btn key={b.code} onClick={() => intake(b.code)} style={{ padding: "8px 12px", borderRadius: "12px", border: "1px solid " + (b.good ? "rgba(198,255,52,0.45)" : "rgba(255,255,255,0.2)"), background: "rgba(255,255,255,0.06)", color: "#FFFFFF", textAlign: "left", cursor: "pointer" }}>
                    <Span style={{ display: "block", ...mono, fontSize: "13px", fontWeight: 600 }}>{b.code}</Span>
                    <Span style={{ display: "block", fontSize: "11px", opacity: 0.75, marginTop: "1px" }}>{b.what}</Span>
                  </Btn>
                ))}
              </Div>
            </>
          )}
          <Btn onClick={() => set({ scan: { ...sc, typed: "" } })} style={{ width: "100%", height: "54px", marginTop: labels.length ? "12px" : 0, border: "1.5px solid rgba(255,255,255,0.28)", background: "transparent", borderRadius: "14px", color: "#FFFFFF", fontSize: "16px", fontWeight: 700, display: "flex", alignItems: "center", justifyContent: "center", gap: "8px", cursor: "pointer" }}>{ic("typeField", 23, "#FFFFFF")}{P === "lr" ? T.typeLr : T.typeCode}</Btn>
          {hasManual && <Btn onClick={() => manualPick()} style={{ width: "100%", height: "54px", marginTop: "10px", border: "1.5px solid rgba(255,255,255,0.28)", background: "transparent", borderRadius: "14px", color: "#FFFFFF", fontSize: "16px", fontWeight: 700, display: "flex", alignItems: "center", justifyContent: "center", gap: "8px", cursor: "pointer" }}>{ic("picture", 22, "#FFFFFF")}{T.noLabel}</Btn>}
        </Div>
        </>
      )}
      {r && (
        <Div style={{ position: "absolute", inset: 0, background: "rgba(14,16,22,0.55)", display: "flex", alignItems: "flex-end", zIndex: 5 }}>
          <Div style={{ width: "100%", background: "#FFFFFF", color: "#1A1E28", borderRadius: "26px 26px 0 0", padding: "18px 18px 20px 18px", animation: "fx-up 200ms cubic-bezier(0.2,0,0.2,1)" }}>
            {r.ok && r.kind === "box" ? renderBoxOk(r) : r.ok ? renderScanOk(r as Extract<ScanResult, { ok: true }> & { manual?: boolean }) : (
              <Div>
                <Div style={{ display: "flex", gap: "12px", alignItems: "flex-start" }}>
                  <Span style={{ width: "52px", height: "52px", flex: "none", borderRadius: "50%", background: "#FCECEC", color: "#B3261E", display: "flex", alignItems: "center", justifyContent: "center" }}>{ic("alertRound", 30, "#B3261E")}</Span>
                  <Span style={{ flex: 1 }}>
                    <Span style={{ display: "block", fontSize: "20px", lineHeight: "25px", fontWeight: 700, color: "#B3261E" }}>{r.title}</Span>
                    <Span style={{ display: "block", ...mono, fontSize: "13px", color: "#6B7385", marginTop: "2px" }}>{r.code}</Span>
                  </Span>
                </Div>
                <Div style={{ fontSize: "16px", lineHeight: "23px", color: "#1A1E28", marginTop: "12px" }}>{r.text}</Div>
                <Div style={{ marginTop: "12px", padding: "12px 14px", borderRadius: "12px", background: "#F7F8FA", fontSize: "15px", lineHeight: "22px", color: "#1A1E28" }}><Span style={{ fontWeight: 700 }}>What to do: </Span>{r.fix}</Div>
                {!!sc.dropped && droppedNote(sc.dropped)}
                <Div style={{ display: "flex", gap: "10px", marginTop: "16px" }}>
                  <Btn onClick={() => speak(r.title + ". " + r.fix)} aria-label={T.listen} style={{ ...btn("s", 58), width: "64px", flex: "none" }}>{ic("speaker", 20)}</Btn>
                  <Btn onClick={() => (P === "load" ? clearRefusal() : set({ scan: { ...sc, res: null } }))} style={{ ...btn("p", 58), flex: 2 }}>{P === "load" ? "OK, scan next" : P === "fill" ? "Scan another tank" : typing ? T.retry : T.scanAgain}</Btn>
                </Div>
              </Div>
            )}
          </Div>
        </Div>
      )}
            {st.lorry.res && renderLorryRes()}
      {st.lorry.ask && renderLorryAsk()}
      {P === "load" && f && isLorryTask(f.task) && st.lorry.missedOpen && !st.lorry.ask && renderMissed(f.task.item!)}
      {st.lorry.pick && renderLorryPick()}
    </Div>
  );
}

export function renderScanOk(r: Extract<ScanResult, { ok: true }> & { manual?: boolean }): ReactNode {
  const st = get(), T = words(), sc = st.scan!, P = sc.purpose;
  let artEl: ReactNode = null, name = "", code = r.code, facts: { l: string; v: string }[] = [], acceptL = T.yes;
  let fill: ReturnType<typeof fillFromLot> = null;
  let pack: ReturnType<typeof packFromLot> = null;
  if (r.kind === "emp") {
    const who = st.pinFor;
    artEl = <Span style={avStyle(who ? who.key.length : 0, 80)}>{who?.ini}</Span>;
    name = who?.n ?? "";
    facts = [{ l: "Employee ID", v: r.code }, { l: "Work", v: "Factory" }];
    acceptL = "Yes, this is me";
  } else if (r.kind === "task") {
    const t = taskById(r.task)!;
    artEl = taskArt(t, 80);
    name = taskName(floor(), t);
    code = t.id;
    facts = [{ l: "Work", v: (T as Record<string, string>)[t.proc] }, { l: "Target", v: taskTarget(floor(), t).split(" · ")[0] }];
    acceptL = T.start;
  } else {
    const x = floor().lots[r.lot];
    artEl = lotArt(x, 80);
    name = lotName(floor(), x);
    facts = [{ l: "Available", v: nf(x.avail) + " " + lotUnit(floor(), x) }, { l: "Where", v: x.loc.replace(" Plant", "") }];
    acceptL = P === "home" ? T.ok : T.yes;
    if (P === "home" && x.type === "sfg") {
      facts.push({ l: "QC", v: x.status === "hold" ? "Pending" : x.status === "used" ? "Used up" : "Approved" }, { l: "Made", v: shortDay(x.made) });
      fill = fillFromLot(st.me!, floor(), r.lot);
    }
    if (P === "home" && x.type === "fg") {
      facts.push({ l: "Filled", v: shortDay(x.made) }, { l: "Boxed as", v: skuPackLine(floor(), x.item) || "—" });
      pack = packFromLot(st.me!, floor(), r.lot);
    }
  }
  /* What the card offers after a Home scan: a filling from an SFG tank, a packing from a pallet of filled cans. */
  const go = fill ? { r: fill, l: "Fill from this lot →", open: () => openFill(r.code) } : pack ? { r: pack, l: "Pack from this lot →", open: () => openPack(r.code) } : null;
  return (
    <Div>
      <Div style={{ display: "flex", gap: "14px", alignItems: "center" }}>
        <Span style={artWell(96, 18)}>{artEl}</Span>
        <Span style={{ flex: 1, minWidth: 0 }}>
          <Span style={{ display: "inline-flex", alignItems: "center", gap: "4px", height: "24px", padding: "0 10px", borderRadius: "12px", background: "#E9F5EE", color: "#1D7A45", fontSize: "13px", fontWeight: 700 }}>{ic("check", 14, "#1D7A45")}{T.found}</Span>
          <Span style={{ display: "block", fontSize: "20px", lineHeight: "25px", fontWeight: 700, marginTop: "6px" }}>{name}</Span>
          <Span style={{ display: "block", ...mono, fontSize: "14px", fontWeight: 600, color: "#3D4453", marginTop: "2px" }}>{code}</Span>
        </Span>
      </Div>
      <Div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "8px", marginTop: "14px" }}>
        {facts.map((f) => (
          <Div key={f.l} style={{ background: "#F7F8FA", borderRadius: "12px", padding: "10px 12px" }}>
            <Div style={{ fontSize: "12px", color: "#6B7385" }}>{f.l}</Div>
            <Div style={{ fontSize: "18px", fontWeight: 700, marginTop: "2px", color: f.l === "QC" ? (f.v === "Approved" ? "#1D7A45" : "#B3261E") : undefined }}>{f.v}</Div>
          </Div>
        ))}
      </Div>
      {r.manual && <Div style={{ marginTop: "12px", padding: "10px 12px", borderRadius: "12px", background: "#FDF6E7", color: "#8A5C05", fontSize: "14px", lineHeight: "20px", fontWeight: 600 }}>{T.manualWarn}</Div>}
      {go && !go.r.ok && go.r.show && (
        <Div style={{ marginTop: "12px", padding: "10px 12px", borderRadius: "12px", background: "#FDF6E7", color: "#8A5C05", fontSize: "14px", lineHeight: "20px" }}><Span style={{ fontWeight: 700 }}>{go.r.title}.</Span> {go.r.text}</Div>
      )}
      {go && (go.r.ok || go.r.show) ? (
        <Div style={{ display: "flex", gap: "10px", marginTop: "16px" }}>
          <Btn onClick={() => acceptScan()} style={{ ...btn(go.r.ok ? "s" : "p", 58), flex: 1 }}>{T.ok}</Btn>
          <Btn onClick={() => go.r.ok && go.open()} style={{ ...btn(go.r.ok ? "p" : "off", 58), flex: 2 }}>{go.l}</Btn>
        </Div>
      ) : (
        <Div style={{ display: "flex", gap: "10px", marginTop: "16px" }}>
          <Btn onClick={() => set({ scan: { ...sc, res: null } })} style={{ ...btn("s", 58), flex: 1 }}>{T.wrong}</Btn>
          <Btn onClick={() => acceptScan()} style={{ ...btn("p", 58), flex: 2 }}>{acceptL}</Btn>
        </Div>
      )}
    </Div>
  );
}

export const ScanScreen = () => <Old draw={renderScan} />;
