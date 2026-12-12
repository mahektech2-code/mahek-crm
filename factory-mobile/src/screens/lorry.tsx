import { Old } from "./legacy";
import type { LorryHalf, Task } from "@/lib/factory/types";
import type { ReactNode } from "react";
import { hhmm } from "@/lib/factory/time";
import { inDept, lorryLeft, lorryName, nf, taskName } from "@/lib/factory/rules";
import { Btn, Div, Input, Span } from "../web";
import type { Feed } from "../model";
import { MsgBox, Pill, btn, card, mono, msg } from "../kit";
import { clearMissed, lorryAsk, lorryDecide, lorryStickered, lorryUnloadBox, openLorry, scansWaiting, setHalf, setLorry } from "../logic/lorry";
import { clearRefusal, loadCount, openScan } from "../logic/scan";
import { floor, myDept, personName } from "../logic/floor";
import { get, set } from "../state/store";
import { ic } from "../art";

/** Home: the transports with goods to load. The only place a transport is chosen. */
export function renderLorries(): ReactNode {
  const db = floor(), me = get().me!;
  if (!me.dispatch || !db.lorries || !inDept(me, myDept(), "dispatch")) return null;
  const list = Object.values(db.lorries).sort((a, b) => Number(!!a.sent) - Number(!!b.sent) || b.late - a.late || (a.due ?? "9999").localeCompare(b.due ?? "9999") || lorryName(a.name).localeCompare(lorryName(b.name)));
  return (
    <Div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
      <Div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", marginTop: "4px" }}>
        <Span style={{ fontSize: "20px", fontWeight: 700 }}>Transports to load</Span>
        <Span style={{ fontSize: "14px", color: "#6B7385" }}>{String(list.filter((l) => !l.sent).length)}</Span>
      </Div>
      {!list.length && <Div style={{ background: "#FFFFFF", border: "1px solid #DDE1E8", borderRadius: "16px", padding: "22px 20px", textAlign: "center", fontSize: "16px", color: "#6B7385" }}>Nothing to load right now. Ready orders show here.</Div>}
      {list.map((l) => {
        const who = l.loader ? (l.loader === me.key ? "you are loading" : personName(l.loader) + " is loading") : "";
        const sub = l.sent ? "Loaded · waiting for the office" : [l.items.length + " item" + (l.items.length > 1 ? "s" : ""), nf(lorryLeft(l)) + " to load", l.late ? l.late + " late" : "", l.name ? "" : "ask the office", who].filter(Boolean).join(" · ");
        return (
          <Btn key={l.key} onClick={() => openLorry(l.key)} style={{ display: "flex", alignItems: "center", gap: "12px", width: "100%", padding: "14px", background: "#FFFFFF", border: "1px solid " + (l.late && !l.sent ? "#F6CFCF" : "#DDE1E8"), borderRadius: "18px", textAlign: "left", cursor: "pointer", opacity: l.sent ? 0.7 : 1 }}>
            <Span style={{ width: "52px", height: "52px", flex: "none", borderRadius: "14px", background: l.sent ? "#E9F5EE" : "#F1ECFF", display: "flex", alignItems: "center", justifyContent: "center" }}>{ic(l.sent ? "check" : "truck", 28, l.sent ? "#1D7A45" : "#6835FB")}</Span>
            <Span style={{ flex: 1, minWidth: 0 }}>
              <Span style={{ display: "block", fontSize: "18px", lineHeight: "23px", fontWeight: 700, color: l.name ? "#1A1E28" : "#8A5C05" }}>{lorryName(l.name)}</Span>
              <Span style={{ display: "block", fontSize: "14px", lineHeight: "19px", color: l.late && !l.sent ? "#B3261E" : "#6B7385", marginTop: "2px" }}>{sub}</Span>
            </Span>
            <Span style={{ fontSize: "17px", fontWeight: 700, whiteSpace: "nowrap" }}>{nf(l.loaded) + "/" + nf(l.target)}</Span>
            {ic("chev", 22)}
          </Btn>
        );
      })}
    </Div>
  );
}

