import type { FactoryData, LoadBoard } from "@/lib/factory/types";
import { myDepts, resolveScan } from "@/lib/factory/rules";
import type { BoxOk } from "../model";
import { NotReceived, call } from "../api";
import { beep } from "../beep";
import { fed, refreshSoon } from "./scan";
import { floor, showToast } from "./floor";
import { get, set } from "../state/store";
import { setD } from "./job";

/* ================================================================ loading boxes */

/** The order's boxes from the ERP, and the lots' loaded counts set from them — the server's count, never the phone's. */
export function applyBoard(board: LoadBoard | null, data?: FactoryData | null, allocatedNow = false) {
  if (data) set({ db: data });
  set({ board });
  const f = get().flow;
  if (!board || !f || f.task.proc !== "dispatch" || f.task.order !== board.order) return;
  const db = data ?? floor();
  const allocated = new Set((db.orders[board.order]?.lines ?? []).flatMap((ln) => ln.alloc.map((a) => a[0])));
  /* A scan that allocated its lot has not reached the phone's copy of the order yet: every lot with a box on the order is the order's. */
  const counted = Object.keys(board.perLot).filter((lot) => allocatedNow || allocated.has(lot));
  if (!counted.length) return;
  setD((z) => {
    z.loads = { ...(z.loads ?? {}) };
    for (const lot of counted) z.loads[lot] = board.perLot[lot];
  });
}

export async function refreshBoard() {
  const order = get().flow?.task.order;
  if (!order || get().net === "offline") return;
  try {
    applyBoard(await call("loadBoard", order));
  } catch {
    /* The list fills in on the next box scanned. */
  }
}

/** A box label: on the lorry it is loaded onto the order; from the home scan it is looked up. */
export async function scanBoxLabel(code: string) {
  const sc = get().scan;
  if (!sc) return;
  const fail = (title: string, text: string, fix: string) => set({ scan: { ...sc, res: { ok: false, code, title, text, fix } } });
  try {
    if (sc.purpose === "home") {
      beep("heard");
      const r = await call("boxInfo", code);
      if (!r.ok) return fail(r.title, r.text, r.fix);
      const ok: BoxOk = { ok: true, code, kind: "box", name: "Box label", text: r.line, facts: [] };
      return set({ scan: { ...sc, res: ok } });
    }
    const order = get().flow?.task.order;
    if (!order) return fail("No order open", "Open the order you are loading first.", "Go back to your work and open the order.");
    beep("heard");
    const r = await call("scanBox", order, code);
    if (r.board) applyBoard(r.board, r.ok ? r.data : null, r.ok && !!r.stale);
    if (!r.ok && r.repeat) return fed("warn", code, "Already loaded — not counted again", r.text);
    if (!r.ok) return fail(r.title, r.text, r.fix);
    if (r.stale) refreshSoon();
    fed("ok", code, "Box loaded", r.message);
  } catch (e) {
    if (!(e instanceof NotReceived)) throw e;
    fail("No network", "This box is not counted yet.", "Check the Wi-Fi, then scan the same box again. It will not be counted twice.");
  }
}

/**
 * A lot label the order was not given: the ERP's dispatch desk judges it and,
 * where it is the right stock, allocates it to the order there and then —
 * the office does not give lots first any more. Then it is loaded like any
 * lot the order carries.
 */
export async function allocateLot(code: string, manual?: boolean) {
  const sc = get().scan, order = get().flow?.task.order;
  if (!sc || !order) return;
  const fail = (title: string, text: string, fix: string) => set({ scan: { ...sc, res: { ok: false, code, title, text, fix } } });
  try {
    beep("heard");
    const r = await call("scanBox", order, code);
    if (r.board) applyBoard(r.board, r.ok ? r.data : null);
    if (!r.ok) return fail(r.title, r.text, r.fix);
    const st = get(), db = r.data ?? floor();
    const res = resolveScan(code, { db, purpose: "load", meta: sc.meta, area: st.me?.head ? "head" : st.me?.area, areas: st.me && !st.me.head ? myDepts(st.me) : undefined, task: st.flow?.task, d: st.flow?.d });
    set({ scan: { ...sc, res: { ...res, manual: !!manual } } });
  } catch (e) {
    if (!(e instanceof NotReceived)) throw e;
    fail("No network", "This lot is not given to the order yet.", "Check the Wi-Fi, then scan the same label again.");
  }
}

export async function takeOffBox(id: string) {
  const order = get().flow?.task.order;
  if (!order) return;
  const before = get().board;
  try {
    const r = await call("unloadBox", order, id);
    if (r.board) applyBoard(r.board);
    if (r.ok) {
      /* A lot whose last box came off is not loaded any more. */
      const gone = Object.keys(before?.perLot ?? {}).filter((lot) => r.board.perLot[lot] == null);
      if (gone.length) setD((z) => { for (const lot of gone) if (z.loads && z.loads[lot] != null) z.loads[lot] = null; });
      showToast(r.message);
    } else showToast(r.title + ". " + r.fix);
  } catch {
    showToast("No network. The box is still on the order — try again when it is back.");
  }
}
