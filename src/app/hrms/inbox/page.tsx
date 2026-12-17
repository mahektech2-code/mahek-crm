import Link from "next/link";
import { notFound } from "next/navigation";
import { getConfig } from "@/lib/config/store";
import { hrmsContext } from "@/lib/hrms/access";
import { today } from "@/lib/hrms/server";
import { inboxFor, waitedDays, type InboxKind } from "@/lib/hrms/services/inbox";
import { InboxTable } from "../_ui/inbox-table";

export const dynamic = "force-dynamic";
export const metadata = { title: "Approvals inbox — HRMS — MahekOne" };

const KINDS: InboxKind[] = ["Attendance", "Leave", "Expenses", "Advances", "Payroll", "F&F", "Help"];

/**
 * THE APPROVALS INBOX (Dec 2026). Everything waiting on this person's
 * decision, from every screen, oldest first; past the configured wait it is
 * marked late. Each row opens the record on its own screen, where the
 * decision is made by that screen's own handler — the inbox decides nothing.
 */
export default async function InboxPage({ searchParams }: { searchParams: Promise<{ kind?: string }> }) {
  const ctx = await hrmsContext();
  if (!ctx.screens.has("inbox")) notFound();
  const [{ kind }, items, config] = await Promise.all([searchParams, inboxFor(ctx), getConfig()]);
  const t = today();
  const sla = config["hrms.inbox.slaDays"];
  const pick = KINDS.find((k) => k === kind) ?? null;
  const shown = pick ? items.filter((i) => i.kind === pick) : items;
  const late = items.filter((i) => waitedDays(i.since, t) > sla).length;

  return (
    <div className="px-6 pt-6 pb-10">
      <h1 className="text-[20px] font-semibold text-ink">Approvals inbox</h1>
      <p className="mt-1 text-[13px] text-muted">
        Everything waiting for your decision, oldest first.
        {late ? ` ${late} past ${sla} day${sla === 1 ? "" : "s"}.` : ""}
      </p>
      <nav aria-label="Filter by kind" className="mt-4 flex flex-wrap gap-2">
        <Chip href="/hrms/inbox" on={!pick} label={`All ${items.length}`} />
        {KINDS.map((k) => {
          const n = items.filter((i) => i.kind === k).length;
          return n ? <Chip key={k} href={`/hrms/inbox?kind=${encodeURIComponent(k)}`} on={pick === k} label={`${k} ${n}`} /> : null;
        })}
      </nav>
      <div className="mt-4">
        <InboxTable items={shown.map((i) => ({ ...i, waited: waitedDays(i.since, t) }))} sla={sla} empty={pick ? `Nothing of this kind is waiting for you.` : "Nothing is waiting for your decision."} />
      </div>
    </div>
  );
}

function Chip({ href, on, label }: { href: string; on: boolean; label: string }) {
  return (
    <Link
      href={href}
      aria-current={on ? "page" : undefined}
      className={
        "inline-flex h-8 items-center rounded-[7px] border px-3 text-[13px] font-medium no-underline hover:no-underline " +
        (on ? "border-brand bg-brand-soft text-brand" : "border-line bg-surface text-body hover:border-brand")
      }
    >
      {label}
    </Link>
  );
}
