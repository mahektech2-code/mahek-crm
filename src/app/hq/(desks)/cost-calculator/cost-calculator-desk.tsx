"use client";

import * as React from "react";
import { C, EASE, Hov, Icon } from "../../(command)/ui";
import { TitleBlock } from "../../(command)/chrome";
import { useToast } from "@/components/ui/toast";
import { CardGrid } from "@/components/ui/card-grid";
import { cleanDecimal, parseRupees, rupeesFromPaise } from "@/lib/format";
import {
  calculate,
  keepContributionPrice,
  keepMarginPrice,
  priceForMargin,
  priceForProfit,
  versionName,
  type Band,
  type CalcInput,
  type MarginBands,
  type RecipeUnit,
  type SkuResult,
} from "@/lib/engines/cost-calculator";
import type {
  CostProduct,
  CostSnapshot,
  HistoryRow,
  MaterialOption,
  ProductOption,
  SnapshotInput,
} from "@/lib/services/cost-calculator-service";
import type { CustomerHit } from "@/lib/price-list-views";
import {
  customerRatesAction,
  findCustomersAction,
  loadProductAction,
  openVersionAction,
  saveCalculationAction,
} from "@/lib/actions/cost-calculator";

/* ---------------------------------------------------------------------------
 * THE COST CALCULATOR DESK — the canvas "Cost Calculator — HQ", in the
 * Command Centre's furniture, sections in the PRD's approved order:
 *
 *   1 Product · 2 Recipe/BOM · 3 SKU packing · 4 Other costs ·
 *   4A the view switch · 5 the selected table · 6 Suggested price ·
 *   7 Order summary · 8 Customer · 9 Save and history
 *
 * Every box holds the TEXT somebody typed (a box derived from its figure
 * eats "30." before the 5 arrives); figures are read from the text through
 * `parseRupees` and added up by `calculate`, the engine the server saves with.
 * Nothing on this screen writes to the ERP: the one write is a new version.
 * ------------------------------------------------------------------------- */

type Source = "invoice" | "list" | "none" | "manual" | null;

type LineState = {
  materialId: string;
  name: string;
  unit: RecipeUnit;
  density: number | null;
  erpQty: number | null;
  erpRatePaise: number | null;
  rateDate: string | null;
  lotNo: string | null;
  qtyRaw: string;
  rateRaw: string;
  added: boolean;
  removed: boolean;
};

type SkuState = {
  skuId: string;
  name: string;
  brand: string | null;
  litres: number;
  packing: string;
  containerMaterialId: string | null;
  containerName: string | null;
  containerRateDate: string | null;
  erpContainerPaise: number | null;
  erpBoxPaise: number;
  containerRaw: string;
  boxRaw: string;
  sellRaw: string;
  qtyRaw: string;
  selected: boolean;
  shown: boolean;
  source: Source;
};

type Opened = { calculationId: string; name: string; nextVersion: number };

type Desk = {
  product: { formulationId: string; name: string; category: string | null } | null;
  materials: MaterialOption[];
  lines: LineState[];
  skus: SkuState[];
  transportRaw: string;
  overheadRaw: string;
  view: "table" | "share";
  mode: "margin" | "profit";
  targetRaw: string;
  customer: { id: string; name: string } | null;
  opened: Opened | null;
  /** Which brand's packs section 3 lists; "all" lists every one. */
  brand: string;
};

const NO_BRAND = "No brand";
const brandOf = (s: { brand: string | null }) => s.brand ?? NO_BRAND;

/** The brand with the most packs — where a formulation sells under several, the table starts on one of them. */
function mainBrand(skus: { brand: string | null }[]): string {
  const n = new Map<string, number>();
  for (const s of skus) n.set(brandOf(s), (n.get(brandOf(s)) ?? 0) + 1);
  if (n.size <= 1) return "all";
  return [...n.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]![0];
}

type Props = {
  options: ProductOption[];
  initial: CostProduct | null;
  bands: MarginBands;
  history: HistoryRow[];
  today: string;
  userName: string;
};

/* ------------------------------------------------------------------ words */

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const day = (iso: string | null) => {
  if (!iso) return "—";
  const [y, m, d] = iso.slice(0, 10).split("-").map(Number);
  return `${d} ${MONTHS[(m ?? 1) - 1]} ${y}`;
};
const rs = (paise: number | null | undefined, places = 2) =>
  paise == null || !Number.isFinite(paise)
    ? "—"
    : `${paise < 0 ? "−" : ""}₹${(Math.abs(paise) / 100).toLocaleString("en-IN", { minimumFractionDigits: places, maximumFractionDigits: places })}`;
const signed = (paise: number | null) => (paise == null ? "—" : Math.abs(paise) < 0.5 ? "₹0.00" : `${paise > 0 ? "+" : "−"}₹${(Math.abs(paise) / 100).toFixed(2)}`);
const pct = (n: number | null | undefined) => (n == null || !Number.isFinite(n) ? "—" : `${n.toFixed(1)}%`);
const signedPct = (n: number | null) => (n == null ? "" : `${n >= 0 ? "+" : "−"}${Math.abs(n).toFixed(1)}%`);
const box = (paise: number | null | undefined) => (paise == null ? "" : rupeesFromPaise(paise));
const qtyText = (n: number | null) => (n == null ? "" : String(Math.round(n * 1000) / 1000));
const num = (raw: string): number | null => {
  const t = raw.trim();
  if (!t) return null;
  const v = Number(t);
  return Number.isFinite(v) ? v : null;
};
const step = (raw: string, d: number, money: boolean) => {
  const v = Math.max(0, (num(raw) ?? 0) + d);
  return money ? rupeesFromPaise(Math.round(v * 100)) : String(Math.round(v * 1000) / 1000);
};

const BAND: Record<Band, [string, string]> = {
  healthy: [C.goodTint, C.good],
  fair: [C.blueTint, C.blue],
  thin: [C.warnTint, C.warnInk],
  loss: [C.badTint, C.bad],
  none: [C.soft, C.muted],
};

/* --------------------------------------------------------------- building */

function fromProduct(p: CostProduct): Pick<Desk, "product" | "materials" | "lines" | "skus"> {
  return {
    product: { formulationId: p.formulationId, name: p.name, category: p.category },
    materials: p.materials,
    lines: p.lines.map((l) => ({
      materialId: l.materialId,
      name: l.name,
      unit: l.unit,
      density: l.density,
      erpQty: l.qty,
      erpRatePaise: l.ratePaise,
      rateDate: l.rateDate,
      lotNo: l.lotNo,
      qtyRaw: qtyText(l.qty),
      rateRaw: box(l.ratePaise == null ? null : Math.round(l.ratePaise)),
      added: false,
      removed: false,
    })),
    skus: p.skus.map((s) => ({
      skuId: s.skuId,
      name: s.name,
      brand: s.brand,
      litres: s.litres,
      packing: s.packing,
      containerMaterialId: s.containerMaterialId,
      containerName: s.containerName,
      containerRateDate: s.containerRateDate,
      erpContainerPaise: s.containerRatePaise,
      erpBoxPaise: s.boxPaise,
      containerRaw: box(s.containerRatePaise),
      boxRaw: box(Math.round(s.boxPaise)),
      sellRaw: "",
      qtyRaw: "",
      selected: true,
      shown: true,
      source: null,
    })),
  };
}

function withBrand<T extends { skus: SkuState[] }>(d: T, brand: string): T & { brand: string } {
  return { ...d, brand, skus: d.skus.map((s) => ({ ...s, selected: brand === "all" || brandOf(s) === brand })) };
}

function freshDesk(p: CostProduct | null): Desk {
  const base = p ? fromProduct(p) : { product: null, materials: [], lines: [], skus: [] as SkuState[] };
  return withBrand({
    ...base,
    transportRaw: "0",
    overheadRaw: "0",
    view: "table",
    mode: "margin",
    targetRaw: "20",
    customer: null,
    opened: null,
  }, mainBrand(base.skus));
}

function toInput(d: Desk): CalcInput {
  return {
    lines: d.lines.map((l) => ({
      materialId: l.materialId,
      name: l.name,
      unit: l.unit,
      density: l.density,
      erpQty: l.erpQty,
      erpRatePaise: l.erpRatePaise,
      simQty: num(l.qtyRaw),
      simRatePaise: parseRupees(l.rateRaw),
      added: l.added,
      removed: l.removed,
    })),
    skus: d.skus.map((s) => ({
      skuId: s.skuId,
      name: s.name,
      litres: s.litres,
      erpContainerPaise: s.erpContainerPaise,
      simContainerPaise: parseRupees(s.containerRaw),
      erpBoxPaise: s.erpBoxPaise,
      simBoxPaise: parseRupees(s.boxRaw) ?? 0,
      sellPaise: parseRupees(s.sellRaw),
      qtyLitres: num(s.qtyRaw),
      selected: s.selected,
      shown: s.shown,
    })),
    transportPaise: parseRupees(d.transportRaw) ?? 0,
    overheadPaise: parseRupees(d.overheadRaw) ?? 0,
  };
}