/** The Load step of a lorry: one scan button, progress, and the items — every order's goods added up. */
export function stepLorry(t: Task): ReactNode {
  const st = get(), db = floor(), l = db.lorries?.[t.item!], b = st.lorry.board;
  if (!l) return <MsgBox m={msg("Nothing left to load for this transport. The office may have sent it already.", "info")} />;
  const pct = Math.round((Math.min(l.loaded, l.target) / Math.max(1, l.target)) * 100);
  const pending = (b?.overrides ?? []).filter((o) => o.status === "Pending").length;
  return (
    <Div style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
      <Btn onClick={() => openScan("load")} style={{ ...btn("p", 60), display: "flex", alignItems: "center", justifyContent: "center", gap: "10px" }}>{ic("qr", 26, "#FFFFFF")}{lorryStickered() ? "Scan box and sticker" : "Scan a box or lot label"}</Btn>
      {renderLorryStatus(t.item!, false)}
      {st.lorry.missedOpen && !st.scan && renderMissed(t.item!, true)}
      {lorryStickered() && <MsgBox m={msg("Orders with QR dispatch stickers: scan each box and the dispatch sticker on it, either one first.", "info")} />}
      <Div>
        <Div style={{ display: "flex", justifyContent: "space-between", gap: "8px" }}>
          <Span style={{ fontSize: "16px", fontWeight: 700 }}>{nf(l.loaded) + " of " + nf(l.target) + " loaded"}</Span>
          <Span style={{ fontSize: "14px", color: "#6B7385" }}>{l.items.length + " item" + (l.items.length > 1 ? "s" : "")}</Span>
        </Div>
        <Div style={{ height: "12px", borderRadius: "6px", background: "#EDEFF3", marginTop: "8px", overflow: "hidden" }}>
          <Div style={{ height: "12px", width: pct + "%", borderRadius: "6px", background: l.loaded >= l.target ? "#1D7A45" : "#6835FB" }} />
        </Div>
      </Div>
      <Div style={{ ...card, padding: "4px 14px" }}>
        {l.items.map((i, n) => {
          const done = i.loaded >= i.target;
          const sub = [done ? "All on" : i.byLot ? "No box labels: scan the lot label" : i.late ? "Late" : i.orders > 1 ? i.orders + " orders" : "", i.notBilled && !done ? "not billed yet" : ""].filter(Boolean).join(" · ");
          return (
            <Div key={i.sku} style={{ display: "flex", alignItems: "center", gap: "10px", padding: "12px 0", borderTop: n ? "1px solid #F3F4F7" : "none" }}>
              <Span style={{ width: "28px", height: "28px", flex: "none", borderRadius: "50%", background: done ? "#E9F5EE" : "#F7F8FA", display: "flex", alignItems: "center", justifyContent: "center" }}>{done ? ic("check", 16, "#1D7A45") : null}</Span>
              <Span style={{ flex: 1, minWidth: 0 }}>
                <Span style={{ display: "block", fontSize: "16px", lineHeight: "21px", fontWeight: 700 }}>{i.label}</Span>
                {!!sub && <Span style={{ display: "block", fontSize: "13px", lineHeight: "18px", marginTop: "2px", color: done ? "#1D7A45" : i.late ? "#B3261E" : "#6B7385" }}>{sub}</Span>}
              </Span>
              <Span style={{ fontSize: "16px", fontWeight: 700, whiteSpace: "nowrap", color: done ? "#1D7A45" : "#1A1E28" }}>{nf(Math.min(i.loaded, i.target)) + " / " + nf(i.target) + " " + i.unit}</Span>
            </Div>
          );
        })}
      </Div>
      {!!b?.stickers?.length && (
        <Div style={{ ...card, padding: "4px 14px" }}>
          <Div style={{ fontSize: "15px", fontWeight: 700, padding: "12px 0 6px 0" }}>Dispatch stickers</Div>
          {b.stickers.map((x) => {
            const done = x.loaded >= x.total;
            const left = x.missing.length > 8 ? x.missing.slice(0, 8).join(", ") + " +" + (x.missing.length - 8) : x.missing.join(", ");
            return (
              <Div key={x.orderNo} style={{ display: "flex", alignItems: "center", gap: "10px", padding: "11px 0", borderTop: "1px solid #F3F4F7" }}>
                <Span style={{ width: "28px", height: "28px", flex: "none", borderRadius: "50%", background: done ? "#E9F5EE" : "#F7F8FA", display: "flex", alignItems: "center", justifyContent: "center" }}>{done ? ic("check", 16, "#1D7A45") : null}</Span>
                <Span style={{ flex: 1, minWidth: 0 }}>
                  <Span style={{ display: "block", fontSize: "16px", lineHeight: "21px", fontWeight: 700 }}>{"Order " + x.orderNo + (x.party ? " · " + x.party : "")}</Span>
                  <Span style={{ display: "block", fontSize: "13px", lineHeight: "18px", marginTop: "2px", color: done ? "#1D7A45" : "#8A5C05" }}>{done ? "Every sticker is on" : "Still off: " + left}</Span>
                </Span>
                <Span style={{ fontSize: "16px", fontWeight: 700, whiteSpace: "nowrap", color: done ? "#1D7A45" : "#1A1E28" }}>{x.loaded + " / " + x.total}</Span>
              </Div>
            );
          })}
        </Div>
      )}
      <Btn onClick={() => setLorry({ on: true })} style={{ display: "flex", alignItems: "center", gap: "10px", width: "100%", minHeight: "56px", padding: "12px 14px", background: "#FFFFFF", border: "1px solid #DDE1E8", borderRadius: "16px", textAlign: "left", cursor: "pointer" }}>
        <Span style={{ flex: 1, fontSize: "16px", fontWeight: 700 }}>{"On the lorry (" + (b?.boxes.length ?? 0) + ")"}</Span>
        {pending > 0 && <Span style={{ fontSize: "13px", fontWeight: 700, color: "#8A5C05" }}>{pending + " override" + (pending > 1 ? "s" : "") + " waiting"}</Span>}
        {ic("chev", 22)}
      </Btn>
      {!!l.loader && l.loader !== st.me!.key && <MsgBox m={msg(personName(l.loader) + " is loading this lorry too. Your scans add to the same job.", "info")} />}
    </Div>
  );
}

