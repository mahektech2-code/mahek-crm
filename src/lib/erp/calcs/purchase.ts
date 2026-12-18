import { roundedTotal } from "@/lib/bill-round";
import { fmt, n, registerCalc } from "../calc";
import { lotNumber, netWeight, purchaseFigures, transportCostPaise, transportModeByLabel } from "../engines/purchase";
import { poLineFigures } from "../engines/purchase-flow";

/* ---------------------------------------------------------------------------
 * The purchase forms' derived fields. The server recomputes each on save from
 * the same engine; these show the figure before it is.
 * ------------------------------------------------------------------------- */

const map = (data: Record<string, unknown>, k: string) => (data[k] ?? {}) as Record<string, unknown>;

/* The item's purchase unit — what the requirement, its quotations, the PO and the register all count it in. */
/* A requirement names its item on each line, or — editing one item — in the header. */
const reqItem = (h: Record<string, string>, l: Record<string, string>) => l.item || h.item || "";

registerCalc("requisitions.unit", ({ h, l, data }) => (reqItem(h, l) ? String(map(data, "unitOf")[reqItem(h, l)] ?? "") : ""));

/* CHECK PURCHASE RULE: where this requirement will go, read off the item master. */
registerCalc("requisitions.rule", ({ h, l, data }) => (reqItem(h, l) ? String(map(data, "ruleOf")[reqItem(h, l)] ?? "") : ""));

/* The same, in the two or three words a table row has room for. */
registerCalc("requisitions.ruleShort", ({ h, l, data }) => (reqItem(h, l) ? String(map(data, "ruleShortOf")[reqItem(h, l)] ?? "") : ""));

type Lot = { lot: string; godown: string; qty: number; unit: string };

/* A table row's stock: what this godown holds, and how much sits elsewhere. */
registerCalc("requisitions.stockShort", ({ h, l, data }) => {
  const item = reqItem(h, l);
  if (!item) return "";
  const lots = (map(data, "stockOf")[item] ?? []) as Lot[];
  const unit = lots[0]?.unit ?? "";
  const here = lots.filter((x) => x.godown === h.godown).reduce((a, x) => a + x.qty, 0);
  const there = lots.filter((x) => x.godown !== h.godown).reduce((a, x) => a + x.qty, 0);
  if (!here && !there) return "None";
  return [here ? `${fmt(here, 3)} ${unit} here` : "None here", there ? `${fmt(there, 3)} elsewhere` : ""].filter(Boolean).join(" · ");
});

/* What raising this requirement will set in motion, item by item. */
registerCalc("requisitions.summary", ({ lines, data }) => {
  const shortOf = map(data, "ruleShortOf");
  const picked = lines.filter((x) => x.item);
  if (!picked.length) return "";
  const by = new Map<string, number>();
  picked.forEach((x) => {
    const r = String(shortOf[x.item] ?? "").split(" · ")[0] || "Unknown item";
    by.set(r, (by.get(r) ?? 0) + 1);
  });
  const parts = [...by].map(([r, c]) => `${c} ${r.toLowerCase()}`);
  return `ok:${picked.length} item${picked.length === 1 ? "" : "s"} on one requirement · ${parts.join(" · ")}. Each item then goes its own way: a direct purchase picks a vendor, a quotation item links the PO number the Quotation manager made, and a buyer-decision item does either.`;
});

registerCalc("purchaseOrders.number", ({ h }) => (h.poNo ? h.poNo : "Next PO number, on save"));
registerCalc("purchaseOrders.item", ({ l, data }) => {
  if (!l.requirement) return "";
  return String(map(data, "itemOf")[l.requirement] ?? "");
});
registerCalc("purchaseOrders.unit", ({ l, data }) => (l.requirement ? String(map(data, "unitOf")[l.requirement] ?? "") : ""));

