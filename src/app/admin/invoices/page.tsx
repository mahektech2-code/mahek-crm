import { CorrectionList } from "@/components/bills/invoice-corrections";
import { ADMIN } from "@/lib/admin-routes";
import { money, shortDate } from "@/lib/format";
import { correctionList, findInvoices, tallyUpdatesWaiting } from "@/lib/services/invoice-corrections-read";
import { AdminPage } from "../_shell/admin-page";
import { requirePlatformAdmin } from "../_shell/context";
import { btnClass, BtnLink, Card, DataTable, TD, TH } from "../_shell/kit";

export const metadata = { title: "Invoices — Admin — MahekOne" };

const VIEWS = [
  { slug: "find", label: "Correct or cancel" },
  { slug: "tally", label: "Update in Tally" },
  { slug: "history", label: "History" },
] as const;

const STATE_NOTE = "Search by invoice number, order number or customer.";

/**
 * SALES INVOICES, CORRECTED OR CANCELLED — the platform administrator's alone.
 * Find the invoice, correct it on its own page; what Tally still has to be told
 * and everything ever corrected are the other two tabs.
 */
export default async function InvoicesPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  await requirePlatformAdmin();
  const p = await searchParams;
  const one = (k: string) => (Array.isArray(p[k]) ? p[k][0] : p[k]) ?? "";
  const view = VIEWS.find((v) => v.slug === one("view"))?.slug ?? "find";
  const q = one("q").trim();
  const [waiting, hits, rows] = await Promise.all([
    tallyUpdatesWaiting(),
    view === "find" && q ? findInvoices(q) : Promise.resolve([]),
    view === "find" ? Promise.resolve([]) : correctionList({ q, tally: view === "tally" }),
  ]);

  return (
    <AdminPage
      title="Invoices"
      tabs={{
        items: VIEWS.map((v) => ({ ...v, count: v.slug === "tally" ? waiting : undefined, urgent: v.slug === "tally" })),
        active: view,
        href: (s) => (s === "find" ? ADMIN.invoices : `${ADMIN.invoices}?view=${s}`),
      }}
    >
      <form method="get" className="flex flex-wrap items-center gap-2.5">
        {view === "find" ? null : <input type="hidden" name="view" value={view} />}
        <input
          name="q"
          defaultValue={q}
          autoFocus={view === "find"}
          aria-label="Find an invoice"
          placeholder="Invoice number, order number or customer"
          className="h-9 w-[340px] max-w-full rounded-control border border-line-strong bg-surface px-3 text-sm text-ink placeholder:text-muted focus:border-brand focus:outline-none"
        />
        <button className={btnClass("primary")}>Search</button>
      </form>

      {view === "find" ? (
        <Card>
          {hits.length ? (
            <DataTable>
              <thead>
                <tr>
                  <TH>Invoice</TH>
                  <TH>Customer</TH>
                  <TH>Date</TH>
                  <TH>Orders</TH>
                  <TH align="right">Amount</TH>
                  <TH>Dispatch</TH>
                  <TH />
                </tr>
              </thead>
              <tbody>
                {hits.map((h) => (
                  <tr key={h.ref}>
                    <TD className="font-semibold text-ink">{h.invoiceNo}</TD>
                    <TD>{h.customer}</TD>
                    <TD>{shortDate(h.date)}</TD>
                    <TD>{h.orderNos.join(", ") || "—"}</TD>
                    <TD align="right">{h.amountPaise == null ? "—" : money(h.amountPaise)}</TD>
                    <TD>{h.state}</TD>
                    <TD align="right">
                      <BtnLink href={ADMIN.invoice(h.ref)} size="sm">
                        Correct or cancel
                      </BtnLink>
                    </TD>
                  </tr>
                ))}
              </tbody>
            </DataTable>
          ) : (
            <p className="m-0 px-[18px] py-6 text-muted">{q ? "No live invoice matches. A cancelled one is under History." : STATE_NOTE}</p>
          )}
        </Card>
      ) : (
        <Card>
          {view === "tally" ? (
            <p className="m-0 border-b border-divider px-4 py-3 text-body">MahekOne does not change invoices in Tally. Make each change below in Tally; it leaves this list when the next read of Tally agrees.</p>
          ) : null}
          {rows.length ? <CorrectionList rows={rows} named /> : <p className="m-0 px-[18px] py-6 text-muted">{q ? "Nothing matches." : view === "tally" ? "Nothing to update in Tally." : "No invoice has been corrected or cancelled."}</p>}
        </Card>
      )}
    </AdminPage>
  );
}
