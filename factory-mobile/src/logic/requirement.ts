import type { ReqItem, ReqLine } from "@/lib/factory/types";
import { NotReceived, trouble, call } from "../api";
import { type ReqEntry, mintReqKey } from "../model";
import { get, set } from "../state/store";
import { showToast } from "./floor";

/* ============================================================ purchase requirement
 * The in-charge asks the office to buy what the department needs: the item
 * and how much. Nothing is counted on the way — the purchase goes straight
 * to its method in the ERP (lib/factory/purchase.ts).
 */
export function openReq() {
  const blank: ReqEntry = { loading: true, err: null, kit: null, view: "list", tab: "open", dept: null, q: "", lines: [], requiredBy: "", priority: "Medium", remarks: "", key: "", saving: false, saved: null, open: null, ask: null, expand: null, find: "" };
  set({ sheet: null, route: "req", req: blank }, () => void loadReq());
}

/** Merges onto the LATEST requirement state, like `setQc`. */
export function setReq(p: Partial<ReqEntry>) {
  set((st) => (st.req ? { req: { ...st.req, ...p } } : null));
}

export async function loadReq() {
  if (!get().req) return;
  setReq({ loading: true, err: null });
  try {
    const r = await call("reqKit");
    if (r.ok) set((st) => (st.req ? { req: { ...st.req, loading: false, kit: r, dept: st.req.dept ?? r.depts[0]?.key ?? null } } : null));
    else setReq({ loading: false, err: { title: r.title, text: r.text, fix: r.fix } });
  } catch (e) {
    setReq({ loading: false, err: trouble(e, { title: "No network", text: "The requirements could not be loaded.", fix: "Check the Wi-Fi and tap Try again. A requirement needs the network, so it is never raised twice." }) });
    if (!(e instanceof NotReceived)) throw e;
  }
}

/** A date `days` after the kit's today, as YYYY-MM-DD. */
export function reqDay(days: number): string {
  const d = new Date((get().req?.kit?.today ?? "") + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + days);
  const two = (n: number) => (n < 10 ? "0" : "") + n;
  return d.getUTCFullYear() + "-" + two(d.getUTCMonth() + 1) + "-" + two(d.getUTCDate());
}

/** "Thu 16 Oct" for a YYYY-MM-DD; `short` drops the month: "Thu 16". */
export function reqDayWords(iso: string | null, short?: boolean): string {
  if (!iso) return "";
  const d = new Date(iso + "T00:00:00Z");
  const DOW = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"], MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  return DOW[d.getUTCDay()] + " " + d.getUTCDate() + (short ? "" : " " + MON[d.getUTCMonth()]);
}

export function startReq() {
  const s = get().req;
  if (!s?.kit) return;
  setReq({ view: "pick", lines: [], q: "", requiredBy: reqDay(2), priority: "Medium", remarks: "", key: mintReqKey(), saved: null, err: null, ask: null, dept: s.dept ?? s.kit.depts[0]?.key ?? null });
}

/** Tap Add (or an item already added): how much to buy. */
export function askReqItem(it: ReqItem) {
  const have = get().req?.lines.find((l) => l.itemId === it.id);
  setReq({ ask: { itemId: it.id, need: have ? String(have.need) : "" } });
}

/** The quick amounts and the − / + step for how an item is bought. */
export function reqQuick(it: ReqItem): { step: number; quick: number[]; hint: string } {
  if (it.buyUnit === "Pcs") return { step: 100, quick: [100, 250, 500, 1000], hint: "Shortcuts follow how this item is bought." };
  return { step: 200, quick: [200, 400, 600, 1000], hint: "Drum = 200 " + (it.buyUnit === "Kg" ? "kg" : "L") + ". Shortcuts follow how this item is bought." };
}

export function addReqLine() {
  const s = get().req, a = s?.ask;
  if (!s || !a) return;
  const need = Number(a.need);
  if (!Number.isFinite(need) || need <= 0) return showToast("Enter how much to buy", "warn");
  const line = { itemId: a.itemId, need };
  const lines = s.lines.some((l) => l.itemId === a.itemId) ? s.lines.map((l) => (l.itemId === a.itemId ? line : l)) : s.lines.concat([line]);
  setReq({ lines, ask: null, err: null });
}

export function pickReqDay() {
  const days = Array.from({ length: 28 }, (_, i) => reqDay(i));
  set({
    sheet: {
      type: "tiles", title: "Needed by", sub: "Pick the day the department needs it in hand.",
      groups: [{ cols: 4, items: days.map((d) => ({ l: reqDayWords(d, true), sub: reqDayWords(d).split(" ").pop(), v: d })) }],
      pick: (v) => { set({ sheet: null }); setReq({ requiredBy: v }); },
    },
  });
}

export async function sendReq() {
  const s = get().req;
  if (!s?.dept || s.saving || !s.lines.length) return;
  setReq({ saving: true, err: null });
  try {
    const r = await call("reqRaise", { key: s.key, dept: s.dept, requiredBy: s.requiredBy, priority: s.priority, remarks: s.remarks.trim() || null, lines: s.lines });
    if (r.ok) {
      setReq({ saving: false, saved: r, view: "sent" });
      return;
    }
    setReq({ saving: false, err: { title: r.title, text: r.text, fix: r.fix } });
  } catch (e) {
    setReq({ saving: false, err: trouble(e, { title: "No network", text: "The requirement is not sent yet. It is still on this screen.", fix: "Check the Wi-Fi and press Raise requirement again — it will not be raised twice." }) });
    if (!(e instanceof NotReceived)) throw e;
  }
}

export function cancelReqLine(l: ReqLine) {
  set({
    sheet: {
      type: "reason", title: "Cancel " + l.item + "?", sub: "The office stops buying it. Say why.", danger: true, okL: "Cancel item",
      reasons: ["Not needed any more", "Asked for by mistake", "Wrong quantity — raising a new one", "Found stock in another godown"],
      done: (reason) => void doCancelReq(l.id, reason),
    },
  });
}

export async function doCancelReq(id: string, reason: string) {
  set({ sheet: null });
  try {
    const r = await call("reqCancel", id, reason);
    if (!r.ok) return showToast(r.error, "warn");
    showToast(r.msg);
    void loadReq();
  } catch (e) {
    showToast("No network — nothing was cancelled", "warn");
    if (!(e instanceof NotReceived)) throw e;
  }
}

export function reqBack() {
  const s = get().req;
  if (!s) return set({ route: "more" });
  if (s.ask) return setReq({ ask: null });
  if (s.view === "send") return setReq({ view: "pick", err: null });
  if (s.view === "pick" && s.lines.length)
    return set({ sheet: { type: "reason", title: "Leave this requirement?", sub: "The items you added are not sent.", reasons: ["Yes, leave it"], okL: "Leave", danger: true, done: () => set({ sheet: null, req: { ...s, view: "list", lines: [] } }) } });
  if (s.view === "pick" || s.view === "detail") return setReq({ view: "list", open: null, err: null });
  if (s.view === "sent") return setReq({ view: "list", saved: null }), void loadReq();
  set({ route: "more", req: null });
}

/** The new-requirement steps take the whole screen, as the design draws them: no header bar, no tabs. */
export function reqFullScreen(): boolean {
  const s = get().req;
  return get().route === "req" && !!s && (s.view === "pick" || s.view === "send" || s.view === "sent" || s.view === "detail");
}
