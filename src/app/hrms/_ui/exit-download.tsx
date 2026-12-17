"use client";

import { DESK_PLAIN } from "./advances-actions";

/* ---------------------------------------------------------------------------
 * "Download statement": the settlement statement as a printable page the
 * leaver can be handed, built in the browser from the same figures the
 * screen shows. Brackets mark what is shown, not deducted — as on screen.
 * ------------------------------------------------------------------------- */

export type StatementDoc = {
  file: string;
  title: string;
  head: string[];
  pay: [string, string][];
  payTotal: string;
  recover: [string, string, boolean][];
  recoverTotal: string;
  net: string;
  foot: string[];
};

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

function html(d: StatementDoc): string {
  const rows = (r: [string, string][]) => r.map(([l, v]) => `<tr><td>${esc(l)}</td><td class="n">${esc(v)}</td></tr>`).join("");
  return `<!doctype html><html><head><meta charset="utf-8"><title>${esc(d.title)}</title><style>
body{font:14px system-ui,sans-serif;margin:32px;color:rgb(34,34,34)}h1{font-size:20px;margin:0 0 4px}p{margin:2px 0;color:rgb(85,85,85)}
table{width:100%;border-collapse:collapse;margin-top:16px}td,th{padding:6px 8px;border-bottom:1px solid rgb(221,221,221);text-align:left}.n{text-align:right;font-variant-numeric:tabular-nums}
tfoot td{font-weight:700}.net{margin-top:16px;font-size:18px;font-weight:700}.s{color:rgb(136,136,136)}
</style></head><body><h1>${esc(d.title)}</h1>${d.head.map((h) => `<p>${esc(h)}</p>`).join("")}
<table><thead><tr><th>Payable</th><th class="n">₹</th></tr></thead><tbody>${rows(d.pay)}</tbody><tfoot><tr><td>Total payable</td><td class="n">${esc(d.payTotal)}</td></tr></tfoot></table>
<table><thead><tr><th>Recovered</th><th class="n">₹</th></tr></thead><tbody>${d.recover
    .map(([l, v, shown]) => `<tr><td>${esc(l)}</td><td class="n${shown ? " s" : ""}">${esc(v)}</td></tr>`)
    .join("")}</tbody><tfoot><tr><td>Total recovered</td><td class="n">${esc(d.recoverTotal)}</td></tr></tfoot></table>
<div class="net">Net to pay ${esc(d.net)}</div>${d.foot.map((f) => `<p>${esc(f)}</p>`).join("")}</body></html>`;
}

export function DownloadStatement({ doc }: { doc: StatementDoc }) {
  return (
    <button
      type="button"
      className={DESK_PLAIN}
      onClick={() => {
        const url = URL.createObjectURL(new Blob([html(doc)], { type: "text/html" }));
        const a = document.createElement("a");
        a.href = url;
        a.download = doc.file;
        a.click();
        URL.revokeObjectURL(url);
      }}
    >
      Download statement
    </button>
  );
}
