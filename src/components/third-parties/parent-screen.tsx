"use client";

import * as React from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Badge, Button, Card, Checkbox, Field, Input, MetricStrip, PageHeader, Select, Td, Th, Tr, buttonClass } from "@/components/ui/primitives";
import { RowMenu } from "@/components/ui/overlays";
import { Modal } from "@/components/ui/modal";
import { ImpactDialog } from "@/components/ui/impact-dialog";
import { Icon } from "@/components/shell/icons";
import { useToast } from "@/components/ui/toast";
import { money, shortDate } from "@/lib/format";
import { removeDistributor, updateDistributor } from "@/lib/actions/third-party";
import type { ParentDetail, SeenNotLinked, ThirdPartyLink } from "@/lib/services/third-party-customer-service";
import { LinkDialog } from "./link-dialog";

/**
 * ONE PARENT CUSTOMER and everyone linked under it.
 *
 * Two ways to add, side by side: a NEW shop goes through New lead's own Third
 * Party form with this parent already chosen; an EXISTING customer is linked
 * from the dialog, so a shop that exists is never typed in twice. Removing a
 * link is the live impact dialog, with the parent's name typed back.
 */
export function ParentScreen({
  detail,
  parentOptions,
  canManage,
}: {
  detail: { parent: ParentDetail; links: ThirdPartyLink[]; seen: SeenNotLinked[] };
  parentOptions: Array<{ id: string; name: string; city: string | null }>;
  canManage: boolean;
}) {
  const router = useRouter();
  const { run } = useToast();
  const { parent, links, seen } = detail;
  const [filter, setFilter] = React.useState("");
  const [linking, setLinking] = React.useState<{ preselect: SeenNotLinked | null } | null>(null);
  const [editing, setEditing] = React.useState<ThirdPartyLink | null>(null);
  const [removing, setRemoving] = React.useState<ThirdPartyLink | null>(null);

  const f = filter.trim().toLowerCase();
  const rows = f
    ? links.filter((l) => `${l.name} ${l.city ?? ""} ${(l.phone ?? "").replace(/\D/g, "")}`.toLowerCase().includes(f))
    : links;
  const why = "Linking and changing parent customers is for managers and accounts.";

  return (
    <div className="px-6 pt-6 pb-10">
      <nav aria-label="Breadcrumb" className="mb-2.5 flex flex-wrap items-center gap-1.5 text-[13px] text-muted">
        <Link href="/crm/customers" className="text-muted no-underline hover:text-body">
          Customers
        </Link>
        <span>/</span>
        <Link href="/crm/third-parties" className="text-muted no-underline hover:text-body">
          Third Parties
        </Link>
        <span>/</span>
        <span>{parent.name}</span>
      </nav>

      <PageHeader
        title={
          <span className="flex flex-wrap items-center gap-2.5">
            <span>{parent.name}</span>
            <Badge tone="neutral">Direct customer</Badge>
            <Badge tone="brand">Parent customer</Badge>
          </span>
        }
        subtitleShown
        subtitle={
          <>
            {parent.city ?? "No town"} · {parent.phone ?? "-"} · Sales {parent.sales ?? "Unassigned"} ·{" "}
            <Link href={`/crm/customers/${parent.id}`}>Open its customer record</Link>
          </>
        }
        actions={
          <>
            <Button
              disabled={!canManage}
              title={canManage ? "Link a customer already on the book" : why}
              onClick={() => setLinking({ preselect: null })}
            >
              Link existing customer
            </Button>
            <Link
              href={`/crm/leads/intake?type=third_party&parent=${parent.id}`}
              className={buttonClass({ variant: "primary" })}
            >
              <Icon name="plus" size={16} />
              Add new third party
            </Link>
          </>
        }
      />

      <MetricStrip
        metrics={[
          { label: "Third-party customers", value: String(links.length) },
          { label: "Primary parent for", value: String(links.filter((l) => l.isPrimary).length) },
          {
            label: "Their outstanding",
            value: money(links.reduce((s, l) => s + l.outstanding, 0)),
            sub: "billed to them directly",
          },
          {
            label: `${parent.name}'s own outstanding`,
            value: money(parent.outstanding),
            tone: parent.outstanding > 0 ? "danger" : "ink",
          },
        ]}
      />

      <Card className="mb-4 overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-divider px-5 py-3.5">
          <div>
            <div className="text-[15px] font-semibold text-ink">Third-party customers under {parent.name}</div>
            <div className="text-[13px] text-muted">
              We deliver to these; {parent.name} is billed. Each is a full customer record.
            </div>
          </div>
          <div className="relative w-[260px]">
            <Icon name="search" size={16} className="pointer-events-none absolute top-2.5 left-2.5 text-muted" />
            <Input
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              placeholder="Name, town or mobile"
              aria-label="Filter third-party customers"
              className="pl-8"
            />
          </div>
        </div>
        {links.length ? (
          <div className="overflow-x-auto">
            <table className="w-full">
              <thead>
                <tr>
                  <Th>Third-party customer</Th>
                  <Th>Town</Th>
                  <Th>Mobile</Th>
                  <Th>This parent is</Th>
                  <Th>Other parents</Th>
                  <Th align="right">Outstanding</Th>
                  <Th>Linked</Th>
                  <Th className="w-12" />
                </tr>
              </thead>
              <tbody>
                {rows.map((l) => (
                  <Tr
                    key={l.linkId}
                    className={l.canOpen ? "cursor-pointer hover:bg-canvas" : undefined}
                    onClick={l.canOpen ? () => router.push(`/crm/customers/${l.customerId}`) : undefined}
                  >
                    <Td className="max-w-[280px]">
                      {l.canOpen ? (
                        <Link href={`/crm/customers/${l.customerId}`} className="font-medium text-ink no-underline hover:underline" onClick={(e) => e.stopPropagation()}>
                          {l.name}
                        </Link>
                      ) : (
                        <span className="font-medium text-ink" title={`In ${l.bookOf ?? "nobody"}'s book, so its record is not open to you.`}>
                          {l.name}
                        </span>
                      )}
                      {!l.canOpen ? (
                        <div className="text-[12px] text-muted">In {l.bookOf ?? "nobody"}&apos;s book</div>
                      ) : null}
                      {l.note ? <div className="truncate text-[12px] text-muted" title={l.note}>{l.note}</div> : null}
                    </Td>
                    <Td>{l.city ?? <span className="text-muted">-</span>}</Td>
                    <Td>{l.phone ?? <span className="text-muted">-</span>}</Td>
                    <Td>{l.isPrimary ? <Badge tone="brand">Primary</Badge> : <Badge tone="muted">Additional</Badge>}</Td>
                    <Td>{l.otherParents.length ? l.otherParents.join(", ") : <span className="text-muted">None</span>}</Td>
                    <Td align="right" className={l.outstanding > 0 ? "text-danger" : undefined}>
                      {money(l.outstanding)}
                    </Td>
                    <Td className="text-muted">
                      {[l.linkedBy, l.linkedOn ? shortDate(l.linkedOn) : null].filter(Boolean).join(" · ") || "-"}
                    </Td>
                    <Td align="right" onClick={(e) => e.stopPropagation()}>
                      <RowMenu
                        items={[
                          {
                            label: "Open customer",
                            disabled: !l.canOpen,
                            title: l.canOpen ? undefined : `In ${l.bookOf ?? "nobody"}'s book, so its record is not open to you.`,
                            onSelect: () => router.push(`/crm/customers/${l.customerId}`),
                          },
                          ...(l.isPrimary
                            ? []
                            : [
                                {
                                  label: "Make primary parent",
                                  disabled: !canManage,
                                  title: canManage ? undefined : why,
                                  onSelect: async () => {
                                    const r = await run(updateDistributor({ linkId: l.linkId, isPrimary: true }));
                                    if (r.ok) router.refresh();
                                  },
                                },
                              ]),
                          {
                            label: "Edit",
                            disabled: !canManage,
                            title: canManage ? "Change the parent customer, primary or note" : why,
                            onSelect: () => setEditing(l),
                          },
                          {
                            label: `Remove from ${parent.name}…`,
                            destructive: true,
                            divider: true,
                            disabled: !canManage,
                            title: canManage ? undefined : why,
                            onSelect: () => setRemoving(l),
                          },
                        ]}
                      />
                    </Td>
                  </Tr>
                ))}
                {rows.length === 0 ? (
                  <tr>
                    <td colSpan={8} className="px-4 py-8 text-center text-sm text-muted">
                      No third party matches “{filter}”.
                    </td>
                  </tr>
                ) : null}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="px-5 py-8 text-center text-sm text-muted">
            Nobody under {parent.name} yet. Add a new third party or link an existing customer.
          </p>
        )}
      </Card>

      {seen.length ? (
        <Card className="overflow-hidden">
          <div className="border-b border-divider px-5 py-3.5">
            <div className="text-[15px] font-semibold text-ink">Seen on {parent.name}&apos;s orders, not linked</div>
            <div className="text-[13px] text-muted">
              The order sheet shows goods delivered here on this customer&apos;s bill. Nobody has recorded the relationship yet.
            </div>
          </div>
          {seen.map((s) => (
            <div key={s.customerId} className="flex items-center gap-3 border-b border-divider px-5 py-3 last:border-0">
              <div className="min-w-0 flex-1">
                <Link href={`/crm/customers/${s.customerId}`} className="font-medium text-ink no-underline hover:underline">
                  {s.name}
                </Link>
                <div className="text-[12px] text-muted">
                  {s.city ?? "-"} · {s.orders} deliver{s.orders === 1 ? "y" : "ies"}
                  {s.last ? ` · last ${shortDate(s.last)}` : ""}
                </div>
              </div>
              <Button
                size="sm"
                disabled={!canManage}
                title={canManage ? undefined : why}
                onClick={() => setLinking({ preselect: s })}
              >
                Review and link
              </Button>
            </div>
          ))}
        </Card>
      ) : null}

      {linking ? (
        <LinkDialog
          key={linking.preselect?.customerId ?? "search"}
          parentId={parent.id}
          parentName={parent.name}
          preselect={
            linking.preselect
              ? {
                  id: linking.preselect.customerId,
                  name: linking.preselect.name,
                  kind: linking.preselect.kind === "lead" ? "lead" : "customer",
                  thirdParty: linking.preselect.thirdParty,
                  status: "active",
                  isParent: false,
                  underThisParent: false,
                  primaryParentName: null,
                  city: linking.preselect.city,
                }
              : null
          }
          onClose={() => setLinking(null)}
          onDone={() => {
            setLinking(null);
            router.refresh();
          }}
        />
      ) : null}

      {editing ? (
        <EditLinkDialog
          key={editing.linkId}
          link={editing}
          parentId={parent.id}
          options={parentOptions}
          onClose={() => setEditing(null)}
          onDone={() => {
            setEditing(null);
            router.refresh();
          }}
        />
      ) : null}

      {removing ? (
        <ImpactDialog
          key={removing.linkId}
          kind="crm-distributor-link"
          id={removing.linkId}
          onClose={() => setRemoving(null)}
          onConfirm={async (confirmation) => {
            const r = await run(removeDistributor(removing.linkId, confirmation));
            if (r.ok) {
              setRemoving(null);
              router.refresh();
            }
            return r;
          }}
        />
      ) : null}
    </div>
  );
}

