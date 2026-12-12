import { Old } from "./legacy";
import type { CSSProperties, ReactNode } from "react";
import type { RtGroup } from "@/lib/factory/types";
import { distanceWords, judgeReach, nearestFirst, pinsOfGodowns, reachMatches } from "@/lib/factory/reach-rules";
import { nf } from "@/lib/factory/rules";
import { Btn, Div, Input, Span } from "../web";
import { Pill, btn, card, mono } from "../kit";
import { askRt, loadRt, markRt, pickRt, rtBack, rtGroup, rtLocate, rtToggle, setRt } from "../logic/reach";
import { get } from "../state/store";
import { ic } from "../art";
import { openDirections } from "../geo";
import { words } from "../logic/floor";

export function renderRt(): ReactNode {
  const st = get(), T = words(), s = st.rt;
  const errBox = (e: { title: string; text: string; fix: string }) => (
    <Div style={{ padding: "14px", borderRadius: "14px", background: "#FCECEC" }}>
      <Div style={{ fontSize: "17px", fontWeight: 700, color: "#B3261E" }}>{e.title}</Div>
      <Div style={{ fontSize: "15px", lineHeight: "22px", color: "#1A1E28", marginTop: "6px" }}>{e.text}</Div>
      <Div style={{ fontSize: "15px", lineHeight: "22px", color: "#1A1E28", marginTop: "6px" }}><Span style={{ fontWeight: 700 }}>What to do: </Span>{e.fix}</Div>
    </Div>
  );
  const banner = (tone: "ok" | "bad" | "warn" | "info", icn: string, title: string, sub: string) => {
    const c = tone === "ok" ? ["#E9F5EE", "#1D7A45"] : tone === "bad" ? ["#FCECEC", "#B3261E"] : tone === "warn" ? ["#FDF6E7", "#8A5C05"] : ["#F1ECFF", "#5223E0"];
    return (
      <Div style={{ ...card, padding: "14px", display: "flex", alignItems: "center", gap: "12px" }}>
        <Span style={{ width: "44px", height: "44px", flex: "none", borderRadius: "50%", background: c[0], display: "flex", alignItems: "center", justifyContent: "center" }}>{ic(icn, 24, c[1])}</Span>
        <Span style={{ flex: 1, minWidth: 0 }}>
          <Span style={{ display: "block", fontSize: "17px", lineHeight: "22px", fontWeight: 700, color: c[1] }}>{title}</Span>
          <Span style={{ display: "block", fontSize: "14px", lineHeight: "20px", color: "#3D4453", marginTop: "2px" }}>{sub}</Span>
        </Span>
      </Div>
    );
  };
  const round = { width: "44px", height: "44px", borderRadius: "50%", border: "none", background: "#F1ECFF", display: "flex", alignItems: "center", justifyContent: "center", cursor: "pointer" } as CSSProperties;
  const g = rtGroup();
  const head = (
    <Div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
      <Btn onClick={() => rtBack()} aria-label={T.back} style={round}>{ic("back", 22, "#5223E0")}</Btn>
      <Span style={{ flex: 1, minWidth: 0 }}>
        <Span style={{ display: "block", fontSize: "20px", fontWeight: 700 }}>{g ? g.name : "Reached transporter"}</Span>
        <Span style={{ display: "block", fontSize: "13px", color: "#6B7385" }}>{g ? (s?.done ? "Marked reached" : "At the transporter's godown") : "Bills on their way to a transporter"}</Span>
      </Span>
      {!g && <Btn onClick={() => { void loadRt(); rtLocate(); }} aria-label="Refresh" style={round}>{ic("sync", 22, "#5223E0")}</Btn>}
    </Div>
  );
  const wrap = (kids: ReactNode) => <Div style={{ flex: 1, minHeight: 0, overflowY: "auto", padding: "16px", display: "flex", flexDirection: "column", gap: "12px" }}>{head}{kids}</Div>;
  if (!s) return wrap(null);
  if (s.err) return wrap(<>{errBox(s.err)}<Btn onClick={() => void loadRt()} style={btn("p", 56)}>Try again</Btn></>);
  if (!s.kit) return wrap(<Div style={{ ...card, padding: "20px", fontSize: "15px", color: "#6B7385", textAlign: "center" }}>Loading the bills…</Div>);
  const kit = s.kit;
  const plural = (n: number, w: string) => nf(n) + " " + w + (n === 1 ? "" : "s");
  const boxesOf = (x: RtGroup) => x.bills.reduce((a, b) => a + (b.boxes ?? 0), 0);

  /* ---- done */
  if (g && s.done) {
    const d = s.done;
    const next = nearestFirst(kit.groups.filter((x) => x.key !== g.key && x.bills.length), s.fix, (x) => pinsOfGodowns(x.godowns)).find((x) => x.distanceM != null) ?? null;
    return wrap(
      <>
        <Div style={{ ...card, padding: "24px 16px", display: "flex", flexDirection: "column", alignItems: "center", gap: "8px", textAlign: "center", border: "2px solid #BFE3CC" }}>
          <Span style={{ width: "72px", height: "72px", borderRadius: "50%", background: "#1D7A45", display: "flex", alignItems: "center", justifyContent: "center" }}>{ic("check", 38, "#FFFFFF")}</Span>
          <Span style={{ fontSize: "22px", lineHeight: "28px", fontWeight: 800 }}>{d.msg}</Span>
          {d.distanceM != null && <Span style={{ fontSize: "14px", fontWeight: 700, color: "#1D7A45", background: "#E9F5EE", borderRadius: "14px", padding: "4px 12px" }}>{"Verified at " + (d.godown ?? "the godown") + " · " + distanceWords(d.distanceM)}</Span>}
          {d.pinned && <Span style={{ fontSize: "14px", lineHeight: "20px", color: "#3D4453" }}>{"The godown's location is saved. Next time anyone marking here is checked against it."}</Span>}
          {!d.marked && <Span style={{ fontSize: "14px", lineHeight: "20px", color: "#3D4453" }}>Nothing more to do — they were marked before you.</Span>}
        </Div>
        {next && (
          <Div style={{ ...card, padding: "14px", display: "flex", alignItems: "center", gap: "12px" }}>
            <Span style={{ flex: 1, minWidth: 0 }}>
              <Span style={{ display: "block", fontSize: "12px", fontWeight: 700, letterSpacing: "0.06em", color: "#6B7385" }}>NEXT NEAREST</Span>
              <Span style={{ display: "block", fontSize: "16px", fontWeight: 700, marginTop: "2px" }}>{next.name}</Span>
              <Span style={{ display: "block", fontSize: "13px", color: "#6B7385" }}>{distanceWords(next.distanceM!) + " · " + plural(next.bills.length, "bill")}</Span>
            </Span>
            <Btn onClick={() => pickRt(next)} style={{ ...btn("p", 48), width: "auto", padding: "0 18px", fontSize: "16px" }}>Go</Btn>
          </Div>
        )}
        <Btn onClick={() => rtBack()} style={btn("s", 54)}>Back to the list</Btn>
      </>,
    );
  }

  /* ---- one transporter: the check */
  if (g) {
    const pins = pinsOfGodowns(g.godowns);
    const j = s.fix ? judgeReach(pins, s.fix, kit) : null;
    const noMaster = !g.transporterId;
    const unpinned = g.godowns.filter((d) => d.lat == null);
    const nSel = s.sel.length;
    let verdict: ReactNode;
    if (s.locErr) verdict = <>{banner("bad", "alert", "Location not found", s.locErr)}<Btn onClick={() => rtLocate()} style={btn("s", 50)}>Try again</Btn></>;
    else if (!s.fix) verdict = banner("info", "pin", "Finding where you are…", "Stand still for a few seconds. Outdoors or near the door works best.");
    else if (noMaster) verdict = banner("warn", "alert", "This transporter is not on the office's list", "It is typed on the bills but has no godown saved, so the phone cannot check you. Send it to the supervisor.");
    else if (j?.kind === "weak") verdict = banner("info", "pin", "Getting an exact fix · ±" + nf(j.accuracyM) + " m", "Needs ±" + j.needM + " m or better. Step outside and stand still.");
    else if (j?.kind === "inside") verdict = banner("ok", "check", "You're at the godown", j.pin.label + " · " + distanceWords(j.distanceM) + " from its pin · GPS ±" + nf(s.fix.accuracyM) + " m");
    else if (j?.kind === "outside") verdict = (
      <>
        {banner("bad", "pin", "You're " + distanceWords(j.distanceM) + " from the godown", "Bills can be marked reached only within " + kit.radiusM + " m of " + j.pin.label + ". Go closer and it updates by itself.")}
        <Btn onClick={() => openDirections(j.pin.lat, j.pin.lng)} style={btn("s", 50)}>{ic("route", 20)}Directions to the godown</Btn>
      </>
    );
    else verdict = banner("warn", "pin", "No location saved for this godown yet", "Stand at the godown gate and save this spot. Everyone after you is checked against it." + (s.fix ? " GPS ±" + nf(s.fix.accuracyM) + " m — good enough to save." : ""));
    const pinForm = !noMaster && j?.kind === "noPin";
    const chip = (id: string, l: string) => {
      const on = s.pinGodown === id;
      return <Btn key={id} onClick={() => setRt({ pinGodown: id })} style={{ height: "44px", padding: "0 14px", borderRadius: "12px", border: "2px solid " + (on ? "#6835FB" : "#DDE1E8"), background: on ? "#F1ECFF" : "#FFFFFF", color: on ? "#5223E0" : "#3D4453", fontSize: "15px", fontWeight: 700, cursor: "pointer" }}>{l}</Btn>;
    };
    const canMark = j?.kind === "inside" && nSel > 0 && !s.saving;
    const canPin = pinForm && s.sure && nSel > 0 && !s.saving;
    const askable = !!s.fix && !s.asked && (noMaster || j?.kind === "outside");
    return wrap(
      <>
        {verdict}
        {pinForm && (
          <Div style={{ ...card, padding: "14px", display: "flex", flexDirection: "column", gap: "10px" }}>
            <Span style={{ fontSize: "12px", fontWeight: 700, letterSpacing: "0.06em", color: "#6B7385" }}>WHICH GODOWN</Span>
            <Div style={{ display: "flex", flexWrap: "wrap", gap: "8px" }}>
              {unpinned.map((d) => chip(d.id, d.label))}
              {chip("new", unpinned.length ? "Another godown" : "Main godown")}
            </Div>
            {s.pinGodown === "new" && unpinned.length > 0 && <Input value={s.pinLabel} onChange={(e) => setRt({ pinLabel: String(e.target.value).slice(0, 80) })} maxLength={80} placeholder="Its name, e.g. Booking office" aria-label="Godown name" style={{ width: "100%", height: "48px", minHeight: "48px", boxSizing: "border-box", border: "1.5px solid #DDE1E8", borderRadius: "12px", padding: "0 12px", fontSize: "17px", color: "#1A1E28", background: "#FFFFFF" }} />}
            <Btn onClick={() => setRt({ sure: !s.sure })} aria-label="I am standing at the godown" style={{ display: "flex", alignItems: "center", gap: "10px", padding: "10px 0", border: "none", background: "none", textAlign: "left", cursor: "pointer" }}>
              <Span style={{ width: "26px", height: "26px", flex: "none", borderRadius: "8px", border: "2px solid " + (s.sure ? "#6835FB" : "#9BA3B2"), background: s.sure ? "#6835FB" : "#FFFFFF", display: "flex", alignItems: "center", justifyContent: "center" }}>{s.sure && ic("check", 18, "#FFFFFF")}</Span>
              <Span style={{ flex: 1, fontSize: "15px", lineHeight: "21px", color: "#1A1E28" }}>{"I am standing at " + g.name + "'s godown"}</Span>
            </Btn>
          </Div>
        )}
        <Div style={{ ...card, padding: "4px 14px" }}>
          <Div style={{ display: "flex", alignItems: "center", padding: "10px 0", borderBottom: "1px solid #EDEFF3" }}>
            <Span style={{ flex: 1, fontSize: "12px", fontWeight: 700, letterSpacing: "0.06em", color: "#6B7385" }}>{"BILLS HANDED OVER · " + nSel + " OF " + g.bills.length}</Span>
            <Btn onClick={() => setRt({ sel: nSel === g.bills.length ? [] : g.bills.map((b) => b.id) })} style={{ border: "none", background: "none", color: "#5223E0", fontSize: "14px", fontWeight: 700, cursor: "pointer", minHeight: "36px" }}>{nSel === g.bills.length ? "None" : "All"}</Btn>
          </Div>
          {g.bills.map((b, i) => {
            const on = s.sel.includes(b.id);
            return (
              <Btn key={b.id} onClick={() => rtToggle(b.id)} aria-label={"Tick " + (b.billNo ?? "order " + b.orderNo)} style={{ width: "100%", display: "flex", alignItems: "center", gap: "12px", padding: "10px 0", border: "none", borderBottom: i === g.bills.length - 1 ? "none" : "1px solid #EDEFF3", background: "none", textAlign: "left", cursor: "pointer" }}>
                <Span style={{ width: "26px", height: "26px", flex: "none", borderRadius: "8px", border: "2px solid " + (on ? "#6835FB" : "#9BA3B2"), background: on ? "#6835FB" : "#FFFFFF", display: "flex", alignItems: "center", justifyContent: "center" }}>{on && ic("check", 18, "#FFFFFF")}</Span>
                <Span style={{ flex: 1, minWidth: 0 }}>
                  <Span style={{ display: "block", ...mono, fontSize: "14px", fontWeight: 600, color: "#5223E0" }}>{b.billNo ?? "Order " + b.orderNo}</Span>
                  <Span style={{ display: "block", fontSize: "14px", color: "#3D4453" }}>{b.party + (b.city ? " · " + b.city : "")}</Span>
                </Span>
                <Span style={{ fontSize: "15px", fontWeight: 700, color: "#1A1E28" }}>{b.boxes == null ? "—" : nf(b.boxes) + (b.boxes === 1 ? " box" : " boxes")}</Span>
              </Btn>
            );
          })}
        </Div>
        {s.refused && errBox(s.refused)}
        {pinForm ? (
          <Btn onClick={() => void markRt(true)} style={btn(canPin ? "p" : "off", 60)}>{s.saving ? "Saving…" : !s.sure ? "Tick that you are at the godown" : "Save location & mark " + plural(nSel, "bill") + " reached"}</Btn>
        ) : (
          <Btn onClick={() => void markRt(false)} style={btn(canMark ? "g" : "off", 60)}>{s.saving ? "Saving…" : j?.kind === "inside" ? "Mark " + plural(nSel, "bill") + " reached" : !s.fix ? "Checking your location…" : "Mark reached (only at the godown)"}</Btn>
        )}
        {s.asked && banner("info", "check", "Sent to the office", s.asked)}
        {askable && !s.asking && (
          <Div style={{ borderTop: "1px solid #DDE1E8", paddingTop: "12px", display: "flex", flexDirection: "column", gap: "8px" }}>
            <Span style={{ fontSize: "15px", fontWeight: 700 }}>Standing at the godown but it says no?</Span>
            <Span style={{ fontSize: "14px", lineHeight: "20px", color: "#6B7385" }}>The saved location may be wrong, or this is a second godown. Send it to the office with where you are — they can move the pin and mark the bills.</Span>
            <Btn onClick={() => setRt({ asking: true })} style={{ ...btn("s", 50), background: "#FDF6E7", color: "#8A5C05", border: "none" }}>Send to supervisor</Btn>
          </Div>
        )}
        {askable && s.asking && (
          <Div style={{ ...card, padding: "14px", display: "flex", flexDirection: "column", gap: "10px" }}>
            <Span style={{ fontSize: "15px", fontWeight: 700 }}>Send to supervisor</Span>
            <Input value={s.note} onChange={(e) => setRt({ note: String(e.target.value).slice(0, 300) })} maxLength={300} placeholder="Anything to add (optional)" aria-label="Note for the office" style={{ width: "100%", height: "48px", minHeight: "48px", boxSizing: "border-box", border: "1.5px solid #DDE1E8", borderRadius: "12px", padding: "0 12px", fontSize: "17px", color: "#1A1E28", background: "#FFFFFF" }} />
            <Btn onClick={() => void askRt()} style={btn(s.saving ? "off" : "p", 54)}>{s.saving ? "Sending…" : "Send with my location"}</Btn>
            <Btn onClick={() => setRt({ asking: false })} style={btn("s", 48)}>Cancel</Btn>
          </Div>
        )}
      </>,
    );
  }

  /* ---- the list, nearest first */
  const all = nearestFirst(kit.groups, s.fix, (x) => pinsOfGodowns(x.godowns));
  const shown = all.filter((x) => reachMatches(s.q, [x.name, ...x.bills.flatMap((b) => [b.billNo ?? "", String(b.orderNo), b.party, b.city ?? ""])]));
  const here = shown.filter((x) => x.distanceM != null && x.distanceM <= kit.radiusM);
  const rest = shown.filter((x) => !here.includes(x));
  const LIMIT = 60;
  const row = (x: (typeof all)[number], near: boolean) => {
    const noPin = !!x.transporterId && !x.godowns.some((d) => d.lat != null);
    return (
      <Btn key={x.key} onClick={() => pickRt(x)} style={{ ...card, padding: "12px 14px", display: "flex", alignItems: "center", gap: "12px", textAlign: "left", cursor: "pointer", border: near ? "2px solid #1D7A45" : card.border }}>
        <Span style={{ width: "58px", flex: "none", textAlign: "center" }}>
          <Span style={{ display: "block", fontSize: "15px", fontWeight: 800, color: near ? "#1D7A45" : "#1A1E28" }}>{x.distanceM == null ? "—" : distanceWords(x.distanceM)}</Span>
          <Span style={{ display: "block", fontSize: "11px", fontWeight: 600, color: "#6B7385" }}>{x.distanceM == null ? "no pin" : "away"}</Span>
        </Span>
        <Span style={{ flex: 1, minWidth: 0 }}>
          <Span style={{ display: "block", fontSize: "16px", lineHeight: "21px", fontWeight: 700 }}>{x.name}</Span>
          <Span style={{ display: "block", fontSize: "13px", color: "#6B7385" }}>{plural(x.bills.length, "bill") + " · " + nf(boxesOf(x)) + " boxes"}</Span>
        </Span>
        {x.asked ? <Pill l="Sent to office" bg="#F1ECFF" fg="#5223E0" /> : noPin ? <Pill l="No pin" bg="#FDF6E7" fg="#8A5C05" /> : !x.transporterId ? <Pill l="Not on list" bg="#FDF6E7" fg="#8A5C05" /> : null}
      </Btn>
    );
  };
  const where = s.locErr ? (
    <Div style={{ ...card, padding: "12px 14px", display: "flex", alignItems: "center", gap: "10px", background: "#FDF6E7", border: "none" }}>
      <Span style={{ flex: 1, fontSize: "14px", lineHeight: "20px", color: "#8A5C05" }}>{s.locErr}</Span>
      <Btn onClick={() => rtLocate()} style={{ ...btn("s", 40), width: "auto", padding: "0 12px", fontSize: "14px" }}>Try again</Btn>
    </Div>
  ) : (
    <Div style={{ fontSize: "13px", color: "#6B7385" }}>{(s.fix ? "Nearest first · GPS ±" + nf(s.fix.accuracyM) + " m" : "Finding where you are…") + " · " + plural(kit.groups.reduce((a, x) => a + x.bills.length, 0), "bill") + " · " + plural(kit.groups.length, "transporter")}</Div>
  );
  return wrap(
    <>
      <Div style={{ height: "48px", borderRadius: "14px", background: "#FFFFFF", border: "1.5px solid #DDE1E8", display: "flex", alignItems: "center", gap: "10px", padding: "0 14px" }}>
        {ic("search", 20, "#6B7385")}
        <Input value={s.q} onChange={(e) => setRt({ q: String(e.target.value).slice(0, 60) })} placeholder="Transporter, bill or customer" aria-label="Search" style={{ flex: 1, height: "44px", border: "none", background: "transparent", fontSize: "16px", color: "#1A1E28", outline: "none" }} />
      </Div>
      {where}
      {!kit.groups.length && <Div style={{ ...card, padding: "20px", fontSize: "15px", lineHeight: "21px", color: "#6B7385", textAlign: "center" }}>Nothing from this godown is on its way to a transporter.</Div>}
      {!!kit.groups.length && !shown.length && <Div style={{ ...card, padding: "20px", fontSize: "15px", color: "#6B7385", textAlign: "center" }}>Nothing matches that.</Div>}
      {!!here.length && <Span style={{ fontSize: "12px", fontWeight: 700, letterSpacing: "0.06em", color: "#1D7A45" }}>YOU ARE HERE</Span>}
      {here.map((x) => row(x, true))}
      {!!here.length && !!rest.length && <Span style={{ fontSize: "12px", fontWeight: 700, letterSpacing: "0.06em", color: "#6B7385", marginTop: "4px" }}>FURTHER AWAY</Span>}
      {rest.slice(0, LIMIT).map((x) => row(x, false))}
      {rest.length > LIMIT && <Div style={{ fontSize: "14px", color: "#6B7385", textAlign: "center", padding: "8px" }}>{nf(rest.length - LIMIT) + " more — search to find them"}</Div>}
    </>,
  );
}

export const ReachScreen = () => <Old draw={renderRt} />;
