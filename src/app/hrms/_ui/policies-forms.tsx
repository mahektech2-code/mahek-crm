"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Button, Checkbox, Field, Input, Textarea } from "@/components/ui/primitives";
import type { Result } from "@/lib/result";
import {
  acknowledgePolicyAction,
  createPolicyAction,
  discardDraftAction,
  editPolicyAction,
  publishDraftAction,
  retirePolicyAction,
  saveDraftAction,
} from "../policies/actions";

/*
 * The Policies screen's forms: add or edit a policy, write and publish its
 * draft, take it out of the register, and the employee's Acknowledge. Each
 * calls one action and refreshes the server-drawn page; a refusal is said
 * under the form, in the server's words.
 */

function useRun() {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const run = (fn: () => Promise<Result<unknown>>, after?: () => void) =>
    start(async () => {
      const r = await fn();
      setMsg(r.ok ? (r.message ? { ok: true, text: r.message } : null) : { ok: false, text: r.error });
      if (r.ok) {
        after?.();
        router.refresh();
      }
    });
  return { pending, msg, run };
}

function Said({ msg }: { msg: { ok: boolean; text: string } | null }) {
  if (!msg) return null;
  return <div className={msg.ok ? "text-[13px] text-success" : "text-[13px] text-danger"}>{msg.text}</div>;
}

export type PolicyFormValues = { title: string; summary: string; appliesTo: string; offices: string[]; needsAck: boolean };

/** Add a policy, or edit one's name, line and who it applies to. */
export function PolicyForm({ policyId, initial, offices, onDone }: { policyId?: string; initial?: PolicyFormValues; offices: string[]; onDone?: () => void }) {
  const [v, setV] = useState<PolicyFormValues>(initial ?? { title: "", summary: "", appliesTo: "", offices: [], needsAck: true });
  const { pending, msg, run } = useRun();
  const submit = () => {
    const input = { title: v.title, summary: v.summary, appliesTo: v.appliesTo, audienceOffices: v.offices, needsAck: v.needsAck };
    run(() => (policyId ? editPolicyAction(policyId, input) : createPolicyAction(input)), () => {
      if (!policyId) setV({ title: "", summary: "", appliesTo: "", offices: [], needsAck: true });
      onDone?.();
    });
  };
  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Policy" required>
          <Input value={v.title} onChange={(e) => setV({ ...v, title: e.target.value })} placeholder="Salary advance" />
        </Field>
        <Field label="What it covers" optional>
          <Input value={v.summary} onChange={(e) => setV({ ...v, summary: e.target.value })} placeholder="tenure caps on combined outstanding" />
        </Field>
        <Field label="Applies to, in words" optional hint="Left empty, it says the offices picked below, or All locations.">
          <Input value={v.appliesTo} onChange={(e) => setV({ ...v, appliesTo: e.target.value })} placeholder="All locations" />
        </Field>
        <Field label="Who acknowledges" group>
          <div className="flex flex-col gap-1.5 pt-1 text-[13px]">
            <Checkbox label="Ask the people it applies to to acknowledge each version" checked={v.needsAck} onChange={(e) => setV({ ...v, needsAck: e.target.checked })} />
          </div>
        </Field>
      </div>
      {offices.length ? (
        <Field label="Offices it applies to" group hint="None ticked: every active employee." hintShown>
          <div className="flex flex-wrap gap-x-4 gap-y-1.5 pt-1 text-[13px]">
            {offices.map((o) => (
              <Checkbox
                key={o}
                label={o}
                checked={v.offices.includes(o)}
                onChange={(e) => setV({ ...v, offices: e.target.checked ? [...v.offices, o] : v.offices.filter((x) => x !== o) })}
              />
            ))}
          </div>
        </Field>
      ) : null}
      <div className="flex items-center gap-3">
        <Button type="submit" variant="primary" disabled={pending}>
          {policyId ? "Save" : "Add to the register"}
        </Button>
        <Said msg={msg} />
      </div>
    </form>
  );
}

/** The draft: its text, the date it takes effect and where it waits; then publish it as the next version. */
export function DraftForm({
  policyId,
  draft,
  nextVersion,
}: {
  policyId: string;
  draft: { body: string; effectiveOn: string | null; pendingWith: string | null } | null;
  nextVersion: number;
}) {
  const [body, setBody] = useState(draft?.body ?? "");
  const [effectiveOn, setEffectiveOn] = useState(draft?.effectiveOn ?? "");
  const [pendingWith, setPendingWith] = useState(draft?.pendingWith ?? "");
  const [signedBy, setSignedBy] = useState("");
  const { pending, msg, run } = useRun();
  return (
    <div className="flex flex-col gap-3">
      <Field label={draft ? `Draft of v${nextVersion}` : `Write v${nextVersion}`} required>
        <Textarea rows={6} value={body} onChange={(e) => setBody(e.target.value)} placeholder="The rule itself, as the people it applies to should read it." />
      </Field>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Takes effect" optional>
          <Input type="date" value={effectiveOn} onChange={(e) => setEffectiveOn(e.target.value)} />
        </Field>
        <Field label="Waiting with" optional hint="Shown on the register while it is a draft — legal review, management.">
          <Input value={pendingWith} onChange={(e) => setPendingWith(e.target.value)} placeholder="legal review" />
        </Field>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button disabled={pending} onClick={() => run(() => saveDraftAction(policyId, { body, effectiveOn, pendingWith }))}>
          Save draft
        </Button>
        {draft ? (
          <Button variant="ghost" disabled={pending} onClick={() => run(() => discardDraftAction(policyId))}>
            Throw the draft away
          </Button>
        ) : null}
      </div>
      {draft ? (
        <div className="flex flex-wrap items-end gap-2 border-t border-divider pt-3">
          <Field label="Signed off by" required className="min-w-[220px] flex-1">
            <Input value={signedBy} onChange={(e) => setSignedBy(e.target.value)} placeholder="Management" />
          </Field>
          <Button
            variant="primary"
            disabled={pending || !signedBy.trim()}
            title={signedBy.trim() ? undefined : "Say who signed it off first"}
            onClick={() => run(() => publishDraftAction(policyId, { signedBy, effectiveOn }))}
          >
            Publish v{nextVersion}
          </Button>
        </div>
      ) : null}
      <Said msg={msg} />
    </div>
  );
}

export function RetirePolicy({ policyId }: { policyId: string }) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const { pending, msg, run } = useRun();
  if (!open)
    return (
      <Button variant="ghost" size="sm" onClick={() => setOpen(true)}>
        Take out of the register
      </Button>
    );
  return (
    <div className="flex flex-col gap-2">
      <Field label="Why it is being taken out" required>
        <Input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Replaced by the new travel policy" />
      </Field>
      <div className="flex items-center gap-2">
        <Button variant="danger" size="sm" disabled={pending} onClick={() => run(() => retirePolicyAction(policyId, reason))}>
          Take it out
        </Button>
        <Button variant="ghost" size="sm" onClick={() => setOpen(false)}>
          Keep it
        </Button>
        <Said msg={msg} />
      </div>
    </div>
  );
}

/** The employee's own acknowledgement of the version in force. */
export function AckButton({ versionId, label = "Acknowledge" }: { versionId: string; label?: string }) {
  const { pending, msg, run } = useRun();
  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      <Button size="sm" variant="primary" disabled={pending} onClick={() => run(() => acknowledgePolicyAction(versionId))}>
        {label}
      </Button>
      {msg && !msg.ok ? <Said msg={msg} /> : null}
    </span>
  );
}
