"use client";

import * as React from "react";
import { Button, cx } from "@/components/ui/primitives";
import { Modal } from "@/components/ui/overlays";
import type { Result } from "@/lib/result";

/**
 * A reason (and, where it is asked for, remarks) before a Lost / Dead request
 * or its decision is sent. Keyed by the caller so each opening starts clean.
 */
export function StatusRequestDialog({
  title,
  body,
  reasonLabel,
  remarksLabel,
  remarksRequired,
  confirmLabel,
  destructive,
  onClose,
  onSubmit,
}: {
  title: string;
  body: React.ReactNode;
  /** Omitted: the dialog asks for remarks only (a decision). */
  reasonLabel?: string;
  remarksLabel?: string;
  remarksRequired?: boolean;
  confirmLabel: string;
  destructive?: boolean;
  onClose: () => void;
  onSubmit: (reason: string, remarks: string) => Promise<Result<unknown>>;
}) {
  const [reason, setReason] = React.useState("");
  const [remarks, setRemarks] = React.useState("");
  const [error, setError] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);

  async function submit() {
    if (reasonLabel && !reason.trim()) return setError("A reason is required.");
    if (remarksRequired && !remarks.trim()) return setError("Remarks are required.");
    setBusy(true);
    setError(null);
    try {
      const r = await onSubmit(reason.trim(), remarks.trim());
      if (r.ok) onClose();
      else setError(r.error);
    } finally {
      setBusy(false);
    }
  }

  const box = "h-16 w-full resize-y rounded-control border border-line bg-surface px-2.5 py-2 text-sm outline-none focus:border-brand";
  return (
    <Modal
      open
      onClose={onClose}
      title={title}
      footer={
        <>
          <Button onClick={onClose} variant="secondary">
            Cancel
          </Button>
          <Button onClick={submit} disabled={busy} variant={destructive ? "danger" : "primary"}>
            {busy ? "Working…" : confirmLabel}
          </Button>
        </>
      }
    >
      <div className="text-sm text-body">{body}</div>
      {reasonLabel ? (
        <label className="mt-4 block">
          <span className="mb-1 block text-xs font-medium tracking-[0.04em] text-muted uppercase">{reasonLabel} · required</span>
          <textarea value={reason} onChange={(e) => setReason(e.target.value)} className={box} />
        </label>
      ) : null}
      {remarksLabel ? (
        <label className="mt-3 block">
          <span className="mb-1 block text-xs font-medium tracking-[0.04em] text-muted uppercase">
            {remarksLabel}
            {remarksRequired ? " · required" : ""}
          </span>
          <textarea value={remarks} onChange={(e) => setRemarks(e.target.value)} className={box} />
        </label>
      ) : null}
      {error ? <span className={cx("mt-2 block text-[13px] text-danger")}>{error}</span> : null}
    </Modal>
  );
}