function fromSnapshot(s: CostSnapshot, opened: Opened, materials: MaterialOption[]): Desk {
  return {
    product: s.product,
    materials,
    lines: s.input.lines.map((l) => ({
      materialId: l.materialId,
      name: l.name,
      unit: l.unit,
      density: l.density,
      erpQty: l.erpQty,
      erpRatePaise: l.erpRatePaise,
      rateDate: s.ratesAsOf[l.materialId]?.date ?? null,
      lotNo: s.ratesAsOf[l.materialId]?.lotNo ?? null,
      qtyRaw: qtyText(l.simQty),
      rateRaw: box(l.simRatePaise == null ? null : Math.round(l.simRatePaise)),
      added: l.added,
      removed: l.removed,
    })),
    skus: s.input.skus.map((k) => {
      const meta = s.skuMeta[k.skuId];
      return {
        skuId: k.skuId,
        name: k.name,
        brand: meta?.brand ?? null,
        litres: k.litres,
        packing: meta?.packing ?? "",
        containerMaterialId: meta?.containerMaterialId ?? null,
        containerName: meta?.containerName ?? null,
        containerRateDate: meta?.containerMaterialId ? (s.ratesAsOf[meta.containerMaterialId]?.date ?? null) : null,
        erpContainerPaise: k.erpContainerPaise,
        erpBoxPaise: k.erpBoxPaise,
        containerRaw: box(k.simContainerPaise),
        boxRaw: box(k.simBoxPaise == null ? null : Math.round(k.simBoxPaise)),
        sellRaw: box(k.sellPaise == null ? null : Math.round(k.sellPaise)),
        qtyRaw: qtyText(k.qtyLitres),
        selected: k.selected,
        shown: k.shown,
        source: meta?.rateSource ?? null,
      };
    }),
    transportRaw: box(s.input.transportPaise ?? 0),
    overheadRaw: box(s.input.overheadPaise ?? 0),
    view: s.view,
    mode: s.targets.mode,
    targetRaw: s.targets.value == null ? "" : String(s.targets.value),
    customer: s.customer,
    opened,
    brand: "all",
  };
}

function toSnapshot(d: Desk): SnapshotInput {
  const ratesAsOf: SnapshotInput["ratesAsOf"] = {};
  for (const l of d.lines) ratesAsOf[l.materialId] = l.rateDate ? { date: l.rateDate, lotNo: l.lotNo } : null;
  for (const s of d.skus) if (s.containerMaterialId) ratesAsOf[s.containerMaterialId] = s.containerRateDate ? { date: s.containerRateDate, lotNo: null } : null;
  return {
    calculationId: d.opened?.calculationId ?? null,
    product: d.product!,
    customer: d.customer,
    input: toInput(d),
    skuMeta: Object.fromEntries(d.skus.map((s) => [s.skuId, { packing: s.packing, brand: s.brand, containerName: s.containerName, containerMaterialId: s.containerMaterialId, rateSource: s.source }])),
    ratesAsOf,
    targets: { mode: d.mode, value: num(d.targetRaw) },
    view: d.view,
  };
}

/* ---------------------------------------------------------- the furniture */

const card: React.CSSProperties = { background: C.white, border: `1px solid ${C.line}`, borderRadius: 10, padding: 16 };
const label: React.CSSProperties = { fontSize: 12, fontWeight: 600, color: C.muted };
const stat: React.CSSProperties = { padding: "10px 12px", borderRadius: 8, background: "#F6F8FB", border: `1px solid ${C.soft}` };
const stepBtn: React.CSSProperties = { width: 36, height: 40, border: "none", background: "#F6F8FB", fontSize: 18, color: C.body, cursor: "pointer", flex: "none" };
const inputBare: React.CSSProperties = { width: 0, flex: 1, height: 38, border: "none", outline: "none", textAlign: "center", fontSize: 14, fontWeight: 600, color: C.ink, background: "transparent" };

function Head({ n, title, hint, right }: { n: string; title: React.ReactNode; hint?: string; right?: React.ReactNode }) {
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap", marginBottom: hint ? 4 : 12 }}>
      <span style={{ width: 22, height: 22, borderRadius: 6, background: C.brandTint, color: C.brandDark, fontSize: 12, fontWeight: 700, display: "inline-flex", alignItems: "center", justifyContent: "center", flex: "none" }}>{n}</span>
      <h2 style={{ margin: 0, fontSize: 15, fontWeight: 600, color: C.ink }}>{title}</h2>
      {right ? <span style={{ flex: 1 }} /> : null}
      {right}
    </div>
  );
}

function Hint({ children }: { children: React.ReactNode }) {
  return <p style={{ margin: "0 0 12px 32px", fontSize: 12, color: C.muted }}>{children}</p>;
}

function Stepper({ value, onChange, aria, before, after, money, changed, onStep = true }: { value: string; onChange: (v: string) => void; aria: string; before?: string; after?: string; money: boolean; changed?: boolean; onStep?: boolean }) {
  return (
    <div style={{ display: "flex", alignItems: "center", height: 40, border: `1px solid ${changed ? C.brand : C.line}`, borderRadius: 8, background: C.white, overflow: "hidden" }}>
      {onStep ? (
        <button type="button" aria-label={`${aria}: less`} onClick={() => onChange(step(value, -1, money))} style={stepBtn}>
          −
        </button>
      ) : null}
      {before ? <span style={{ fontSize: 13, color: C.muted, paddingLeft: onStep ? 4 : 12 }}>{before}</span> : null}
      <input aria-label={aria} inputMode="decimal" value={value} onChange={(e) => onChange(cleanDecimal(e.target.value, money ? 2 : 3))} style={inputBare} />
      {after ? <span style={{ fontSize: 12, color: C.muted, paddingRight: onStep ? 6 : 12 }}>{after}</span> : null}
      {onStep ? (
        <button type="button" aria-label={`${aria}: more`} onClick={() => onChange(step(value, 1, money))} style={stepBtn}>
          +
        </button>
      ) : null}
    </div>
  );
}

function Pill({ m, band }: { m: number | null; band: Band }) {
  const [bg, fg] = BAND[band];
  return <span style={{ display: "inline-block", minWidth: 56, textAlign: "center", height: 24, lineHeight: "24px", padding: "0 8px", borderRadius: 12, fontSize: 13, fontWeight: 700, background: bg, color: fg }}>{pct(m)}</span>;
}

function Segmented<T extends string>({ value, options, onPick, label: aria, big }: { value: T; options: [T, string][]; onPick: (v: T) => void; label: string; big?: boolean }) {
  return (
    <div role="tablist" aria-label={aria} style={{ display: "flex", padding: big ? 4 : 3, gap: big ? 4 : 3, borderRadius: big ? 10 : 8, background: C.soft, flexWrap: "wrap" }}>
      {options.map(([k, t]) => {
        const on = value === k;
        return (
          <button
            key={k}
            type="button"
            role="tab"
            aria-selected={on}
            onClick={() => onPick(k)}
            style={{ flex: big ? "1 1 200px" : "none", height: big ? 40 : 34, padding: "0 12px", borderRadius: big ? 7 : 6, border: "none", fontSize: big ? 14 : 13, fontWeight: 600, cursor: "pointer", background: on ? C.white : "transparent", color: on ? "#2A0F8F" : C.body, boxShadow: on ? "0 1px 2px rgba(15,27,51,0.12)" : "none" }}
          >
            {t}
          </button>
        );
      })}
    </div>
  );
}

/* ---------------------------------------------------------------- the desk */

