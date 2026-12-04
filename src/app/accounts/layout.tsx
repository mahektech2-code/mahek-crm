import { redirect } from "next/navigation";
import { requireUser } from "@/lib/auth";
import { listUserApps, listUserModules } from "@/lib/access";
import { webApps } from "@/lib/apps";
import { FeedbackButton } from "@/components/shell/feedback-button";
import { ToastProvider } from "@/components/ui/toast";
import { getConfig } from "@/lib/config/store";
import { initialsOf } from "@/lib/format";
import { hatForHeader } from "@/lib/hat-for-header";
import { heldOrders, pendingOrderCount } from "@/lib/services/order-approval-service";
import { pendingReceiptCount } from "@/lib/services/receipt-service";
import { pendingCreditNoteCount } from "@/lib/services/credit-note-service";
import { pendingOrderChangeCount } from "@/lib/services/order-change-service";
import { queueUrgency } from "@/lib/services/accounts-queue-service";
import { overduePayoutCount } from "@/lib/services/vendor-payout-service";
import { bankToDoCount } from "@/lib/services/bank-statement-service";
import { openBillRequestCount } from "@/lib/erp/screens/sales";
import { waitTone, waitedMinutes } from "@/lib/erp/engines/bill-request";
import { AccountsShell } from "./accounts-shell";
import { DeadlineGate } from "./deadline-gate";
import { deadlineItemsFor, sweepAccountsSla } from "@/lib/services/accounts-sla-service";
import { nowMs } from "@/lib/format";
import "@/styles/v4-theme.css";

/**
 * The Accounts app's own shell.
 *
 * Deliberately not the CRM's `AppShell`: that carries the calling sidebar and
 * its reminder and complaint badges, and accounts have no calling book. It
 * wears the ERP's look all the same (`styles/v4-theme.css`, Nov 2026).
 *
 * The counts are read once here rather than by each screen for itself — the
 * sidebar badges them on every route, and three screens asking the same three
 * questions on every navigation is three round trips nobody sees.
 */
export default async function OrdersLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const user = await requireUser();
  const apps = await listUserApps(user.id);

  // Checked here as well as on the launcher: a bookmarked /accounts must not
  // open for somebody who was never given the app.
  if (!apps.includes("accounts")) redirect("/apps");

  // Which screens of it, so the sidebar draws what they hold and nothing else.
  const modules = await listUserModules(user.id, "accounts");
  if (modules.length === 0) redirect("/apps");

  const [orderCount, paymentCount, creditCount, urgency, config, changeCount, payoutsOverdue, bankToDo, held, tallyBills] = await Promise.all([
    pendingOrderCount(),
    pendingReceiptCount(),
    pendingCreditNoteCount(),
    queueUrgency(),
    getConfig(),
    pendingOrderChangeCount(),
    // Only somebody who can open the screen is shown its badge.
    modules.some((m) => m.key === "accounts.cash-flow") ? overduePayoutCount() : Promise.resolve(0),
    modules.some((m) => m.key === "accounts.bank-reconcile") ? bankToDoCount() : Promise.resolve(0),
    modules.some((m) => m.key === "accounts.approvals") ? heldOrders().then((h) => h.length).catch(() => 0) : Promise.resolve(0),
    modules.some((m) => m.key === "accounts.tally-bills") ? openBillRequestCount().catch(() => ({ n: 0, oldestAt: null })) : Promise.resolve({ n: 0, oldestAt: null }),
  ]);
  const staleHours = config["payments.confirmationAgeWarningHours"];

  // The accounts deadline: a quick sweep (at most once a minute per process,
  // so the hourly job is not the only thing that notices), then what this
  // person owes reasons for — only the queues whose screens they hold.
  await sweepAccountsSla({ quick: true }).catch((e) => console.error("Accounts deadline sweep failed:", e));
  const deadlineItems = config["accountsSla.enabled"]
    ? await deadlineItemsFor(modules.map((m) => m.key)).catch(() => [])
    : [];
  const hat = await hatForHeader(user, "accounts");

  return (
    <ToastProvider>
      <AccountsShell
        user={{
          name: user.name,
          email: user.email,
          phone: user.phone,
          /* The level for THIS app, not the widest held anywhere. Vikram is
             an admin on the account and an ASSOCIATE here, deliberately — the
             ledger desk's decisions are the Accounts manager's — and this
             header used to greet him as an admin. */
          role: hat.label,
          roleSentence: hat.sentence,
          initials: initialsOf(user.name),
        }}
        counts={{
          orders: orderCount,
          // An order waiting twice the confirmation threshold is a customer who
          // ordered yesterday morning and has heard nothing since.
          ordersUrgent: urgency.oldestOrderHours >= staleHours * 2,
          payments: paymentCount,
          paymentsUrgent: urgency.oldestReceiptHours > staleHours,
          credits: creditCount,
          orderChanges: changeCount,
          ordersHeld: held,
          payoutsOverdue,
          bankToDo,
          tallyBills: tallyBills.n,
          tallyBillsUrgent:
            !!tallyBills.oldestAt &&
            waitTone(waitedMinutes(tallyBills.oldestAt.getTime(), nowMs()), config["erp.billRequests.amberMinutes"], config["erp.billRequests.redMinutes"]) === "late",
        }}
        allowed={modules.map((m) => m.href)}
        // Drawn for everybody, one app or several: the switcher is also the
        // only way back to the launcher.
        apps={webApps(apps)}
        feedback={<FeedbackButton />}
      >
        {children}
      </AccountsShell>
      <DeadlineGate items={deadlineItems} nowMs={nowMs()} />
    </ToastProvider>
  );
}
