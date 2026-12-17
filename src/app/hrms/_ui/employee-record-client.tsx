"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { Button, Checkbox, Field, Input, MoneyInput, Select, Textarea, cx } from "@/components/ui/primitives";
import { Modal } from "@/components/ui/modal";
import { useToast } from "@/components/ui/toast";
import type { Result } from "@/lib/result";
import {
  checkReferenceAction,
  decideAddressAction,
  receiveDocumentAction,
  removeDocumentAction,
  removeFamilyAction,
  removePreviousAction,
  revealIdAction,
  saveFactsAction,
  saveFamilyAction,
  savePreviousAction,
  sendReminderAction,
  verifyDocumentAction,
  verifyPartAction,
} from "../employee/[id]/actions";
import { BLOOD_GROUPS, EMPLOYMENT_TYPES, FAMILY_RELATIONS, SCHEMES } from "@/lib/hrms/services/employee-record-rules";

/* ---------------------------------------------------------------------------
 * The record page's buttons and dialogs. Every one calls a server action in
 * `employee/[id]/actions.ts`, which checks the HR power itself; the page
 * draws these only for the HR team, so a manager reads the same record with
 * none of them.
 * ------------------------------------------------------------------------- */

const LINK = "cursor-pointer border-0 bg-transparent p-0 text-[12px] font-medium text-brand-hover hover:text-brand-deep";

function useRun() {
  const toast = useToast();
  const router = useRouter();
  const [busy, setBusy] = React.useState(false);
  const run = async <T,>(p: Promise<Result<T>>): Promise<Result<T>> => {
    setBusy(true);
    try {
      const res = await toast.run(p);
      if (res.ok) router.refresh();
      return res;
    } finally {
      setBusy(false);
    }
  };
  return { run, busy };
}

/* ------------------------------------------------------------ form modal */

type FieldDef =
  | { k: string; l: string; t: "text" | "date" | "area" | "money" | "percent"; req?: boolean; hint?: string }
  | { k: string; l: string; t: "select"; opts: readonly string[]; req?: boolean; hint?: string }
  | { k: string; l: string; t: "check"; hint?: string }
  | { k: string; l: string; t: "file"; hint?: string };

function FormModal({
  title,
  sub,
  fields,
  init,
  submit,
  onClose,
  onSubmit,
  danger,
}: {
  title: string;
  sub?: string;
  fields: FieldDef[];
  init?: Record<string, string>;
  submit: string;
  onClose: () => void;
  onSubmit: (v: Record<string, string>) => Promise<Result<unknown>>;
  danger?: boolean;
}) {
  const [v, setV] = React.useState<Record<string, string>>(() => ({ ...(init ?? {}) }));
  const [errors, setErrors] = React.useState<Record<string, string>>({});
  const [busy, setBusy] = React.useState(false);
  const [uploading, setUploading] = React.useState(false);
  const set = (k: string, x: string) => setV((o) => ({ ...o, [k]: x }));

  const upload = async (k: string, file: File | undefined) => {
    if (!file) return;
    setUploading(true);
    setErrors((o) => ({ ...o, [k]: "" }));
    try {
      const fd = new FormData();
      fd.append("file", file);
      const r = await fetch("/api/hrms/attachments", { method: "POST", body: fd });
      const j = (await r.json().catch(() => ({}))) as { id?: string; error?: string };
      if (!r.ok || !j.id) setErrors((o) => ({ ...o, [k]: j.error ?? "The file could not be uploaded" }));
      else set(k, j.id);
    } finally {
      setUploading(false);
    }
  };

  const go = async () => {
    setBusy(true);
    try {
      const res = await onSubmit(v);
      if (res.ok) onClose();
      else setErrors(Object.fromEntries((res.fieldErrors ?? []).map((f) => [f.field, f.message])));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open
      onClose={onClose}
      title={title}
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button variant={danger ? "danger" : "primary"} onClick={go} disabled={busy || uploading}>
            {busy ? "Saving…" : submit}
          </Button>
        </>
      }
    >
      {sub ? <p className="mb-3 text-[13px] text-muted">{sub}</p> : null}
      <div className="flex flex-col gap-3">
        {fields.map((f) =>
          f.t === "check" ? (
            <Checkbox key={f.k} label={f.l} checked={v[f.k] === "1"} onChange={(e) => set(f.k, e.target.checked ? "1" : "")} />
          ) : (
            <Field key={f.k} label={f.l} required={"req" in f && f.req} hint={f.hint} error={errors[f.k] || null}>
              {f.t === "select" ? (
                <Select value={v[f.k] ?? ""} onChange={(e) => set(f.k, e.target.value)}>
                  <option value="">—</option>
                  {f.opts.map((o) => (
                    <option key={o} value={o}>
                      {o}
                    </option>
                  ))}
                </Select>
              ) : f.t === "area" ? (
                <Textarea rows={3} value={v[f.k] ?? ""} onChange={(e) => set(f.k, e.target.value)} invalid={!!errors[f.k]} />
              ) : f.t === "money" ? (
                <MoneyInput value={v[f.k] ?? ""} onChange={(e) => set(f.k, e.target.value.replace(/[^\d.]/g, ""))} invalid={!!errors[f.k]} />
              ) : f.t === "file" ? (
                <div className="flex items-center gap-2">
                  <input type="file" accept="image/jpeg,image/png,application/pdf" onChange={(e) => upload(f.k, e.target.files?.[0])} className="text-[13px]" />
                  {uploading ? <span className="text-[12px] text-muted">Uploading…</span> : v[f.k] ? <span className="text-[12px] text-success">Attached</span> : null}
                </div>
              ) : (
                <Input
                  type={f.t === "date" ? "date" : "text"}
                  inputMode={f.t === "percent" ? "numeric" : undefined}
                  value={v[f.k] ?? ""}
                  onChange={(e) => set(f.k, f.t === "percent" ? e.target.value.replace(/\D/g, "").slice(0, 3) : e.target.value)}
                  invalid={!!errors[f.k]}
                />
              )}
            </Field>
          ),
        )}
      </div>
    </Modal>
  );
}