export function CostCalculatorDesk({ options, initial, bands, history: initialHistory, today, userName }: Props) {
  const toast = useToast();
  const [d, setD] = React.useState<Desk>(() => freshDesk(initial));
  const [history, setHistory] = React.useState(initialHistory);
  const [busy, startBusy] = React.useTransition();
  const [suggestOpen, setSuggestOpen] = React.useState(true);
  const [advOpen, setAdvOpen] = React.useState(false);
  const [historyAll, setHistoryAll] = React.useState(false);
  const [custQ, setCustQ] = React.useState("");
  const [custHits, setCustHits] = React.useState<CustomerHit[]>([]);
  const topRef = React.useRef<HTMLDivElement>(null);

  const set = (patch: Partial<Desk>) => setD((x) => ({ ...x, ...patch }));
  const patchLine = (id: string, patch: Partial<LineState>) => setD((x) => ({ ...x, lines: x.lines.map((l) => (l.materialId === id ? { ...l, ...patch } : l)) }));
  const patchSku = (id: string, patch: Partial<SkuState>) => setD((x) => ({ ...x, skus: x.skus.map((s) => (s.skuId === id ? { ...s, ...patch } : s)) }));

  const input = toInput(d);
  const calc = calculate(input, bands);
  const bySku = new Map(calc.skus.map((r) => [r.skuId, r]));
  const selected = d.skus.filter((s) => s.selected);
  const rows = selected.map((s) => bySku.get(s.skuId)!);
  const tNum = num(d.targetRaw);
  const targetBad = d.mode === "margin" && tNum != null && (tNum >= 100 || tNum < 0);
  const suggest = (r: SkuResult) => (tNum == null || targetBad ? null : d.mode === "margin" ? priceForMargin(r.totalSimPaise, tNum) : priceForProfit(r.totalSimPaise, Math.round(tNum * 100)));
  const problems = [...calc.problems, ...(targetBad ? ["A target margin must be under 100%"] : [])];
  const nextVersion = d.opened?.nextVersion ?? 1;
  const saveName = d.product ? versionName(d.opened ? d.opened.name.split(" — ")[0]! : d.product.name, today, nextVersion) : "";

  /* ------------------------------------------------------------ actions */

  const pickProduct = (id: string) =>
    startBusy(async () => {
      const r = await loadProductAction(id);
      if (!r.ok) return toast.push(r.error, "error");
      setD(freshDesk(r.data));
      setCustQ("");
      setCustHits([]);
      window.history.replaceState(null, "", `/hq/cost-calculator?p=${encodeURIComponent(id)}`);
    });

  const addMaterial = (id: string) => {
    const m = d.materials.find((x) => x.materialId === id);
    if (!m || d.lines.some((l) => l.materialId === id)) return;
    set({
      lines: [
        ...d.lines,
        { materialId: m.materialId, name: m.name, unit: m.unit, density: m.density, erpQty: null, erpRatePaise: m.ratePaise, rateDate: null, lotNo: null, qtyRaw: "", rateRaw: box(m.ratePaise == null ? null : Math.round(m.ratePaise)), added: true, removed: false },
      ],
    });
  };

  const searchCustomers = (q: string) => {
    setCustQ(q);
    if (q.trim().length < 2) return setCustHits([]);
    startBusy(async () => {
      const r = await findCustomersAction(q);
      if (r.ok) setCustHits(r.data);
    });
  };

  const pickCustomer = (c: { id: string; name: string } | null) => {
    setCustHits([]);
    setCustQ("");
    if (!c) return set({ customer: null, skus: d.skus.map((s) => ({ ...s, source: s.source === "manual" ? "manual" : null })) });
    startBusy(async () => {
      const r = await customerRatesAction(c.id, d.skus.map((s) => s.skuId));
      if (!r.ok) return toast.push(r.error, "error");
      const by = new Map(r.data.map((x) => [x.skuId, x]));
      setD((x) => ({
        ...x,
        customer: c,
        skus: x.skus.map((s) => {
          const rate = by.get(s.skuId);
          return { ...s, sellRaw: rate?.ratePaise == null ? "" : rupeesFromPaise(Math.round(rate.ratePaise)), source: rate?.source ?? "none" };
        }),
      }));
    });
  };

  const save = () =>
    startBusy(async () => {
      if (!d.product || problems.length) return;
      const r = await saveCalculationAction(toSnapshot(d));
      if (!r.ok) return toast.push(r.error, "error");
      toast.push(r.message ?? "Saved.");
      setHistory(r.data.history);
      set({ opened: { calculationId: r.data.saved.calculationId, name: r.data.saved.name, nextVersion: r.data.saved.version + 1 } });
    });

  const open = (h: HistoryRow) =>
    startBusy(async () => {
      const r = await openVersionAction(h.id);
      if (!r.ok) return toast.push(r.error, "error");
      let materials = d.materials;
      if (d.product?.formulationId !== r.data.snapshot.product.formulationId) {
        const p = await loadProductAction(r.data.snapshot.product.formulationId);
        materials = p.ok ? p.data.materials : [];
      }
      setD(fromSnapshot(r.data.snapshot, { calculationId: r.data.calculationId, name: r.data.name, nextVersion: r.data.nextVersion }, materials));
      /* The desk scrolls inside HQ's frame, not the window. */
      topRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
    });

  const startFresh = () => {
    if (!d.product) return;
    pickProduct(d.product.formulationId);
  };

  const applySuggest = () =>
    setD((x) => ({
      ...x,
      skus: x.skus.map((s) => {
        const r = bySku.get(s.skuId);
        const p = r && s.selected ? suggest(r) : null;
        return p == null ? s : { ...s, sellRaw: rupeesFromPaise(Math.round(p)), source: "manual" };
      }),
    }));

  const shareRows = selected
    .map((s) => ({ s, r: bySku.get(s.skuId)! }))
    .filter(({ s, r }) => s.shown && r.sellPaise != null)
    .map(({ s, r }) => ({ name: s.name, packing: s.packing, perL: rs(r.sellPaise), perPack: rs(r.sellPaise! * s.litres) }));
  const shareFor = d.customer?.name ?? "Rate enquiry";

  const saveImage = () => {
    if (!d.product || !shareRows.length) return;
    const url = shareSheetPng(d.product.name, shareFor, shareRows, day(today));
    const a = document.createElement("a");
    a.href = url;
    a.download = `${d.product.name} rate sheet.png`;
    a.click();
  };

  /* --------------------------------------------------------------- draw */

  const visibleHistory = historyAll || !d.product ? history : history.filter((h) => h.formulationId === d.product!.formulationId);
  const breaches = rows.filter((r) => r.belowFloor);

  return (
    <div ref={topRef} className="fcc-root" style={{ animation: `fd-fade 160ms ${EASE}` }}>
      <style>{`
@media print{
  body *{visibility:hidden!important}
  .cc-share-sheet,.cc-share-sheet *{visibility:visible!important}
  .cc-share-sheet{position:fixed!important;left:0;top:0;width:100%;max-width:none!important;border:none!important}
}
.cc-scroll::-webkit-scrollbar{height:8px}.cc-scroll::-webkit-scrollbar-thumb{background:${C.faint};border-radius:4px}
`}</style>
      <TitleBlock
        crumb="HQ · Sell"
        title="Cost calculator"
        subtitle="Simulate a product's recipe, packing and price without touching a single ERP record"
        right={
          <span style={{ display: "inline-flex", alignItems: "center", gap: 6, height: 26, padding: "0 10px", borderRadius: 13, background: C.white, border: `1px solid ${C.soft}`, fontSize: 12, color: C.body }}>
            Owner only · confidential
          </span>
        }
      />
      <div style={{ padding: "20px 28px 48px 28px", maxWidth: 1180, display: "flex", flexDirection: "column", gap: 16, opacity: busy ? 0.75 : 1, transition: "opacity 120ms" }}>
        {d.opened ? (
          <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap", padding: "10px 14px", borderRadius: 10, background: C.blueTint, border: "1px solid #C9D8F5", fontSize: 13, color: "#1F4796" }}>
            <Icon name="clock" />
            <span style={{ flex: "1 1 240px" }}>
              Working on <b>{d.opened.name}</b> — the rates it was saved with are shown, not today&rsquo;s purchases. Saving makes Version {d.opened.nextVersion}.
            </span>
            <Hov onClick={startFresh} style={{ height: 30, padding: "0 10px", borderRadius: 7, border: "1px solid #C9D8F5", background: C.white, color: "#1F4796", fontSize: 12, fontWeight: 600, cursor: "pointer" }} hover={{ background: C.blueTint }}>
              Start fresh from today&rsquo;s ERP
            </Hov>
          </div>
        ) : null}

        {/* 1 · SELECT PRODUCT */}
        <section style={card}>
          <Head n="1" title="Select product" />
          {options.length === 0 ? (
            <p style={{ margin: 0, fontSize: 13, color: C.muted }}>No active product has a recipe yet. Recipes are kept on ERP → Production → Recipes.</p>
          ) : (
            <div style={{ display: "flex", gap: 12, flexWrap: "wrap", alignItems: "flex-end" }}>
              <label style={{ ...label, display: "flex", flexDirection: "column", gap: 6, flex: "1 1 260px" }}>
                Product
                <select
                  value={d.product?.formulationId ?? ""}
                  onChange={(e) => pickProduct(e.target.value)}
                  style={{ height: 44, padding: "0 12px", border: `1px solid ${C.line}`, borderRadius: 8, background: C.white, fontSize: 15, fontWeight: 600, color: C.ink }}
                >
                  {options.map((o) => (
                    <option key={o.id} value={o.id}>
                      {o.name}
                    </option>
                  ))}
                </select>
              </label>
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap", flex: "1 1 320px" }}>
                <div style={{ ...stat, flex: "1 1 120px" }}>
                  <div style={label}>Category</div>
                  <div style={{ fontSize: 14, fontWeight: 600, marginTop: 2 }}>{d.product?.category ?? "Other"}</div>
                </div>
                <div style={{ ...stat, flex: "1 1 120px" }}>
                  <div style={label}>Recipe basis</div>
                  <div style={{ fontSize: 14, fontWeight: 600, marginTop: 2 }}>Per batch · {calc.bomErp.litres ? `${calc.bomErp.litres.toFixed(1)} L` : "—"}</div>
                </div>
                <div style={{ ...stat, flex: "1 1 120px" }}>
                  <div style={label}>Active SKUs</div>
                  <div style={{ fontSize: 14, fontWeight: 600, marginTop: 2 }}>{d.skus.length} configured</div>
                </div>
              </div>
            </div>
          )}
        </section>

        {d.product ? (
          <>
            {/* 2 · RECIPE / BOM */}
            <section style={card}>
              <Head n="2" title="Recipe / BOM simulation" hint="y" />
              <Hint>
                ERP figures sit above each box, your simulation is in it. A Kg line becomes litres by the material&rsquo;s density; the rate is the latest purchase&rsquo;s ₹/L. Nothing here changes the Recipe master.
              </Hint>
              <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                {d.lines.map((l) => {
                  const r = input.lines.find((x) => x.materialId === l.materialId)!;
                  const q = r.simQty;
                  const L = q == null ? 0 : l.unit === "Kg" ? (l.density ? q / l.density : 0) : l.unit === "Unit" ? 0 : q;
                  const share = !l.removed && calc.bomSim.litres > 0 && l.unit !== "Unit" ? (L / calc.bomSim.litres) * 100 : null;
                  const perL = share != null && r.simRatePaise != null ? (share / 100) * r.simRatePaise : null;
                  const unitWord = l.unit === "Kg" ? "kg" : l.unit === "Unit" ? "units" : "L";
                  return (
                    <div
                      key={l.materialId}
                      style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap", padding: "10px 12px", borderRadius: 8, border: `1px solid ${l.added ? C.brandTint2 : C.soft}`, background: l.removed ? "#F6F8FB" : l.added ? "#FBF9FF" : C.white, opacity: l.removed ? 0.6 : 1 }}
                    >
                      <div style={{ flex: "1 1 200px", minWidth: 0 }}>
                        <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                          <span style={{ fontSize: 14, fontWeight: 600, textDecoration: l.removed ? "line-through" : "none" }}>{l.name}</span>
                          {l.added ? <span style={{ height: 20, padding: "0 7px", borderRadius: 10, background: C.brandTint, color: C.brandDark, fontSize: 11, fontWeight: 600, lineHeight: "20px" }}>Added</span> : null}
                          {l.removed ? <span style={{ height: 20, padding: "0 7px", borderRadius: 10, background: C.badTint, color: C.bad, fontSize: 11, fontWeight: 600, lineHeight: "20px" }}>Removed</span> : null}
                        </div>
                        <div style={{ fontSize: 12, color: C.muted, marginTop: 2 }}>
                          {l.unit === "Kg" ? (l.density ? `Kg · density ${l.density} · ${L.toFixed(1)} L in the batch` : "Kg · no density on the Raw Material master") : l.unit === "Unit" ? "Counted in units" : "Litres"}
                          {l.rateDate ? ` · bought ${day(l.rateDate)}` : l.erpRatePaise == null ? " · never bought" : ""}
                        </div>
                      </div>
                      <div style={{ display: "flex", flexDirection: "column", gap: 4, flex: "1 1 150px", maxWidth: 200 }}>
                        <span style={{ fontSize: 11, fontWeight: 600, color: C.muted }}>Qty / batch · ERP {l.erpQty == null ? "none" : `${qtyText(l.erpQty)} ${unitWord}`}</span>
                        <Stepper aria={`${l.name} quantity`} value={l.qtyRaw} onChange={(v) => patchLine(l.materialId, { qtyRaw: v })} after={unitWord} money={false} changed={!l.added && num(l.qtyRaw) !== l.erpQty} />
                      </div>
                      <div style={{ display: "flex", flexDirection: "column", gap: 4, flex: "1 1 150px", maxWidth: 200 }}>
                        <span style={{ fontSize: 11, fontWeight: 600, color: C.muted }}>₹/{l.unit === "Unit" ? "unit" : "L"} · latest {rs(l.erpRatePaise)}</span>
                        <Stepper aria={`${l.name} rate`} value={l.rateRaw} onChange={(v) => patchLine(l.materialId, { rateRaw: v })} before="₹" money changed={!l.added && parseRupees(l.rateRaw) !== (l.erpRatePaise == null ? null : Math.round(l.erpRatePaise))} />
                      </div>
                      <div style={{ flex: "0 0 96px", textAlign: "right" }}>
                        <div style={{ fontSize: 11, fontWeight: 600, color: C.muted }}>Share · ₹/L</div>
                        <div style={{ fontSize: 14, fontWeight: 600, marginTop: 3 }}>{share == null ? "—" : `${share.toFixed(1)}%`}</div>
                        <div style={{ fontSize: 12, color: C.muted }}>{perL == null ? "" : rs(perL)}</div>
                      </div>
                      <button
                        type="button"
                        onClick={() => (l.added ? set({ lines: d.lines.filter((x) => x.materialId !== l.materialId) }) : patchLine(l.materialId, { removed: !l.removed }))}
                        aria-label={l.removed ? `Put ${l.name} back` : `Remove ${l.name} from the simulation`}
                        title={l.removed ? "Put back in the simulation" : "Remove from the simulation"}
                        style={{ width: 40, height: 40, flex: "none", borderRadius: 8, border: `1px solid ${C.line}`, background: C.white, color: l.removed ? C.brandDark : C.bad, cursor: "pointer", display: "inline-flex", alignItems: "center", justifyContent: "center" }}
                      >
                        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                          <path d={l.removed ? "M3 12a9 9 0 1 0 3-6.7L3 8M3 3v5h5" : "M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"} />
                        </svg>
                      </button>
                    </div>
                  );
                })}
              </div>
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center", marginTop: 10 }}>
                <label style={{ ...label, display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8, flex: "1 1 260px", minWidth: 0 }}>
                  Add a raw material
                  <select value="" onChange={(e) => addMaterial(e.target.value)} style={{ flex: "1 1 180px", minWidth: 0, maxWidth: "100%", height: 40, padding: "0 10px", border: `1px dashed ${C.faint}`, borderRadius: 8, background: C.white, fontSize: 13, color: C.body }}>
                    <option value="">Pick from the Raw Material master…</option>
                    {d.materials
                      .filter((m) => !d.lines.some((l) => l.materialId === m.materialId))
                      .map((m) => (
                        <option key={m.materialId} value={m.materialId}>
                          {m.name} · {m.ratePaise == null ? "never bought" : `${rs(m.ratePaise)}/L latest`}
                        </option>
                      ))}
                  </select>
                </label>
                <Hov
                  onClick={() => {
                    const f = d.product ? d.product.formulationId : null;
                    if (f && !d.opened) pickProduct(f);
                    else if (d.opened) toast.push("A reopened version keeps its saved recipe — use “Start fresh” above for today’s ERP recipe.");
                  }}
                  style={{ height: 34, padding: "0 12px", borderRadius: 7, border: `1px solid ${C.line}`, background: C.white, fontSize: 12, fontWeight: 600, color: C.body, cursor: "pointer" }}
                  hover={{ background: C.hover }}
                >
                  Back to the ERP recipe
                </Hov>
              </div>
              {calc.bomSim.gaps.length ? <div style={{ marginTop: 8, fontSize: 12, fontWeight: 600, color: C.bad }}>Can&rsquo;t cost the simulation yet: {calc.bomSim.gaps.join("; ")}.</div> : null}
              {calc.bomErp.gaps.length ? <div style={{ marginTop: 4, fontSize: 12, color: C.warnInk }}>The ERP side has gaps too: {calc.bomErp.gaps.join("; ")}.</div> : null}
              <CardGrid min={150} gap="gap-2" className="mt-3.5">
                <div style={stat}>
                  <div style={label}>ERP BOM cost</div>
                  <div style={{ fontSize: 18, fontWeight: 700, marginTop: 2 }}>
                    {rs(calc.bomErp.perLitrePaise)}
                    <span style={{ fontSize: 12, fontWeight: 500, color: C.muted }}>/L</span>
                  </div>
                </div>
                <div style={{ ...stat, background: C.brandTint, border: `1px solid ${C.brandTint2}` }}>
                  <div style={{ ...label, color: C.brandDark }}>Simulated BOM cost</div>
                  <div style={{ fontSize: 18, fontWeight: 700, marginTop: 2, color: "#2A0F8F" }}>
                    {rs(calc.bomSim.perLitrePaise)}
                    <span style={{ fontSize: 12, fontWeight: 500, color: C.brandDark }}>/L</span>
                  </div>
                </div>
                <div style={stat}>
                  <div style={label}>Change</div>
                  <div style={{ fontSize: 18, fontWeight: 700, marginTop: 2, color: calc.bomChangePaise == null || Math.abs(calc.bomChangePaise) < 0.5 ? C.ink : calc.bomChangePaise > 0 ? C.bad : C.good }}>
                    {signed(calc.bomChangePaise)} {calc.bomChangePercent == null ? "" : `· ${signedPct(calc.bomChangePercent)}`}
                  </div>
                </div>
                <div style={stat}>
                  <div style={label}>Simulated batch</div>
                  <div style={{ fontSize: 18, fontWeight: 700, marginTop: 2 }}>{calc.bomSim.litres.toFixed(1)} L</div>
                </div>
              </CardGrid>
            </section>

            {/* 3 · SKU PACKING */}
            <section style={card}>
              <Head n="3" title="SKU packing cost" hint="y" />
              <Hint>Only the SKUs configured for this product in the Admin Console. The container&rsquo;s rate is its latest purchase and already includes cap and label; the outer box is a separate share per container.</Hint>
              {d.skus.length > 1 ? (
                <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", margin: "-4px 0 10px 32px", fontSize: 12, color: C.muted }}>
                  <span>
                    {selected.length} of {d.skus.length} ticked
                  </span>
                  <button type="button" onClick={() => set({ skus: d.skus.map((s) => ({ ...s, selected: true })), brand: "all" })} style={{ border: "none", background: "transparent", padding: 0, fontSize: 12, fontWeight: 600, color: C.brandDark, cursor: "pointer" }}>
                    Tick all
                  </button>
                  <button type="button" onClick={() => set({ skus: d.skus.map((s) => ({ ...s, selected: false })) })} style={{ border: "none", background: "transparent", padding: 0, fontSize: 12, fontWeight: 600, color: C.brandDark, cursor: "pointer" }}>
                    Tick none
                  </button>
                </div>
              ) : null}
              {new Set(d.skus.map(brandOf)).size > 1 ? (
                <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center", marginBottom: 12 }}>
                  <span style={{ ...label, marginRight: 4 }}>Brand</span>
                  {["all", ...new Set(d.skus.map(brandOf))].map((b) => {
                    const on = d.brand === b;
                    const n = b === "all" ? d.skus.length : d.skus.filter((s) => brandOf(s) === b).length;
                    return (
                      <button key={b} type="button" aria-pressed={on} onClick={() => setD((x) => withBrand(x, b))} style={{ height: 32, padding: "0 12px", borderRadius: 16, border: `1px solid ${on ? C.brand : C.line}`, background: on ? C.brandTint : C.white, color: on ? C.brandDark : C.body, fontSize: 13, fontWeight: 600, cursor: "pointer" }}>
                        {b === "all" ? "Every brand" : b} <span style={{ fontWeight: 500, color: C.muted }}>{n}</span>
                      </button>
                    );
                  })}
                  <span style={{ fontSize: 12, color: C.muted, marginLeft: 4 }}>Picking a brand ticks its packs; tick or untick any pack below.</span>
                </div>
              ) : null}
              {d.skus.length === 0 ? (
                <p style={{ margin: 0, fontSize: 13, color: C.muted }}>No active SKU is filed under this product. SKUs are set up in Admin → Catalogue.</p>
              ) : (
                <CardGrid min={230} gap="gap-2.5" fill>
                  {d.skus.filter((s) => d.brand === "all" || brandOf(s) === d.brand || s.selected).map((s) => {
                    const r = bySku.get(s.skuId)!;
                    const delta = r.packSimPaise != null && r.packErpPaise != null ? r.packSimPaise - r.packErpPaise : null;
                    return (
                      <div key={s.skuId} style={{ display: "flex", flexDirection: "column", gap: 10, padding: 12, borderRadius: 10, border: `1px solid ${s.selected ? C.brandTint2 : C.soft}`, background: s.selected ? C.white : "#F6F8FB", opacity: s.selected ? 1 : 0.7 }}>
                        <label style={{ display: "flex", alignItems: "center", gap: 10, cursor: "pointer" }}>
                          <input type="checkbox" checked={s.selected} onChange={() => patchSku(s.skuId, { selected: !s.selected })} style={{ width: 18, height: 18, accentColor: C.brand, margin: 0 }} />
                          <span style={{ flex: 1, minWidth: 0 }}>
                            <span style={{ display: "block", fontSize: 15, fontWeight: 700 }}>{s.name}</span>
                            <span style={{ display: "block", fontSize: 12, color: C.muted }}>
                              {qtyText(s.litres)} L a container · {s.packing}
                            </span>
                          </span>
                        </label>
                        <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                          <span style={{ fontSize: 11, fontWeight: 600, color: C.muted }}>
                            {s.containerName ?? "No container configured"} · ERP {rs(s.erpContainerPaise)}
                            {s.containerRateDate ? ` (${day(s.containerRateDate)})` : ""}
                          </span>
                          <Stepper aria={`${s.name} container cost`} value={s.containerRaw} onChange={(v) => patchSku(s.skuId, { containerRaw: v })} before="₹" after="/pack" money changed={parseRupees(s.containerRaw) !== s.erpContainerPaise} />
                        </div>
                        <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                          <span style={{ fontSize: 11, fontWeight: 600, color: C.muted }}>Outer box share · ERP {rs(s.erpBoxPaise)}</span>
                          <Stepper aria={`${s.name} outer box per container`} value={s.boxRaw} onChange={(v) => patchSku(s.skuId, { boxRaw: v })} before="₹" after="/container" money onStep={false} />
                        </div>
                        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", paddingTop: 8, borderTop: `1px solid ${C.soft}` }}>
                          <span style={label}>Packing</span>
                          <span style={{ fontSize: 15, fontWeight: 700 }}>
                            {rs(r.packSimPaise)}
                            <span style={{ fontSize: 12, fontWeight: 500, color: C.muted }}>/L</span>{" "}
                            {delta != null && Math.abs(delta) >= 0.5 ? <span style={{ fontSize: 12, fontWeight: 600, color: delta > 0 ? C.bad : C.good }}>{signed(delta)}</span> : null}
                          </span>
                        </div>
                      </div>
                    );
                  })}
                </CardGrid>
              )}
            </section>

            {/* 4 · OTHER COSTS */}
            <section style={card}>
              <Head n="4" title="Other costs" />
              <div style={{ display: "flex", gap: 12, flexWrap: "wrap" }}>
                <label style={{ ...label, flex: "1 1 220px", display: "flex", flexDirection: "column", gap: 4 }}>
                  Transportation ₹/L
                  <Stepper aria="Transportation per litre" value={d.transportRaw} onChange={(v) => set({ transportRaw: v })} before="₹" after="/L" money onStep={false} />
                </label>
                <label style={{ ...label, flex: "1 1 220px", display: "flex", flexDirection: "column", gap: 4 }}>
                  Manufacturing overhead ₹/L
                  <Stepper aria="Manufacturing overhead per litre" value={d.overheadRaw} onChange={(v) => set({ overheadRaw: v })} before="₹" after="/L" money onStep={false} />
                </label>
              </div>
              <p style={{ margin: "8px 0 0 0", fontSize: 12, color: C.muted }}>Optional, ₹0 unless entered. Costs exclude recoverable GST, and selling prices are read ex-GST and ex-freight — enter transport here only if the price includes it.</p>
            </section>

            {/* 4A · VIEW SWITCH */}
            <Segmented
              big
              label="Which table"
              value={d.view}
              options={[
                ["table", "Interactive profit table"],
                ["share", "Customer share view"],
              ]}
              onPick={(v) => set({ view: v })}
            />

            {/* 5 · THE SELECTED VIEW */}
            {d.view === "table" ? (
              <section style={{ ...card, padding: "16px 0 8px 0" }}>
                <div style={{ margin: "0 16px" }}>
                  <Head n="5" title="Profit table" />
                </div>
                <p style={{ margin: "-6px 16px 10px 48px", fontSize: 12, color: C.muted }}>Estimated contribution per litre, ex-GST and ex-freight — not audited profit.</p>
                {rows.length === 0 ? (
                  <p style={{ margin: "0 16px 8px 16px", fontSize: 13, color: C.muted }}>Tick a SKU above to see it here.</p>
                ) : (
                  <ProfitTable rows={rows} skus={selected} bomPerL={calc.bomSim.perLitrePaise} onSell={(id, v) => patchSku(id, { sellRaw: v, source: "manual" })} onQty={(id, v) => patchSku(id, { qtyRaw: v })} />
                )}
                {breaches.length ? (
                  <div style={{ margin: "10px 16px 6px 16px", padding: "10px 12px", borderRadius: 8, background: C.warnTint, border: `1px solid ${C.warnLine}`, color: C.warnInk, fontSize: 13 }}>
                    <b>Below the {bands.floorPercent}% floor:</b> {breaches.map((r) => `${r.name} is at ${pct(r.marginPercent)} — it needs ${rs(r.floorPricePaise)}/L to reach ${bands.floorPercent}%`).join("; ")}.
                  </div>
                ) : null}
                <div style={{ margin: "6px 16px 4px 16px", display: "flex", gap: 12, flexWrap: "wrap", fontSize: 11, color: C.muted }}>
                  {(
                    [
                      [C.good, `Healthy ${bands.healthyAtOrAbove}%+`],
                      [C.blue, `Fair ${bands.fairAtOrAbove}–${bands.healthyAtOrAbove}%`],
                      [C.warn, `Thin ${bands.thinAtOrAbove}–${bands.fairAtOrAbove}%`],
                      [C.bad, `Red under ${bands.thinAtOrAbove}%`],
                    ] as const
                  ).map(([c, t]) => (
                    <span key={t} style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
                      <span style={{ width: 8, height: 8, borderRadius: "50%", background: c }} />
                      {t}
                    </span>
                  ))}
                  <span>HQ&rsquo;s margin bands, from Settings</span>
                </div>
              </section>
            ) : (
              <section style={card}>
                <Head
                  n="5"
                  title="Customer share view"
                  right={
                    <span style={{ display: "flex", gap: 8 }}>
                      <Hov onClick={saveImage} disabled={!shareRows.length} style={{ height: 36, padding: "0 12px", borderRadius: 7, border: `1px solid ${C.line}`, background: C.white, fontSize: 13, fontWeight: 600, color: C.body, cursor: "pointer" }} hover={{ background: C.hover }}>
                        Save image
                      </Hov>
                      <Hov onClick={() => window.print()} disabled={!shareRows.length} style={{ height: 36, padding: "0 12px", borderRadius: 7, border: `1px solid ${C.brand}`, background: C.brand, fontSize: 13, fontWeight: 600, color: C.white, cursor: "pointer" }} hover={{ background: C.brandDark }}>
                        Save PDF
                      </Hov>
                    </span>
                  }
                />
                <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 12 }}>
                  <span style={{ ...label, alignSelf: "center" }}>Show on the sheet</span>
                  {selected.map((s) => (
                    <label key={s.skuId} style={{ display: "inline-flex", alignItems: "center", gap: 6, height: 34, padding: "0 10px", borderRadius: 17, border: `1px solid ${s.shown ? C.brandTint2 : C.line}`, background: s.shown ? C.brandTint : C.white, fontSize: 13, fontWeight: 600, cursor: "pointer" }}>
                      <input type="checkbox" checked={s.shown} onChange={() => patchSku(s.skuId, { shown: !s.shown })} style={{ width: 16, height: 16, accentColor: C.brand, margin: 0 }} />
                      {s.name}
                    </label>
                  ))}
                </div>
                {/* Built only from names and selling prices: nothing confidential is in this subtree, its image or its print. */}
                <div className="cc-share-sheet" style={{ maxWidth: 560, margin: "0 auto", border: `1px solid ${C.line}`, borderRadius: 12, overflow: "hidden", background: C.white }}>
                  <div style={{ padding: "18px 20px", background: C.ink, color: C.white, display: "flex", justifyContent: "space-between", gap: 12, flexWrap: "wrap", alignItems: "flex-end" }}>
                    <div>
                      <div style={{ fontSize: 12, color: C.faint }}>Mahek Marketing India · Rate sheet</div>
                      <div style={{ fontSize: 20, fontWeight: 700, marginTop: 2 }}>{d.product.name}</div>
                    </div>
                    <div style={{ textAlign: "right" }}>
                      <div style={{ fontSize: 12, color: C.faint }}>For</div>
                      <div style={{ fontSize: 14, fontWeight: 600 }}>{shareFor}</div>
                    </div>
                  </div>
                  <div style={{ display: "grid", gridTemplateColumns: "minmax(0,1fr) 110px 120px", background: "#F6F8FB", fontSize: 12, fontWeight: 600, color: C.muted }}>
                    <span style={{ padding: "10px 20px" }}>Pack</span>
                    <span style={{ padding: "10px 12px", textAlign: "right" }}>₹ / litre</span>
                    <span style={{ padding: "10px 20px", textAlign: "right" }}>₹ / pack</span>
                  </div>
                  {shareRows.map((s) => (
                    <div key={s.name} style={{ display: "grid", gridTemplateColumns: "minmax(0,1fr) 110px 120px", borderTop: `1px solid ${C.soft}`, fontSize: 14, alignItems: "center" }}>
                      <span style={{ padding: "12px 20px" }}>
                        <span style={{ display: "block", fontWeight: 600 }}>{s.name}</span>
                        <span style={{ display: "block", fontSize: 12, color: C.muted }}>{s.packing}</span>
                      </span>
                      <span style={{ padding: 12, textAlign: "right", fontWeight: 600 }}>{s.perL}</span>
                      <span style={{ padding: "12px 20px", textAlign: "right", fontWeight: 700 }}>{s.perPack}</span>
                    </div>
                  ))}
                  {shareRows.length === 0 ? <div style={{ padding: "16px 20px", fontSize: 13, color: C.muted }}>Tick a pack that has a selling price to show it here.</div> : null}
                  <div style={{ padding: "10px 20px", background: "#F6F8FB", borderTop: `1px solid ${C.soft}`, fontSize: 12, color: C.muted }}>GST and freight extra. Rates as on {day(today)}.</div>
                </div>
                <p style={{ margin: "10px 0 0 0", fontSize: 12, color: C.muted, textAlign: "center" }}>Only pack names and selling prices are on this sheet, its image and its PDF — no recipe, cost or margin.</p>
              </section>
            )}

            {/* 6 · SUGGESTED SELLING PRICE */}
            <section style={{ ...card, padding: 0 }}>
              <button type="button" onClick={() => setSuggestOpen(!suggestOpen)} aria-expanded={suggestOpen} style={{ width: "100%", display: "flex", alignItems: "center", gap: 10, padding: "14px 16px", border: "none", background: "transparent", cursor: "pointer", textAlign: "left", color: C.ink }}>
                <span style={{ width: 22, height: 22, borderRadius: 6, background: C.brandTint, color: C.brandDark, fontSize: 12, fontWeight: 700, display: "inline-flex", alignItems: "center", justifyContent: "center", flex: "none" }}>6</span>
                <span style={{ fontSize: 15, fontWeight: 600, flex: 1 }}>Suggested selling price</span>
                <span style={{ fontSize: 12, color: C.muted }}>{d.mode === "margin" ? `Target ${d.targetRaw || "—"}% margin` : `Target ₹${d.targetRaw || "—"}/L profit`}</span>
                <Chevron open={suggestOpen} />
              </button>
              {suggestOpen ? (
                <div style={{ padding: "0 16px 16px 16px", display: "flex", flexDirection: "column", gap: 12 }}>
                  <div style={{ display: "flex", gap: 12, flexWrap: "wrap", alignItems: "flex-end" }}>
                    <Segmented
                      label="Target"
                      value={d.mode}
                      options={[
                        ["margin", "Target margin %"],
                        ["profit", "Target profit ₹/L"],
                      ]}
                      onPick={(v) => set({ mode: v, targetRaw: v === "margin" ? String(bands.healthyAtOrAbove) : d.targetRaw })}
                    />
                    <label style={{ ...label, display: "flex", flexDirection: "column", gap: 4, flex: "0 1 150px" }}>
                      {d.mode === "margin" ? "Margin" : "Profit"}
                      <span style={{ display: "flex", alignItems: "center", height: 40, border: `1px solid ${targetBad ? C.bad : C.line}`, borderRadius: 8, padding: "0 12px", gap: 4, background: C.white }}>
                        <input inputMode="decimal" value={d.targetRaw} onChange={(e) => set({ targetRaw: cleanDecimal(e.target.value, 2) })} style={{ ...inputBare, textAlign: "left", fontSize: 15, fontWeight: 700 }} />
                        <span style={{ fontWeight: 400 }}>{d.mode === "margin" ? "%" : "₹/L"}</span>
                      </span>
                    </label>
                    {d.mode === "margin" ? (
                      <input type="range" min={0} max={50} step={0.5} aria-label="Target margin" value={Math.min(50, tNum ?? 0)} onChange={(e) => set({ targetRaw: e.target.value })} style={{ flex: "1 1 180px", accentColor: C.brand, height: 40 }} />
                    ) : null}
                    <Hov onClick={applySuggest} disabled={targetBad || tNum == null} style={{ height: 40, padding: "0 14px", borderRadius: 8, border: `1px solid ${C.brand}`, background: C.white, fontSize: 13, fontWeight: 600, color: C.brandDark, cursor: "pointer" }} hover={{ background: C.brandTint }}>
                      Use these in the table
                    </Hov>
                  </div>
                  {targetBad ? <span style={{ fontSize: 12, fontWeight: 600, color: C.bad }}>A target margin must be under 100%.</span> : null}
                  <CardGrid min={200} gap="gap-2" fill>
                    {rows.map((r) => {
                      const p = suggest(r);
                      return (
                        <div key={r.skuId} style={stat}>
                          <div style={{ fontSize: 13, fontWeight: 700 }}>{r.name}</div>
                          <Line k="Suggested" v={p == null ? "—" : `${rs(p)}/L`} strong />
                          <Line k={d.mode === "margin" ? "Profit" : "Margin"} v={p == null || r.totalSimPaise == null ? "—" : d.mode === "margin" ? `${rs(p - r.totalSimPaise)}/L` : pct(((p - r.totalSimPaise) / p) * 100)} />
                          <Line k={`${bands.floorPercent}% floor`} v={r.floorPricePaise == null ? "—" : `${rs(r.floorPricePaise)}/L`} />
                        </div>
                      );
                    })}
                  </CardGrid>
                  <button type="button" onClick={() => setAdvOpen(!advOpen)} aria-expanded={advOpen} style={{ alignSelf: "flex-start", display: "inline-flex", alignItems: "center", gap: 6, border: "none", background: "transparent", padding: "4px 0", fontSize: 13, fontWeight: 600, color: C.brandDark, cursor: "pointer" }}>
                    Advanced comparisons <Chevron open={advOpen} />
                  </button>
                  {advOpen ? (
                    <div className="cc-scroll" style={{ overflowX: "auto", border: `1px solid ${C.soft}`, borderRadius: 8 }}>
                      <div style={{ minWidth: 440 }}>
                        <div style={{ display: "grid", gridTemplateColumns: "minmax(90px,1fr) minmax(150px,1.4fr) minmax(170px,1.6fr)", background: "#F6F8FB", fontSize: 12, fontWeight: 600, color: C.muted }}>
                          <span style={{ padding: "8px 12px" }}>Pack</span>
                          <span style={{ padding: "8px 12px", textAlign: "right" }}>Keep the old ₹/L contribution</span>
                          <span style={{ padding: "8px 12px", textAlign: "right" }}>Keep the old margin %</span>
                        </div>
                        {rows.map((r) => {
                          const kp = keepContributionPrice(r);
                          const km = keepMarginPrice(r);
                          return (
                            <div key={r.skuId} style={{ display: "grid", gridTemplateColumns: "minmax(90px,1fr) minmax(150px,1.4fr) minmax(170px,1.6fr)", borderTop: `1px solid ${C.soft}`, fontSize: 13 }}>
                              <span style={{ padding: "8px 12px", fontWeight: 600 }}>{r.name}</span>
                              <span style={{ padding: "8px 12px", textAlign: "right" }}>{kp == null ? "—" : `${rs(kp)}/L`}</span>
                              <span style={{ padding: "8px 12px", textAlign: "right" }}>{km == null ? "—" : `${rs(km)}/L`}</span>
                            </div>
                          );
                        })}
                        <div style={{ padding: "8px 12px", fontSize: 12, color: C.muted, borderTop: `1px solid ${C.soft}` }}>
                          What the selling price would need to be, after your cost changes, to earn what today&rsquo;s price earns on the ERP costs. Blank where there is no price.
                        </div>
                      </div>
                    </div>
                  ) : null}
                </div>
              ) : null}
            </section>

            {/* 7 · ORDER SUMMARY */}
            <section style={card}>
              <Head n="7" title="Order summary" />
              <CardGrid min={140} gap="gap-2">
                <Stat k="Total quantity" v={`${calc.order.litres.toLocaleString("en-IN")} L`} />
                <Stat k="Sales value ex-GST" v={rs(calc.order.salesPaise, 0)} />
                <Stat k="Estimated cost" v={rs(calc.order.costPaise, 0)} />
                <Stat k="Est. contribution" v={rs(calc.order.contributionPaise, 0)} tone={calc.order.contributionPaise < 0 ? C.bad : C.ink} />
                <div style={stat}>
                  <div style={label}>Weighted margin</div>
                  <div style={{ marginTop: 4 }}>
                    <Pill m={calc.order.marginPercent} band={calc.order.marginPercent == null ? "none" : bandOfBands(calc.order.marginPercent, bands)} />
                  </div>
                </div>
              </CardGrid>
              {calc.order.unpriced.length ? (
                <div style={{ marginTop: 10, fontSize: 12, fontWeight: 600, color: C.warnInk }}>
                  Incomplete — {calc.order.unpriced.join(", ")} {calc.order.unpriced.length === 1 ? "has" : "have"} a quantity but no selling price, so sales, contribution and margin leave {calc.order.unpriced.length === 1 ? "it" : "them"} out.
                </div>
              ) : null}
              <p style={{ margin: "8px 0 0 0", fontSize: 12, color: C.muted }}>Ticked SKUs with a quantity. A bigger order never lowers the cost per litre here: no configured rule says by how much.</p>
            </section>

            {/* 8 · CUSTOMER */}
            <section style={card}>
              <Head n="8" title={<>Customer <span style={{ fontWeight: 500, color: C.muted }}>· optional</span></>} hint="y" />
              <Hint>Fills each SKU&rsquo;s price from their latest tax invoice, else their price list, else leaves it blank. Your edits stay a simulation.</Hint>
              <div style={{ display: "flex", gap: 12, flexWrap: "wrap", alignItems: "flex-start" }}>
                <div style={{ flex: "1 1 260px", position: "relative" }}>
                  {d.customer ? (
                    <div style={{ display: "flex", alignItems: "center", gap: 8, height: 44, padding: "0 6px 0 12px", border: `1px solid ${C.brandTint2}`, borderRadius: 8, background: C.brandTint }}>
                      <span style={{ flex: 1, fontSize: 14, fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{d.customer.name}</span>
                      <Hov onClick={() => pickCustomer(null)} style={{ height: 32, padding: "0 10px", borderRadius: 7, border: `1px solid ${C.brandTint2}`, background: C.white, fontSize: 12, fontWeight: 600, color: C.brandDark, cursor: "pointer" }} hover={{ background: C.hover }}>
                        Clear
                      </Hov>
                    </div>
                  ) : (
                    <label style={{ ...label, display: "flex", flexDirection: "column", gap: 6 }}>
                      Customer
                      <input value={custQ} onChange={(e) => searchCustomers(e.target.value)} placeholder="Type a shop's name, city or code" style={{ height: 44, padding: "0 12px", border: `1px solid ${C.line}`, borderRadius: 8, background: C.white, fontSize: 14, color: C.ink }} />
                    </label>
                  )}
                  {custHits.length ? (
                    <div style={{ position: "absolute", zIndex: 5, left: 0, right: 0, top: 72, background: C.white, border: `1px solid ${C.line}`, borderRadius: 8, boxShadow: "0 8px 24px rgba(15,27,51,0.12)", maxHeight: 280, overflowY: "auto" }}>
                      {custHits.map((c) => (
                        <Hov key={c.id} onClick={() => pickCustomer({ id: c.id, name: c.name })} style={{ display: "block", width: "100%", textAlign: "left", padding: "10px 12px", border: "none", background: C.white, cursor: "pointer" }} hover={{ background: C.hover }}>
                          <span style={{ display: "block", fontSize: 14, fontWeight: 600, color: C.ink }}>{c.name}</span>
                          <span style={{ display: "block", fontSize: 12, color: C.muted }}>{c.city || "—"}</span>
                        </Hov>
                      ))}
                    </div>
                  ) : null}
                </div>
                {d.customer ? (
                  <div style={{ flex: "2 1 320px", display: "flex", flexWrap: "wrap", gap: 6 }}>
                    {selected.map((s) => {
                      const t =
                        s.source === "invoice"
                          ? ["Last invoice", C.goodTint, C.good]
                          : s.source === "list"
                            ? ["Price list", C.blueTint, C.blue]
                            : s.source === "none"
                              ? ["No rate — type one", C.warnTint, C.warnInk]
                              : ["Edited by you", C.brandTint, C.brandDark];
                      return (
                        <span key={s.skuId} style={{ display: "inline-flex", alignItems: "center", gap: 6, height: 30, padding: "0 10px", borderRadius: 15, border: `1px solid ${C.soft}`, background: "#F6F8FB", fontSize: 12 }}>
                          <b style={{ color: C.ink }}>{s.name}</b>
                          <span style={{ height: 20, lineHeight: "20px", padding: "0 7px", borderRadius: 10, fontWeight: 600, background: t[1], color: t[2] }}>{t[0]}</span>
                        </span>
                      );
                    })}
                  </div>
                ) : null}
              </div>
            </section>

            {/* 9 · SAVE AND HISTORY */}
            <section style={card}>
              <Head n="9" title="Save and history" />
              <div style={{ display: "flex", gap: 12, flexWrap: "wrap", alignItems: "center" }}>
                <div style={{ flex: "1 1 260px", minWidth: 0 }}>
                  <div style={label}>Saves as</div>
                  <div style={{ fontSize: 14, fontWeight: 600, marginTop: 2 }}>{saveName}</div>
                  <div style={{ fontSize: 12, color: C.muted, marginTop: 2 }}>By {userName}</div>
                </div>
                <Hov
                  onClick={save}
                  disabled={busy || problems.length > 0}
                  title={problems.length ? problems.join("; ") : "Save this calculation as a new version"}
                  style={{ height: 44, minWidth: 120, padding: "0 20px", borderRadius: 8, border: `1px solid ${problems.length ? C.line : C.brand}`, background: problems.length ? C.soft : C.brand, color: problems.length ? C.muted : C.white, fontSize: 14, fontWeight: 600, cursor: problems.length ? "not-allowed" : "pointer" }}
                  hover={problems.length ? undefined : { background: C.brandDark }}
                >
                  Save
                </Hov>
              </div>
              {problems.length ? <div style={{ marginTop: 8, fontSize: 12, color: C.bad }}>Can&rsquo;t save yet: {problems.join("; ")}.</div> : null}
              <div style={{ display: "flex", alignItems: "center", gap: 10, marginTop: 16 }}>
                <span style={{ ...label, flex: 1 }}>History</span>
                <Segmented
                  label="Which history"
                  value={historyAll ? "all" : "this"}
                  options={[
                    ["this", "This product"],
                    ["all", "Every product"],
                  ]}
                  onPick={(v) => setHistoryAll(v === "all")}
                />
              </div>
              <div style={{ marginTop: 8, borderTop: `1px solid ${C.soft}` }}>
                {visibleHistory.length === 0 ? <p style={{ fontSize: 13, color: C.muted, margin: "12px 0 0 0" }}>Nothing saved yet{historyAll ? "" : " for this product"}.</p> : null}
                {visibleHistory.map((h) => (
                  <div key={h.id} style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap", padding: "10px 0", borderBottom: `1px solid ${C.soft}` }}>
                    <span style={{ height: 22, padding: "0 8px", borderRadius: 11, background: C.soft, color: C.body, fontSize: 11, fontWeight: 700, lineHeight: "22px" }}>V{h.version}</span>
                    <span style={{ flex: "1 1 220px", minWidth: 0 }}>
                      <span style={{ display: "block", fontSize: 13, fontWeight: 600 }}>{h.name}</span>
                      <span style={{ display: "block", fontSize: 12, color: C.muted }}>
                        {h.createdBy} · {day(h.createdAt)}
                        {h.customerName ? ` · for ${h.customerName}` : ""}
                      </span>
                    </span>
                    {h.orderMarginPercent == null ? (
                      <span style={{ fontSize: 12, color: C.muted }}>No order</span>
                    ) : (
                      <Pill m={h.orderMarginPercent} band={bandOfBands(h.orderMarginPercent, bands)} />
                    )}
                    <Hov onClick={() => open(h)} style={{ height: 34, padding: "0 12px", borderRadius: 7, border: `1px solid ${C.line}`, background: C.white, fontSize: 12, fontWeight: 600, color: C.body, cursor: "pointer" }} hover={{ background: C.hover }}>
                      Open
                    </Hov>
                  </div>
                ))}
              </div>
              <p style={{ margin: "10px 0 0 0", fontSize: 12, color: C.muted }}>A saved version never changes. Opening one shows the rates it was saved with, not today&rsquo;s; saving again makes the next version of the same calculation.</p>
            </section>
          </>
        ) : null}
      </div>
    </div>
  );
}

