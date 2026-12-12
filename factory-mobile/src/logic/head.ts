import type { FactoryData, Proc } from "@/lib/factory/types";
import type { State } from "../model";
import { call } from "../api";
import { floor, showToast, taskById } from "./floor";
import { msg } from "../kit";
import { set } from "../state/store";

/* ================================================================ the head */
export function decideReview(it: FactoryData["review"][number], act: string, i: number) {
  const reasons = i
    ? ["Count again on the floor", "Wrong lot or product", "Not enough information", "Other — I will call the team"]
    : ["Checked on the floor — correct", "Raw material was different", "Machine issue, already fixed", "Agreed with the team"];
  const ask = (helpers?: string[]) =>
    set({
      sheet: {
        type: "reason",
        title: act,
        sub: it.title + " · " + it.task + ". Your reason is saved in the history.",
        reasons,
        okL: act,
        danger: !!i && /Reject|Decline|re-check/.test(act),
        done: async (r) => {
          set({ busy: true });
          try {
            const res = await call("decide", it.id, act, i, r, helpers);
            if (!res.ok) return showToast(res.error);
            set({ sheet: null, db: res.data });
            showToast(act + " · saved in history");
          } catch {
            showToast("No network. Try again when it is back.");
          } finally {
            set({ busy: false });
          }
        },
      },
    });
  /* "Add helper" names the helper first — a decision with nobody in it would close the item and fix nothing. */
  if (it.kind === "attribution" && i === 0) {
    const t = taskById(it.task);
    return set({ sheet: { type: "people", role: "helpers", multi: true, sel: [], area: t?.proc ?? "", onDone: (sel) => (sel.length ? ask(sel) : showToast("Choose who helped")) } });
  }
  ask();
}

export async function headCall(p: Promise<{ ok: true; data: FactoryData; msg: string } | { ok: false; error: string }>, then?: (data: FactoryData) => void) {
  set({ busy: true });
  try {
    const r = await p;
    if (!r.ok) return showToast(r.error);
    set({ db: r.data });
    then?.(r.data);
    if (r.msg) showToast(r.msg);
  } catch {
    showToast("No network. Try again when it is back.");
  } finally {
    set({ busy: false });
  }
}

export function defaultAsg(proc: Proc): NonNullable<State["asg"]> {
  const db = floor();
  const item =
    proc === "mixing" ? (Object.keys(db.sfg).find((k) => db.sfg[k].recipe.length) ?? "")
    : proc === "filling" ? (Object.keys(db.sku)[0] ?? "")
    : (Object.keys(db.box)[0] ?? "");
  return { proc, item, qty: proc === "mixing" ? 1 : proc === "filling" ? 600 : 50, due: "14:00" };
}
