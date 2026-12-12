import { Old } from "./legacy";
import type { ReactNode } from "react";
import { nf } from "@/lib/factory/rules";
import { Btn, Div, Span } from "../web";
import { btn, card, mono } from "../kit";
import { drumWeight, saveDrum } from "../logic/drum";
import { get, set } from "../state/store";
import { ic } from "../art";
import { openScan } from "../logic/scan";
import { words } from "../logic/floor";

export function renderDrum(): ReactNode {
  const st = get(), T = words(), d = st.drum;
  const fact = (l: string, v: string, tone?: string) => (
    <Div key={l} style={{ display: "flex", justifyContent: "space-between", gap: "12px", padding: "10px 0", borderBottom: "1px solid #EDEFF3" }}>
      <Span style={{ fontSize: "15px", color: "#6B7385" }}>{l}</Span>
      <Span style={{ fontSize: "15px", fontWeight: 700, color: tone ?? "#1A1E28", textAlign: "right" }}>{v}</Span>
    </Div>
  );
  const scanBtn = (l: string) => (
    <Btn onClick={() => openScan("drum")} style={{ background: "#6835FB", border: "none", borderRadius: "20px", padding: "18px 20px", color: "#FFFFFF", display: "flex", alignItems: "center", gap: "16px", textAlign: "left", cursor: "pointer", minHeight: "104px" }}>
      <Span style={{ width: "68px", height: "68px", flex: "none", borderRadius: "18px", background: "rgba(255,255,255,0.14)", display: "flex", alignItems: "center", justifyContent: "center" }}>{ic("qr", 40, "#FFFFFF")}</Span>
      <Span style={{ flex: 1 }}>
        <Span style={{ display: "block", fontSize: "22px", lineHeight: "28px", fontWeight: 700 }}>{l}</Span>
        <Span style={{ display: "block", fontSize: "15px", color: "#DDD2FF", marginTop: "4px" }}>Scan it while the label can still be read</Span>
      </Span>
    </Btn>
  );
  const head = (
    <Div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
      <Btn onClick={() => set({ route: "more", drum: null })} aria-label={T.back} style={{ width: "44px", height: "44px", borderRadius: "50%", border: "none", background: "#F1ECFF", display: "flex", alignItems: "center", justifyContent: "center", cursor: "pointer" }}>{ic("back", 22, "#5223E0")}</Btn>
      <Span style={{ fontSize: "20px", fontWeight: 700 }}>Empty drum entry</Span>
    </Div>
  );
  if (!d) {
    return (
      <Div style={{ flex: 1, minHeight: 0, overflowY: "auto", padding: "16px", display: "flex", flexDirection: "column", gap: "14px" }}>
        {head}
        {scanBtn("Scan the empty drum")}
        <Div style={{ ...card, padding: "14px", fontSize: "15px", lineHeight: "22px", color: "#3D4453" }}>
          When a drum is completely empty: scan its GRN label, weigh the empty drum, enter the weight and save. The GRN, supplier, material and lot come from the label. If the label is torn, keep the drum aside and tell the Production Head.
        </Div>
      </Div>
    );
  }
  const l = d.lot, sv = d.saved;
  const ownTone = l.ownership === "returnable" ? "#2B5CBF" : l.ownership === "mahek" ? "#1D7A45" : "#8A5C05";
  if (sv) {
    const varTxt = sv.varianceKg == null ? "No declared weight on the GRN" : (sv.varianceKg > 0 ? "+" : "") + nf(sv.varianceKg) + " kg";
    return (
      <Div style={{ flex: 1, minHeight: 0, overflowY: "auto", padding: "16px", display: "flex", flexDirection: "column", gap: "14px" }}>
        {head}
        <Div style={{ ...card, padding: "16px" }}>
          <Div style={{ display: "flex", alignItems: "center", gap: "12px" }}>
            <Span style={{ width: "52px", height: "52px", flex: "none", borderRadius: "50%", background: "#E9F5EE", display: "flex", alignItems: "center", justifyContent: "center" }}>{ic("check", 28, "#1D7A45")}</Span>
            <Span style={{ flex: 1 }}>
              <Span style={{ display: "block", fontSize: "22px", fontWeight: 700 }}>{sv.label + " saved"}</Span>
              <Span style={{ display: "block", fontSize: "15px", color: "#6B7385" }}>{sv.statusLabel}</Span>
            </Span>
          </Div>
          {fact("Material", sv.material)}
          {fact("Lot", sv.lotNo + (sv.seq ? " · drum " + sv.seq + (sv.drums ? " of " + sv.drums : "") : ""))}
          {fact("Supplier", sv.supplier)}
          {fact("Empty weight", nf(sv.actualKg) + " kg")}
          {fact("Against the GRN", varTxt)}
          {sv.reviewReason && <Div style={{ marginTop: "10px", padding: "12px", borderRadius: "12px", background: "#FDF6E7", color: "#8A5C05", fontSize: "15px", lineHeight: "21px" }}>{"The Production Head will check it: " + sv.reviewReason + "."}</Div>}
        </Div>
        {scanBtn("Scan the next drum")}
      </Div>
    );
  }
  return (
    <Div style={{ flex: 1, minHeight: 0, overflowY: "auto", padding: "16px", display: "flex", flexDirection: "column", gap: "14px" }}>
      {head}
      <Div style={{ ...card, padding: "16px" }}>
        <Span style={{ display: "block", fontSize: "21px", lineHeight: "26px", fontWeight: 700 }}>{l.material}</Span>
        <Span style={{ display: "block", ...mono, fontSize: "14px", fontWeight: 600, color: "#3D4453", marginTop: "2px" }}>{l.lotNo}</Span>
        {fact("Supplier", l.supplier)}
        {fact("GRN", "PR " + l.pr)}
        {fact("This drum", "Drum " + l.nextSeq + (l.drums ? " of " + l.drums : ""))}
        {fact("Belongs to", l.ownershipLabel, ownTone)}
        {fact("Declared empty weight", l.declaredKg == null ? "Not on the GRN" : nf(l.declaredKg) + " kg")}
      </Div>
      <Btn onClick={() => drumWeight()} style={{ ...card, padding: "16px", display: "flex", alignItems: "center", justifyContent: "space-between", border: "2px solid " + (d.kg == null ? "#6835FB" : "#DDE1E8"), cursor: "pointer", textAlign: "left" }}>
        <Span>
          <Span style={{ display: "block", fontSize: "15px", color: "#6B7385" }}>Weight of the empty drum</Span>
          <Span style={{ display: "block", fontSize: "13px", color: "#9BA3B2", marginTop: "2px" }}>{"Usually " + nf(d.limits.minKg) + "–" + nf(d.limits.maxKg) + " kg"}</Span>
        </Span>
        <Span style={{ fontSize: d.kg == null ? "18px" : "30px", fontWeight: 700, color: d.kg == null ? "#6835FB" : "#1A1E28", textAlign: "right" }}>{d.kg == null ? "Tap to enter" : nf(d.kg) + " kg"}</Span>
      </Btn>
      {d.ask && (
        <Div style={{ padding: "14px", borderRadius: "14px", background: "#FDF6E7", border: "1px solid #F9E9C4" }}>
          <Div style={{ fontSize: "16px", lineHeight: "23px", color: "#8A5C05", fontWeight: 600 }}>{d.ask}</Div>
          <Div style={{ display: "flex", gap: "10px", marginTop: "12px" }}>
            <Btn onClick={() => set({ drum: null })} style={{ ...btn("s", 54), flex: 1 }}>No, same drum</Btn>
            <Btn onClick={() => void saveDrum(true)} style={{ ...btn("p", 54), flex: 1 }}>Yes, a different drum</Btn>
          </Div>
        </Div>
      )}
      {d.err && (
        <Div style={{ padding: "14px", borderRadius: "14px", background: "#FCECEC" }}>
          <Div style={{ fontSize: "17px", fontWeight: 700, color: "#B3261E" }}>{d.err.title}</Div>
          <Div style={{ fontSize: "15px", lineHeight: "22px", color: "#1A1E28", marginTop: "6px" }}>{d.err.text}</Div>
          <Div style={{ fontSize: "15px", lineHeight: "22px", color: "#1A1E28", marginTop: "6px" }}><Span style={{ fontWeight: 700 }}>What to do: </Span>{d.err.fix}</Div>
        </Div>
      )}
      {!d.ask && (
        <Div style={{ display: "flex", gap: "10px" }}>
          <Btn onClick={() => openScan("drum")} style={{ ...btn("s", 58), flex: 1 }}>{T.scanAgain}</Btn>
          <Btn onClick={() => void saveDrum()} style={{ ...btn(d.kg == null || d.saving ? "off" : "p", 58), flex: 2 }}>{d.saving ? "Saving…" : "Save empty drum"}</Btn>
        </Div>
      )}
    </Div>
  );
}

export const DrumScreen = () => <Old draw={renderDrum} />;
