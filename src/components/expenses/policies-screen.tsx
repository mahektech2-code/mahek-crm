"use client";

import * as React from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  Badge,
  Button,
  Card,
  CardHeader,
  EmptyState,
  Field,
  Input,
  Select,
  Td,
  Textarea,
  Th,
  Tr,
  cx,
} from "@/components/ui/primitives";
import { Modal, RowMenu, SelectionBar, Tabs } from "@/components/ui/overlays";
import { ImpactDialog } from "@/components/ui/impact-dialog";
import { useToast } from "@/components/ui/toast";
import {
  assignPolicySet,
  createPolicySet,
  deletePolicySet,
  duplicatePolicySet,
  setPolicySetActive,
} from "@/lib/actions/expense-policy-sets";
import { AdminPage } from "@/app/admin/_shell/admin-page";
import { POLICY_WRITE_REFUSAL, policyPaths } from "./policy-paths";
import { HometownPicker } from "@/components/expenses/hometown-picker";
import type { HometownState } from "@/lib/services/hometown-service";

/* ---------------------------------------------------------------------------
 * EXPENSE POLICIES — the standard one and every other, and who is on which.
 *
 * Two questions, two tabs. "What policies are there" is the table of
 * policies, each opening its editor. "Which policy is this salesman on" is the
 * people tab: a dropdown on every row that saves the moment it changes, and a
 * selection bar to move a whole team at once.
 * ------------------------------------------------------------------------- */

export type PolicySummary = {
  id: string;
  name: string;
  description: string | null;
  isStandard: boolean;
  active: boolean;
  ruleCount: number;
  memberCount: number;
  revision: number;
  updatedAt: string | null;
  updatedByName: string | null;
  clonedFromName: string | null;
};

export type PersonRow = {
  userId: string;
  name: string;
  email: string | null;
  position: string | null;
  active: boolean;
  setId: string | null;
  setName: string | null;
  setInactive: boolean;
  assignedAt: string | null;
  assignedByName: string | null;
  hometowns: { city: string; state: string | null; placeId: string | null }[];
};

const STANDARD = "__standard";

