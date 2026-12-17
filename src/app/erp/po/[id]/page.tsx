import { notFound, redirect } from "next/navigation";
import { erpContext } from "@/lib/erp/access";
import { erpLink } from "@/lib/erp/registry";
import { correctionLabel, pricedLines, purchaseOrderViews } from "@/lib/erp/screens/purchase-flow";
import { poName, poLineFigures, poTotals } from "@/lib/erp/engines/purchase-flow";
import { amountInWords, poTermLines } from "@/lib/erp/engines/po-print";
import { poPrintParties } from "@/lib/erp/po-print-data";
import { fdLong, inr, inrRate, nf } from "@/lib/erp/ui";
import { Td, Th } from "@/components/ui/primitives";
import { getConfig } from "@/lib/config/store";
import { linkClass } from "../../_ui/look";
import { PrintButton } from "./print-button";
import { calendarDate } from "@/lib/business-date";

/**
 * The PURCHASE ORDER as it is printed, or saved as a PDF from the browser's
 * print dialog: letterhead, parties, lines, totals, terms and a blank space to
 * sign in. Only an approved PO has one. The PDF that Share… sends is a
 * different document (`lib/erp/po-pdf.ts`).
 *
 * Everything about the company and the terms is a setting (Admin Console →
 * ERP → Purchase), and a detail nobody has filled in is left off.
 *
 * THE RATES ARE ON THE PAPER ONLY FOR WHOEVER MAY SEE PURCHASE MONEY. Without
 * the power the same paper prints with the items, quantities, vendor, delivery
 * and terms, and every money column, the totals and the amount in words are
 * left off rather than drawn blank.
 */
