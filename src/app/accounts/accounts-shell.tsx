"use client";

import { NotificationBell } from "@/components/shell/notification-bell";
import * as React from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { cx } from "@/components/ui/primitives";
import { Modal } from "@/components/ui/overlays";
import { AppFrame } from "@/components/shell/app-frame";
import { HeaderLead } from "@/components/shell/header-lead";
import type { AppDefinition } from "@/lib/apps";
import { AccountMenu } from "@/components/shell/account-menu";
import { AccountsIcon, type AccountsIconName } from "./icons";
import { AccountsSearch } from "./accounts-search";

/* ---------------------------------------------------------------------------
 * The Accounts app's shell.
 *
 * Deliberately not the CRM's: that one carries the calling sidebar and its
 * reminder and complaint badges, and accounts have no calling book.
 *
 * Ten screens is too many for a tab bar, and they are not ten equal things:
 * three are decisions somebody is waiting on, four are ways of looking at
 * money, two are the machinery underneath. The groups say so.
 *
 * A count appears only where something is waiting — a zero beside a heading
 * reads as a problem rather than as an empty queue — and it turns red when
 * what is waiting has been waiting too long, because the number alone does not
 * say whether the desk is on top of it.
 * ------------------------------------------------------------------------- */

type Item = {
  href: string;
  label: string;
  icon: AccountsIconName;
  /** Exact match only, or the root would light up on every child route. */
  exact?: boolean;
  badge?: number;
  /** True when what is waiting has been waiting past the configured threshold. */
  urgent?: boolean;
};

export type NavCounts = {
  orders: number;
  ordersUrgent: boolean;
  payments: number;
  paymentsUrgent: boolean;
  credits: number;
  orderChanges: number;
  /** Orders Accounts hold (the Order Hub's accounts hold). */
  ordersHeld: number;
  /** Vendor payouts planned for a day that has gone and still not paid. */
  payoutsOverdue: number;
  /** Bank lines nobody has matched, marked or set aside. */
  bankToDo: number;
  /** Bills the factory asked for that Accounts have not confirmed. */
  tallyBills: number;
  /** The oldest of them has waited past the red limit. */
  tallyBillsUrgent: boolean;
};

const SHORTCUTS = [
  { what: "Move down / up the queue", key: "j · k" },
  { what: "Open the selected row", key: "Enter" },
  { what: "Approve an order · confirm a payment", key: "a" },
  { what: "Decline an order · reject a payment", key: "d" },
  { what: "Close the drawer or this sheet", key: "Esc" },
  { what: "Show this list", key: "?" },
];

