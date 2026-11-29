"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { decideHomePin, setHomePin, setNearHomeKm } from "@/lib/actions/sales";
import { Modal } from "@/components/ui/modal";
import { useToast } from "@/components/ui/toast";
import type { Result } from "@/lib/result";
import { cleanDecimal } from "@/lib/format";

/**
 * The decisions on one Home pins row. Every one is checked again on the
 * server — manager level, his team, never about oneself — so these buttons
 * only save a round trip; they are not the rule.
 */
export function HomePinActions({
  salesmanId,
  salesmanName,
  pendingId,
  hasApproved,
  canUseUsualSpot,
  nearHomeKm,
  companyKm,
}: {
  salesmanId: string;
  salesmanName: string;
  pendingId: string | null;
  hasApproved: boolean;
  canUseUsualSpot: boolean;
  nearHomeKm: number | null;
  companyKm: number;
}) {
  const router = useRouter();
  const toast = useToast();
  const [busy, setBusy] = React.useState(false);
  const [dialog, setDialog] = React.useState<null | "refuse" | "set" | "distance">(null);
  const [note, setNote] = React.useState("");
  const [coords, setCoords] = React.useState("");
  const [landmark, setLandmark] = React.useState("");
  const [km, setKm] = React.useState(nearHomeKm == null ? "" : String(nearHomeKm));

  async function run(call: () => Promise<Result>) {
    setBusy(true);
    const result = await call();
    setBusy(false);
    if (!result.ok) return toast.push(result.error, "error");
    toast.push(result.message ?? "Saved");
    setDialog(null);
    router.refresh();
  }

  const button =
    "h-8 cursor-pointer rounded-control border border-line bg-surface px-3 text-[13px] text-ink hover:bg-canvas disabled:cursor-not-allowed disabled:opacity-60";
  const primary =
    "h-8 cursor-pointer rounded-control bg-brand px-3 text-[13px] font-semibold text-white hover:bg-brand-hover disabled:cursor-not-allowed disabled:opacity-60";

  const parsed = parseCoords(coords);

  return (
    <div className="flex flex-wrap gap-1.5">
      {pendingId ? (
        <>
          <button type="button" className={button} disabled={busy} onClick={() => setDialog("refuse")}>
            Refuse
          </button>
          <button
            type="button"
            className={primary}
            disabled={busy}
            onClick={() => void run(() => decideHomePin({ pinId: pendingId, approve: true }))}
          >
            Approve
          </button>
        </>
      ) : null}
      {canUseUsualSpot ? (
        <button
          type="button"
          className={button}
          disabled={busy}
          title="The place most of his punch-ins over the last 30 days came from"
          onClick={() => void run(() => setHomePin({ userId: salesmanId, from: "usual_punch_in" }))}
        >
          Use his usual punch-in spot
        </button>
      ) : null}
      <button type="button" className={button} disabled={busy} onClick={() => setDialog("set")}>
        {hasApproved ? "Move" : "Set by hand"}
      </button>
      <button type="button" className={button} disabled={busy} onClick={() => setDialog("distance")}>
        Distance
      </button>

      <Modal open={dialog === "refuse"} onClose={() => setDialog(null)} title={`Refuse ${salesmanName}'s pin`}>
        <label className="block text-[11px] font-medium tracking-label text-muted uppercase">
          Why (he reads this on his phone)
          <textarea
            rows={3}
            value={note}
            onChange={(e) => setNote(e.target.value)}
            className="mt-1 block w-full rounded-control border border-line-strong px-2.5 py-2 text-sm tracking-normal text-ink normal-case"
          />
        </label>
        <div className="mt-3 flex justify-end gap-2">
          <button type="button" className={button} onClick={() => setDialog(null)}>
            Cancel
          </button>
          <button
            type="button"
            className={primary}
            disabled={busy || !note.trim() || !pendingId}
            title={!note.trim() ? "Say why it is refused" : undefined}
            onClick={() => pendingId && void run(() => decideHomePin({ pinId: pendingId, approve: false, note }))}
          >
            Refuse
          </button>
        </div>
      </Modal>

      <Modal open={dialog === "set"} onClose={() => setDialog(null)} title={`${hasApproved ? "Move" : "Set"} ${salesmanName}'s home pin`}>
        <p className="mb-2 text-[13px] text-body">
          Right-click his house in Google Maps and copy the first line of the menu: two numbers, latitude then longitude. It is approved as you save it, and the old pin is kept for the days measured against it.
        </p>
        <label className="block text-[11px] font-medium tracking-label text-muted uppercase">
          Latitude, longitude
          <input
            value={coords}
            onChange={(e) => setCoords(e.target.value)}
            placeholder="21.14580, 79.08820"
            className="mt-1 block h-9 w-full rounded-control border border-line-strong px-2.5 text-sm tracking-normal text-ink normal-case"
          />
        </label>
        <label className="mt-2 block text-[11px] font-medium tracking-label text-muted uppercase">
          Landmark (optional)
          <input
            value={landmark}
            onChange={(e) => setLandmark(e.target.value)}
            className="mt-1 block h-9 w-full rounded-control border border-line-strong px-2.5 text-sm tracking-normal text-ink normal-case"
          />
        </label>
        <div className="mt-3 flex justify-end gap-2">
          <button type="button" className={button} onClick={() => setDialog(null)}>
            Cancel
          </button>
          <button
            type="button"
            className={primary}
            disabled={busy || !parsed}
            title={!parsed ? "Two numbers, latitude then longitude" : undefined}
            onClick={() =>
              parsed &&
              void run(() => setHomePin({ userId: salesmanId, from: "coordinates", lat: parsed.lat, lng: parsed.lng, landmark }))
            }
          >
            Save pin
          </button>
        </div>
      </Modal>

      <Modal open={dialog === "distance"} onClose={() => setDialog(null)} title={`Near-home distance for ${salesmanName}`}>
        <p className="mb-2 text-[13px] text-body">
          A day that never goes this far from home is flagged “stayed near home”. Leave it empty for the company&apos;s {companyKm} km, or 0 for a salesman whose beat really is his own neighbourhood.
        </p>
        <label className="block text-[11px] font-medium tracking-label text-muted uppercase">
          Kilometres
          <input
            value={km}
            inputMode="decimal"
            onChange={(e) => setKm(cleanDecimal(e.target.value, 1))}
            placeholder={String(companyKm)}
            className="mt-1 block h-9 w-40 rounded-control border border-line-strong px-2.5 text-sm tracking-normal text-ink normal-case"
          />
        </label>
        <div className="mt-3 flex justify-end gap-2">
          <button type="button" className={button} onClick={() => setDialog(null)}>
            Cancel
          </button>
          <button
            type="button"
            className={primary}
            disabled={busy || (km !== "" && !Number.isFinite(Number(km)))}
            onClick={() => void run(() => setNearHomeKm({ userId: salesmanId, km: km === "" ? null : Number(km) }))}
          >
            Save
          </button>
        </div>
      </Modal>
    </div>
  );
}

/** "21.1458, 79.0882" or "21.1458 79.0882", and nothing else. */
function parseCoords(text: string): { lat: number; lng: number } | null {
  const m = text.trim().match(/^(-?\d{1,2}(?:\.\d+)?)\s*[, ]\s*(-?\d{1,3}(?:\.\d+)?)$/);
  if (!m) return null;
  const lat = Number(m[1]);
  const lng = Number(m[2]);
  if (Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
  return { lat, lng };
}
