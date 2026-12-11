"use client";

import * as React from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Badge, Button, Callout, Card, Input, MetricStrip, PageHeader, Td, Th, Tr, buttonClass, cx } from "@/components/ui/primitives";
import { Icon } from "@/components/shell/icons";
import { shortDate } from "@/lib/format";
import type { OlderThirdPartyLead, ThirdPartyOverview } from "@/lib/services/third-party-customer-service";
import { OlderLeadsDialog } from "./older-leads-dialog";

/**
 * CUSTOMERS › THIRD PARTIES — the parent-first way into third-party customers.
 *
 * Pick a parent customer (any active direct customer, including one with
 * nobody under it yet), or open one of the parents that already has third
 * parties. The same records are on the Customers list; this screen is the
 * relationship's own view of them.
 */
export function ThirdPartiesScreen({
  overview,
  parentOptions,
  olderLeads,
  canManage,
}: {
  overview: ThirdPartyOverview;
  parentOptions: Array<{ id: string; name: string; city: string | null }>;
  olderLeads: OlderThirdPartyLead[];
  canManage: boolean;
}) {
  const router = useRouter();
  const [pick, setPick] = React.useState("");
  const [filter, setFilter] = React.useState("");
  const [reviewing, setReviewing] = React.useState(false);

  const q = pick.trim().toLowerCase();
  const hits = q.length >= 2
    ? parentOptions.filter((p) => `${p.name} ${p.city ?? ""}`.toLowerCase().includes(q)).slice(0, 8)
    : [];
  const counts = new Map(overview.parents.map((p) => [p.id, p.thirdParties]));
  const f = filter.trim().toLowerCase();
  const rows = f
    ? overview.parents.filter((p) => `${p.name} ${p.city ?? ""} ${p.sales ?? ""}`.toLowerCase().includes(f))
    : overview.parents;
  const t = overview.totals;

  return (
    <div className="px-6 pt-6 pb-10">
      <PageHeader
        title="Third Parties"
        subtitle="Customers we deliver to that a parent customer bills. Pick the parent customer to see and manage everyone under it."
        actions={
          <Link href="/crm/leads/intake?type=third_party" className={buttonClass({ variant: "primary" })}>
            <Icon name="plus" size={16} />
            Add third-party customer
          </Link>
        }
      />

      {!canManage ? (
        <Callout tone="neutral" className="mb-4">
          You can read this screen. Linking, removing and changing parent customers is for managers and accounts; you can still
          add a third-party customer from New lead.
        </Callout>
      ) : null}

      <MetricStrip
        metrics={[
          { label: "Parent customers", value: String(t.parents), sub: "with at least one third party" },
          { label: "Third-party customers", value: String(t.thirdParties), sub: "across every parent" },
          { label: "Under two parents", value: String(t.underTwo), sub: "one of them primary" },
          { label: "Seen on orders, not linked", value: String(t.seenNotLinked), sub: "from the order sheet" },
        ]}
      />

      {canManage && olderLeads.length ? (
        <Callout tone="warn" className="mb-4">
          <div className="flex flex-wrap items-center gap-3">
            <div className="min-w-0 flex-1">
              <div className="font-semibold text-ink">
                {olderLeads.length} third-party lead{olderLeads.length === 1 ? "" : "s"} from before this screen
              </div>
              <div className="text-[13px]">
                The old New lead form saved third-party shops as leads. Move each here — it becomes a third-party customer under its
                parent and leaves the lead lists. Nothing is deleted.
              </div>
            </div>
            <Button size="sm" onClick={() => setReviewing(true)}>
              Review {olderLeads.length}
            </Button>
          </div>
        </Callout>
      ) : null}

      <Card className="mb-4 px-5 py-4">
        <div className="mb-2.5 text-[15px] font-semibold text-ink">Select a parent customer</div>
        <div className="relative max-w-[560px]">
          <Icon name="search" size={16} className="pointer-events-none absolute top-2.5 left-2.5 text-muted" />
          <Input
            value={pick}
            onChange={(e) => setPick(e.target.value)}
            placeholder="Search any direct customer by name or town"
            aria-label="Search parent customers"
            className="pl-8"
          />
        </div>
        {q.length >= 2 ? (
          <div className="mt-2 max-w-[560px] rounded-[6px] border border-line p-1">
            {hits.length ? (
              hits.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => router.push(`/crm/third-parties/${p.id}`)}
                  className="block w-full cursor-pointer rounded-[4px] px-2.5 py-1.5 text-left text-sm hover:bg-canvas"
                >
                  <span className="font-medium text-ink">{p.name}</span>
                  <span className="text-muted">
                    {" "}
                    · {p.city ?? "No town"} · {counts.get(p.id) ? `${counts.get(p.id)} third parties` : "none yet"}
                  </span>
                </button>
              ))
            ) : (
              <p className="px-2.5 py-2 text-[13px] text-muted">
                No direct customer matches. A parent must be an active customer we bill.
              </p>
            )}
          </div>
        ) : (
          <p className="mt-2 text-[13px] text-muted">
            Any active direct customer can be a parent, including one with nobody under it yet. A third-party customer is never a
            parent itself.
          </p>
        )}
      </Card>

      <Card className="overflow-hidden">
        <div className="flex flex-wrap items-center gap-2.5 border-b border-line px-4 py-3">
          <div className="relative w-[300px]">
            <Icon name="search" size={16} className="pointer-events-none absolute top-2.5 left-2.5 text-muted" />
            <Input
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              placeholder="Filter parents by name, town or salesperson"
              aria-label="Filter parent customers"
              className="pl-8"
            />
          </div>
          <span className="flex-1" />
          <span className="text-[13px] text-muted">
            {rows.length} of {overview.parents.length} parent customers
          </span>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full">
            <thead>
              <tr>
                <Th>Parent customer</Th>
                <Th>Town</Th>
                <Th>Sales</Th>
                <Th align="right">Third parties</Th>
                <Th>Most recent link</Th>
              </tr>
            </thead>
            <tbody>
              {rows.map((p) => (
                <Tr key={p.id} className="cursor-pointer hover:bg-canvas" onClick={() => router.push(`/crm/third-parties/${p.id}`)}>
                  <Td>
                    <Link href={`/crm/third-parties/${p.id}`} className="font-medium text-ink no-underline hover:underline">
                      {p.name}
                    </Link>
                  </Td>
                  <Td>{p.city ?? <span className="text-muted">-</span>}</Td>
                  <Td>{p.sales ?? <span className="text-muted">Unassigned</span>}</Td>
                  <Td align="right">
                    <Badge tone="brand">{p.thirdParties}</Badge>
                  </Td>
                  <Td>
                    {p.lastName ?? "-"}
                    {p.lastLinkedAt ? <span className="text-muted"> · {shortDate(p.lastLinkedAt)}</span> : null}
                  </Td>
                </Tr>
              ))}
              {rows.length === 0 ? (
                <tr>
                  <td colSpan={5} className={cx("px-4 py-8 text-center text-sm text-muted")}>
                    {overview.parents.length
                      ? `No parent customer matches “${filter}”.`
                      : "No parent customer has a third party yet. Search above to start one."}
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </div>
      </Card>

      {reviewing ? (
        <OlderLeadsDialog
          key="older"
          leads={olderLeads}
          parentOptions={parentOptions}
          onClose={() => setReviewing(false)}
          onDone={() => {
            setReviewing(false);
            router.refresh();
          }}
        />
      ) : null}
    </div>
  );
}