/** A button that opens a form dialog, mounted fresh each time it opens. */
function Opens({
  label,
  className,
  variant,
  size = "sm",
  asLink,
  children,
}: {
  label: string;
  className?: string;
  variant?: "primary" | "secondary";
  size?: "sm" | "md";
  asLink?: boolean;
  children: (close: () => void) => React.ReactNode;
}) {
  const [open, setOpen] = React.useState(false);
  return (
    <>
      {asLink ? (
        <button type="button" className={cx(LINK, "text-[13px]", className)} onClick={() => setOpen(true)}>
          {label}
        </button>
      ) : (
        <Button variant={variant ?? "secondary"} size={size} className={className} onClick={() => setOpen(true)}>
          {label}
        </Button>
      )}
      {open ? children(() => setOpen(false)) : null}
    </>
  );
}

/* --------------------------------------------------------------- reveal */

const FIELD_WORD: Record<string, string> = { aadhaar: "Aadhaar", pan: "PAN", bank: "bank account" };

/** A masked ID number, and — for the HR team — Reveal, which asks why and is logged. */
export function RevealId({ employeeId, field, masked, canReveal }: { employeeId: string; field: "aadhaar" | "pan" | "bank"; masked: string; canReveal: boolean }) {
  const [shown, setShown] = React.useState<string | null>(null);
  const { run } = useRun();
  if (!masked) return <span className="text-muted">Not on file</span>;
  return (
    <span className="inline-flex flex-wrap items-center gap-1.5">
      <span className="font-mono tabular-nums">{shown ?? masked}</span>
      {shown ? (
        <button type="button" className={LINK} onClick={() => setShown(null)}>
          Hide
        </button>
      ) : canReveal ? (
        <Opens label="Reveal" asLink className="text-[12px]">
          {(close) => (
            <FormModal
              title={`Reveal the full ${FIELD_WORD[field]} number`}
              sub="Your name, the time and your reason are logged on this record."
              fields={[{ k: "reason", l: "Why do you need it?", t: "text", req: true, hint: "For example: PF registration, bank mandate." }]}
              submit="Reveal"
              onClose={close}
              onSubmit={async (v) => {
                const res = await run(revealIdAction(employeeId, field, v.reason ?? ""));
                if (res.ok) setShown(res.data.value);
                return res;
              }}
            />
          )}
        </Opens>
      ) : null}
    </span>
  );
}

/* --------------------------------------------------------------- verify */

export function VerifyPart({ employeeId, part, label = "Verify" }: { employeeId: string; part: string; label?: string }) {
  const { run, busy } = useRun();
  return (
    <Button size="sm" variant="secondary" disabled={busy} onClick={() => run(verifyPartAction(employeeId, part))}>
      {label}
    </Button>
  );
}

/* ------------------------------------------------------------ addresses */

export type PendingAddress = { id: string; kind: "current" | "permanent"; oldValue: string | null; newValue: string | null };