/** The boxes on the lorry, with Take off, and the overrides — opened from the Load step, not a step of its own. */
export function renderLorryOn(): ReactNode {
  const st = get(), f = st.flow!, b = st.lorry.board, dec = st.lorry.decline;
  const close = () => setLorry({ on: false, decline: null });
  return (
    <Div style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column", background: "#F7F8FA" }}>
      <Div style={{ flex: "none", background: "#FFFFFF", borderBottom: "1px solid #EDEFF3", padding: "6px 12px 12px 12px", display: "flex", alignItems: "center", gap: "8px" }}>
        <Btn onClick={close} aria-label="Back" style={{ width: "48px", height: "48px", borderRadius: "50%", border: "none", background: "#F7F8FA", display: "flex", alignItems: "center", justifyContent: "center", cursor: "pointer", flex: "none" }}>{ic("back", 24)}</Btn>
        <Span style={{ flex: 1, minWidth: 0 }}>
          <Span style={{ display: "block", fontSize: "13px", color: "#6B7385" }}>{"Loading · " + taskName(floor(), f.task)}</Span>
          <Span style={{ display: "block", fontSize: "20px", lineHeight: "26px", fontWeight: 700 }}>On the lorry</Span>
        </Span>
      </Div>
      <Div style={{ flex: 1, minHeight: 0, overflowY: "auto", padding: "14px 16px 20px 16px", display: "flex", flexDirection: "column", gap: "12px" }}>
        <Div style={{ ...card, padding: "4px 14px" }}>
          <Div style={{ fontSize: "15px", fontWeight: 700, padding: "12px 0 6px 0" }}>{"Boxes (" + (b?.boxes.length ?? 0) + ")"}</Div>
          {!b?.boxes.length && <Div style={{ fontSize: "15px", color: "#6B7385", padding: "6px 0 14px 0" }}>Nothing scanned on yet.</Div>}
          {(b?.boxes ?? []).map((x) => (
            <Div key={x.id} style={{ display: "flex", alignItems: "center", gap: "10px", padding: "10px 0", borderTop: "1px solid #F3F4F7" }}>
              <Span style={{ flex: 1, minWidth: 0 }}>
                <Span style={{ display: "block", ...mono, fontSize: "14px", fontWeight: 600 }}>{x.id}</Span>
                <Span style={{ display: "block", fontSize: "13px", color: "#6B7385" }}>{x.sku + " · lot " + x.lot + (x.sticker ? " · sticker " + x.sticker : "")}</Span>
              </Span>
              <Btn onClick={() => void lorryUnloadBox(x.id)} style={{ height: "40px", padding: "0 14px", borderRadius: "20px", border: "none", background: "#FCECEC", color: "#B3261E", fontSize: "14px", fontWeight: 700, cursor: "pointer", flex: "none" }}>Take off</Btn>
            </Div>
          ))}
        </Div>
        <Div style={{ ...card, padding: "4px 14px" }}>
          <Div style={{ fontSize: "15px", fontWeight: 700, padding: "12px 0 6px 0" }}>Overrides</Div>
          {!b?.overrides.length && <Div style={{ fontSize: "15px", color: "#6B7385", padding: "6px 0 14px 0" }}>None asked for.</Div>}
          {(b?.overrides ?? []).map((o) => {
            const can = !!b?.canDecide && o.status === "Pending" && !o.mine;
            const tone = o.status === "Approved" || o.status === "Used" ? "#1D7A45" : o.status === "Declined" ? "#B3261E" : "#8A5C05";
            return (
              <Div key={o.id} style={{ padding: "10px 0", borderTop: "1px solid #F3F4F7" }}>
                <Div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                  <Span style={{ flex: 1, minWidth: 0, ...mono, fontSize: "14px", fontWeight: 600 }}>{o.unit}</Span>
                  <Span style={{ fontSize: "13px", fontWeight: 700, color: tone }}>{o.status === "Pending" ? "Waiting" : o.status}</Span>
                </Div>
                <Div style={{ fontSize: "14px", lineHeight: "20px", color: "#3D4453", marginTop: "2px" }}>{o.scanned + " in place of " + o.ordered}</Div>
                <Div style={{ fontSize: "13px", lineHeight: "18px", color: "#6B7385", marginTop: "2px" }}>{"“" + o.reason + "” — " + (o.by ?? "—")}</Div>
                {o.status === "Approved" && <Div style={{ fontSize: "13px", lineHeight: "18px", color: "#1D7A45", marginTop: "2px" }}>{"Approved" + (o.decidedBy ? " by " + o.decidedBy : "") + ". Scan the box again to put it on."}</Div>}
                {o.status === "Declined" && <Div style={{ fontSize: "13px", lineHeight: "18px", color: "#B3261E", marginTop: "2px" }}>{"Declined" + (o.decidedBy ? " by " + o.decidedBy : "") + (o.note ? ": " + o.note : "")}</Div>}
                {o.status === "Pending" && o.mine && <Div style={{ fontSize: "13px", lineHeight: "18px", color: "#6B7385", marginTop: "2px" }}>You asked for this one; somebody else decides it.</Div>}
                {can && dec?.id === o.id && <Input multiline value={dec.note} onChange={(e) => setLorry({ decline: { id: o.id, note: String(e.target.value).slice(0, 300) } })} placeholder="Why it is declined" aria-label="Why it is declined" style={{ width: "100%", minHeight: "64px", boxSizing: "border-box", marginTop: "8px", border: "1.5px solid #DDE1E8", borderRadius: "12px", padding: "10px 12px", fontSize: "16px", lineHeight: "22px", color: "#1A1E28", background: "#FFFFFF" }} />}
                {can && (
                  <Div style={{ display: "flex", gap: "8px", marginTop: "8px" }}>
                    <Btn onClick={() => void lorryDecide(o.id, false)} style={{ ...btn("s", 46), flex: 1 }}>Decline</Btn>
                    <Btn onClick={() => void lorryDecide(o.id, true)} style={{ ...btn("p", 46), flex: 1 }}>Approve</Btn>
                  </Div>
                )}
              </Div>
            );
          })}
        </Div>
      </Div>
      <Div style={{ flex: "none", background: "#FFFFFF", borderTop: "1px solid #EDEFF3", padding: "10px 16px 16px 16px" }}>
        <Btn onClick={close} style={btn("s", 56)}>Back to loading</Btn>
      </Div>
    </Div>
  );
}