export function AccountsShell({
  user,
  counts,
  allowed,
  apps,
  feedback,
  children,
}: {
  /** `role` is the level for THIS app — see `lib/hat-labels.ts` — and
      `roleSentence` is what it amounts to here, for the hover. */
  user: { name: string; email: string | null; phone: string | null; role: string; roleSentence: string; initials: string };
  counts: NavCounts;
  /**
   * The routes this person may open, resolved in the layout. The sidebar draws
   * only these; the route itself is guarded by each module's own layout, so a
   * link that is not drawn is not the only thing standing in the way.
   */
  allowed: string[];
  /** Every web app this person opens — the switcher in `HeaderLead` lists them. */
  apps: AppDefinition[];
  /** The Tell us button, which sits in the header of every app. */
  feedback: React.ReactNode;
  children: React.ReactNode;
}) {
  const pathname = usePathname();
  const [collapsed, setCollapsed] = React.useState(false);
  const [shortcutsOpen, setShortcutsOpen] = React.useState(false);

  React.useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const typing =
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable);
      if (e.key === "?" && !typing) {
        e.preventDefault();
        setShortcutsOpen((o) => !o);
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, []);

  const all: Array<{ label: string; items: Item[] }> = [
    {
      label: "Overview",
      items: [
        { href: "/accounts", label: "Today", icon: "today", exact: true },
        { href: "/accounts/my-tasks", label: "My tasks", icon: "check" },
        { href: "/accounts/my-expenses", label: "My expenses", icon: "wallet" },
      ],
    },
    {
      label: "Decisions",
      items: [
        {
          href: "/accounts/approvals",
          label: "Order approvals",
          icon: "approve",
          exact: true,
          badge: counts.orders,
          urgent: counts.ordersUrgent,
        },
        { href: "/accounts/approvals/held", label: "Orders on hold", icon: "approve", badge: counts.ordersHeld, urgent: counts.ordersHeld > 0 },
        { href: "/accounts/tally-bills", label: "Bills to make in Tally", icon: "bill", badge: counts.tallyBills, urgent: counts.tallyBillsUrgent },
        /* RETIRED by the Order Hub: an order with its order number is not
           changed, so nothing new arrives here. Shown only while requests
           sent before it are still waiting to be decided. */
        ...(counts.orderChanges
          ? [
              {
                href: "/accounts/order-changes",
                label: "Order changes",
                icon: "approve" as const,
                badge: counts.orderChanges,
              },
            ]
          : []),
        {
          href: "/accounts/payments",
          label: "Payments to confirm",
          icon: "rupee",
          badge: counts.payments,
          urgent: counts.paymentsUrgent,
        },
        {
          href: "/accounts/credits",
          label: "Credit notes",
          icon: "creditnote",
          badge: counts.credits,
        },
      ],
    },
    {
      label: "Accounts",
      items: [
        /*
         * The customer list, and the reason it is here at all.
         *
         * Changing an account manager is accounts' and admin's, and an
         * accounts user holds `apps: ["accounts"]` — the CRM layout redirects
         * them straight back out. Offering the action only on the CRM's
         * customer list would have shipped a permission nobody who holds it
         * can reach.
         */
        { href: "/accounts/customers", label: "Customers", icon: "ledger" },
        /*
         * Setting what each person is asked for in a month, and publishing it.
         *
         * Beside Customers rather than in Decisions: a target is not a queue
         * item waiting on today's word, it is a standing responsibility the
         * desk carries the way it carries who bills which account.
         */
        { href: "/accounts/targets", label: "Sales targets", icon: "target" },
        /*
         * A rupee quota per customer, not a person's KPI — the same rule
         * that keeps Monthly Targets its own module in the CRM rather than a
         * tab bolted onto Sales targets.
         */
        { href: "/accounts/customer-targets", label: "Customer targets", icon: "target" },
        /*
         * What each shop pays, and the PDFs the office issues it as.
         *
         * Beside the targets rather than under Money: a price list is not a
         * figure waiting on today's decision, it is the standing answer every
         * order is priced from — and this is the desk that issues them.
         */
        { href: "/accounts/price-lists", label: "Price lists", icon: "ledger" },
      ],
    },
    {
      label: "Money",
      items: [
        { href: "/accounts/record", label: "Record a payment", icon: "plus" },
        { href: "/accounts/payment-history", label: "Payment history", icon: "clock" },
        { href: "/accounts/outstanding", label: "Outstanding", icon: "wallet" },
        { href: "/accounts/bills", label: "Bills", icon: "bill" },
        /*
         * Money in AND out, day by day — the one screen in this group that
         * also carries what Mahek owes its suppliers. The badge is the out
         * side's overdue: a payout planned for a payment day that has gone
         * and still not paid.
         */
        {
          href: "/accounts/cash-flow",
          label: "Cash flow",
          icon: "payout",
          badge: counts.payoutsOverdue,
          urgent: counts.payoutsOverdue > 0,
        },
        /* Who holds the company's cash; entered on the ERP's Petty Cash. */
        { href: "/accounts/cash", label: "Cash with people", icon: "wallet" },
        /* Outstation tours: advances to pay, settlements and each salesman's balance. */
        { href: "/accounts/tour-payments", label: "Tour payments", icon: "wallet" },
        /* What every department says it spent; the money itself is Petty Cash and Tally. */
        { href: "/accounts/expenses", label: "Expenses", icon: "wallet" },
        { href: "/accounts/whatsapp", label: "WhatsApp", icon: "chat" },
        { href: "/accounts/ledger", label: "Customer account", icon: "ledger" },
        { href: "/accounts/on-account", label: "On account", icon: "onaccount" },
      ],
    },
    /*
     * The BANK's own record — its statement PDFs, read and reconciled. Not
     * Petty Cash's statements (ERP → Petty Cash), which are ours.
     */
    {
      label: "Bank statement management",
      items: [
        { href: "/accounts/bank-statements", label: "Bank accounts & uploads", icon: "bank" },
        { href: "/accounts/bank-reconcile", label: "Reconcile", icon: "reconcile", badge: counts.bankToDo },
        { href: "/accounts/bank-uploads", label: "Upload history", icon: "upload" },
      ],
    },
    /* TallyPrime's books, read-only, beside MahekOne's (docs/agents/tally.md). */
    {
      label: "Tally",
      items: [{ href: "/accounts/tally", label: "Tally", icon: "reconcile" }],
    },
    {
      label: "System",
      items: [
        { href: "/accounts/import", label: "Sheet import", icon: "import" },
        { href: "/accounts/audit", label: "Audit log", icon: "audit" },
      ],
    },
    {
      label: "Support",
      items: [{ href: "/accounts/feedback", label: "Feedback", icon: "chat" }],
    },
  ];

  const permitted = new Set(allowed);
  const groups = all
    /* Orders on hold is a page of Order approvals: holding that module opens it. */
    .map((g) => ({ ...g, items: g.items.filter((i) => permitted.has(i.href) || (i.href === "/accounts/approvals/held" && permitted.has("/accounts/approvals"))) }))
    .filter((g) => g.items.length > 0);

  return (
    <>
      {/* The ERP's look, since November 2026 (`styles/v4-theme.css`): the
          marker is all the sheet needs, and it answers on :root so the
          review drawer and every dialog portalled to <body> are drawn in the
          same hand. The frame is the ERP's too — the sidebar the full height
          under the Mahek mark, the lavender header beside it. */}
      <div data-v4 data-v4-app="accounts" className="contents">
      <AppFrame
        sidebarFirst
        header={
          <header data-v4-header className="relative z-30 flex h-14 flex-none items-center gap-3 border-b border-brand-softer bg-brand-soft px-3">
            <div className="flex flex-none items-center">
              <HeaderLead
                apps={apps}
                current="accounts"
                collapsed={collapsed}
                onToggleSidebar={() => setCollapsed((c) => !c)}
                href="/accounts"
                label="MAHEK AC"
                wordmark={false}
                toggleIcon={
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                    <path d="M4 5h16v14H4zM9 5v14" />
                  </svg>
                }
              />
            </div>

            <AccountsSearch />

            <div className="min-w-2 flex-1" />

            <div className="flex min-w-0 flex-none items-center gap-2">
              {feedback}
              <NotificationBell />
              <button
                onClick={() => setShortcutsOpen(true)}
                title="Keyboard shortcuts"
                aria-label="Keyboard shortcuts"
                className="flex h-8 w-8 flex-none cursor-pointer items-center justify-center rounded-control border border-line bg-surface text-sm font-medium text-muted hover:bg-canvas hover:text-body"
              >
                ?
              </button>
              <AccountMenu
                user={{ name: user.name, email: user.email, phone: user.phone, initials: user.initials, role: user.role }}
                hat={{ label: user.role, sentence: user.roleSentence }}
                variant="header"
                nameFromXl
              />
            </div>
          </header>
        }
        sidebar={
            <aside
              className={cx(
                "flex flex-none flex-col border-r border-line bg-surface transition-[width] duration-150 ease-[var(--ease-swift)]",
                collapsed ? "w-16" : "w-[232px]",
              )}
            >
              <Link href="/accounts" title="MahekOne Accounts" className="flex h-14 flex-none items-center gap-2.5 px-4 no-underline hover:no-underline">
                {/* eslint-disable-next-line @next/next/no-img-element -- a 256px static mark, nothing for the optimiser to do */}
                <img src="/brand/mahek-logo.png" alt="Mahek" width={30} height={30} className="h-7.5 w-7.5 flex-none rounded-full bg-surface object-contain" />
                {collapsed ? null : (
                  <span className="text-md font-bold tracking-tight whitespace-nowrap text-ink">
                    MahekOne <span className="font-medium text-faint">Accounts</span>
                  </span>
                )}
              </Link>
              <nav
                aria-label="Accounts sections"
                className="flex-1 overflow-y-auto px-2 pt-1 pb-4"
              >
                {groups.map((group) => (
                  <div key={group.label}>
                    {collapsed ? (
                      <div className="mx-2 mt-2 mb-1 h-3 border-t border-divider" />
                    ) : (
                      <div className="px-3 pt-3.5 pb-1.5 text-xs font-semibold text-faint">
                        {group.label}
                      </div>
                    )}
                    {group.items.map((item) => {
                      const active = item.exact
                        ? pathname === item.href
                        : pathname.startsWith(item.href);
                      return (
                        <Link
                          key={item.href}
                          href={item.href}
                          data-nav-row=""
                          title={collapsed ? item.label : undefined}
                          aria-current={active ? "page" : undefined}
                          className={cx(
                            "relative mb-px flex h-9 items-center gap-2.5 overflow-hidden rounded-control border-l-[3px] border-l-transparent text-sm whitespace-nowrap no-underline transition-colors duration-100 hover:no-underline",
                            collapsed ? "px-2.5" : "pr-2.5 pl-[9px]",
                            active ? "font-medium text-brand-hover" : "text-body hover:bg-canvas",
                          )}
                        >
                          {active ? (
                            <span data-nav-fill="" className="pointer-events-none absolute inset-0 rounded-control bg-brand-soft" />
                          ) : null}
                          <AccountsIcon name={item.icon} className="relative z-1 flex-none" />
                          {collapsed ? null : (
                            <span className="relative z-1 min-w-0 flex-1 overflow-hidden text-ellipsis">
                              {item.label}
                            </span>
                          )}
                          {!collapsed && item.badge ? (
                            <span
                              data-nav-badge={item.urgent ? "danger" : ""}
                              className={cx(
                                "relative z-1 flex-none rounded-[9px] px-1.5 py-px text-xs font-medium tabular-nums",
                                item.urgent ? "bg-danger-soft text-danger" : "bg-brand-soft text-brand-hover",
                              )}
                            >
                              {item.badge}
                            </span>
                          ) : null}
                        </Link>
                      );
                    })}
                  </div>
                ))}
              </nav>
            </aside>
        }
      >
        {children}
      </AppFrame>
      </div>

      <Modal
        open={shortcutsOpen}
        onClose={() => setShortcutsOpen(false)}
        title="Keyboard shortcuts"
        width={520}
      >
        {SHORTCUTS.map((s) => (
          <div
            key={s.what}
            className="flex items-center justify-between gap-4 border-b border-canvas py-2 last:border-0"
          >
            <span className="text-sm text-body">{s.what}</span>
            <span className="flex-none rounded-[4px] border border-line bg-canvas px-2 py-0.5 font-mono text-xs text-ink">
              {s.key}
            </span>
          </div>
        ))}
      </Modal>
    </>
  );
}