/** Compare, Send back and Verify change — on the oldest change waiting. */
export function AddressDecision({ employeeId, pending }: { employeeId: string; pending: PendingAddress[] }) {
  const { run, busy } = useRun();
  const [compare, setCompare] = React.useState(false);
  const c = pending[0];
  if (!c) return null;
  const word = c.kind === "current" ? "current address" : "permanent address";
  return (
    <div className="mt-3">
      {compare ? (
        <div className="mb-3 grid grid-cols-1 gap-3 rounded-[8px] border border-line bg-canvas p-3 text-[13px] sm:grid-cols-2">
          {pending.map((p) => (
            <React.Fragment key={p.id}>
              <div>
                <div className="text-[12px] text-muted">{p.kind === "current" ? "Current" : "Permanent"} · was</div>
                <div className="mt-0.5 text-ink">{p.oldValue || "—"}</div>
              </div>
              <div>
                <div className="text-[12px] text-muted">{p.kind === "current" ? "Current" : "Permanent"} · now</div>
                <div className="mt-0.5 font-medium text-ink">{p.newValue || "—"}</div>
              </div>
            </React.Fragment>
          ))}
        </div>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="secondary" onClick={() => setCompare((x) => !x)}>
          {compare ? "Hide comparison" : "Compare"}
        </Button>
        <Opens label="Send back">
          {(close) => (
            <FormModal
              title={`Send back the ${word} change`}
              sub="The old address goes back on the record, and the employee is told why."
              fields={[{ k: "note", l: "Why", t: "area", req: true }]}
              submit="Send back"
              danger
              onClose={close}
              onSubmit={(v) => run(decideAddressAction(employeeId, c.id, "send_back", v.note))}
            />
          )}
        </Opens>
        <Button size="sm" variant="primary" disabled={busy} onClick={() => run(decideAddressAction(employeeId, c.id, "verify"))}>
          Verify change
        </Button>
      </div>
    </div>
  );
}

/* --------------------------------------------------------------- family */

export type FamilyRow = {
  id?: string;
  name: string;
  relation: string;
  dob: string | null;
  covered: Record<"pf" | "esic" | "insurance", boolean>;
  share: Record<"pf" | "esic" | "insurance", number>;
};

const familyFields: FieldDef[] = [
  { k: "name", l: "Name", t: "text", req: true },
  { k: "relation", l: "Relation", t: "select", opts: FAMILY_RELATIONS, req: true },
  { k: "dob", l: "Date of birth", t: "date" },
  ...SCHEMES.map((s): FieldDef => ({ k: `covered${s.key === "pf" ? "Pf" : s.key === "esic" ? "Esic" : "Insurance"}`, l: `Covered under ${s.label}`, t: "check" })),
  ...SCHEMES.map((s): FieldDef => ({ k: `${s.key}Share`, l: `${s.label} nominee share (%)`, t: "percent", hint: "Leave blank if not a nominee. A scheme's shares add up to 100." })),
];

const familyInit = (m: FamilyRow): Record<string, string> => ({
  name: m.name,
  relation: m.relation,
  dob: m.dob ?? "",
  coveredPf: m.covered.pf ? "1" : "",
  coveredEsic: m.covered.esic ? "1" : "",
  coveredInsurance: m.covered.insurance ? "1" : "",
  pfShare: m.share.pf ? String(m.share.pf) : "",
  esicShare: m.share.esic ? String(m.share.esic) : "",
  insuranceShare: m.share.insurance ? String(m.share.insurance) : "",
});

export function AddFamily({ employeeId }: { employeeId: string }) {
  const { run } = useRun();
  return (
    <Opens label="+ Add person" asLink>
      {(close) => <FormModal title="Add a family member" fields={familyFields} submit="Add" onClose={close} onSubmit={(v) => run(saveFamilyAction(employeeId, v))} />}
    </Opens>
  );
}

export function FamilyRowActions({ employeeId, member }: { employeeId: string; member: FamilyRow }) {
  const { run, busy } = useRun();
  return (
    <span className="inline-flex gap-3">
      <Opens label="Edit" asLink className="text-[12px]">
        {(close) => <FormModal title={`Edit ${member.name}`} fields={familyFields} init={familyInit(member)} submit="Save" onClose={close} onSubmit={(v) => run(saveFamilyAction(employeeId, v, member.id))} />}
      </Opens>
      <button
        type="button"
        className={LINK}
        disabled={busy}
        onClick={() => {
          if (window.confirm(`Remove ${member.name} from this record?`)) void run(removeFamilyAction(employeeId, member.id!));
        }}
      >
        Remove
      </button>
    </span>
  );
}

/* ---------------------------------------------------- previous employer */

export type PreviousRow = { id: string; company: string; designation: string | null; lastDrawnPaise: number | null; contactName: string | null; contactPhone: string | null; checkedAt: string | null };

const previousFields: FieldDef[] = [
  { k: "company", l: "Company", t: "text", req: true },
  { k: "designation", l: "Designation", t: "text" },
  { k: "lastDrawn", l: "Last drawn, a month", t: "money" },
  { k: "contactName", l: "Reference contact", t: "text" },
  { k: "contactPhone", l: "Reference phone", t: "text", hint: "10 digits." },
];

export function AddPrevious({ employeeId, label = "+ Add" }: { employeeId: string; label?: string }) {
  const { run } = useRun();
  return (
    <Opens label={label} asLink>
      {(close) => <FormModal title="Add a previous employer" fields={previousFields} submit="Add" onClose={close} onSubmit={(v) => run(savePreviousAction(employeeId, v))} />}
    </Opens>
  );
}

export function PreviousActions({ employeeId, p }: { employeeId: string; p: PreviousRow }) {
  const { run, busy } = useRun();
  return (
    <span className="inline-flex flex-wrap items-center gap-3">
      {!p.checkedAt ? (
        <Button size="sm" variant="secondary" disabled={busy} onClick={() => run(checkReferenceAction(employeeId, p.id))}>
          Reference checked
        </Button>
      ) : null}
      <Opens label="Edit" asLink className="text-[12px]">
        {(close) => (
          <FormModal
            title={`Edit ${p.company}`}
            fields={previousFields}
            init={{
              company: p.company,
              designation: p.designation ?? "",
              lastDrawn: p.lastDrawnPaise != null ? String(p.lastDrawnPaise / 100) : "",
              contactName: p.contactName ?? "",
              contactPhone: p.contactPhone ?? "",
            }}
            submit="Save"
            onClose={close}
            onSubmit={(v) => run(savePreviousAction(employeeId, v, p.id))}
          />
        )}
      </Opens>
      <button
        type="button"
        className={LINK}
        disabled={busy}
        onClick={() => {
          if (window.confirm(`Remove ${p.company} from this record?`)) void run(removePreviousAction(employeeId, p.id));
        }}
      >
        Remove
      </button>
    </span>
  );
}

/* ------------------------------------------------------------ documents */

export function DocumentActions({
  employeeId,
  doc,
  compact,
}: {
  employeeId: string;
  doc: { id: string | null; kind: string; label: string; state: string; hasFile: boolean };
  compact?: boolean;
}) {
  const { run, busy } = useRun();
  const href = `/hrms/employee/${employeeId}/document/${doc.kind}`;
  return (
    <span className="inline-flex flex-wrap items-center justify-end gap-3">
      {doc.hasFile ? (
        <a href={href} target="_blank" rel="noopener" className={LINK}>
          View
        </a>
      ) : null}
      {doc.state === "to_verify" && doc.id ? (
        <button type="button" className={LINK} disabled={busy} onClick={() => run(verifyDocumentAction(employeeId, doc.id!))}>
          Verify
        </button>
      ) : null}
      <Opens label={doc.state === "missing" || doc.state === "not_needed" ? "Add" : "Replace"} asLink className="text-[12px]">
        {(close) => (
          <FormModal
            title={`${doc.label} received`}
            sub="Attach the scan, or note where the original is kept. You verify it against the original next."
            fields={[
              { k: "file", l: "Scan", t: "file", hint: "A photo or PDF." },
              { k: "note", l: "Note", t: "text" },
            ]}
            submit="Save"
            onClose={close}
            onSubmit={(v) => run(receiveDocumentAction(employeeId, doc.kind, v.file || null, v.note || null))}
          />
        )}
      </Opens>
      {!compact && doc.id ? (
        <button
          type="button"
          className={LINK}
          disabled={busy}
          onClick={() => {
            if (window.confirm(`Remove the ${doc.label} from this record?`)) void run(removeDocumentAction(employeeId, doc.id!));
          }}
        >
          Remove
        </button>
      ) : null}
    </span>
  );
}

/* ----------------------------------------------------- header buttons */

export function SendReminder({ employeeId, why }: { employeeId: string; why?: string }) {
  const { run, busy } = useRun();
  return (
    <Button variant="secondary" disabled={busy || !!why} title={why} onClick={() => run(sendReminderAction(employeeId))}>
      Send reminder
    </Button>
  );
}

export function EditRecord({ employeeId, init }: { employeeId: string; init: Record<string, string> }) {
  const { run } = useRun();
  return (
    <Opens label="Edit record" variant="primary" size="md">
      {(close) => (
        <FormModal
          title="Edit record"
          sub="Name, job, office, pay, bank and ID numbers are changed on the People list (Edit) — the same form HR signs people up with."
          fields={[
            { k: "employmentType", l: "Employment type", t: "select", opts: EMPLOYMENT_TYPES },
            { k: "education", l: "Education", t: "text", hint: "For example: ITI — Fitter." },
            { k: "bloodGroup", l: "Blood group", t: "select", opts: BLOOD_GROUPS },
            { k: "emergencyName", l: "Emergency contact's name", t: "text" },
            { k: "emergencyRelation", l: "Emergency contact's relation", t: "text" },
            { k: "nativePlace", l: "Native place", t: "text", hint: "Or “Same as permanent”." },
          ]}
          init={init}
          submit="Save"
          onClose={close}
          onSubmit={(v) => run(saveFactsAction(employeeId, v))}
        />
      )}
    </Opens>
  );
}
