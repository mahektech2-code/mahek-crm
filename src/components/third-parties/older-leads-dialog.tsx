"use client";

import * as React from "react";
import { Modal } from "@/components/ui/modal";
import { Badge, Button, Callout, Select } from "@/components/ui/primitives";
import { useToast } from "@/components/ui/toast";
import { shortDate } from "@/lib/format";
import { stageLabel, type LeadStage } from "@/lib/lead-labels";
import { moveOlderThirdPartyLeads } from "@/lib/actions/third-party-customer";
import type { OlderThirdPartyLead } from "@/lib/services/third-party-customer-service";

/**
 * THIRD-PARTY LEADS FROM BEFORE → Third Parties.
 *
 * The old New lead form saved a third-party shop as a lead. Each one is moved
 * here under the parent named when it was raised, or one picked now — a lead
 * with nobody named has to be given a parent before it can move.
 */
export function OlderLeadsDialog({
  leads,
  parentOptions,
  onClose,
  onDone,
}: {
  leads: OlderThirdPartyLead[];
  parentOptions: Array<{ id: string; name: string; city: string | null }>;
  onClose: () => void;
  onDone: () => void;
}) {
  const { run } = useToast();
  const [picks, setPicks] = React.useState<Record<string, string>>(() =>
    Object.fromEntries(leads.map((l) => [l.id, l.namedParentId ?? ""])),
  );
  const [busy, setBusy] = React.useState(false);
  const ready = leads.filter((l) => picks[l.id]);

  return (
    <Modal
      open
      onClose={onClose}
      title="Third-party leads from before"
      width={860}
      footer={
        <div className="flex w-full items-center justify-between gap-2">
          <span className="text-[13px] text-muted">
            {ready.length} of {leads.length} ready
          </span>
          <div className="flex gap-2">
            <Button onClick={onClose}>Close</Button>
            <Button
              variant="primary"
              disabled={busy || ready.length === 0}
              title={ready.length ? undefined : "Pick a parent customer for each lead you want to move."}
              onClick={async () => {
                setBusy(true);
                try {
                  const r = await run(
                    moveOlderThirdPartyLeads({ moves: ready.map((l) => ({ customerId: l.id, parentId: picks[l.id] })) }),
                  );
                  if (r.ok) onDone();
                } finally {
                  setBusy(false);
                }
              }}
            >
              {busy ? "Moving…" : `Move ${ready.length || ""} to Third Parties`}
            </Button>
          </div>
        </div>
      }
    >
      <p className="mb-3 text-[13px] text-muted">
        Each becomes a third-party customer under the parent customer shown and leaves Lead Management. Its stage history stays on
        the record.
      </p>
      <div className="max-h-[420px] overflow-y-auto">
        <table className="w-full">
          <thead>
            <tr>
              <th className="px-3 py-2 text-left">Lead</th>
              <th className="px-3 py-2 text-left">Raised</th>
              <th className="px-3 py-2 text-left">Stage</th>
              <th className="px-3 py-2 text-left">Parent customer</th>
            </tr>
          </thead>
          <tbody>
            {leads.map((l) => (
              <tr key={l.id} className="border-b border-divider last:border-0">
                <td className="px-3 py-2 text-sm">
                  <div className="font-medium text-ink">{l.name}</div>
                  <div className="text-[12px] text-muted">
                    {l.city ?? "-"} · {l.phone ?? "-"}
                  </div>
                </td>
                <td className="px-3 py-2 text-[13px] text-muted">
                  {l.raisedOn ? shortDate(l.raisedOn) : "-"}
                  {l.owner ? ` · ${l.owner}` : ""}
                </td>
                <td className="px-3 py-2">
                  <Badge tone="brand">{l.stage ? stageLabel(l.stage as LeadStage) : "-"}</Badge>
                </td>
                <td className="px-3 py-2">
                  <Select
                    aria-label={`Parent customer for ${l.name}`}
                    value={picks[l.id] ?? ""}
                    onChange={(e) => setPicks((s) => ({ ...s, [l.id]: e.target.value }))}
                  >
                    <option value="">{l.namedParentId ? "" : "Pick — nobody was named"}</option>
                    {parentOptions.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                        {p.city ? ` — ${p.city}` : ""}
                        {p.id === l.namedParentId ? " (named at intake)" : ""}
                      </option>
                    ))}
                  </Select>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <Callout tone="neutral" className="mt-3 mb-0">
        Not a delete and not a loss: it simply stops being worked as a lead.
      </Callout>
    </Modal>
  );
}
