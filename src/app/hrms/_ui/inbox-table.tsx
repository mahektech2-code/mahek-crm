import Link from "next/link";
import { cx } from "@/components/ui/primitives";
import type { InboxItem } from "@/lib/hrms/services/inbox";

/**
 * The "Waiting on you" table — the inbox page and the HR desk draw the same
 * one. Request, who, your step, how long, and Review into its own screen.
 */
export function InboxTable({ items, sla, empty, limit }: { items: (InboxItem & { waited: number })[]; sla: number; empty: string; limit?: number }) {
  if (!items.length) return <div className="rounded-[8px] border border-line bg-surface px-4 py-6 text-[13px] text-muted">{empty}</div>;
  const rows = limit ? items.slice(0, limit) : items;
  return (
    <div className="overflow-hidden rounded-[8px] border border-line bg-surface">
      <table className="w-full table-fixed text-[13px]">
        <thead>
          <tr className="text-left text-[12px]">
            <th className="w-[38%] px-4 py-2 font-medium">Request</th>
            <th className="w-[26%] px-4 py-2 font-medium">Employee</th>
            <th className="w-[14%] px-4 py-2 font-medium">Your step</th>
            <th className="w-[12%] px-4 py-2 font-medium">Waiting</th>
            <th className="w-[10%] px-4 py-2" />
          </tr>
        </thead>
        <tbody>
          {rows.map((i) => {
            const late = i.waited > sla;
            return (
              <tr key={i.kind + i.id} className="border-t border-line align-top">
                <td className="px-4 py-2.5">
                  <div className="truncate font-medium text-ink">{i.title}</div>
                  {i.detail ? <div className="truncate text-[12px] text-muted">{i.detail}</div> : null}
                </td>
                <td className="px-4 py-2.5">
                  <div className="truncate text-ink">{i.employee}</div>
                  {i.where ? <div className="truncate text-[12px] text-muted">{i.where}</div> : null}
                </td>
                <td className="px-4 py-2.5">
                  <span className="inline-flex rounded-[5px] bg-brand-soft px-2 py-0.5 text-[12px] font-medium text-brand">{i.step}</span>
                </td>
                <td className={cx("px-4 py-2.5", late ? "font-semibold text-danger" : "text-body")}>{i.waited === 0 ? "Today" : `${i.waited} day${i.waited === 1 ? "" : "s"}`}</td>
                <td className="px-4 py-2.5 text-right">
                  <Link href={i.href} className="font-medium text-brand">
                    Review
                  </Link>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
