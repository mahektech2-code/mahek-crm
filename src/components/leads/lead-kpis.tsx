import Link from "next/link";
import { sql } from "drizzle-orm";
import { db } from "@/db";
import { notConverted } from "@/lib/lead-action-window";
import { awaitingManagerCheckSql } from "@/lib/services/lead-console-service";
import { leadHref, type LeadWorkspace } from "@/lib/lead-workspace";
import { leadsVisible, managerScope } from "@/lib/services/sales-service";

/** The six numbers above the leads list. Narrowed by the same scope the list is. */
export async function LeadKpis({ workspace }: { workspace: LeadWorkspace }) {
  const scope = await managerScope();
  const [row] = await db.execute<Record<string, number>>(sql`
    select
      count(*) filter (where ${notConverted()} and c.lead_archived = false)::int as total,
      count(*) filter (where ${notConverted()} and c.lead_archived = false and c.lead_stage::text in ('new','contacted','suspect'))::int as suspects,
      count(*) filter (where ${notConverted()} and c.lead_archived = false and c.lead_stage::text = 'prospect')::int as prospects,
      count(*) filter (where ${notConverted()} and c.lead_archived = false and ${awaitingManagerCheckSql()})::int as pending,
      count(*) filter (where ${notConverted()} and c.lead_archived = false and c.lead_stage::text in ('qualified','qualification'))::int as qualified,
      count(*) filter (where c.lead_converted_at is not null)::int as converted
    from customers c
    where c.lead_stage is not null
      and c.deleted_at is null
      ${leadsVisible(scope)}
  `);
  const list = leadHref(workspace, "leads");
  const cards: { label: string; value: number; href: string }[] = [
    { label: "Total leads", value: Number(row?.total ?? 0), href: list },
    { label: "Suspects", value: Number(row?.suspects ?? 0), href: `${list}?stage=suspect` },
    { label: "Prospects", value: Number(row?.prospects ?? 0), href: `${list}?stage=prospect` },
    { label: "Pending verification", value: Number(row?.pending ?? 0), href: leadHref(workspace, "leads/qualify/verification") },
    { label: "Qualified", value: Number(row?.qualified ?? 0), href: `${list}?stage=qualification` },
    { label: "Converted customers", value: Number(row?.converted ?? 0), href: workspace === "crm" ? "/crm/customers" : list },
  ];
  return (
    <div className="mb-4 grid grid-cols-2 gap-2 px-6 pt-5 sm:grid-cols-3 xl:grid-cols-6" data-testid="lead-kpis">
      {cards.map((k) => (
        <Link key={k.label} href={k.href} className="rounded-[6px] border border-line bg-surface px-3.5 py-3 no-underline hover:bg-canvas hover:no-underline">
          <span className="block text-2xl font-semibold tabular-nums text-ink">{k.value}</span>
          <span className="block text-[12px] text-muted">{k.label}</span>
        </Link>
      ))}
    </div>
  );
}
