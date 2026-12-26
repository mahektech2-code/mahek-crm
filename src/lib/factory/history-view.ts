import { nf } from "./rules";
import type { HistoryMade, HistoryWork } from "./types";

/* What My history's four tabs say, shared by the web page and the phone app so
   the two cannot word one day differently. PURE and client-safe. */

export type HistoryTab = "mixing" | "filling" | "packing" | "transport";
export const HISTORY_TABS: [HistoryTab, string][] = [["mixing", "Mixing"], ["filling", "Filling"], ["packing", "Packing"], ["transport", "Transport"]];

export const madeOn = (w: HistoryWork, tab: HistoryTab): HistoryMade[] => w.made.filter((m) => m.proc === tab);
export const boxesLoaded = (w: HistoryWork) => w.orders.reduce((a, o) => a + o.boxes.length, 0);
export const tabCount = (w: HistoryWork, tab: HistoryTab) => (tab === "transport" ? boxesLoaded(w) : madeOn(w, tab).length);

/** The tab a day opens on: the first with something in it. */
export const firstTab = (w: HistoryWork): HistoryTab => HISTORY_TABS.find(([t]) => tabCount(w, t) > 0)?.[0] ?? "mixing";

const boxWords = (n: number) => nf(n) + (n === 1 ? " box" : " boxes");

/** The figure at the head of a tab. Cans and drums are not added to each other. */
export function tabTotal(w: HistoryWork, tab: HistoryTab): [string, string] {
  if (tab === "transport") return ["Boxes loaded", boxWords(boxesLoaded(w))];
  const by = new Map<string, number>();
  for (const m of madeOn(w, tab)) by.set(m.unit, (by.get(m.unit) ?? 0) + m.qty);
  const sum = [...by].map(([unit, n]) => nf(n) + " " + unit).join(" · ");
  const [label, zero] = tab === "mixing" ? ["Total made", "0 L"] : tab === "filling" ? ["Total filled", "0 cans"] : ["Total packed", "0 boxes"];
  return [label, sum || zero];
}

export const EMPTY_TAB: Record<HistoryTab, string> = {
  mixing: "Nothing mixed.",
  filling: "Nothing filled.",
  packing: "Nothing packed.",
  transport: "No boxes loaded.",
};