/* ----------------------------------------------------------- small pieces */

function bandOfBands(m: number, b: MarginBands): Band {
  return m >= b.healthyAtOrAbove ? "healthy" : m >= b.fairAtOrAbove ? "fair" : m >= b.thinAtOrAbove ? "thin" : "loss";
}

function Chevron({ open }: { open: boolean }) {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke={C.muted} strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden style={{ transform: open ? "rotate(180deg)" : "none", transition: "transform 120ms" }}>
      <path d="M6 9l6 6 6-6" />
    </svg>
  );
}

function Line({ k, v, strong }: { k: string; v: string; strong?: boolean }) {
  return (
    <div style={{ display: "flex", justifyContent: "space-between", marginTop: strong ? 6 : 2, fontSize: 12, color: C.muted }}>
      <span>{k}</span>
      <span style={strong ? { fontSize: 15, fontWeight: 700, color: "#2A0F8F" } : { fontWeight: 600, color: C.body }}>{v}</span>
    </div>
  );
}

function Stat({ k, v, tone }: { k: string; v: string; tone?: string }) {
  return (
    <div style={stat}>
      <div style={label}>{k}</div>
      <div style={{ fontSize: 18, fontWeight: 700, marginTop: 2, color: tone ?? C.ink }}>{v}</div>
    </div>
  );
}

