"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { proposeTour, setTourTripTimes } from "@/lib/actions/sales";
import { Modal } from "@/components/ui/modal";
import { useToast } from "@/components/ui/toast";
import { Banner, Button } from "@/components/console/parts";

/* A tour of any length, one day included, made and started in one act: for the
   salesman who left without pressing Start tour, or has an older app. */
export function StartTourButton({ salesmanId, salesmanName }: { salesmanId: string; salesmanName: string }) {
  const [open, setOpen] = React.useState(false);
  return (
    <>
      <Button onClick={() => setOpen(true)}>Start a tour</Button>
      {open ? <StartTourDialog salesmanId={salesmanId} salesmanName={salesmanName} onClose={() => setOpen(false)} /> : null}
    </>
  );
}

function StartTourDialog({
  salesmanId,
  salesmanName,
  onClose,
}: {
  salesmanId: string;
  salesmanName: string;
  onClose: () => void;
}) {
  const router = useRouter();
  const toast = useToast();
  const [town, setTown] = React.useState("");
  const [left, setLeft] = React.useState("");
  const [lastDay, setLastDay] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const ready = town.trim() && left && lastDay;

  async function save() {
    setBusy(true);
    setError(null);
    try {
      const made = await proposeTour({
        salesmanId,
        startDate: left.slice(0, 10),
        endDate: lastDay,
        cities: [town.trim()],
      });
      if (!made.ok) return setError(made.error);
      const timed = await setTourTripTimes({ tourId: made.data.tourId, startedAt: left, endedAt: "" });
      /* The tour exists either way, so say which half failed. */
      if (!timed.ok) return setError(`The tour was made, but the start time was not saved: ${timed.error}`);
      toast.push("Tour started.");
      onClose();
      router.refresh();
    } finally {
      setBusy(false);
    }
  }

  const box = "h-10 w-full rounded-control border border-line bg-surface px-3 text-[14px] text-ink focus:border-brand";
  return (
    <Modal
      open
      onClose={onClose}
      title={`Start a tour for ${salesmanName}`}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button tone="primary" disabled={busy || !ready} title={ready ? undefined : "Fill in all three."} onClick={() => void save()}>
            {busy ? "Saving…" : "Start tour"}
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        {error ? <Banner tone="danger" title="That did not save" body={error} /> : null}
        <label className="block text-[12px] text-muted">
          Going to
          <input className={box} value={town} disabled={busy} onChange={(e) => setTown(e.target.value)} />
        </label>
        <label className="block text-[12px] text-muted">
          Left at
          <input type="datetime-local" className={box} value={left} disabled={busy} onChange={(e) => setLeft(e.target.value)} />
        </label>
        <label className="block text-[12px] text-muted">
          Last day of the tour
          <input type="date" className={box} value={lastDay} disabled={busy} onChange={(e) => setLastDay(e.target.value)} />
        </label>
        <p className="text-[12px] text-muted">
          The tour is approved as you make it. Record the return time from the tour itself once he is back.
        </p>
      </div>
    </Modal>
  );
}