function poLine(l: Record<string, string>) {
  const qty = n(l.qty);
  const rate = n(l.rate);
  if (qty == null || rate == null || Number.isNaN(qty) || Number.isNaN(rate)) return null;
  return poLineFigures({ quantity: qty, ratePaise: Math.round(rate * 100), gstBp: Math.round((n(l.gst) ?? 0) * 100) });
}

registerCalc("purchaseOrders.amount", ({ l }) => {
  const f = poLine(l);
  return f ? `₹${fmt(f.totalPaise / 100)} (₹${fmt(f.amountPaise / 100)} + GST ₹${fmt(f.gstPaise / 100)})` : "";
});

registerCalc("purchaseOrders.summary", ({ h, lines }) => {
  const figs = lines.map(poLine);
  if (!figs.some(Boolean)) return "";
  const total = figs.reduce((a, f) => a + (f?.totalPaise ?? 0), 0) + Math.round((n(h.freight) ?? 0) * 100);
  return `ok:PO total ₹${fmt(total / 100)} with GST${n(h.freight) ? " and freight" : ""} · it goes for approval on save, and only an approved PO is sent and received against.`;
});

/* A receipt started from the item names its PO on each line; the PO form names it once in the header. */
registerCalc("inward.supplier", ({ h, lines, data }) => {
  const po = h.po || lines.find((l) => l.po)?.po;
  return po ? String(map(data, "supplierOf")[po] ?? "") : "The PO's vendor";
});
registerCalc("inward.pending", ({ h, l, data }) => {
  const po = l.po || h.po;
  return po && l.poLine ? String(map(data, "pendingOf")[`${po}|${l.poLine}`] ?? "") : "";
});
registerCalc("register.pending", ({ h, data }) => (h.po && h.poLine ? String(map(data, "pendingOf")[`${h.po}|${h.poLine}`] ?? "") : ""));

registerCalc("inward.pr", ({ h }) => (h.prFixed ? h.prFixed : "Next PR number, on save"));

/*
 * The item's stock, lot by lot, at the godown asking — then the total, then
 * what the other godowns hold, since a transfer may answer the need sooner
 * than a purchase. One line each.
 */
registerCalc("requisitions.onHand", ({ h, l, data }) => {
  const item = reqItem(h, l);
  if (!item) return "";
  const lots = ((map(data, "stockOf")[item] ?? []) as Lot[]).slice();
  const here = lots.filter((l) => l.godown === h.godown).sort((a, b) => b.qty - a.qty);
  const there = lots.filter((l) => l.godown !== h.godown);
  const unit = lots[0]?.unit ?? "";
  const lines: string[] = [];
  if (!here.length) lines.push(h.godown ? `None at ${h.godown}` : "Pick a godown");
  else {
    here.forEach((l) => lines.push(`Lot ${l.lot} · ${fmt(l.qty, 3)} ${l.unit}`));
    if (here.length > 1) lines.push(`Total · ${fmt(here.reduce((a, l) => a + l.qty, 0), 3)} ${unit}`);
  }
  const elsewhere = new Map<string, number>();
  there.forEach((l) => elsewhere.set(l.godown, (elsewhere.get(l.godown) ?? 0) + l.qty));
  if (elsewhere.size)
    lines.push(`Elsewhere · ${[...elsewhere].sort((a, b) => b[1] - a[1]).map(([g, q]) => `${g} ${fmt(q, 3)} ${unit}`).join(", ")}`);
  return lines.join("\n");
});

registerCalc("inward.unit", ({ l, data }) => {
  if (!l.item) return "";
  if (l.type === "Box") return "Pcs";
  return String(map(data, "unitOf")[l.item] ?? "");
});

/* A naked chemical came loose: no drums to count or weigh, and its quantity is typed. */
const isNaked = (l: Record<string, string>) => l.type === "Chemical" && l.drumOwner === "Naked";
const byScale = (l: Record<string, string>, data: Record<string, unknown>) => ((map(data, "qtyBy")[l.item] ?? []) as string[]).includes("scale");