/** The eight rows, SKUs across: a sticky label column and one column per ticked SKU, horizontally scrollable. */
function ProfitTable({ rows, skus, bomPerL, onSell, onQty }: { rows: SkuResult[]; skus: SkuState[]; bomPerL: number | null; onSell: (id: string, v: string) => void; onQty: (id: string, v: string) => void }) {
  const cell: React.CSSProperties = { height: 44, display: "flex", alignItems: "center", borderBottom: `1px solid ${C.soft}`, boxSizing: "border-box" };
  const labels: [string, React.CSSProperties?][] = [
    ["BOM cost"],
    ["Packing cost"],
    ["Total cost", { fontWeight: 700, color: C.ink, background: "#F6F8FB" }],
    ["Cost change"],
    ["Selling price", { fontWeight: 600, color: C.brandDark }],
    ["Contribution"],
    ["Margin"],
    ["Order quantity", { borderBottom: "none" }],
  ];
  const inBox = (border: string, bg: string): React.CSSProperties => ({ display: "inline-flex", alignItems: "center", height: 36, width: 108, border: `1px solid ${border}`, borderRadius: 7, background: bg, padding: "0 8px", boxSizing: "border-box" });
  return (
    <div className="cc-scroll" style={{ overflowX: "auto" }}>
      <div style={{ display: "flex", minWidth: "100%", fontSize: 13 }}>
        <div style={{ position: "sticky", left: 0, zIndex: 1, background: C.white, flex: "0 0 140px", borderRight: `1px solid ${C.soft}` }}>
          <div style={{ height: 64, display: "flex", alignItems: "flex-end", padding: "0 12px 8px 16px", borderBottom: `1px solid ${C.line}`, boxSizing: "border-box", fontSize: 12, fontWeight: 600, color: C.muted }}>₹ per litre</div>
          {labels.map(([t, s]) => (
            <div key={t} style={{ ...cell, padding: "0 12px 0 16px", fontWeight: 500, color: C.body, ...s }}>
              {t}
            </div>
          ))}
        </div>
        {rows.map((r, i) => {
          const s = skus[i]!;
          const v = (body: React.ReactNode, extra?: React.CSSProperties) => <div style={{ ...cell, justifyContent: "flex-end", padding: "0 14px", ...extra }}>{body}</div>;
          const dc = r.changePaise == null || Math.abs(r.changePaise) < 0.5 ? C.muted : r.changePaise > 0 ? C.bad : C.good;
          return (
            <div key={r.skuId} style={{ flex: "1 0 150px", maxWidth: 220 }}>
              <div style={{ height: 64, display: "flex", flexDirection: "column", justifyContent: "flex-end", alignItems: "flex-end", padding: "0 14px 8px 14px", borderBottom: `1px solid ${C.line}`, boxSizing: "border-box", textAlign: "right" }}>
                <span title={r.name} style={{ fontSize: 13, lineHeight: "16px", fontWeight: 700, color: C.ink, display: "-webkit-box", WebkitLineClamp: 2, WebkitBoxOrient: "vertical", overflow: "hidden" }}>{r.name}</span>
                <span style={{ fontSize: 11, color: C.muted }}>{s.packing}</span>
              </div>
              {v(rs(bomPerL))}
              {v(rs(r.packSimPaise))}
              {v(rs(r.totalSimPaise), { background: "#F6F8FB", fontWeight: 700 })}
              {v(`${signed(r.changePaise)}${r.changePercent == null ? "" : ` · ${signedPct(r.changePercent)}`}`, { fontWeight: 600, color: dc, whiteSpace: "nowrap" })}
              <div style={{ ...cell, justifyContent: "flex-end", padding: "0 8px" }}>
                <span style={inBox(C.brandTint2, "#FBF9FF")}>
                  <span style={{ color: C.muted }}>₹</span>
                  <input aria-label={`${r.name} selling price per litre`} inputMode="decimal" placeholder="Enter" value={s.sellRaw} onChange={(e) => onSell(r.skuId, cleanDecimal(e.target.value, 2))} style={{ ...inputBare, textAlign: "right", fontWeight: 700 }} />
                </span>
              </div>
              {v(r.contributionPaise == null ? "Needs a price" : rs(r.contributionPaise), { fontWeight: 600, color: r.contributionPaise == null ? C.muted : r.contributionPaise < 0 ? C.bad : C.ink })}
              {v(<Pill m={r.marginPercent} band={r.band} />)}
              <div style={{ ...cell, justifyContent: "flex-end", padding: "0 8px", borderBottom: "none" }}>
                <span style={inBox(C.line, C.white)}>
                  <input aria-label={`${r.name} order litres`} inputMode="decimal" placeholder="0" value={s.qtyRaw} onChange={(e) => onQty(r.skuId, cleanDecimal(e.target.value, 3))} style={{ ...inputBare, textAlign: "right" }} />
                  <span style={{ color: C.muted, paddingLeft: 4 }}>L</span>
                </span>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

/**
 * The share sheet as a PNG, drawn from the names and selling prices alone —
 * the image is made from the same rows the sheet shows and nothing else, so
 * no cost can ride along in it.
 */
function shareSheetPng(product: string, forWhom: string, rows: { name: string; packing: string; perL: string; perPack: string }[], dateText: string): string {
  const W = 720;
  const rowH = 64;
  const H = 120 + 44 + rows.length * rowH + 48;
  const scale = 2;
  const canvas = document.createElement("canvas");
  canvas.width = W * scale;
  canvas.height = H * scale;
  const g = canvas.getContext("2d")!;
  g.scale(scale, scale);
  const font = (w: number, s: number) => `${w} ${s}px Geist, system-ui, -apple-system, "Segoe UI", sans-serif`;
  g.fillStyle = C.white;
  g.fillRect(0, 0, W, H);
  g.fillStyle = C.ink;
  g.fillRect(0, 0, W, 120);
  g.fillStyle = C.faint;
  g.font = font(500, 14);
  g.fillText("Mahek Marketing India · Rate sheet", 28, 44);
  g.fillStyle = C.white;
  g.font = font(700, 26);
  g.fillText(product, 28, 82);
  g.textAlign = "right";
  g.fillStyle = C.faint;
  g.font = font(500, 14);
  g.fillText("For", W - 28, 60);
  g.fillStyle = C.white;
  g.font = font(600, 16);
  g.fillText(forWhom, W - 28, 84);
  g.textAlign = "left";
  g.fillStyle = "#F6F8FB";
  g.fillRect(0, 120, W, 44);
  g.fillStyle = C.muted;
  g.font = font(600, 13);
  g.fillText("Pack", 28, 147);
  g.textAlign = "right";
  g.fillText("₹ / litre", W - 190, 147);
  g.fillText("₹ / pack", W - 28, 147);
  rows.forEach((r, i) => {
    const y = 164 + i * rowH;
    g.fillStyle = C.soft;
    g.fillRect(0, y, W, 1);
    g.textAlign = "left";
    g.fillStyle = C.ink;
    g.font = font(600, 16);
    g.fillText(r.name, 28, y + 28);
    g.fillStyle = C.muted;
    g.font = font(400, 13);
    g.fillText(r.packing, 28, y + 48);
    g.textAlign = "right";
    g.fillStyle = C.ink;
    g.font = font(600, 16);
    g.fillText(r.perL, W - 190, y + 38);
    g.font = font(700, 16);
    g.fillText(r.perPack, W - 28, y + 38);
  });
  const fy = 164 + rows.length * rowH;
  g.fillStyle = "#F6F8FB";
  g.fillRect(0, fy, W, 48);
  g.textAlign = "left";
  g.fillStyle = C.muted;
  g.font = font(400, 13);
  g.fillText(`GST and freight extra. Rates as on ${dateText}.`, 28, fy + 29);
  return canvas.toDataURL("image/png");
}