/**
 * Half a pair, over the camera: which of the two is read, which is wanted
 * next, and a way to drop it — the wrong box picked up is put down, not
 * forced through.
 */
export function renderHalf(h: LorryHalf): ReactNode {
  const step = (on: boolean, done: boolean, label: string): ReactNode => (
    <Span style={{ display: "flex", alignItems: "center", gap: "6px", padding: "5px 10px", borderRadius: "14px", fontSize: "14px", fontWeight: 700, background: done ? "rgba(255,255,255,0.22)" : on ? "#FFFFFF" : "rgba(255,255,255,0.10)", color: on && !done ? "#6835FB" : "#FFFFFF" }}>
      {done ? ic("check", 15, "#FFFFFF") : null}
      {label}
    </Span>
  );
  const boxFirst = h.kind === "box";
  return (
    <Div key={h.code} style={{ flex: "none", margin: "0 12px 4px 12px", borderRadius: "18px", background: "#6835FB", color: "#FFFFFF", padding: "12px 14px 14px 16px", position: "relative", zIndex: 2, animation: "fx-up 160ms cubic-bezier(0.2,0,0.2,1)" }}>
      <Div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
        {step(boxFirst, boxFirst, "Box")}
        <Span style={{ opacity: 0.7 }}>{ic("chev", 16, "#FFFFFF")}</Span>
        {step(!boxFirst, !boxFirst, "Dispatch sticker")}
        <Span style={{ flex: 1 }} />
        <Btn onClick={() => setHalf(null)} style={{ height: "36px", padding: "0 14px", borderRadius: "18px", border: "1.5px solid rgba(255,255,255,0.5)", background: "transparent", color: "#FFFFFF", fontSize: "14px", fontWeight: 700, cursor: "pointer" }}>Cancel</Btn>
      </Div>
      <Div style={{ fontSize: "21px", lineHeight: "27px", fontWeight: 800, marginTop: "10px" }}>{h.says}</Div>
      <Div style={{ ...mono, fontSize: "14px", fontWeight: 600, marginTop: "2px", opacity: 0.85 }}>{(boxFirst ? "Box " : "Sticker ") + h.code}</Div>
    </Div>
  );
}