registerCalc("inward.hasDrums", ({ l }) => (l.type === "Chemical" && !isNaked(l) ? "yes" : ""));
registerCalc("inward.isNaked", ({ l }) => (isNaked(l) ? "yes" : ""));
registerCalc("inward.scaled", ({ l, data }) => (byScale(l, data) && !isNaked(l) ? "yes" : ""));
registerCalc("inward.typed", ({ l, data }) => {
  const by = (map(data, "qtyBy")[l.item] ?? []) as string[];
  return by.includes("typed") || (by.includes("scale") && isNaked(l)) ? "yes" : "";
});

registerCalc("inward.net", ({ l }) => {
  const net = netWeight(n(l.weight), n(l.drums), n(l.emptyDrum));
  if (net != null) return `${fmt(net, 3)} kg`;
  if (n(l.weight) && n(l.drums) != null && n(l.emptyDrum) != null) return "The empty drums weigh as much as the load — check the scale";
  return "Weight with drum − drums × empty drum weight";
});

/*
 * WHAT THIS LINE DOES TO THE PO (0357). The quantity arriving — the scale's net
 * for a kg chemical, else what was typed — against what the PO line still
 * expects. Nothing here refuses: "more" draws the extra's choice, "less" asks
 * whether more is coming. The server works the same figures out again on save.
 */
function arriving(l: Record<string, string>): number | null {
  /* Weights typed before somebody chose Naked are not this line's quantity. */
  const net = isNaked(l) ? null : netWeight(n(l.weight), n(l.drums), n(l.emptyDrum));
  if (net != null && net > 0) return net;
  const q = n(l.qty);
  return q != null && !Number.isNaN(q) && q > 0 ? q : null;
}
function inwardGap({ h, l, data }: { h: Record<string, string>; l: Record<string, string>; data: Record<string, unknown> }) {
  const po = l.po || h.po;
  if (!po || !l.poLine) return null;
  const pending = map(data, "pendingQtyOf")[`${po}|${l.poLine}`] as number | undefined;
  const qty = arriving(l);
  if (pending == null || qty == null) return null;
  const gap = Math.round((qty - pending) * 1000) / 1000;
  return { gap, po: po.split(" · ")[0], rate: String(map(data, "rateOf")[`${po}|${l.poLine}`] ?? ""), unit: String(map(data, "unitOf")[l.item] ?? "") };
}
registerCalc("inward.gap", (x) => (inwardGap(x)?.gap ? "yes" : ""));
registerCalc("inward.isMore", (x) => ((inwardGap(x)?.gap ?? 0) > 0 ? "yes" : ""));
registerCalc("inward.isLess", (x) => ((inwardGap(x)?.gap ?? 0) < 0 ? "yes" : ""));
registerCalc("inward.diff", (x) => {
  const g = inwardGap(x);
  if (!g?.gap) return "";
  const qty = `${fmt(Math.abs(g.gap), 3)}${g.unit ? ` ${g.unit}` : ""}`;
  const rate = g.rate ? `, at ${g.rate}` : ", at the PO line's rate";
  return g.gap > 0
    ? `${qty} more than ${g.po} still expects. Added to the PO as a correction line${rate}, unless you choose to leave the PO as it is.`
    : `${qty} less than ${g.po} still expects. If nothing more is coming, a correction line takes it off the PO${rate}.`;
});

registerCalc("inward.testing", ({ l, data }) => {
  if (!l.item) return "";
  const tests = (map(data, "testsOf")[l.item] ?? []) as string[];
  return tests.length ? `Yes · ${tests.join(", ")}` : "No · goes straight to the register";
});

registerCalc("testing.tests", ({ h, data }) => {
  if (!h.line) return "";
  const tests = (map(data, "testsOf")[h.line] ?? []) as string[];
  return tests.length ? tests.join(", ") : "None";
});

