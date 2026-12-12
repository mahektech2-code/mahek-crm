import type { CSSProperties, ReactNode } from "react";
import type { ReqItem, ReqLine } from "@/lib/factory/types";
import { nf } from "@/lib/factory/rules";
import { Btn, Div, Input, Span } from "../web";
import { MsgBox, Pill, btn, card, mono, msg } from "../kit";
import type { ReqEntry } from "../model";
import { addReqLine, askReqItem, cancelReqLine, loadReq, pickReqDay, reqBack, reqDay, reqDayWords, reqQuick, sendReq, setReq, startReq } from "../logic/requirement";
import { get } from "../state/store";
import { ic } from "../art";
import { Old, sectionLabel } from "./legacy";
import { showToast, words } from "../logic/floor";

/** The sheet that adds one item: how much to buy. Nothing is counted first. */
export function renderReqAsk(it: ReqItem): ReactNode {
  const s = get().req!, a = s.ask!;
  const round = { width: "40px", height: "40px", borderRadius: "50%", border: "none", background: "#F1ECFF", display: "flex", alignItems: "center", justifyContent: "center", cursor: "pointer", flex: "none" } as CSSProperties;
  const bu = it.buyUnit === "Litre" ? "L" : it.buyUnit === "Kg" ? "kg" : "pcs";
  const purpleBtn = (on: boolean, l: string, run: () => void) => <Btn onClick={() => on && run()} style={btn(on ? "p" : "off", 58)}>{l}</Btn>;
  const q = reqQuick(it);
  const n = Number(a.need) || 0;
  const setNeed = (v: number) => setReq({ ask: { ...a, need: v > 0 ? String(Math.round(v * 1000) / 1000) : "" } });
  const sq: CSSProperties = { width: "60px", height: "60px", flex: "none", borderRadius: "14px", border: "none", background: "#F1ECFF", color: "#5223E0", fontSize: "30px", fontWeight: 700, cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center" };
  const body: ReactNode = (
    <>
      <Div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: "10px" }}>
        <Div style={{ flex: 1, minWidth: 0 }}>
          <Div style={{ fontSize: "21px", lineHeight: "27px", fontWeight: 700 }}>{it.name}</Div>
          <Div style={{ fontSize: "13px", fontWeight: 600, color: "#6B7385", marginTop: "4px" }}>{it.how}</Div>
        </Div>
        <Btn onClick={() => setReq({ ask: null })} aria-label="Close" style={round}>{ic("x", 20, "#5223E0")}</Btn>
      </Div>
      {it.openReq && <MsgBox m={msg("Already asked for on " + it.openReq + ". Add it again only if the department needs more.", "info")} />}
      <Div>
        <Div style={{ fontSize: "15px", fontWeight: 700, marginBottom: "6px" }}>How much to buy?</Div>
        <Div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
          <Btn onClick={() => setNeed(Math.max(0, n - q.step))} aria-label="Less" style={sq}>−</Btn>
          <Div style={{ flex: 1, minWidth: 0, height: "60px", borderRadius: "14px", border: "2px solid #6835FB", background: "#FFFFFF", display: "flex", alignItems: "center", justifyContent: "center", gap: "6px", padding: "0 10px" }}>
            <Input value={a.need} onChange={(e) => setReq({ ask: { ...a, need: String(e.target.value).replace(it.buyUnit === "Pcs" ? /[^\d]/g : /[^\d.]/g, "").slice(0, 8) } })} inputMode={it.buyUnit === "Pcs" ? "numeric" : "decimal"} placeholder="0" aria-label={"How much " + it.name + " to buy"} style={{ width: "100%", minWidth: 0, border: "none", outline: "none", background: "transparent", fontSize: "28px", fontWeight: 700, color: "#1A1E28", textAlign: "center" }} />
            <Span style={{ fontSize: "17px", fontWeight: 600, color: "#6B7385", flex: "none" }}>{bu}</Span>
          </Div>
          <Btn onClick={() => setNeed(n + q.step)} aria-label="More" style={sq}>＋</Btn>
        </Div>
      </Div>
      <Div style={{ display: "flex", gap: "8px" }}>
        {q.quick.map((v) => {
          const on = n === v;
          return <Btn key={v} onClick={() => setNeed(v)} style={{ flex: 1, padding: "10px 4px", borderRadius: "18px", border: "none", background: on ? "#6835FB" : "#F1ECFF", color: on ? "#FFFFFF" : "#5223E0", fontSize: "15px", fontWeight: 600, cursor: "pointer" }}>{nf(v) + " " + bu}</Btn>;
        })}
      </Div>
      <Div style={{ fontSize: "13px", color: "#6B7385" }}>{q.hint}</Div>
      {purpleBtn(n > 0, "Add to requirement", () => addReqLine())}
    </>
  );
  return (
    <Div onClick={() => setReq({ ask: null })} style={{ position: "absolute", inset: 0, background: "rgba(14,16,22,0.5)", zIndex: 40, display: "flex", alignItems: "flex-end" }}>
      <Div onClick={(e) => e.stopPropagation()} role="dialog" aria-label={it.name} style={{ width: "100%", maxHeight: "94%", overflowY: "auto", background: "#FFFFFF", borderRadius: "26px 26px 0 0", padding: "10px 20px 18px 20px", display: "flex", flexDirection: "column", gap: "14px", animation: "fx-up 200ms cubic-bezier(0.2,0,0.2,1)" }}>
        <Div style={{ width: "44px", height: "5px", borderRadius: "3px", background: "#DDE1E8", alignSelf: "center", flex: "none" }} />
        {body}
      </Div>
    </Div>
  );
}