/** The last box that went on, as a band over the camera: green on, amber already on. It stays until the next scan replaces it. */
export function renderFeed(fd: Feed): ReactNode {
  const ok = fd.tone === "ok", bad = fd.tone === "bad", count = loadCount();
  return (
    <Div key={fd.at} style={{ flex: "none", margin: "0 12px 4px 12px", borderRadius: "18px", overflow: "hidden", background: ok ? "#1D7A45" : bad ? "#B3261E" : "#B77B08", color: "#FFFFFF", padding: "12px 16px", position: "relative", zIndex: 2, animation: "fx-up 160ms cubic-bezier(0.2,0,0.2,1)" }}>
      <Div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
        <Span style={{ flex: 1, minWidth: 0, fontSize: "22px", lineHeight: "28px", fontWeight: 800 }}>{(ok ? "✓ " : bad ? "✕ " : "↺ ") + fd.title}</Span>
        {!!count && <Span style={{ flex: "none", fontSize: "15px", fontWeight: 800, background: "rgba(255,255,255,0.18)", borderRadius: "12px", padding: "4px 10px" }}>{count}</Span>}
      </Div>
      <Div style={{ ...mono, fontSize: "14px", fontWeight: 600, marginTop: "2px", opacity: 0.9 }}>{fd.code}</Div>
      <Div style={{ fontSize: "15px", lineHeight: "21px", marginTop: "4px" }}>{fd.text}</Div>
    </Div>
  );
}

/** Scans that came in behind a refusal: said, so nobody believes they were counted. */
export function droppedNote(n: number): ReactNode {
  return <Div style={{ marginTop: "10px", padding: "12px 14px", borderRadius: "12px", background: "#FCECEC", color: "#B3261E", fontSize: "15px", lineHeight: "22px", fontWeight: 700 }}>{n + (n === 1 ? " scan after this one was" : " scans after this one were") + " not counted. Scan " + (n === 1 ? "it" : "them") + " again."}</Div>;
}

