import { HISTORY_DAYS, type HistoryKind } from "@/lib/factory/types";
import type { ReactNode } from "react";
import { addDays } from "@/lib/business-date";
import { clock12, clockText, dayLine, hhmm } from "@/lib/factory/time";
import { Btn, Div, Span } from "../web";
import { card } from "../kit";
import { get, set } from "../state/store";
import { ic } from "../art";
import { openHistory } from "../logic/history";
import { Old, pageHead } from "./legacy";
import { words } from "../logic/floor";

export function renderHistory(): ReactNode {
  const st = get(), T = words(), h = st.hist;
  const got = h?.got && h.got.ok ? h.got : null;
  const today = got?.today ?? null;
  const day = got?.day ?? h?.day ?? today;
  const pendN = st.queue.filter((q) => q.status === "pending").length;
  const ICON: Record<HistoryKind, string> = { in: "badge", job: "check", work: "list", load: "truck", stock: "chart", buy: "cart", problem: "alert" };
  const items = got?.items ?? [];
  const count = (k: HistoryKind) => items.filter((i) => i.kind === k).length;
  const sums = ([["job", "job sent", "jobs sent"], ["load", "loaded or unloaded", "loaded or unloaded"], ["stock", "count", "counts"], ["buy", "requirement", "requirements"], ["problem", "problem reported", "problems reported"]] as const)
    .map(([k, one, many]) => [count(k), one, many] as const).filter(([n]) => n > 0).map(([n, one, many]) => n + " " + (n === 1 ? one : many));
  const oldest = today ? addDays(today, -HISTORY_DAYS) : null;
  const canBack = !!day && !!oldest && day > oldest && !h?.loading;
  const canFwd = !!day && !!today && day < today && !h?.loading;
  const dayWords = (d: string) => (d === today ? T.today : today && d === addDays(today, -1) ? "Yesterday" : dayLine(new Date(d + "T12:00:00Z")));
  const step = (n: number) => day && void openHistory(addDays(day, n));
  const round = { width: "48px", height: "48px", borderRadius: "24px", border: "none", display: "flex", alignItems: "center", justifyContent: "center", flex: "none" as const };
  return (
    <Div style={{ flex: 1, minHeight: 0, overflowY: "auto", padding: "16px 16px 24px 16px", display: "flex", flexDirection: "column", gap: "10px" }}>
      {pageHead("My history", "Everything you did in the app", () => set({ route: "more", hist: null }))}
      <Div style={{ ...card, padding: "8px", display: "flex", alignItems: "center", gap: "8px" }}>
        <Btn onClick={() => canBack && step(-1)} aria-label="Day before" style={{ ...round, background: canBack ? "#F1ECFF" : "#F3F4F6", cursor: canBack ? "pointer" : "default" }}>{ic("back", 22, canBack ? "#5223E0" : "#C2C8D2")}</Btn>
        <Span style={{ flex: 1, minWidth: 0, textAlign: "center" }}>
          <Span style={{ display: "block", fontSize: "19px", lineHeight: "24px", fontWeight: 700 }}>{day ? dayWords(day) : T.today}</Span>
          {!!day && day !== today && <Span style={{ display: "block", fontSize: "13px", lineHeight: "18px", color: "#6B7385" }}>{dayLine(new Date(day + "T12:00:00Z"))}</Span>}
        </Span>
        <Btn onClick={() => canFwd && step(1)} aria-label="Next day" style={{ ...round, background: canFwd ? "#F1ECFF" : "#F3F4F6", cursor: canFwd ? "pointer" : "default" }}>{ic("chev", 22, canFwd ? "#5223E0" : "#C2C8D2")}</Btn>
      </Div>
      {!!day && !!today && day !== today && <Btn onClick={() => void openHistory(null)} style={{ alignSelf: "center", height: "40px", border: "none", background: "transparent", color: "#5223E0", fontSize: "15px", fontWeight: 700, cursor: "pointer" }}>Back to today</Btn>}
      {day === today && pendN > 0 && (
        <Btn onClick={() => set({ route: "sync" })} style={{ ...card, padding: "12px 14px", display: "flex", alignItems: "center", gap: "10px", background: "#FFF8E6", border: "1px solid #F3D9A4", textAlign: "left", cursor: "pointer", width: "100%" }}>
          {ic("sync", 22, "#8A5A00")}
          <Span style={{ flex: 1, fontSize: "15px", lineHeight: "21px", fontWeight: 600, color: "#6B4500" }}>{pendN + (pendN === 1 ? " job is" : " jobs are") + " still on this phone. They show here once sent."}</Span>
        </Btn>
      )}
      {h?.err && <Div style={{ fontSize: "15px", lineHeight: "21px", fontWeight: 600, color: "#B3261E" }}>{h.err}</Div>}
      {h?.loading && !items.length && <Div style={{ ...card, padding: "20px", fontSize: "15px", color: "#6B7385", textAlign: "center" }}>Loading…</Div>}
      {got && !h?.loading && !items.length && <Div style={{ ...card, padding: "20px", fontSize: "15px", lineHeight: "21px", color: "#6B7385", textAlign: "center" }}>{day === today ? "Nothing yet today." : "You did nothing in the app on this day."}</Div>}
      {!!sums.length && <Div style={{ fontSize: "15px", lineHeight: "21px", fontWeight: 600, color: "#3D14A8", padding: "2px 4px" }}>{sums.join(" · ")}</Div>}
      {items.map((it, i) => (
        <Div key={it.at + i} style={{ ...card, padding: "12px 14px", display: "flex", alignItems: "flex-start", gap: "12px", opacity: h?.loading ? 0.5 : 1 }}>
          <Span style={{ width: "40px", height: "40px", borderRadius: "12px", background: it.kind === "problem" ? "#FCECEC" : "#F1ECFF", display: "flex", alignItems: "center", justifyContent: "center", flex: "none" }}>{ic(ICON[it.kind], 20, it.kind === "problem" ? "#B3261E" : "#5223E0")}</Span>
          <Span style={{ flex: 1, minWidth: 0 }}>
            <Span style={{ display: "block", fontSize: "13px", lineHeight: "18px", fontWeight: 700, color: "#6B7385" }}>{clock12(hhmm(new Date(it.at)))}</Span>
            <Span style={{ display: "block", fontSize: "16px", lineHeight: "22px", color: "#1A1E28", marginTop: "2px" }}>{clockText(it.text)}</Span>
          </Span>
        </Div>
      ))}
      {got?.more && <Div style={{ fontSize: "13px", lineHeight: "18px", color: "#6B7385", textAlign: "center" }}>{"Showing the latest " + items.length + ". Earlier ones from this day are not shown."}</Div>}
    </Div>
  );
}

export const HistoryScreen = () => <Old draw={renderHistory} />;