function figures(h: Record<string, string>, data: Record<string, unknown>) {
  const density = n(h.density) ?? ((map(data, "densityOf")[h.item] as number | null) ?? null);
  const rate = n(h.rate);
  return purchaseFigures({
    quantity: n(h.qty) ?? 0,
    unit: h.unit || "Litre",
    ratePaise: rate == null || Number.isNaN(rate) ? null : Math.round(rate * 100),
    density,
    feedAdjustedLitre: n(h.feedLitre) ?? 0,
    feedAdjustedAmountPaise: Math.round((n(h.feedAmount) ?? 0) * 100),
    gstBp: Math.round((n(h.gst) ?? 18) * 100),
    drums: n(h.drums),
  });
}

registerCalc("register.lot", ({ h, data }) => {
  const viaPo = h.po && map(data, "partyOfPo")[h.po] != null;
  if ((!h.supplier && !viaPo) || !h.item) return "";
  const party = String(viaPo ? map(data, "partyOfPo")[h.po] : (map(data, "partyCode")[h.supplier] ?? ""));
  const item = String(map(data, "itemCode")[h.item] ?? "");
  const pr = n(h.pr);
  if (pr == null || Number.isNaN(pr)) return `${party}${item} + the next PR number`;
  return lotNumber(party, item, pr);
});

registerCalc("register.litres", ({ h, data }) => {
  if (!n(h.qty)) return "";
  if (h.unit === "Kg" && !n(h.density) && !map(data, "densityOf")[h.item]) return "Needs a density";
  return fmt(figures(h, data).inLitre, 0);
});

registerCalc("register.available", ({ h, data }) => (n(h.qty) ? fmt(figures(h, data).availableLitres, 0) : ""));

registerCalc("register.final", ({ h, data }) => {
  const f = figures(h, data);
  if (f.finalPaise == null) return "Enter a rate";
  return `₹${fmt(roundedTotal(f.finalPaise) / 100)}`;
});

registerCalc("register.summary", ({ h, data }) => {
  const f = figures(h, data);
  if (!n(h.qty)) return "";
  return f.finalPaise == null || f.finalPaise <= 0
    ? `warn:No rate yet — this lot will not reach stock until a rate above zero is entered.`
    : `ok:Posts ${fmt(f.availableLitres, 0)} to stock at the chosen godown.`;
});

/* Transport and other inward cost, once per PR (see erp_pr_costs). */
function inwardCosts(h: Record<string, string>, data: Record<string, unknown>) {
  const mode = transportModeByLabel(h.transportMode);
  if (!mode) return null;
  const rupees = (v: string | undefined) => {
    const x = n(v);
    return x == null || Number.isNaN(x) ? null : Math.round(x * 100);
  };
  const ratePerKmPaise = Number(data.ratePerKmPaise ?? 0);
  const transport = transportCostPaise({ mode, billedPaise: rupees(h.transportCost), km: n(h.km), ratePerKmPaise });
  return { mode, transport, other: rupees(h.otherCost) ?? 0, ratePerKmPaise };
}

registerCalc("inward.ownCost", ({ h, data }) => {
  const c = inwardCosts(h, data);
  if (!c) return "";
  if (!c.ratePerKmPaise) return "No approved ₹/KM rate yet — an admin sets it in ERP settings";
  if (c.transport == null) return `Kilometres × ₹${fmt(c.ratePerKmPaise / 100)} a km`;
  return `₹${fmt(c.transport / 100)} · ${fmt(n(h.km) ?? 0, 1)} km × ₹${fmt(c.ratePerKmPaise / 100)}`;
});

registerCalc("inward.landing", ({ h, data }) => {
  const c = inwardCosts(h, data);
  if (!c || c.transport == null) return "";
  const total = c.transport + c.other;
  if (!total) return "No transport or other cost — landing cost is the material cost.";
  return `₹${fmt(total / 100)} to add to the material cost, shared across the items by value once their rates are in.`;
});

/* What a scrap sale comes to, shown before it is saved; the server works it out again. */
registerCalc("scrap.total", ({ h }) => {
  const q = n(h.quantity), r = n(h.rate);
  return q == null || r == null || Number.isNaN(q) || Number.isNaN(r) ? "" : `₹${fmt(q * r)}`;
});