/** The answer to a scan on the lorry, shown big over the camera. */
export function renderLorryRes(): ReactNode {
  const dropped = get().scan?.dropped ?? 0;
  const r = get().lorry.res!;
  const col = r.tone === "ok" ? "#1D7A45" : r.tone === "warn" ? "#B77B08" : "#B3261E";
  const ov = r.override ?? [];
  return (
    <Div style={{ position: "absolute", left: 0, right: 0, top: 0, bottom: 0, background: "rgba(14,16,22,0.55)", display: "flex", flexDirection: "column", justifyContent: "flex-end", zIndex: 6 }}>
      <Div style={{ width: "100%", background: "#FFFFFF", color: "#1A1E28", borderRadius: "26px 26px 0 0", overflow: "hidden" }}>
        <Div style={{ background: col, color: "#FFFFFF", padding: "14px 18px", fontSize: "20px", lineHeight: "26px", fontWeight: 800 }}>{(r.tone === "ok" ? "✓ " : r.tone === "warn" ? "↺ " : "✕ ") + r.title}</Div>
        <Div style={{ padding: "14px 18px 20px 18px" }}>
          <Div style={{ ...mono, fontSize: "13px", color: "#6B7385" }}>{r.code}</Div>
          <Div style={{ fontSize: "17px", lineHeight: "24px", marginTop: "6px" }}>{r.text}</Div>
          {!!r.fix && <Div style={{ marginTop: "12px", padding: "12px 14px", borderRadius: "12px", background: "#F7F8FA", fontSize: "15px", lineHeight: "22px" }}><Span style={{ fontWeight: 700 }}>What to do: </Span>{r.fix}</Div>}
          {!!dropped && droppedNote(dropped)}
          <Div style={{ display: "flex", gap: "10px", marginTop: "16px" }}>
            {ov.length > 0 && <Btn onClick={() => setLorry({ ask: { code: r.code, items: ov, sku: ov.length === 1 ? ov[0].sku : null, reason: "", busy: false, err: "" } })} style={{ ...btn("s", 58), flex: 1 }}>Ask for an override</Btn>}
            <Btn onClick={() => clearRefusal()} style={{ ...btn("p", 58), flex: 1 }}>{r.tone === "bad" ? "OK, scan next" : "Scan next"}</Btn>
          </Div>
        </Div>
      </Div>
    </Div>
  );
}

/** Asking for an override: which item still short on this lorry the box goes in place of, and why. */
/**
 * What is still on the phone and what was not counted, for one lorry. On the
 * camera it is one dark strip that never covers the viewfinder; tapping the
 * red half opens the list over it.
 */
export function renderLorryStatus(key: string, dark: boolean): ReactNode {
  const st = get(), left = scansWaiting(key), missed = st.lorry.missed.filter((m) => m.key === key);
  if (!left && !missed.length) return null;
  const offline = st.net === "offline";
  return (
    <Div style={{ flex: "none", display: "flex", gap: "8px", margin: dark ? "0 12px 4px 12px" : 0, position: "relative", zIndex: 2 }}>
      {left > 0 && (
        <Span style={{ flex: 1, display: "flex", alignItems: "center", gap: "6px", padding: "8px 12px", borderRadius: "14px", fontSize: "14px", fontWeight: 700, background: dark ? "rgba(255,255,255,0.10)" : "#F3F4F7", color: dark ? "#C2C8D2" : "#3D4453" }}>
          {ic("sync", 16, dark ? "#C2C8D2" : "#3D4453")}
          {left + (offline ? " saved on phone · no network" : " sending…")}
        </Span>
      )}
      {missed.length > 0 && (
        <Btn onClick={() => setLorry({ missedOpen: true })} style={{ flex: 1, height: "40px", padding: "0 12px", borderRadius: "14px", border: "none", background: "#B3261E", color: "#FFFFFF", fontSize: "14px", fontWeight: 800, cursor: "pointer" }}>
          {missed.length + " not counted — see"}
        </Btn>
      )}
    </Div>
  );
}

