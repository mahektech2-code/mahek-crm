import { requireUser } from "@/lib/auth";
import { nowMs } from "@/lib/format";
import { calendarDate } from "@/lib/business-date";
import { listUserApps } from "@/lib/access";
import { billedToday, billsToMake } from "@/lib/services/bill-request-service";
import { getConfig } from "@/lib/config/store";
import { tallyReachNow } from "@/lib/services/tally-bill-service";
import { BillsScreen } from "./bills-screen";
import { BilledTodayScreen, ViewTabs } from "./billed-today";

export const metadata = { title: "Bills to make in Tally — Accounts — MahekOne" };

/* ---------------------------------------------------------------------------
 * ACCOUNTS → BILLS TO MAKE IN TALLY. Every bill the factory asked for, oldest
 * first: Start it and Confirm it (or Send it back). Confirm offers both ways —
 * create the Sales voucher in Tally, or record one made there by hand;
 * `tally.createBills` only picks which it opens on. Until it is confirmed here the order is not
 * billed. See "Bill requested" in docs/agents/erp.md and docs/agents/tally.md.
 * ------------------------------------------------------------------------- */
export default async function Page({ searchParams }: { searchParams: Promise<{ view?: string }> }) {
  const user = await requireUser();
  const now = nowMs();
  const view = (await searchParams).view === "billed" ? "billed" : "make";
  const [data, billed, apps, config, reach] = await Promise.all([billsToMake(now), billedToday(now), listUserApps(user.id), getConfig(), tallyReachNow(now)]);
  const erp = apps.includes("erp");
  /* Billed today: what was confirmed, how, and whether Tally has it — see billed-today.tsx. */
  if (view === "billed") return <BilledTodayScreen data={billed} reach={reach} toMake={data.rows.length} erp={erp} />;
  return (
    <BillsScreen
      data={data}
      me={user.id}
      erp={erp}
      today={calendarDate(new Date(now))}
      inTally={config["tally.createBills"]}
      reach={reach}
      tabs={<ViewTabs view="make" toMake={data.rows.length} billed={billed.rows.length} />}
    />
  );
}
