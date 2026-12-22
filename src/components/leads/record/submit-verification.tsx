"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { Modal } from "@/components/ui/overlays";
import { useToast } from "@/components/ui/toast";
import { Button, Input } from "@/components/ui/primitives";
import { ProductField } from "@/components/products/product-field";
import { saveProspectFields } from "@/lib/actions/leads";
import { submitForVerification } from "@/lib/actions/lead-submit";

/**
 * A shop Prospect that is with its owner: not yet submitted, or sent back by
 * the manager. One sentence and the one button.
 */
export function SubmitForVerification({
  customerId,
  returned,
  returnNote,
  canWork,
}: {
  customerId: string;
  returned: boolean;
  returnNote: string | null;
  canWork: boolean;
}) {
  const router = useRouter();
  const toast = useToast();
  const [busy, setBusy] = React.useState(false);

  async function send() {
    setBusy(true);
    try {
      const r = await submitForVerification(customerId);
      if (!r.ok) return toast.push(r.error, "error");
      toast.push(r.message ?? "Sent.");
      router.refresh();
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-wrap items-center justify-between gap-3 rounded-[6px] border border-warn-line bg-warn-soft px-4 py-3">
      <p className="m-0 min-w-0 flex-1 text-[13px] text-warn-ink">
        {returned
          ? `Returned by manager${returnNote ? `: ${returnNote}` : "."} Correct it, then send it again.`
          : "Not sent yet. Check the answers, then send it to the Sales Manager."}
      </p>
      <Button
        disabled={!canWork || busy}
        title={canWork ? undefined : "Working a lead is the salesman's and the manager's."}
        onClick={() => void send()}
      >
        {busy ? "Sending…" : returned ? "Resubmit for Verification" : "Submit for Verification"}
      </Button>
    </div>
  );
}

export type EditableFigures = {
  customerId: string;
  monthlyLitres: number | null;
  potentialPaise: number | null;
  requiredProductId: string | null;
  requiredProductName: string | null;
  competitor: string | null;
};

/** A shop lead's four figures, editable where they are shown. */
export function EditFigures({ figures, canWork }: { figures: EditableFigures; canWork: boolean }) {
  const [open, setOpen] = React.useState(false);
  return (
    <>
      <Button
        variant="secondary"
        size="sm"
        disabled={!canWork}
        title={canWork ? undefined : "Working a lead is the salesman's and the manager's."}
        onClick={() => setOpen(true)}
      >
        Edit figures
      </Button>
      {open ? <FiguresModal figures={figures} onClose={() => setOpen(false)} /> : null}
    </>
  );
}

function FiguresModal({ figures, onClose }: { figures: EditableFigures; onClose: () => void }) {
  const router = useRouter();
  const toast = useToast();
  const [litres, setLitres] = React.useState(figures.monthlyLitres?.toString() ?? "");
  const [rupees, setRupees] = React.useState(figures.potentialPaise != null ? String(figures.potentialPaise / 100) : "");
  const [competitor, setCompetitor] = React.useState(figures.competitor ?? "");
  const [productId, setProductId] = React.useState(figures.requiredProductId);
  const [busy, setBusy] = React.useState(false);

  async function save() {
    const number = (v: string) => (v.trim() === "" ? null : Number(v.replace(/,/g, "")));
    const l = number(litres);
    const r = number(rupees);
    if ([l, r].some((n) => n !== null && !(Number.isFinite(n) && n >= 0))) {
      return toast.push("Litres and value have to be numbers.", "error");
    }
    setBusy(true);
    try {
      /* Only what was changed is sent, so an untouched box clears nothing. */
      const fields: Parameters<typeof saveProspectFields>[1] = {};
      if (l !== figures.monthlyLitres) fields.monthlyLitres = l === null ? null : Math.round(l);
      const paise = r === null ? null : Math.round(r * 100);
      if (paise !== figures.potentialPaise) fields.potentialPaise = paise;
      if ((competitor.trim() || null) !== figures.competitor) fields.competitor = competitor.trim() || null;
      if (productId !== figures.requiredProductId) fields.requiredProductId = productId;
      const saved = await saveProspectFields(figures.customerId, fields);
      if (!saved.ok) return toast.push(saved.error, "error");
      toast.push("Saved.");
      router.refresh();
      onClose();
    } finally {
      setBusy(false);
    }
  }

  const label = "mb-1.5 block text-[13px] font-medium text-ink";
  return (
    <Modal
      open
      onClose={busy ? () => {} : onClose}
      width={480}
      title="Edit figures"
      footer={
        <div className="flex justify-end gap-2">
          <Button variant="secondary" disabled={busy} onClick={onClose}>
            Cancel
          </Button>
          <Button disabled={busy} onClick={() => void save()}>
            {busy ? "Saving…" : "Save"}
          </Button>
        </div>
      }
    >
      <div className="flex flex-col gap-4">
        <label className="block">
          <span className={label}>Litres a month</span>
          <Input inputMode="numeric" value={litres} onChange={(e) => setLitres(e.target.value)} />
        </label>
        <label className="block">
          <span className={label}>Could be worth, ₹ a month</span>
          <Input inputMode="decimal" value={rupees} onChange={(e) => setRupees(e.target.value)} />
        </label>
        <div>
          <span className={label}>Product they need</span>
          <ProductField
            customerId={figures.customerId}
            productId={productId}
            productName={figures.requiredProductName}
            disabled={busy}
            onPick={setProductId}
          />
        </div>
        <label className="block">
          <span className={label}>Using now</span>
          <Input value={competitor} onChange={(e) => setCompetitor(e.target.value)} />
        </label>
      </div>
    </Modal>
  );
}