/** The not-counted list: each label, why, and what to do — and one tap once they are set aside. */
export function renderMissed(key: string, inline = false): ReactNode {
  const missed = get().lorry.missed.filter((m) => m.key === key);
  const close = () => setLorry({ missedOpen: false });
  const body = (
      <Div style={inline ? { ...card, padding: "16px", display: "flex", flexDirection: "column", gap: "10px" } : { width: "100%", maxHeight: "92%", overflowY: "auto", background: "#FFFFFF", color: "#1A1E28", borderRadius: "26px 26px 0 0", padding: "18px 18px 20px 18px", display: "flex", flexDirection: "column", gap: "10px" }}>
        <Div style={{ fontSize: "20px", lineHeight: "26px", fontWeight: 800 }}>{missed.length + " not counted"}</Div>
        <Div style={{ fontSize: "15px", lineHeight: "21px", color: "#3D4453" }}>These are NOT on the lorry's count. Take them off or keep them aside.</Div>
        {missed.map((m) => (
          <Div key={m.id} style={{ border: "1px solid #F6CFCF", background: "#FCECEC", borderRadius: "14px", padding: "12px 14px" }}>
            <Div style={{ display: "flex", justifyContent: "space-between", gap: "8px" }}>
              <Span style={{ fontSize: "16px", fontWeight: 800, color: "#B3261E" }}>{m.title}</Span>
              <Span style={{ fontSize: "12px", color: "#6B7385", whiteSpace: "nowrap" }}>{(m.late ? "office · " : "") + hhmm(new Date(m.at))}</Span>
            </Div>
            <Div style={{ ...mono, fontSize: "13px", color: "#3D4453", marginTop: "2px" }}>{m.code}</Div>
            {!!m.text && <Div style={{ fontSize: "14px", lineHeight: "20px", marginTop: "4px" }}>{m.text}</Div>}
            {!!m.fix && <Div style={{ fontSize: "14px", lineHeight: "20px", marginTop: "2px", fontWeight: 700 }}>{m.fix}</Div>}
            {!!m.override?.length && (
              <Btn onClick={() => setLorry({ missedOpen: false, ask: { code: m.code, items: m.override!, sku: m.override!.length === 1 ? m.override![0].sku : null, reason: "", busy: false, err: "" } })} style={{ ...btn("s", 44), marginTop: "8px" }}>Ask for an override</Btn>
            )}
          </Div>
        ))}
        <Div style={{ display: "flex", gap: "10px", marginTop: "4px" }}>
          <Btn onClick={close} style={{ ...btn("s", 56), flex: 1 }}>Close</Btn>
          <Btn onClick={() => clearMissed(key)} style={{ ...btn("p", 56), flex: 2 }}>All set aside</Btn>
        </Div>
      </Div>
  );
  if (inline) return body;
  return <Div style={{ position: "absolute", left: 0, right: 0, top: 0, bottom: 0, background: "rgba(14,16,22,0.55)", display: "flex", flexDirection: "column", justifyContent: "flex-end", zIndex: 7 }}>{body}</Div>;
}