export function renderReq(): ReactNode {
  const st = get(), T = words(), s = st.req;
  const round = { width: "44px", height: "44px", borderRadius: "50%", border: "none", background: "#F1ECFF", display: "flex", alignItems: "center", justifyContent: "center", cursor: "pointer", flex: "none" } as CSSProperties;
  const errBox = (e: { title: string; text: string; fix: string }) => (
    <Div style={{ padding: "14px", borderRadius: "14px", background: "#FCECEC" }}>
      <Div style={{ fontSize: "17px", fontWeight: 700, color: "#B3261E" }}>{e.title}</Div>
      <Div style={{ fontSize: "15px", lineHeight: "22px", color: "#1A1E28", marginTop: "6px" }}>{e.text}</Div>
      <Div style={{ fontSize: "15px", lineHeight: "22px", color: "#1A1E28", marginTop: "6px" }}><Span style={{ fontWeight: 700 }}>What to do: </Span>{e.fix}</Div>
    </Div>
  );
  const kit = s?.kit ?? null;
  const deptLabel = (k: string | null) => kit?.depts.find((d) => d.key === k)?.label ?? "";
  const view = s?.view ?? "list";
  const titles: Record<ReqEntry["view"], [string, string]> = {
    list: ["Purchase requirements", (kit?.depts.map((d) => d.label).join(" · ") ?? "") + (kit ? " · " + kit.godown : "")],
    pick: ["New requirement", "Step 1 of 2 · What do you need?"],
    send: ["New requirement", "Step 2 of 2 · Check and send"],
    sent: ["", ""],
    detail: [s?.open ?? "", deptLabel(kit?.reqs.find((x) => x.no === s?.open)?.dept ?? null)],
  };
  const head = (
    <Div style={{ display: "flex", alignItems: "center", gap: "12px" }}>
      <Btn onClick={() => reqBack()} aria-label={view === "pick" ? "Close" : T.back} style={round}>{ic(view === "pick" ? "x" : "back", 22, "#5223E0")}</Btn>
      <Span style={{ flex: 1, minWidth: 0 }}>
        <Span style={{ display: "block", fontSize: "20px", fontWeight: 700, ...(view === "detail" ? mono : {}) }}>{titles[view][0]}</Span>
        {!!titles[view][1] && <Span style={{ display: "block", fontSize: "13px", color: "#6B7385" }}>{titles[view][1]}</Span>}
      </Span>
      {view === "list" && <Btn onClick={() => void loadReq()} aria-label="Refresh" style={round}>{ic("sync", 22, "#5223E0")}</Btn>}
    </Div>
  );
  const wrap = (kids: ReactNode, foot?: ReactNode, overlay?: ReactNode, noHead?: boolean) => (
    <>
      <Div style={{ flex: 1, minHeight: 0, overflowY: "auto", padding: "14px 16px 16px 16px", display: "flex", flexDirection: "column", gap: "10px" }}>{!noHead && head}{kids}</Div>
      {foot && <Div style={{ flex: "none", background: "#FFFFFF", borderTop: "1px solid #EDEFF3", padding: "12px 16px 16px 16px" }}>{foot}</Div>}
      {overlay}
    </>
  );
  if (!s) return wrap(null);
  if (!kit) return wrap(<>{s.loading && <Div style={{ fontSize: "15px", color: "#6B7385" }}>Loading…</Div>}{s.err && errBox(s.err)}{s.err && <Btn onClick={() => void loadReq()} style={btn("s", 52)}>Try again</Btn>}</>);

  const unitW = (u: string) => (u === "Litre" ? "L" : u === "Kg" ? "kg" : "pcs");
  const qtyW = (n: number, u: string) => nf(n) + " " + unitW(u);
  const PRI: Record<string, { bg: string; fg: string; l: string }> = { Urgent: { bg: "#FCECEC", fg: "#B3261E", l: "Urgent" }, Medium: { bg: "#EDEFF3", fg: "#3D4453", l: "Medium" }, "For Stock": { bg: "#EDEFF3", fg: "#3D4453", l: "For stock" } };
  const tag = (l: string, bg: string, fg: string) => <Pill key={l} l={l} bg={bg} fg={fg} />;
  const stageTone = (l: ReqLine) =>
    l.step < 0 ? { bg: "#EDEFF3", fg: "#6B7385" } : l.step >= kit.steps.length ? { bg: "#E9F5EE", fg: "#1D7A45" } : l.step <= 1 ? { bg: "#FDF6E7", fg: "#8A5C05" } : l.step >= 3 ? { bg: "#E8F1FD", fg: "#1A5BB5" } : { bg: "#F1ECFF", fg: "#3D14A8" };
  const cardS = card;

  /* ---- the list */
  if (view === "list") {
    const f = s.find.trim().toLowerCase();
    const mine = kit.reqs.filter((r) => r.state === s.tab && (!f || r.no.toLowerCase().includes(f) || r.lines.some((l) => l.item.toLowerCase().includes(f))));
    const n = (t: ReqEntry["tab"]) => kit.reqs.filter((r) => r.state === t).length;
    const tab = (t: ReqEntry["tab"], l: string) => {
      const on = s.tab === t;
      return <Btn key={t} onClick={() => setReq({ tab: t })} aria-pressed={on} style={{ padding: "10px 14px", borderRadius: "18px", border: "none", background: on ? "#6835FB" : "#F1ECFF", color: on ? "#FFFFFF" : "#5223E0", fontSize: "15px", fontWeight: 600, cursor: "pointer", display: "flex", alignItems: "center", gap: "6px" }}>{l}<Span style={{ padding: "0 6px", borderRadius: "10px", lineHeight: "20px", fontSize: "12px", background: on ? "rgba(255,255,255,0.25)" : "#FFFFFF" }}>{n(t)}</Span></Btn>;
    };
    const bar = (lines: ReqLine[]) => {
      const live = lines.filter((l) => l.step >= 0);
      const min = live.length ? Math.min(...live.map((l) => l.step)) : -1;
      return (
        <Div style={{ display: "flex", gap: "4px", marginTop: "12px" }}>
          {kit.steps.map((x, i) => <Span key={x} style={{ flex: 1, height: "5px", borderRadius: "3px", background: min < 0 ? "#EDEFF3" : i < min ? "#6835FB" : i === min ? "#F0B43C" : "#EDEFF3" }} />)}
        </Div>
      );
    };
    return wrap(
      <>
        <Btn onClick={() => startReq()} style={{ ...btn("p", 58), flex: "none" }}>{ic("plus", 22, "#FFFFFF")}Raise a requirement</Btn>
        <Div style={{ height: "48px", minHeight: "48px", boxSizing: "border-box", border: "1.5px solid #DDE1E8", borderRadius: "12px", padding: "0 12px", background: "#FFFFFF", display: "flex", alignItems: "center", gap: "10px" }}>
          {ic("search", 18, "#9BA3B2")}
          <Input value={s.find} onChange={(e) => setReq({ find: String(e.target.value).slice(0, 60) })} placeholder="Search by REQ number or item" aria-label="Search requirements" style={{ flex: 1, minWidth: 0, border: "none", outline: "none", background: "transparent", fontSize: "17px", color: "#1A1E28" }} />
        </Div>
        <Div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>{tab("open", "Open")}{tab("received", "Received")}{tab("cancelled", "Cancelled")}</Div>
        {s.err && errBox(s.err)}
        {mine.length ? mine.map((r) => {
          const pr = PRI[r.priority];
          const shown = r.lines.slice(0, 3);
          const done = r.lines.filter((l) => l.step >= kit.steps.length).length;
          const live = r.lines.filter((l) => l.step >= 0).length;
          return (
            <Btn key={r.no} onClick={() => setReq({ view: "detail", open: r.no, expand: null })} style={{ ...cardS, padding: "14px", textAlign: "left", cursor: "pointer", display: "block", width: "100%" }}>
              <Span style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px" }}>
                <Span style={{ ...mono, fontSize: "15px", fontWeight: 600, color: "#1A1E28" }}>{r.no}</Span>
                <Span style={{ display: "flex", gap: "6px", alignItems: "center" }}>
                  {kit.depts.length > 1 && tag(deptLabel(r.dept), "#F1ECFF", "#3D14A8")}
                  {tag(pr.l, pr.bg, pr.fg)}
                </Span>
              </Span>
              <Span style={{ display: "flex", flexDirection: "column", gap: "8px", marginTop: "10px" }}>
                {shown.map((l) => {
                  const t = stageTone(l);
                  return (
                    <Span key={l.id} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px" }}>
                      <Span style={{ fontSize: "15px", fontWeight: 700, color: "#1A1E28", flex: 1, minWidth: 0 }}>{l.item}<Span style={{ fontWeight: 500, color: "#6B7385" }}>{" · " + qtyW(l.qty, l.unit)}</Span></Span>
                      {tag(l.stage, t.bg, t.fg)}
                    </Span>
                  );
                })}
                {r.lines.length > 3 && <Span style={{ fontSize: "13px", fontWeight: 700, color: "#5223E0" }}>{"+ " + (r.lines.length - 3) + " more"}</Span>}
              </Span>
              {r.state === "open" && bar(r.lines)}
              <Span style={{ display: "flex", justifyContent: "space-between", gap: "8px", marginTop: "10px", fontSize: "13px", color: "#6B7385" }}>
                <Span>{(r.requiredBy ? "Needed by " + reqDayWords(r.requiredBy) : "Raised " + reqDayWords(r.date))}</Span>
                <Span style={{ fontWeight: 700, color: done === live && live ? "#1D7A45" : "#3D4453" }}>{r.state === "cancelled" ? "Cancelled" : done + " of " + live + " received"}</Span>
              </Span>
            </Btn>
          );
        }) : !s.loading && <Div style={{ ...cardS, padding: "20px", fontSize: "15px", lineHeight: "21px", color: "#6B7385", textAlign: "center" }}>{f ? "Nothing matches “" + s.find + "”." : s.tab === "open" ? "Nothing asked for yet. Tap Raise a requirement when the department needs something." : "None in the last 60 days."}</Div>}
        {s.loading && <Div style={{ fontSize: "15px", color: "#6B7385" }}>Loading…</Div>}
      </>,
    );
  }

  /* ---- one requirement, item by item */
  if (view === "detail") {
    const r = kit.reqs.find((x) => x.no === s.open);
    if (!r) return wrap(<Div style={{ ...cardS, padding: "20px", color: "#6B7385" }}>That requirement is no longer on the list.</Div>);
    const pr = PRI[r.priority];
    const where = /godown/i.test(r.godown) ? r.godown : r.godown + " godown";
    const fact = (l: string, v: ReactNode, last?: boolean) => (
      <Div key={l} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "12px", padding: "11px 0", borderBottom: last ? "none" : "1px solid #EDEFF3" }}>
        <Span style={{ fontSize: "15px", color: "#6B7385" }}>{l}</Span>
        <Span style={{ fontSize: "15px", fontWeight: 700, textAlign: "right" }}>{v}</Span>
      </Div>
    );
    const live = r.lines.filter((l) => l.step >= 0);
    const done = live.filter((l) => l.step >= kit.steps.length).length;
    return wrap(
      <>
        <Div style={{ ...cardS, padding: "2px 16px" }}>
          {fact("Needed by", r.requiredBy ? reqDayWords(r.requiredBy) : "—")}
          {fact("How urgent", tag(pr.l, pr.bg, pr.fg))}
          {fact("Raised", reqDayWords(r.date) + (r.by ? " · " + r.by : ""))}
          {fact("Deliver to", where)}
          {fact("Progress", r.state === "cancelled" ? "Cancelled" : done + " of " + live.length + " received", !r.remarks)}
          {!!r.remarks && <Div style={{ padding: "11px 0", fontSize: "15px", lineHeight: "21px", color: "#3D4453" }}><Span style={{ color: "#6B7385" }}>Note · </Span>{r.remarks}</Div>}
        </Div>
        {sectionLabel("Items · " + r.lines.length)}
        {r.lines.map((l) => {
          const t = stageTone(l);
          const open = s.expand === l.id;
          const cur = Math.min(Math.max(l.step, 0), kit.steps.length);
          const facts: [string, string][] = [];
          if (l.po) facts.push(["Purchase order", l.po + (l.vendor ? " · " + l.vendor : "")]);
          else if (l.vendor) facts.push(["Vendor", l.vendor]);
          if (l.received != null) facts.push(["Received", qtyW(l.received, l.unit) + " of " + qtyW(l.qty, l.unit)]);
          return (
            <Div key={l.id} style={{ ...cardS, padding: "14px", display: "flex", flexDirection: "column", gap: "10px" }}>
              <Div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: "8px" }}>
                <Span style={{ flex: 1, minWidth: 0 }}>
                  <Span style={{ display: "block", fontSize: "17px", fontWeight: 700 }}>{l.item}</Span>
                  <Span style={{ display: "block", fontSize: "14px", color: "#6B7385", marginTop: "2px" }}>{"Need " + qtyW(l.qty, l.unit)}</Span>
                </Span>
                {tag(l.stage, t.bg, t.fg)}
              </Div>
              {l.step >= 0 && (
                <Div style={{ display: "flex", gap: "4px" }}>
                  {kit.steps.map((x, i) => <Span key={x} style={{ flex: 1, height: "6px", borderRadius: "3px", background: i < cur ? "#1D7A45" : i === cur ? "#F0B43C" : "#EDEFF3" }} />)}
                </Div>
              )}
              <Div style={{ fontSize: "14px", lineHeight: "20px", color: "#3D4453" }}>{l.next}</Div>
              {!!facts.length && (
                <Div style={{ borderTop: "1px solid #EDEFF3" }}>
                  {facts.map(([a, b], i) => (
                    <Div key={a} style={{ display: "flex", justifyContent: "space-between", gap: "12px", padding: "9px 0", borderBottom: i < facts.length - 1 ? "1px solid #EDEFF3" : "none", fontSize: "14px" }}>
                      <Span style={{ color: "#6B7385" }}>{a}</Span><Span style={{ fontWeight: 700, textAlign: "right" }}>{b}</Span>
                    </Div>
                  ))}
                </Div>
              )}
              {l.step >= 0 && (
                <Btn onClick={() => setReq({ expand: open ? null : l.id })} style={{ background: "none", border: "none", padding: 0, color: "#5223E0", fontSize: "14px", fontWeight: 700, cursor: "pointer", textAlign: "left" }}>{open ? "Hide the steps" : "Show every step"}</Btn>
              )}
              {open && (
                <Div style={{ display: "flex", flexDirection: "column" }}>
                  {kit.steps.map((x, i) => {
                    const isDone = i < l.step || l.step >= kit.steps.length, now = i === l.step;
                    return (
                      <Div key={x} style={{ display: "flex", gap: "12px", alignItems: "stretch" }}>
                        <Div style={{ width: "22px", display: "flex", flexDirection: "column", alignItems: "center" }}>
                          <Span style={{ width: "14px", height: "14px", borderRadius: "50%", marginTop: "3px", flex: "none", background: isDone ? "#1D7A45" : now ? "#FFFFFF" : "#DDE1E8", border: now ? "3px solid #F0B43C" : "none", boxSizing: "border-box" }} />
                          {i < kit.steps.length - 1 && <Span style={{ flex: 1, width: "2px", minHeight: "8px", margin: "2px 0", background: isDone ? "#1D7A45" : "#DDE1E8" }} />}
                        </Div>
                        <Span style={{ paddingBottom: "10px", fontSize: "15px", lineHeight: "20px", fontWeight: isDone || now ? 700 : 500, color: isDone || now ? "#1A1E28" : "#9BA3B2" }}>{x}</Span>
                      </Div>
                    );
                  })}
                </Div>
              )}
              {l.cancel && (l.cancel.ok ? (
                <Btn onClick={() => cancelReqLine(l)} style={{ ...btn("s", 52), color: "#B3261E", border: "1.5px solid #F6CFCF" }}>{"Cancel " + l.item + "…"}</Btn>
              ) : <Div style={{ fontSize: "13px", color: "#6B7385", textAlign: "center" }}>{l.cancel.why}</Div>)}
            </Div>
          );
        })}
      </>,
    );
  }

  /* ---- the answer */
  if (view === "sent" && s.saved) {
    const sv = s.saved;
    return wrap(
      <Div style={{ flex: 1, display: "flex", flexDirection: "column", justifyContent: "center", gap: "14px", padding: "8px" }}>
        <Span style={{ width: "80px", height: "80px", borderRadius: "50%", background: "#E9F5EE", display: "flex", alignItems: "center", justifyContent: "center", alignSelf: "center" }}>{ic("check", 42, "#1D7A45")}</Span>
        <Div style={{ textAlign: "center" }}>
          <Div style={{ fontSize: "26px", lineHeight: "32px", fontWeight: 700 }}>Requirement raised</Div>
          <Div style={{ ...mono, fontSize: "17px", color: "#3D4453", marginTop: "4px" }}>{sv.no + " · " + PRI[s.priority].l + " · by " + reqDayWords(s.requiredBy)}</Div>
        </Div>
        <Div style={{ ...cardS, padding: "6px 16px" }}>
          <Div style={{ fontSize: "12px", fontWeight: 700, letterSpacing: "0.06em", textTransform: "uppercase", color: "#6B7385", padding: "8px 0 4px 0" }}>Items</Div>
          {sv.lines.map((l, i) => (
            <Div key={l.item} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", padding: "10px 0", borderBottom: i < sv.lines.length - 1 ? "1px solid #EDEFF3" : "none" }}>
              <Span style={{ fontSize: "15px", fontWeight: 700 }}>{l.item}</Span>
              <Span style={{ fontSize: "15px", color: "#3D4453" }}>{qtyW(l.qty, l.unit)}</Span>
            </Div>
          ))}
        </Div>
        <Div style={{ ...cardS, padding: "14px 16px" }}>
          <Div style={{ fontSize: "15px", fontWeight: 700, marginBottom: "6px" }}>What happens next</Div>
          {sv.next.map((x) => <Div key={x} style={{ fontSize: "14px", lineHeight: "21px", color: "#3D4453" }}>{x}</Div>)}
        </Div>
        <Btn onClick={() => reqBack()} style={btn("p", 58)}>Done</Btn>
      </Div>,
      undefined,
      undefined,
      true,
    );
  }

  const dept = kit.depts.find((d) => d.key === s.dept) ?? kit.depts[0];
  const itemOf = (id: string) => dept?.items.find((i) => i.id === id);
  const what = s.dept === "filling" ? "cans and drums" : s.dept === "packing" ? "boxes and stationery" : "chemicals";

  /* ---- step 2: when, how urgent, and send */
  if (view === "send") {
    const days: [string, number][] = [["Tomorrow", 1], ["In 2 days", 2], ["In a week", 7]];
    const preset = days.some(([, d]) => reqDay(d) === s.requiredBy);
    const seg = (on: boolean, danger?: boolean): CSSProperties => ({ flex: 1, minWidth: 0, height: "52px", borderRadius: "12px", border: "2px solid " + (on ? (danger ? "#B3261E" : "#6835FB") : "#DDE1E8"), background: on ? (danger ? "#FCECEC" : "#F7F4FF") : "#FFFFFF", color: on ? (danger ? "#B3261E" : "#3D14A8") : "#3D4453", fontSize: "16px", fontWeight: 700, cursor: "pointer", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", lineHeight: "19px" });
    const small = { fontSize: "11px", fontWeight: 600, color: "#6B7385" } as CSSProperties;
    const lbl = (t: string) => <Div style={{ fontSize: "14px", color: "#6B7385", marginBottom: "6px" }}>{t}</Div>;
    const where = /godown/i.test(kit.godown) ? kit.godown : kit.godown + " godown";
    return wrap(
      <>
        <Div style={{ ...cardS, padding: "2px 14px" }}>
          <Div style={{ display: "flex", padding: "10px 0", borderBottom: "1px solid #EDEFF3", fontSize: "12px", fontWeight: 700, letterSpacing: "0.05em", textTransform: "uppercase", color: "#6B7385" }}>
            <Span style={{ flex: 1 }}>Item</Span><Span style={{ width: "90px", textAlign: "right" }}>Need</Span>
          </Div>
          {s.lines.map((l, i) => {
            const it = itemOf(l.itemId);
            return (
              <Div key={l.itemId} style={{ display: "flex", padding: "11px 0", borderBottom: i < s.lines.length - 1 ? "1px solid #EDEFF3" : "none", fontSize: "15px" }}>
                <Span style={{ flex: 1, fontWeight: 700 }}>{it?.name ?? ""}</Span>
                <Span style={{ width: "90px", textAlign: "right", fontWeight: 700 }}>{qtyW(l.need, it?.buyUnit ?? "")}</Span>
              </Div>
            );
          })}
        </Div>
        <Div>{lbl("Needed by")}
          <Div style={{ display: "flex", gap: "6px" }}>
            {days.map(([l, d]) => {
              const v = reqDay(d);
              return <Btn key={l} onClick={() => setReq({ requiredBy: v })} style={seg(s.requiredBy === v)}>{l}<Span style={small}>{reqDayWords(v, true)}</Span></Btn>;
            })}
            <Btn onClick={() => pickReqDay()} style={seg(!preset)}>{preset ? "📅" : reqDayWords(s.requiredBy, true)}<Span style={small}>{preset ? "Pick" : "Picked"}</Span></Btn>
          </Div>
        </Div>
        <Div>{lbl("How urgent?")}
          <Div style={{ display: "flex", gap: "6px" }}>
            {(["Urgent", "Medium", "For Stock"] as const).map((p) => <Btn key={p} onClick={() => setReq({ priority: p })} style={seg(s.priority === p, p === "Urgent")}>{PRI[p].l}</Btn>)}
          </Div>
        </Div>
        <Div>{lbl("Deliver to")}
          <Div style={{ ...cardS, borderRadius: "14px", padding: "12px 14px", display: "flex", justifyContent: "space-between", alignItems: "center" }}><Span style={{ fontSize: "16px", fontWeight: 700 }}>{where}</Span><Span style={{ fontSize: "14px", color: "#6B7385" }}>where you work</Span></Div>
        </Div>
        <Div>{lbl("Note for the office (optional)")}
          <Input multiline value={s.remarks} onChange={(e) => setReq({ remarks: String(e.target.value).slice(0, 1000) })} placeholder="What it is for, or anything the buyer should know" aria-label="Note for the office" style={{ width: "100%", minHeight: "84px", boxSizing: "border-box", border: "1.5px solid #DDE1E8", borderRadius: "12px", padding: "12px", fontSize: "17px", lineHeight: "23px", color: "#1A1E28", background: "#FFFFFF" }} />
        </Div>
        {s.err && errBox(s.err)}
      </>,
      <Btn onClick={() => void sendReq()} style={btn(s.saving ? "off" : "p", 58)}>{s.saving ? "Sending…" : "Raise requirement"}</Btn>,
    );
  }

  /* ---- step 1: pick the items and how much */
  const q = s.q.trim().toLowerCase();
  const items = (dept?.items ?? []).filter((i) => !q || i.name.toLowerCase().includes(q));
  const chosen = new Set(s.lines.map((l) => l.itemId));
  const row = (it: ReqItem) => {
    const l = s.lines.find((x) => x.itemId === it.id);
    return (
      <Div key={it.id} style={{ ...cardS, padding: "12px 14px", display: "flex", alignItems: "center", gap: "12px", border: l ? "2px solid #6835FB" : cardS.border }}>
        <Btn onClick={() => askReqItem(it)} style={{ flex: 1, minWidth: 0, textAlign: "left", background: "none", border: "none", padding: 0, cursor: "pointer" }}>
          <Span style={{ display: "block", fontSize: "16px", fontWeight: 700, color: "#1A1E28" }}>{it.name}</Span>
          {l ? (
            <Span style={{ display: "flex", gap: "6px", flexWrap: "wrap", marginTop: "6px" }}>
              {tag("✓ Need " + qtyW(l.need, it.buyUnit), "#F1ECFF", "#3D14A8")}
            </Span>
          ) : (
            <Span style={{ display: "block", fontSize: "13px", color: "#6B7385", marginTop: "2px" }}>
              {it.how}
              {it.openReq && <Span style={{ color: "#3D14A8", fontWeight: 700 }}>{" · already on " + it.openReq}</Span>}
            </Span>
          )}
        </Btn>
        {l ? (
          <Btn onClick={() => setReq({ lines: s.lines.filter((x) => x.itemId !== it.id) })} style={{ background: "none", border: "none", color: "#B3261E", fontSize: "14px", fontWeight: 700, cursor: "pointer", flex: "none" }}>Remove</Btn>
        ) : (
          <Btn onClick={() => askReqItem(it)} style={{ height: "40px", padding: "0 16px", borderRadius: "12px", border: "1.5px solid #DDE1E8", background: "#FFFFFF", color: "#5223E0", fontSize: "15px", fontWeight: 700, cursor: "pointer", flex: "none", display: "flex", alignItems: "center", gap: "4px" }}>{ic("plus", 16, "#5223E0")}Add</Btn>
        )}
      </Div>
    );
  };
  const sec = (l: string) => sectionLabel(l);
  const onList = items.filter((i) => chosen.has(i.id));
  const recent = items.filter((i) => !chosen.has(i.id) && i.recent);
  const rest = items.filter((i) => !chosen.has(i.id) && !i.recent);
  const asking = s.ask ? itemOf(s.ask.itemId) : null;
  const n = s.lines.length;
  return wrap(
    <>
      <Div style={{ display: "flex", gap: "8px", flexWrap: "wrap", justifyContent: "flex-end" }}>
        {kit.depts.map((d) => {
          const on = d.key === dept?.key;
          return <Btn key={d.key} onClick={() => !on && (n ? showToast("Send or remove the items first — a requirement is for one department", "warn") : setReq({ dept: d.key }))} aria-pressed={on} style={{ padding: "10px 14px", borderRadius: "18px", border: "none", background: on ? "#6835FB" : "#F1ECFF", color: on ? "#FFFFFF" : "#5223E0", fontSize: "15px", fontWeight: 600, cursor: "pointer" }}>{d.label}</Btn>;
        })}
      </Div>
      <Div style={{ height: "48px", minHeight: "48px", boxSizing: "border-box", border: "1.5px solid #DDE1E8", borderRadius: "12px", padding: "0 12px", background: "#FFFFFF", display: "flex", alignItems: "center", gap: "10px" }}>
        {ic("search", 18, "#9BA3B2")}
        <Input value={s.q} onChange={(e) => setReq({ q: String(e.target.value).slice(0, 60) })} placeholder={"Search " + what} aria-label={"Search " + what} style={{ flex: 1, minWidth: 0, border: "none", outline: "none", background: "transparent", fontSize: "17px", color: "#1A1E28" }} />
      </Div>
      {!!onList.length && sec("On this requirement · " + onList.length)}
      {onList.map(row)}
      {!!recent.length && sec("Asked for recently")}
      {recent.map(row)}
      {!!rest.length && sec("All " + what)}
      {rest.map(row)}
      {!items.length && <Div style={{ ...cardS, padding: "20px", fontSize: "15px", lineHeight: "21px", color: "#6B7385", textAlign: "center" }}>{q ? "Nothing matches “" + s.q + "”." : "No " + what + " for " + (dept?.label ?? "this department") + ". The office adds them in ERP → Masters → Raw materials."}</Div>}
    </>,
    <Btn onClick={() => n && setReq({ view: "send", err: null })} style={btn(n ? "p" : "off", 58)}>{n ? "Next · " + n + " item" + (n > 1 ? "s" : "") : "Next · add an item first"}</Btn>,
    asking ? renderReqAsk(asking) : null,
  );
}

export const RequirementScreen = () => <Old draw={renderReq} />;
