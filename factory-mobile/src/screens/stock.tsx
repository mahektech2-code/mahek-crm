import { Old } from "./legacy";
import type { CSSProperties, ReactNode } from "react";
import { clock12 } from "@/lib/factory/time";
import { nf } from "@/lib/factory/rules";
import { Btn, Div, Input, Span } from "../web";
import { MISMATCH_REASONS, STAGE_WORD, UNIT_SHORT, UNIT_WORD } from "../logic/constants";
import { Pill, btn, card, mono } from "../kit";
import { get } from "../state/store";
import { ic } from "../art";
import { loadStock, pickStock, saveStock, saveStockReason, setStock, stockBack, stockQty } from "../logic/stock";
import { words } from "../logic/floor";

export function renderStock(): ReactNode {
  const st = get(), T = words(), s = st.stock;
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
      <Btn onClick={() => stockBack()} aria-label={T.back} style={round}>{ic("back", 22, "#5223E0")}</Btn>
      <Span style={{ flex: 1 }}>
        <Span style={{ display: "block", fontSize: "20px", fontWeight: 700 }}>Stock check</Span>
        {!!s?.godown && <Span style={{ display: "block", fontSize: "13px", color: "#6B7385" }}>{s.godown}</Span>}
      </Span>
      {!s?.pick && <Btn onClick={() => void loadStock()} aria-label="Refresh" style={round}>{ic("sync", 22, "#5223E0")}</Btn>}
    </Div>
  );
  const wrap = (kids: ReactNode) => <Div style={{ flex: 1, minHeight: 0, overflowY: "auto", padding: "16px", display: "flex", flexDirection: "column", gap: "14px" }}>{head}{kids}</Div>;
  if (!s) return wrap(null);
  const inputStyle: CSSProperties = { width: "100%", height: "48px", minHeight: "48px", boxSizing: "border-box", border: "1.5px solid #DDE1E8", borderRadius: "12px", padding: "0 12px", fontSize: "17px", color: "#1A1E28", background: "#FFFFFF" };
  const p = s.pick;

  /* ---- the answer: matched, or a mismatch and an optional reason */
  if (p && s.saved) {
    const sv = s.saved, u = UNIT_SHORT[sv.unit];
    const ok = sv.matched;
    const diff = sv.difference == null ? null : (sv.difference > 0 ? "+" : "") + nf(sv.difference) + " " + u;
    return wrap(
      <>
        <Div style={{ ...card, padding: "16px", border: "2px solid " + (ok ? "#BFE3CC" : "#F6CFCF") }}>
          <Div style={{ display: "flex", alignItems: "center", gap: "12px" }}>
            <Span style={{ width: "52px", height: "52px", flex: "none", borderRadius: "50%", background: ok ? "#E9F5EE" : "#FCECEC", display: "flex", alignItems: "center", justifyContent: "center" }}>{ic(ok ? "check" : "alert", 28, ok ? "#1D7A45" : "#B3261E")}</Span>
            <Span style={{ flex: 1 }}>
              <Span style={{ display: "block", fontSize: "22px", fontWeight: 700, color: ok ? "#1D7A45" : "#B3261E" }}>{ok ? "Matches the book" : "Does not match the book"}</Span>
              <Span style={{ display: "block", fontSize: "15px", color: "#6B7385" }}>{(sv.no ? sv.no + " · " : "") + sv.item}</Span>
            </Span>
          </Div>
          {fact("You counted", nf(sv.qty) + " " + u)}
          {sv.book != null && fact("The book says", nf(sv.book) + " " + u)}
          {!ok && diff && fact("Difference", diff + (sv.difference! > 0 ? " more on the shelf" : " short on the shelf"), "#B3261E")}
          {sv.kind === "count" && <Div style={{ marginTop: "10px", fontSize: "14px", lineHeight: "20px", color: "#3D4453" }}>{sv.message}</Div>}
        </Div>
        {!ok && (
          <Div style={{ ...card, padding: "16px", display: "flex", flexDirection: "column", gap: "10px" }}>
            <Span style={{ fontSize: "17px", fontWeight: 700 }}>Why might it differ? <Span style={{ fontWeight: 400, color: "#6B7385" }}>(optional)</Span></Span>
            <Span style={{ fontSize: "14px", color: "#6B7385" }}>The office has been told either way. A reason helps them find it faster.</Span>
            {s.reasonSaved ? (
              <Div style={{ padding: "12px", borderRadius: "12px", background: "#E9F5EE", color: "#1D7A45", fontSize: "15px" }}>{"Reason saved: " + s.reason}</Div>
            ) : (
              <>
                <Div style={{ display: "flex", flexWrap: "wrap", gap: "8px" }}>
                  {MISMATCH_REASONS.map((r) => (
                    <Btn key={r} onClick={() => setStock({ reason: r })} style={{ padding: "8px 12px", borderRadius: "16px", border: "1.5px solid " + (s.reason === r ? "#6835FB" : "#DDE1E8"), background: s.reason === r ? "#F1ECFF" : "#FFFFFF", fontSize: "14px", color: "#1A1E28", cursor: "pointer" }}>{r}</Btn>
                  ))}
                </Div>
                <Input value={s.reason} onChange={(e) => setStock({ reason: String(e.target.value).slice(0, 300) })} maxLength={300} placeholder="Or say it in your words" aria-label="Why it might differ" style={inputStyle} />
                <Btn onClick={() => void saveStockReason()} style={btn(!s.reason.trim() || s.reasonSaving ? "off" : "p", 54)}>{s.reasonSaving ? "Saving…" : "Save reason"}</Btn>
              </>
            )}
          </Div>
        )}
        <Btn onClick={() => stockBack()} style={btn(ok || s.reasonSaved ? "p" : "s", 58)}>Check the next item</Btn>
      </>,
    );
  }

  /* ---- counting one item */
  if (p) {
    const name = p.kind === "count" ? p.task.item : p.item.name;
    const unit = p.kind === "count" ? p.task.unit : p.item.unit;
    const blocked = p.kind === "count" ? p.task.blocked : null;
    return wrap(
      <>
        <Div style={{ ...card, padding: "16px" }}>
          <Span style={{ display: "block", fontSize: "21px", lineHeight: "26px", fontWeight: 700 }}>{name}</Span>
          {p.kind === "count" && <Span style={{ display: "block", ...mono, fontSize: "14px", fontWeight: 600, color: "#3D4453", marginTop: "2px" }}>{p.task.no + " · asked by the office"}</Span>}
          {fact("Kind", p.kind === "count" ? STAGE_WORD.rm : STAGE_WORD[p.item.stage])}
          {fact("Godown", p.kind === "count" ? p.task.godown : s.godown)}
          {fact("Count in", UNIT_WORD[unit])}
          {p.kind === "count" && fact("Why", p.task.reason)}
          {p.kind === "count" && p.task.recount && fact("Recount", "Somebody else's count differed from the book", "#8A5C05")}
        </Div>
        {blocked ? errBox({ title: "Not yours to count", text: blocked, fix: "Leave it for somebody else." }) : (
          <>
            <Div style={{ fontSize: "14px", lineHeight: "20px", color: "#6B7385" }}>Count every drum, can or box of it here. The book figure is shown only after you save.</Div>
            <Btn onClick={() => stockQty()} style={{ ...card, padding: "16px", display: "flex", alignItems: "center", justifyContent: "space-between", border: "2px solid " + (s.qty == null ? "#6835FB" : "#DDE1E8"), cursor: "pointer", textAlign: "left" }}>
              <Span>
                <Span style={{ display: "block", fontSize: "15px", color: "#6B7385" }}>What you counted</Span>
                <Span style={{ display: "block", fontSize: "13px", color: "#9BA3B2", marginTop: "2px" }}>Zero if there is none</Span>
              </Span>
              <Span style={{ fontSize: s.qty == null ? "18px" : "30px", fontWeight: 700, color: s.qty == null ? "#6835FB" : "#1A1E28", textAlign: "right" }}>{s.qty == null ? "Tap to enter" : nf(s.qty) + " " + UNIT_SHORT[unit]}</Span>
            </Btn>
            <Div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
              <Span style={{ fontSize: "15px", color: "#6B7385" }}>Where (optional)</Span>
              <Input value={s.bin} onChange={(e) => setStock({ bin: String(e.target.value).slice(0, 120) })} maxLength={120} placeholder="Bay, rack or bin" aria-label="Where" style={inputStyle} />
            </Div>
            {s.err && errBox(s.err)}
            <Btn onClick={() => void saveStock()} style={btn(s.qty == null || s.saving ? "off" : "p", 60)}>{s.saving ? "Saving…" : "Save count"}</Btn>
          </>
        )}
      </>,
    );
  }

  /* ---- the list */
  const q = s.search.trim().toLowerCase();
  const ofStage = s.items.filter((i) => i.stage === s.stage);
  const shown = ofStage.filter((i) => !q || i.name.toLowerCase().includes(q));
  const hereN = ofStage.filter((i) => i.here).length;
  const doneN = ofStage.filter((i) => i.here && i.checkedToday).length;
  const misN = s.items.filter((i) => i.checkedToday && !i.checkedToday.matched).length;
  return wrap(
    <>
      {s.err && errBox(s.err)}
      {s.err && <Btn onClick={() => void loadStock()} style={btn("s", 54)}>Try again</Btn>}
      {misN > 0 && (
        <Div style={{ padding: "12px 14px", borderRadius: "14px", background: "#FCECEC", display: "flex", alignItems: "center", gap: "10px" }}>
          {ic("alert", 22, "#B3261E")}
          <Span style={{ flex: 1, fontSize: "15px", color: "#B3261E", fontWeight: 600 }}>{misN + (misN === 1 ? " item does" : " items do") + " not match the book today. The office has been told."}</Span>
        </Div>
      )}
      {s.office.length > 0 && (
        <>
          <Span style={{ fontSize: "18px", fontWeight: 700 }}>Asked by the office</Span>
          {s.office.map((t) => (
            <Btn key={t.id} onClick={() => pickStock({ kind: "count", task: t })} style={{ ...card, padding: "14px 16px", display: "flex", flexDirection: "column", alignItems: "stretch", gap: "6px", textAlign: "left", cursor: "pointer", border: "1px solid " + (t.overdue ? "#F6CFCF" : "#DDE1E8"), opacity: t.blocked ? 0.6 : 1 }}>
              <Div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                <Span style={{ fontSize: "17px", fontWeight: 700, flex: 1 }}>{t.item}</Span>
                <Span style={{ ...mono, fontSize: "13px", color: "#6B7385" }}>{t.no}</Span>
              </Div>
              <Span style={{ fontSize: "14px", color: "#3D4453" }}>{t.godown + " · " + (t.overdue ? "overdue since " : "due ") + clock12(t.due)}</Span>
              <Div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
                <Pill l={t.kind} bg="#EDEFF3" fg="#3D4453" />
                {t.recount && <Pill l="Recount" bg="#FDF6E7" fg="#8A5C05" />}
                {t.overdue && <Pill l="Overdue" bg="#FCECEC" fg="#B3261E" />}
              </Div>
              {t.blocked && <Span style={{ fontSize: "13px", color: "#8A5C05" }}>{t.blocked}</Span>}
            </Btn>
          ))}
        </>
      )}
      <Span style={{ fontSize: "18px", fontWeight: 700 }}>Check your stock</Span>
      <Div style={{ display: "flex", flexWrap: "wrap", gap: "8px" }}>
        {s.stages.length > 1 && s.stages.map((k) => (
          <Btn key={k} onClick={() => setStock({ stage: k })} style={{ padding: "10px 14px", borderRadius: "18px", border: "none", background: s.stage === k ? "#6835FB" : "#F1ECFF", color: s.stage === k ? "#FFFFFF" : "#5223E0", fontSize: "15px", fontWeight: 600, cursor: "pointer" }}>{STAGE_WORD[k]}</Btn>
        ))}
      </Div>
      <Input value={s.search} onChange={(e) => setStock({ search: String(e.target.value).slice(0, 60) })} placeholder="Search by name" aria-label="Search" style={inputStyle} />
      {hereN > 0 && <Span style={{ fontSize: "14px", color: "#6B7385" }}>{doneN + " of " + hereN + " on the book here checked today"}</Span>}
      {s.loading && !s.items.length && <Div style={{ ...card, padding: "28px 20px", textAlign: "center", fontSize: "16px", color: "#6B7385" }}>Loading the stock…</Div>}
      {!s.loading && !shown.length && <Div style={{ ...card, padding: "28px 20px", textAlign: "center", fontSize: "16px", color: "#6B7385" }}>{q ? "Nothing by that name." : s.stages.length ? "Nothing of this kind yet." : "Your department has no stock to check here."}</Div>}
      {shown.slice(0, 200).map((i) => {
        const c = i.checkedToday;
        return (
          <Btn key={i.stage + i.id} onClick={() => pickStock({ kind: "check", item: i })} style={{ ...card, minHeight: "64px", padding: "12px 14px", display: "flex", alignItems: "center", gap: "10px", textAlign: "left", cursor: "pointer", border: "1px solid " + (c && !c.matched ? "#F6CFCF" : "#DDE1E8") }}>
            <Span style={{ flex: 1 }}>
              <Span style={{ display: "block", fontSize: "16px", fontWeight: 600 }}>{i.name}</Span>
              <Span style={{ display: "block", fontSize: "13px", color: c ? (c.matched ? "#1D7A45" : "#B3261E") : "#6B7385" }}>
                {c ? (c.matched ? "Checked today · matched" : "Checked today · does not match") + " · " + c.by : "Count in " + UNIT_WORD[i.unit] + (i.here ? "" : " · none on the book here")}
              </Span>
            </Span>
            {c ? ic(c.matched ? "check" : "alert", 22, c.matched ? "#1D7A45" : "#B3261E") : ic("chev", 22)}
          </Btn>
        );
      })}
      {shown.length > 200 && <Span style={{ fontSize: "14px", color: "#6B7385", textAlign: "center" }}>{"Showing 200 of " + shown.length + " — search to find the rest."}</Span>}
    </>,
  );
}

export const StockScreen = () => <Old draw={renderStock} />;