export function renderLorryAsk(): ReactNode {
  const a = get().lorry.ask!;
  return (
    <Div style={{ position: "absolute", left: 0, right: 0, top: 0, bottom: 0, background: "rgba(14,16,22,0.55)", display: "flex", flexDirection: "column", justifyContent: "flex-end", zIndex: 7 }}>
      <Div style={{ width: "100%", maxHeight: "92%", overflowY: "auto", background: "#FFFFFF", color: "#1A1E28", borderRadius: "26px 26px 0 0", padding: "18px 18px 20px 18px", display: "flex", flexDirection: "column", gap: "10px" }}>
        <Div style={{ fontSize: "20px", lineHeight: "26px", fontWeight: 800 }}>Ask for an override</Div>
        <Div style={{ ...mono, fontSize: "13px", color: "#6B7385" }}>{a.code}</Div>
        <Div style={{ fontSize: "15px", fontWeight: 700 }}>In place of which item?</Div>
        {a.items.map((i) => (
          <Btn key={i.sku} onClick={() => setLorry({ ask: { ...a, sku: i.sku, err: "" } })} style={{ display: "flex", alignItems: "center", width: "100%", minHeight: "52px", padding: "10px 12px", borderRadius: "14px", border: a.sku === i.sku ? "2px solid #6835FB" : "1px solid #DDE1E8", background: a.sku === i.sku ? "#F1ECFF" : "#FFFFFF", textAlign: "left", cursor: "pointer", fontSize: "16px", fontWeight: 600 }}>{i.label}</Btn>
        ))}
        <Div style={{ fontSize: "15px", fontWeight: 700, marginTop: "4px" }}>Why must this box go?</Div>
        <Input multiline value={a.reason} onChange={(e) => setLorry({ ask: { ...a, reason: String(e.target.value).slice(0, 500), err: "" } })} placeholder="Who agreed, and what the customer was told" aria-label="Why must this box go" style={{ width: "100%", minHeight: "84px", boxSizing: "border-box", border: "1.5px solid #DDE1E8", borderRadius: "12px", padding: "12px", fontSize: "17px", lineHeight: "23px", color: "#1A1E28", background: "#FFFFFF" }} />
        {!!a.err && <Div style={{ fontSize: "14px", lineHeight: "20px", color: "#B3261E", fontWeight: 600 }}>{a.err}</Div>}
        <Div style={{ display: "flex", gap: "10px", marginTop: "6px" }}>
          <Btn onClick={() => setLorry({ ask: null })} style={{ ...btn("s", 58), flex: 1 }}>Cancel</Btn>
          <Btn onClick={() => void lorryAsk()} style={{ ...btn(a.busy ? "off" : "p", 58), flex: 2 }}>{a.busy ? "Asking…" : "Request override"}</Btn>
        </Div>
      </Div>
    </Div>
  );
}

/** A box scanned on Home that more than one lorry needs: the one time a transport is asked about again. */
export function renderLorryPick(): ReactNode {
  const p = get().lorry.pick!;
  const go = (key: string) => {
    setLorry({ pick: null });
    set({ scan: null });
    openLorry(key, p.code);
  };
  return (
    <Div style={{ position: "absolute", left: 0, right: 0, top: 0, bottom: 0, background: "rgba(14,16,22,0.55)", display: "flex", flexDirection: "column", justifyContent: "flex-end", zIndex: 6 }}>
      <Div style={{ width: "100%", background: "#FFFFFF", color: "#1A1E28", borderRadius: "26px 26px 0 0", padding: "18px 18px 20px 18px", display: "flex", flexDirection: "column", gap: "10px" }}>
        <Span style={{ display: "flex" }}><Pill l="Found" bg="#E9F5EE" fg="#1D7A45" /></Span>
        <Div style={{ fontSize: "20px", lineHeight: "25px", fontWeight: 700 }}>{p.name}</Div>
        <Div style={{ ...mono, fontSize: "13px", color: "#6B7385" }}>{p.code}</Div>
        <Div style={{ fontSize: "15px", fontWeight: 700, marginTop: "4px" }}>Load onto</Div>
        {p.lorries.map((l) => (
          <Btn key={l.key} onClick={() => go(l.key)} style={{ display: "flex", alignItems: "center", gap: "10px", width: "100%", minHeight: "56px", padding: "10px 12px", borderRadius: "14px", border: "1px solid #DDE1E8", background: "#FFFFFF", textAlign: "left", cursor: "pointer" }}>
            <Span style={{ flex: 1, minWidth: 0 }}>
              <Span style={{ display: "block", fontSize: "16px", fontWeight: 700 }}>{lorryName(l.name)}</Span>
              <Span style={{ display: "block", fontSize: "13px", color: "#6B7385" }}>{"needs " + nf(l.need) + " more of this"}</Span>
            </Span>
            <Span style={{ fontSize: "14px", fontWeight: 700, color: "#5223E0" }}>Load →</Span>
          </Btn>
        ))}
        <Btn onClick={() => setLorry({ pick: null })} style={{ ...btn("s", 56), marginTop: "6px" }}>OK</Btn>
      </Div>
    </Div>
  );
}

export const Lorries = () => <Old draw={renderLorries} />;