/** Change which parent, whether it is the primary one, and the note — `updateDistributor`, unchanged. */
function EditLinkDialog({
  link,
  parentId,
  options,
  onClose,
  onDone,
}: {
  link: ThirdPartyLink;
  parentId: string;
  options: Array<{ id: string; name: string; city: string | null }>;
  onClose: () => void;
  onDone: () => void;
}) {
  const { run } = useToast();
  const [target, setTarget] = React.useState(parentId);
  const [primary, setPrimary] = React.useState(link.isPrimary);
  const [note, setNote] = React.useState(link.note ?? "");
  const [busy, setBusy] = React.useState(false);

  return (
    <Modal
      open
      onClose={onClose}
      title={`Edit parent customer for ${link.name}`}
      width={540}
      footer={
        <div className="flex w-full justify-end gap-2">
          <Button onClick={onClose}>Cancel</Button>
          <Button
            variant="primary"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              try {
                const r = await run(
                  updateDistributor({
                    linkId: link.linkId,
                    distributorId: target !== parentId ? target : undefined,
                    isPrimary: primary,
                    note: note.trim() || null,
                  }),
                );
                if (r.ok) onDone();
              } finally {
                setBusy(false);
              }
            }}
          >
            {busy ? "Saving…" : "Save"}
          </Button>
        </div>
      }
    >
      <Field label="Parent customer" required hint="Changing it moves this shop to another parent; its own history stays." hintShown>
        <Select value={target} onChange={(e) => setTarget(e.target.value)}>
          {!options.some((o) => o.id === parentId) ? <option value={parentId}>Current parent customer</option> : null}
          {options
            .filter((o) => o.id !== link.customerId)
            .map((o) => (
              <option key={o.id} value={o.id}>
                {o.name}
                {o.city ? ` — ${o.city}` : ""}
              </option>
            ))}
        </Select>
      </Field>
      <div className="my-3">
        <Checkbox checked={primary} onChange={(e) => setPrimary(e.target.checked)} label="Primary parent customer" />
      </div>
      <Field label="Note" optional>
        <Input value={note} onChange={(e) => setNote(e.target.value)} placeholder="A route, a rate, a caveat" maxLength={500} />
      </Field>
    </Modal>
  );
}
