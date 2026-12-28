import { CorrectionList } from "@/components/bills/invoice-corrections";
import { ADMIN } from "@/lib/admin-routes";
import { calendarDate } from "@/lib/business-date";
import { nowMs } from "@/lib/format";
import { skuCatalogue } from "@/lib/erp/screens/sales";
import { invoiceState } from "@/lib/services/invoice-correction-service";
import { correctionsOf } from "@/lib/services/invoice-corrections-read";
import { AdminPage } from "../../_shell/admin-page";
import { requirePlatformAdmin } from "../../_shell/context";
import { BtnLink, Card, CardHead } from "../../_shell/kit";
import { CorrectionForm } from "./correction-form";

export const metadata = { title: "Correct an invoice — Admin — MahekOne" };

export default async function CorrectInvoicePage({ searchParams }: { searchParams: Promise<{ ref?: string }> }) {
  await requirePlatformAdmin();
  const ref = (await searchParams).ref ?? "";
  const state = await invoiceState(ref);
  const no = /^erp:(\d+)$/.exec(ref);
  const bill = /^bill:(.+)$/.exec(ref);
  const history = await correctionsOf(state ? { orderNos: state.orderNos, billId: state.bills[0]?.id } : no ? { orderNos: [Number(no[1])] } : bill ? { billId: bill[1] } : {});
  const products = state?.kind === "erp" ? [...(await skuCatalogue()).values()].map((s) => ({ id: s.id, name: s.name, litresPerCan: s.litresPerCan, boxType: s.boxType })).sort((a, b) => a.name.localeCompare(b.name)) : [];

  return (
    <AdminPage title={state ? `Invoice ${state.invoiceNo}` : "Invoice"} actions={<BtnLink href={ADMIN.invoices}>All invoices</BtnLink>}>
      {state ? (
        /* A saved correction reads the page again; the stamp starts the form afresh from what was stored. */
        <CorrectionForm key={state.stamp} state={state} products={products} today={calendarDate(new Date(nowMs()))} />
      ) : (
        <Card>
          <p className="m-0 px-[18px] py-6 text-muted">There is no live invoice here. It was cancelled, taken out of billing, or never billed.</p>
        </Card>
      )}
      {history.length ? (
        <Card>
          <CardHead title="History" />
          <CorrectionList rows={history} />
        </Card>
      ) : null}
    </AdminPage>
  );
}