export default async function PurchaseOrderPrint({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const ctx = await erpContext();
  if (!ctx.screens.has("purchaseOrders")) redirect("/erp");
  const [p] = await purchaseOrderViews({ ids: [id] });
  if (!p) notFound();
  const back = erpLink("purchaseOrders", { open: p.po.id });
  if (!p.po.approvedAt || p.po.status === "Rejected" || p.po.status === "Pending approval")
    return (
      <div className="p-6 text-sm text-body">
        {poName(p.po)} is {p.po.status.toLowerCase()} — a PO is printed once it is approved.{" "}
        <a href={back} className={linkClass("brand")}>
          Back to the PO
        </a>
      </div>
    );
  const [parties, config] = await Promise.all([poPrintParties(p.po.supplierId, p.po.godownId), getConfig()]);
  const setting = (k: `erp.purchase.po${"Company" | "Signatory"}${string}` & keyof typeof config) => String(config[k] ?? "").trim();
  const company = {
    name: setting("erp.purchase.poCompanyName"),
    office: setting("erp.purchase.poCompanyOffice"),
    factory: setting("erp.purchase.poCompanyFactory"),
    phone: setting("erp.purchase.poCompanyPhone"),
    email: setting("erp.purchase.poCompanyEmail"),
    website: setting("erp.purchase.poCompanyWebsite"),
    gstin: setting("erp.purchase.poCompanyGstin"),
    msme: setting("erp.purchase.poCompanyMsme"),
  };
  const signatory = { name: setting("erp.purchase.poSignatoryName"), title: setting("erp.purchase.poSignatoryTitle") };
  /* The signature: the uploaded photo or the name in handwriting, whichever the setting says. Neither filled in: a blank space. */
  const photo = config["erp.purchase.poSignatureType"] === "Uploaded photo";
  const signatureImage = photo ? config["erp.purchase.poSignatureImage"] : "";
  const signatureText = photo ? "" : signatory.name;
  const terms = poTermLines(config["erp.purchase.poTerms"], { godown: p.godown, paymentTerms: p.po.paymentTerms });
  const half = Math.ceil(terms.length / 2);

  const money = ctx.powers.has("viewPurchaseMoney");
  const t = poTotals(pricedLines(p), p.po.freightPaise);
  /* Each line as ordered, then its live correction lines (0357), so the paper says what the PO now is. */
  let no = 0;
  const rows = p.lines.flatMap((l, li) => [
    { key: l.id, label: String(++no), item: l.item, quantity: l.quantity, unit: l.unit, ratePaise: l.ratePaise, gstBp: l.gstBp, correction: false },
    ...l.corrections
      .map((c, ci) => ({ c, label: correctionLabel(li, ci) }))
      .filter((x) => !x.c.cancelledAt)
      .map(({ c, label }) => ({
        key: c.id,
        label,
        item: `${l.item} · correction: ${c.kind === "extra" ? "extra received" : "not delivered"}${c.prNumber != null ? ` (PR ${c.prNumber})` : ""}`,
        quantity: c.quantity,
        unit: l.unit,
        ratePaise: c.ratePaise,
        gstBp: c.gstBp,
        correction: true,
      })),
  ]);
  const rates = new Set(rows.map((l) => l.gstBp));
  const gstLabel = rates.size === 1 ? `GST @ ${[...rates][0] / 100}%` : "GST";
  /* The rupee sign is in the column heading, so the cells carry the figure alone. */
  const bare = (s: string) => s.replace("₹", "");
  const name = poName(p.po);
  const number = `${name}${p.po.revision ? ` · Rev ${p.po.revision}` : ""}`;
  const approvedOn = p.po.approvedAt ? fdLong(calendarDate(p.po.approvedAt)) : null;

  return (
    <div className="mx-auto grid w-full max-w-[calc(210mm+48px)] gap-4 p-6">
      <style>{paperCss(name)}</style>
      <div className="flex items-center justify-between gap-3 print:hidden">
        <a href={back} className={linkClass("brand", "text-sm")}>
          ← Back to {name}
        </a>
        <PrintButton />
      </div>
      {money ? null : (
        <p className="text-meta text-muted print:hidden">Printed without rates — purchase money is not on your account. Accounts print and share the copy with rates.</p>
      )}
      <article className="po-paper">
        <header className="po-head">
          {/* eslint-disable-next-line @next/next/no-img-element -- a print page: the plain image prints where next/image may lazy-load */}
          <img src="/brand/mahek-logo.png" alt="Mahek" className="po-logo" />
          <div className="po-company">
            {company.name ? <div className="po-company-name">{company.name}</div> : null}
            {company.office ? <Line icon="pin">{company.office}</Line> : null}
            {company.factory ? <Line icon="factory">Factory: {company.factory}</Line> : null}
            {company.phone ? <Line icon="phone">{company.phone}</Line> : null}
            {company.email ? <Line icon="mail">{company.email}</Line> : null}
            {company.website ? <Line icon="globe">{company.website}</Line> : null}
            {company.gstin || company.msme ? (
              <div className="po-line po-line-plain">
                {company.gstin ? (
                  <span>
                    <b>GSTIN:</b> {company.gstin}
                  </span>
                ) : null}
                {company.gstin && company.msme ? <span className="po-sep">|</span> : null}
                {company.msme ? (
                  <span>
                    <b>MSME:</b> {company.msme}
                  </span>
                ) : null}
              </div>
            ) : null}
          </div>
          <div className="po-title">
            <div className="po-ribbon">PURCHASE ORDER</div>
            <div className="po-title-body">
              <div className="po-title-label">PO No.</div>
              <div className="po-title-no">{name}</div>
              {p.po.revision ? <div className="po-title-rev">Rev {p.po.revision}</div> : null}
              <div className="po-title-date">
                <b>Date:</b> {fdLong(p.po.poDate)}
              </div>
            </div>
          </div>
        </header>

        <section className="po-parties">
          <div className="po-card">
            <div className="po-h" role="heading" aria-level={2}>SUPPLIER (VENDOR)</div>
            <div className="po-card-body">
              <div className="po-card-name">{p.supplier}</div>
              {parties.supplier.address ? <div>{parties.supplier.address}</div> : null}
              {parties.supplier.gstin ? <Fact l="GSTIN">{parties.supplier.gstin}</Fact> : null}
              {p.supplierPhone ? <Fact l="Phone">{p.supplierPhone}</Fact> : null}
              {p.supplierEmail ? <Fact l="Email">{p.supplierEmail}</Fact> : null}
            </div>
          </div>
          <div className="po-card">
            <div className="po-h" role="heading" aria-level={2}>DELIVER TO</div>
            <div className="po-card-body">
              <div className="po-card-name">{p.godown}</div>
              {parties.godown.address ? <div>{parties.godown.address}</div> : null}
              {parties.godown.gstin ? <Fact l="GSTIN">{parties.godown.gstin}</Fact> : null}
              {parties.godown.phone ? <Fact l="Phone">{parties.godown.phone}</Fact> : null}
            </div>
          </div>
          <div className="po-card">
            <div className="po-h" role="heading" aria-level={2}>PO DETAILS</div>
            <dl className="po-card-body po-details">
              <Detail l="PO No.">{number}</Detail>
              <Detail l="Date">{fdLong(p.po.poDate)}</Detail>
              <Detail l="Delivery By">{fdLong(p.po.deliveryDate)}</Detail>
              {p.po.paymentTerms ? <Detail l="Payment Terms">{p.po.paymentTerms}</Detail> : null}
              <Detail l="Currency">INR</Detail>
            </dl>
          </div>
        </section>

        <table className="po-table">
          {money ? (
            <colgroup>
              <col style={{ width: "5%" }} />
              <col />
              <col style={{ width: "10%" }} />
              <col style={{ width: "6.5%" }} />
              <col style={{ width: "11%" }} />
              <col style={{ width: "13%" }} />
              <col style={{ width: "7%" }} />
              <col style={{ width: "12%" }} />
              <col style={{ width: "13.5%" }} />
            </colgroup>
          ) : (
            <colgroup>
              <col style={{ width: "7%" }} />
              <col />
              <col style={{ width: "18%" }} />
              <col style={{ width: "13%" }} />
            </colgroup>
          )}
          <thead>
            <tr>
              <Th className="po-c">#</Th>
              <Th>Item description</Th>
              <Th className="po-r">Quantity</Th>
              <Th className="po-c">Unit</Th>
              {money ? (
                <>
                  <Th className="po-r">Rate (₹)</Th>
                  <Th className="po-r">Amount (₹)</Th>
                  <Th className="po-c">GST %</Th>
                  <Th className="po-r">GST amount (₹)</Th>
                  <Th className="po-r">Total (₹)</Th>
                </>
              ) : null}
            </tr>
          </thead>
          <tbody>
            {rows.map((l) => {
              const f = poLineFigures(l);
              return (
                <tr key={l.key}>
                  <Td className="po-c">{l.label}</Td>
                  <Td className={l.correction ? "po-correction" : undefined}>{l.item}</Td>
                  <Td className="po-r">
                    {l.quantity > 0 && l.correction ? "+" : ""}
                    {nf(l.quantity)}
                  </Td>
                  <Td className="po-c">{l.unit}</Td>
                  {money ? (
                    <>
                      <Td className="po-r">{bare(inrRate(l.ratePaise))}</Td>
                      <Td className="po-r">{bare(inr(f.amountPaise))}</Td>
                      <Td className="po-c">{l.gstBp / 100}%</Td>
                      <Td className="po-r">{bare(inr(f.gstPaise))}</Td>
                      <Td className="po-r">{bare(inr(f.totalPaise))}</Td>
                    </>
                  ) : null}
                </tr>
              );
            })}
          </tbody>
        </table>

        {money ? (
          <section className="po-money">
            <div className="po-words">
              <div className="po-h" role="heading" aria-level={2}>TOTAL IN WORDS</div>
              <p>{amountInWords(t.totalPaise)}</p>
            </div>
            <dl className="po-totals">
              <Total l="Sub Total">{inr(t.amountPaise)}</Total>
              <Total l={gstLabel}>{inr(t.gstPaise)}</Total>
              {t.freightPaise ? <Total l="Freight">{inr(t.freightPaise)}</Total> : null}
              {t.roundOffPaise ? <Total l="Round off">{inr(t.roundOffPaise)}</Total> : null}
              <div className="po-grand">
                <dt>Total Amount (₹)</dt>
                <dd>{inr(t.totalPaise)}</dd>
              </div>
            </dl>
          </section>
        ) : null}

        {p.po.remarks ? (
          <section className="po-note">
            <div className="po-h" role="heading" aria-level={2}>NOTE</div>
            <p>{p.po.remarks}</p>
          </section>
        ) : null}

        {terms.length ? (
          <section className="po-terms">
            <div className="po-h" role="heading" aria-level={2}>TERMS &amp; CONDITIONS</div>
            <div className="po-terms-cols">
              {[terms.slice(0, half), terms.slice(half)].map((col, i) => (
                <ol key={i} start={i === 0 ? 1 : half + 1}>
                  {col.map((term, j) => (
                    <li key={j} value={i * half + j + 1}>
                      {term}
                    </li>
                  ))}
                </ol>
              ))}
            </div>
          </section>
        ) : null}

        <footer className="po-sign">
          <div className="po-sign-note">
            <b>Please quote {name} on your invoice and delivery challan.</b>
            <div>For any queries, contact our purchase department.</div>
            {p.approver ? <div className="po-approver">Approved by {p.approver}</div> : null}
          </div>
          <div className="po-sign-box">
            {company.name ? <div>For {company.name}</div> : null}
            <div className="po-sign-space">
              {/* eslint-disable-next-line @next/next/no-img-element -- a data: URL from settings; next/image has nothing to optimise */}
              {signatureImage ? <img src={signatureImage} alt="Authorised signature" className="po-sign-image" /> : null}
              {signatureText ? <span className="po-sign-written">{signatureText}</span> : null}
            </div>
            <div className="po-sign-line">
              <div>
                {signatory.name ? <b>{signatory.name}</b> : null}
                {signatory.title ? <div>{signatory.title}</div> : null}
              </div>
              {approvedOn ? (
                <div className="po-sign-date">
                  <b>Date:</b> {approvedOn}
                </div>
              ) : null}
            </div>
          </div>
        </footer>
      </article>
    </div>
  );
}

const ICONS = {
  pin: "M12 2a7 7 0 0 0-7 7c0 5 7 13 7 13s7-8 7-13a7 7 0 0 0-7-7zm0 9.5a2.5 2.5 0 1 1 0-5 2.5 2.5 0 0 1 0 5z",
  factory: "M2 22V10l6 4v-4l6 4V3h8v19H2zm3-3h3v-2H5v2zm6 0h3v-2h-3v2zm6 0h3v-2h-3v2z",
  phone: "M6.6 10.8a15 15 0 0 0 6.6 6.6l2.2-2.2c.3-.3.7-.4 1-.2 1.1.4 2.3.6 3.6.6.6 0 1 .4 1 1V20c0 .6-.4 1-1 1A17 17 0 0 1 3 4c0-.6.4-1 1-1h3.5c.6 0 1 .4 1 1 0 1.3.2 2.5.6 3.6.1.3 0 .7-.2 1l-2.3 2.2z",
  mail: "M2 4h20v16H2V4zm10 9 8-5V6l-8 5-8-5v2l8 5z",
  globe: "M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm-1 17.9A8 8 0 0 1 4.3 10L9 15v1a2 2 0 0 0 2 2v1.900zm6.900-2.500A2 2 0 0 0 16 16h-1v-3a1 1 0 0 0-1-1H8v-2h2a1 1 0 0 0 1-1V7h2a2 2 0 0 0 2-2v-.4a8 8 0 0 1 2.900 12.800z",
};

function Line({ icon, children }: { icon: keyof typeof ICONS; children: React.ReactNode }) {
  return (
    <div className="po-line">
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path d={ICONS[icon]} fillRule="evenodd" />
      </svg>
      <span>{children}</span>
    </div>
  );
}

function Fact({ l, children }: { l: string; children: React.ReactNode }) {
  return (
    <div>
      <b>{l}:</b> {children}
    </div>
  );
}

function Detail({ l, children }: { l: string; children: React.ReactNode }) {
  return (
    <>
      <dt>{l}</dt>
      <dd>:</dd>
      <dd>{children}</dd>
    </>
  );
}

function Total({ l, children }: { l: string; children: React.ReactNode }) {
  return (
    <div>
      <dt>{l}</dt>
      <dd>{children}</dd>
    </div>
  );
}

/**
 * The paper's own styles, in millimetres and points. A4 portrait with 10 mm
 * margins and the PO and page number in the bottom margin of every page; the
 * item table's heading repeats on each page, and a row, the totals, the terms
 * and the signature are never split across two. Choose "Default" margins in
 * the print dialog — "None" overrides all of this.
 *
 * The blue is the theme's own `info` and `info-soft`; no colour is added here.
 */
function paperCss(name: string): string {
  const blue = "var(--color-info)";
  const soft = "var(--color-info-soft)";
  const line = "var(--color-line)";
  const ink = "var(--color-ink)";
  /* Plain text in a CSS string, inside a <style> element: nothing that could close either. */
  const label = name.replace(/[\\"<>\r\n]/g, " ");
  const t = "html body .po-paper .po-table";
  return `
@font-face { font-family: "PO Signature"; src: url("/fonts/po-signature.woff2") format("woff2"); font-weight: 400; font-style: normal; font-display: block; }
@page { size: A4 portrait; margin: 10mm 10mm 13mm;
  @bottom-right { content: "${label}  ·  Page " counter(page) " of " counter(pages); font: 7pt sans-serif; } }
@media print {
  body * { visibility: hidden; }
  .po-paper, .po-paper * { visibility: visible; }
  html body .po-paper { position: absolute; inset: 0 auto auto 0; width: 100%; padding: 0; min-height: 0; box-shadow: none; }
}
.po-paper { box-sizing: border-box; background: white; color: ${ink}; box-shadow: 0 1px 2px rgb(0 0 0 / .2), 0 10px 28px rgb(0 0 0 / .14); padding: 10mm; min-height: 297mm; font-size: 8.2pt; line-height: 1.38; overflow-wrap: anywhere; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
.po-paper .po-h { margin: 0; padding: 1.5mm 3mm; background: ${soft}; color: ${blue}; font-size: 8pt; line-height: 1.3; font-weight: 700; letter-spacing: .03em; }
.po-paper p, .po-paper dl, .po-paper dd, .po-paper ol { margin: 0; }

.po-head { display: grid; grid-template-columns: 27mm minmax(0, 1fr) 48mm; gap: 3.5mm; align-items: start; break-inside: avoid; }
.po-logo { width: 27mm; height: 27mm; display: block; object-fit: contain; }
.po-company { display: grid; gap: 0.8mm; font-size: 7.6pt; align-content: start; padding-top: 1mm; }
.po-company-name { color: ${blue}; font-size: 16.5pt; line-height: 1.12; font-weight: 700; margin-bottom: 1mm; }
.po-line { display: grid; grid-template-columns: 3.2mm minmax(0, 1fr); gap: 1.6mm; align-items: start; }
.po-line svg { width: 3.2mm; height: 3.2mm; fill: ${blue}; margin-top: 0.15mm; }
.po-line-plain { display: flex; flex-wrap: wrap; gap: 0 2mm; padding-left: 4.8mm; }
.po-sep { color: ${blue}; }
.po-title { background: ${soft}; border-radius: 0 0 0 3mm; overflow: hidden; }
.po-ribbon { background: ${blue}; color: white; font-size: 12pt; font-weight: 700; letter-spacing: .02em; text-align: center; padding: 3mm 2mm 3mm 5mm; clip-path: polygon(0 0, 100% 0, 100% 100%, 5mm 100%); white-space: nowrap; }
.po-title-body { padding: 2.5mm 4mm 3mm; }
.po-title-label { color: ${blue}; font-weight: 600; font-size: 8pt; }
.po-title-no { color: ${blue}; font-weight: 700; font-size: 17pt; line-height: 1.15; }
.po-title-rev { color: ${blue}; font-weight: 600; }
.po-title-date { margin-top: 2mm; padding-top: 2mm; border-top: 0.3mm solid ${blue}; }

.po-parties { display: grid; grid-template-columns: 1.12fr 0.92fr 1.06fr; gap: 3mm; margin-top: 4mm; break-inside: avoid; }
.po-card { border: 0.25mm solid ${line}; border-radius: 1.5mm; overflow: hidden; min-width: 0; }
.po-card-body { padding: 2mm 3mm 2.5mm; display: grid; gap: 0.9mm; align-content: start; }
.po-card-name { font-weight: 700; font-size: 9pt; }
.po-details { grid-template-columns: auto auto minmax(0, 1fr); gap: 1.3mm 1.6mm; }

${t} { width: 100%; border-collapse: collapse; table-layout: fixed; margin-top: 4mm; }
${t} thead { display: table-header-group; }
${t} tr { break-inside: avoid; }
${t} th { position: static; border-radius: 0 !important; height: auto; white-space: normal; background: ${blue}; color: white; text-align: left; vertical-align: middle; font-size: 6.6pt; line-height: 1.25; font-weight: 700; text-transform: uppercase; letter-spacing: .02em; padding: 2.2mm 1.2mm; border: 0.25mm solid ${blue}; border-left-color: white; border-right-color: white; overflow-wrap: normal; }
${t} td { height: auto; white-space: normal; color: ${ink}; font-size: 7.8pt; line-height: 1.3; padding: 1.9mm 1.2mm; border: 0.25mm solid ${line}; vertical-align: top; overflow-wrap: anywhere; font-variant-numeric: tabular-nums; }
${t} .po-c { text-align: center; }
${t} .po-r { text-align: right; }
${t} td.po-correction { color: var(--color-body); }

.po-money { display: grid; grid-template-columns: minmax(0, 1.75fr) minmax(0, 1.25fr); gap: 4mm; align-items: start; margin-top: 3.5mm; break-inside: avoid; }
.po-words { border: 0.25mm solid ${line}; border-radius: 1.5mm; overflow: hidden; }
.po-words p { padding: 2.5mm 3mm 3mm; font-size: 8.6pt; }
.po-totals { border: 0.25mm solid ${line}; border-radius: 1.5mm; overflow: hidden; font-variant-numeric: tabular-nums; }
.po-totals > div { display: flex; justify-content: space-between; gap: 3mm; padding: 1.6mm 3mm; border-bottom: 0.25mm solid ${line}; }
.po-totals > div.po-grand { border-bottom: 0; background: ${soft}; color: ${blue}; font-weight: 700; font-size: 10pt; align-items: baseline; padding: 2.4mm 3mm; }

.po-note { margin-top: 3.5mm; border: 0.25mm solid ${line}; border-radius: 1.5mm; overflow: hidden; }
.po-note p { padding: 2mm 3mm 2.5mm; white-space: pre-wrap; }

.po-terms { margin-top: 3.5mm; border: 0.25mm solid ${line}; border-radius: 1.5mm; overflow: hidden; break-inside: avoid; }
.po-terms .po-h { background: ${blue}; color: white; }
.po-terms-cols { display: grid; grid-template-columns: 1fr 1fr; padding: 2.5mm 0; }
.po-terms ol { list-style: decimal; padding: 0 3.5mm 0 8mm; display: grid; gap: 1mm; align-content: start; font-size: 6.9pt; line-height: 1.33; }
.po-terms ol + ol { border-left: 0.25mm solid ${line}; }

.po-sign { display: grid; grid-template-columns: minmax(0, 1.35fr) minmax(0, 1fr); margin-top: 4mm; break-inside: avoid; }
.po-sign-note { display: grid; gap: 1mm; align-content: center; padding: 2mm 4mm 2mm 3mm; border-right: 0.25mm solid ${line}; }
.po-sign-note b { font-size: 8.6pt; }
.po-approver { color: var(--color-body); font-size: 7.2pt; }
.po-sign-box { padding: 0 2mm 0 6mm; }
.po-sign-space { height: 16mm; display: flex; align-items: flex-end; padding-bottom: 0.6mm; }
.po-sign-image { display: block; max-width: 58mm; max-height: 15.4mm; object-fit: contain; object-position: left bottom; }
.po-sign-written { font-family: "PO Signature", cursive; font-size: 19pt; line-height: 1.15; color: ${blue}; }
.po-sign-line { border-top: 0.3mm solid ${ink}; padding-top: 1.2mm; display: flex; justify-content: space-between; align-items: end; gap: 3mm; min-height: 7mm; }
.po-sign-date { white-space: nowrap; }
`;
}