function when(iso: string | null): string {
  if (!iso) return "—";
  return new Date(iso).toLocaleString("en-IN", {
    timeZone: "Asia/Kolkata",
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

export function PoliciesScreen({
  sets,
  people,
  towns,
  canWrite,
  initialTab,
  base,
}: {
  sets: PolicySummary[];
  people: PersonRow[];
  /** The reviewed place tree a hometown is picked from. */
  towns: HometownState[];
  canWrite: boolean;
  initialTab: "policies" | "people";
  /** Where the list lives in the app drawing this screen; each policy is one segment below. */
  base: string;
}) {
  const paths = policyPaths(base);
  const router = useRouter();
  const { run, push } = useToast();
  const [tab, setTab] = React.useState<"policies" | "people">(initialTab);
  const [creating, setCreating] = React.useState<{ fromId: string } | null>(null);
  const [duplicating, setDuplicating] = React.useState<PolicySummary | null>(null);
  const [deleting, setDeleting] = React.useState<PolicySummary | null>(null);

  const standard = sets.find((s) => s.isStandard);
  const onOther = people.filter((p) => p.setId && !p.setInactive).length;
  const onStandard =
    people.filter((p) => p.active).length - people.filter((p) => p.active && p.setId && !p.setInactive).length;

  const refuse = canWrite ? undefined : POLICY_WRITE_REFUSAL;

  return (
    <AdminPage
      title="Expense policies"
      subtitle="What the field is paid back for travel, meals, hotels and bills. Everybody is on the standard policy unless they are put on another one."
      actions={
        <Button
          variant="primary"
          disabled={!canWrite}
          title={refuse}
          onClick={() => setCreating({ fromId: standard?.id ?? "" })}
        >
          New policy
        </Button>
      }
    >
      <Tabs
        className="mt-4"
        value={tab}
        onChange={setTab}
        tabs={[
          { key: "policies", label: "Policies", count: sets.length },
          { key: "people", label: "Who is on which", count: people.length },
        ]}
      />

      {tab === "policies" ? (
        <Card className="mt-4 overflow-hidden">
          <CardHeader
            title="Policies"
            hint={`${onStandard} on the standard policy · ${onOther} on another. A switched-off policy's people are paid on the standard one until it is switched back on.`}
          />
          {sets.length === 0 ? (
            <EmptyState
              title="No policies yet"
              body="The standard policy appears here the first time the page loads."
            />
          ) : (
            <div className="overflow-auto">
              <table className="w-full min-w-[980px] table-fixed">
                <thead>
                  <tr>
                    <Th style={{ width: 340 }}>Policy</Th>
                    <Th style={{ width: 110 }}>Status</Th>
                    <Th style={{ width: 170 }}>Who is on it</Th>
                    <Th style={{ width: 80 }} align="right">
                      Rules
                    </Th>
                    <Th style={{ width: 200 }}>Last saved</Th>
                    <Th style={{ width: 80 }} />
                  </tr>
                </thead>
                <tbody>
                  {sets.map((s) => (
                    <Tr key={s.id}>
                      <Td className="py-2.5 whitespace-normal">
                        <Link href={paths.policy(s.id)} className="font-medium text-ink hover:underline">
                          {s.name}
                        </Link>
                        {s.isStandard ? (
                          <Badge tone="brand" className="ml-2">
                            Standard
                          </Badge>
                        ) : null}
                        {s.description ? <div className="mt-0.5 text-[12px] text-muted">{s.description}</div> : null}
                        {s.clonedFromName ? (
                          <div className="mt-0.5 text-[12px] text-muted">Copied from {s.clonedFromName}</div>
                        ) : null}
                      </Td>
                      <Td>
                        {s.active ? <Badge tone="success">Active</Badge> : <Badge tone="muted">Switched off</Badge>}
                      </Td>
                      <Td>
                        {s.isStandard ? (
                          <span>Everybody else · {onStandard}</span>
                        ) : (
                          <span>
                            {s.memberCount} {s.memberCount === 1 ? "person" : "people"}
                          </span>
                        )}
                      </Td>
                      <Td align="right">{s.ruleCount}</Td>
                      <Td className="whitespace-normal text-[13px]">
                        {when(s.updatedAt)}
                        {s.updatedByName ? (
                          <div className="text-[12px] text-muted">
                            by {s.updatedByName} · rev {s.revision}
                          </div>
                        ) : null}
                      </Td>
                      <Td align="right">
                        <RowMenu
                          items={[
                            {
                              label: canWrite ? "Edit" : "Open",
                              onSelect: () => router.push(paths.policy(s.id)),
                            },
                            {
                              label: "Duplicate",
                              onSelect: () => setDuplicating(s),
                              disabled: !canWrite,
                              title: refuse,
                            },
                            {
                              label: "New policy from this one",
                              onSelect: () => setCreating({ fromId: s.id }),
                              disabled: !canWrite,
                              title: refuse,
                            },
                            ...(s.isStandard
                              ? []
                              : [
                                  {
                                    label: s.active ? "Switch off" : "Switch on",
                                    disabled: !canWrite,
                                    title: refuse,
                                    onSelect: () =>
                                      void run(setPolicySetActive({ id: s.id, active: !s.active })).then((r) => {
                                        if (r.ok) router.refresh();
                                      }),
                                  },
                                  {
                                    label: "Delete",
                                    destructive: true,
                                    disabled: !canWrite,
                                    title: refuse,
                                    onSelect: () => setDeleting(s),
                                  },
                                ]),
                          ]}
                        />
                      </Td>
                    </Tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      ) : (
        <PeopleTab sets={sets} people={people} towns={towns} canWrite={canWrite} />
      )}

      {creating ? (
        <CreateDialog
          key={creating.fromId}
          sets={sets}
          fromId={creating.fromId}
          onClose={() => setCreating(null)}
          onCreated={(id) => router.push(paths.policy(id))}
        />
      ) : null}

      {duplicating ? (
        <DuplicateDialog
          key={duplicating.id}
          source={duplicating}
          onClose={() => setDuplicating(null)}
          onCreated={(id) => router.push(paths.policy(id))}
        />
      ) : null}

      {/* Who goes back to standard, which of their days are re-worked, and
          the phones that follow — or, for a policy that has priced a day, why
          it cannot go. The policy's name is typed to confirm. */}
      {deleting ? (
        <ImpactDialog
          key={deleting.id}
          kind="expense-policy-set"
          id={deleting.id}
          confirmLabel="Delete"
          onClose={() => setDeleting(null)}
          onConfirm={async (confirmation) => {
            const r = await deletePolicySet({ id: deleting.id, confirmation });
            if (r.ok) {
              push(r.message ?? "Deleted.");
              router.refresh();
            }
            return r;
          }}
        />
      ) : null}
    </AdminPage>
  );
}

/* ------------------------------------------------------------ dialogs */

function CreateDialog({
  sets,
  fromId,
  onClose,
  onCreated,
}: {
  sets: PolicySummary[];
  fromId: string;
  onClose: () => void;
  onCreated: (id: string) => void;
}) {
  const { run } = useToast();
  const [name, setName] = React.useState("");
  const [description, setDescription] = React.useState("");
  const [from, setFrom] = React.useState(fromId || "blank");
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  async function submit() {
    setBusy(true);
    setError(null);
    try {
      const r = await run(createPolicySet({ name, description: description || null, fromId: from }));
      if (r.ok) onCreated(r.data.id);
      else setError(r.fieldErrors?.find((f) => f.field === "name")?.message ?? r.error);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      open
      onClose={onClose}
      title="New expense policy"
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={busy || name.trim().length < 2} onClick={submit}>
            Create and edit
          </Button>
        </>
      }
    >
      <div className="space-y-3.5">
        <Field label="Name" error={error}>
          <Input
            autoFocus
            value={name}
            maxLength={80}
            onChange={(e) => setName(e.target.value)}
            placeholder="e.g. Outstation salesmen"
          />
        </Field>
        <Field label="What it is for" hint="Optional. Shown under the name on the list.">
          <Textarea rows={2} value={description} maxLength={500} onChange={(e) => setDescription(e.target.value)} />
        </Field>
        <Field label="Start from" hint="Its rules are copied in, and you change what differs.">
          <Select value={from} onChange={(e) => setFrom(e.target.value)}>
            {sets.map((s) => (
              <option key={s.id} value={s.id}>
                A copy of {s.name}
                {s.isStandard ? " (standard)" : ""}
              </option>
            ))}
            <option value="blank">Nothing — an empty policy</option>
          </Select>
        </Field>
      </div>
    </Modal>
  );
}

function DuplicateDialog({
  source,
  onClose,
  onCreated,
}: {
  source: PolicySummary;
  onClose: () => void;
  onCreated: (id: string) => void;
}) {
  const { run } = useToast();
  const [name, setName] = React.useState(`Copy of ${source.name}`.slice(0, 80));
  const [busy, setBusy] = React.useState(false);
  return (
    <Modal
      open
      onClose={onClose}
      title={`Duplicate "${source.name}"`}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button
            variant="primary"
            disabled={busy || name.trim().length < 2}
            onClick={async () => {
              setBusy(true);
              try {
                const r = await run(duplicatePolicySet({ id: source.id, name }));
                if (r.ok) onCreated(r.data.id);
              } finally {
                setBusy(false);
              }
            }}
          >
            Duplicate
          </Button>
        </>
      }
    >
      <Field
        label="Name of the copy"
        hint={`All ${source.ruleCount} rules are copied. Nobody is moved onto it until you assign them.`}
      >
        <Input autoFocus value={name} maxLength={80} onChange={(e) => setName(e.target.value)} />
      </Field>
    </Modal>
  );
}

/* ------------------------------------------------------------- people */

function PeopleTab({
  sets,
  people,
  towns,
  canWrite,
}: {
  sets: PolicySummary[];
  people: PersonRow[];
  towns: HometownState[];
  canWrite: boolean;
}) {
  const router = useRouter();
  const { run } = useToast();
  const [q, setQ] = React.useState("");
  const [filter, setFilter] = React.useState<string>("all");
  const [showInactive, setShowInactive] = React.useState(false);
  const [picked, setPicked] = React.useState<Set<string>>(new Set());
  const [bulkTarget, setBulkTarget] = React.useState<string>(STANDARD);
  const [busyIds, setBusyIds] = React.useState<Set<string>>(new Set());

  const assignable = sets.filter((s) => s.active && !s.isStandard);
  const standard = sets.find((s) => s.isStandard);
  const effective = (p: PersonRow) => (p.setId && !p.setInactive ? p.setId : STANDARD);

  const rows = people.filter((p) => {
    if (!showInactive && !p.active) return false;
    if (filter !== "all" && effective(p) !== filter) return false;
    const needle = q.trim().toLowerCase();
    if (!needle) return true;
    return [p.name, p.email ?? "", p.position ?? "", p.setName ?? ""].some((v) => v.toLowerCase().includes(needle));
  });

  async function move(userIds: string[], target: string) {
    setBusyIds((b) => new Set([...b, ...userIds]));
    try {
      const r = await run(assignPolicySet({ userIds, setId: target === STANDARD ? null : target }));
      if (r.ok) {
        setPicked(new Set());
        router.refresh();
      }
    } finally {
      setBusyIds((b) => {
        const n = new Set(b);
        for (const u of userIds) n.delete(u);
        return n;
      });
    }
  }

  const allShown = rows.length > 0 && rows.every((r) => picked.has(r.userId));

  return (
    <Card className="mt-4 overflow-hidden">
      <CardHeader
        title="Who is on which policy"
        hint="Everybody who holds the Salesman App. Change a row's policy and it is saved at once, re-works today's allowances and tells him on his phone. His hometowns — one or several, picked from the place list — decide which days count as away from home: a day in any of them is a day at home, and with none set, every day he records as away is. It is the same hometown the Sales Dashboard sets on its Salesmen screen."
      />
      <div className="flex flex-wrap items-end gap-3 border-b border-divider px-5 py-3">
        <Field label="Search" className="w-[260px]">
          <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Name, email, position…" />
        </Field>
        <Field label="Policy" className="w-[260px]">
          <Select value={filter} onChange={(e) => setFilter(e.target.value)}>
            <option value="all">Every policy</option>
            <option value={STANDARD}>{standard?.name ?? "Standard"} (standard)</option>
            {sets
              .filter((s) => !s.isStandard)
              .map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                  {s.active ? "" : " (switched off)"}
                </option>
              ))}
          </Select>
        </Field>
        <label className="mb-1.5 flex items-center gap-2 text-[13px] text-body">
          <input type="checkbox" checked={showInactive} onChange={(e) => setShowInactive(e.target.checked)} />
          Show disabled accounts
        </label>
        <span className="mb-2 ml-auto text-[13px] text-muted">
          {rows.length} of {people.length}
        </span>
      </div>
      {rows.length === 0 ? (
        <EmptyState title="Nobody here" body="Nobody matches that search, or nobody holds the Salesman App yet." />
      ) : (
        <div className="max-h-[640px] overflow-auto">
          <table className="w-full min-w-[1140px] table-fixed">
            <thead>
              <tr>
                <Th style={{ width: 44 }}>
                  <input
                    type="checkbox"
                    aria-label="Pick everybody shown"
                    checked={allShown}
                    disabled={!canWrite}
                    onChange={() =>
                      setPicked((p) => {
                        const n = new Set(p);
                        if (allShown) rows.forEach((r) => n.delete(r.userId));
                        else rows.forEach((r) => n.add(r.userId));
                        return n;
                      })
                    }
                  />
                </Th>
                <Th style={{ width: 260 }}>Person</Th>
                <Th style={{ width: 200 }}>Position</Th>
                <Th style={{ width: 290 }}>Expense policy</Th>
                <Th style={{ width: 190 }}>Hometowns</Th>
                <Th style={{ width: 190 }}>Since</Th>
              </tr>
            </thead>
            <tbody>
              {rows.map((p) => (
                <Tr key={p.userId} className={cx(!p.active && "opacity-60")}>
                  <Td>
                    <input
                      type="checkbox"
                      aria-label={`Pick ${p.name}`}
                      checked={picked.has(p.userId)}
                      disabled={!canWrite}
                      onChange={() =>
                        setPicked((s) => {
                          const n = new Set(s);
                          if (n.has(p.userId)) n.delete(p.userId);
                          else n.add(p.userId);
                          return n;
                        })
                      }
                    />
                  </Td>
                  <Td className="truncate" title={p.email ?? undefined}>
                    <span className="font-medium text-ink">{p.name}</span>
                    {!p.active ? <span className="ml-1.5 text-[12px] text-muted">disabled</span> : null}
                  </Td>
                  <Td className="truncate" title={p.position ?? undefined}>
                    {p.position ?? <span className="text-muted">—</span>}
                  </Td>
                  <Td>
                    <Select
                      className="w-full"
                      disabled={!canWrite || busyIds.has(p.userId)}
                      title={refuseTitle(canWrite)}
                      value={p.setId && !p.setInactive ? p.setId : STANDARD}
                      onChange={(e) => void move([p.userId], e.target.value)}
                    >
                      <option value={STANDARD}>{standard?.name ?? "Standard"} (standard)</option>
                      {assignable.map((s) => (
                        <option key={s.id} value={s.id}>
                          {s.name}
                        </option>
                      ))}
                    </Select>
                    {p.setInactive ? (
                      <div className="mt-0.5 text-[12px] text-warn-ink">
                        Assigned {p.setName}, which is switched off — paid on standard.
                      </div>
                    ) : null}
                  </Td>
                  <Td>
                    <HometownPicker
                      compact
                      door="admin"
                      salesman={{ id: p.userId, name: p.name }}
                      hometowns={p.hometowns}
                      tree={towns}
                      canWrite={canWrite}
                      refuse={refuseTitle(canWrite)}
                    />
                  </Td>
                  <Td className="whitespace-normal text-[12px] text-muted">
                    {p.assignedAt ? (
                      <>
                        {when(p.assignedAt)}
                        {p.assignedByName ? <div>by {p.assignedByName}</div> : null}
                      </>
                    ) : (
                      "Standard since the start"
                    )}
                  </Td>
                </Tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <SelectionBar count={picked.size} onClear={() => setPicked(new Set())}>
        <span className="text-[13px]">Move to</span>
        <select
          className="h-8 rounded-[4px] border border-body bg-ink px-2 text-[13px] text-white"
          value={bulkTarget}
          onChange={(e) => setBulkTarget(e.target.value)}
        >
          <option value={STANDARD}>{standard?.name ?? "Standard"} (standard)</option>
          {assignable.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </select>
        <Button size="sm" variant="primary" onClick={() => void move([...picked], bulkTarget)}>
          Move {picked.size}
        </Button>
      </SelectionBar>
    </Card>
  );
}

function refuseTitle(canWrite: boolean) {
  return canWrite ? undefined : "Only the HR team, accounts and administrators may change who is on which policy.";
}
