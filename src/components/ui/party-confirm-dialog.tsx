"use client";

import * as React from "react";
import { Modal } from "@/components/ui/modal";
import { Badge, Button, cx } from "@/components/ui/primitives";
import { displayPartyName } from "@/lib/party-display";

/* ---------------------------------------------------------------------------
 * "Similar Party Names Found" — the pop-up, and only the pop-up.
 *
 * It decides nothing. Whether a name has lookalikes is the matching engine's
 * answer, on the server; this draws what it was handed and reports the one
 * party the employee chose. Nothing is selected for them — not even the party
 * they picked first — and Confirm stays shut until they choose.
 *
 * Cancel, Escape and a click on the backdrop are all the same answer: nothing
 * was confirmed, so the caller must not carry on with the first pick. There is
 * no way out of this dialog that keeps it.
 *
 * The party's REGISTERED name is never changed by being drawn here; the label
 * is `displayPartyName`, a screen label only.
 * ------------------------------------------------------------------------- */

export type PartyOption = {
  id: string;
  /** The name as registered. Drawn in capitals with the city after it. */
  name: string;
  /** The verified city. Null draws the name alone. */
  city: string | null;
  /** "Sindhudurg, Maharashtra" — null reads "Not recorded". */
  districtState: string | null;
  /** The billing address, or the delivery one where that is the field. */
  address: string | null;
  /** The party the employee picked before this opened. Marked, never chosen. */
  isFirstPick?: boolean;
};

export type PartyConfirmDialogProps = {
  open: boolean;
  /** Every candidate, the first pick included. */
  parties: PartyOption[];
  /** Set when the list was cut: how many matched in all. */
  totalMatches?: number;
  /** Where the narrowing box goes. Left out, the note is drawn without a box. */
  onNarrow?: (text: string) => void;
  /** The one party chosen. */
  onConfirm: (partyId: string) => void;
  /** Nothing was confirmed. */
  onCancel: () => void;
};

export function PartyConfirmDialog(props: PartyConfirmDialogProps) {
  /*
   * The body only exists while the dialog is open, so the choice starts empty
   * every time it opens. Resetting it in an effect would be the thing the
   * React Compiler rules forbid, and a remount is what they ask for.
   */
  if (!props.open) return null;
  return <Open {...props} />;
}

function Open({ parties, totalMatches, onNarrow, onConfirm, onCancel }: PartyConfirmDialogProps) {
  const [chosen, setChosen] = React.useState<string | null>(null);
  const first = parties.find((p) => p.isFirstPick);
  const chosenParty = parties.find((p) => p.id === chosen) ?? null;
  const cut = totalMatches != null && totalMatches > parties.length;
  const nameId = React.useId();

  return (
    <Modal
      open
      onClose={onCancel}
      title="Similar Party Names Found"
      width={760}
      footer={
        <>
          <span className="mr-auto self-center text-xs text-body">
            {chosenParty ? `Selected: ${displayPartyName(chosenParty.name, chosenParty.city)}` : "Choose one party to enable Confirm."}
          </span>
          <Button onClick={onCancel}>Cancel</Button>
          <Button variant="primary" disabled={!chosenParty} onClick={() => chosenParty && onConfirm(chosenParty.id)}>
            Confirm
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3">
        <div className="flex flex-col gap-1">
          <p className="text-sm text-body">
            Multiple parties have identical or similar names. Please select the correct party before proceeding.
          </p>
          {first ? (
            <p className="text-xs text-muted">
              You picked: <strong className="text-ink">{displayPartyName(first.name, first.city)}</strong>. It is listed below with the
              others, but not selected for you.
            </p>
          ) : null}
        </div>

        {cut ? (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-[6px] border border-warn-line bg-warn-soft px-3.5 py-2.5">
            <p className="min-w-0 flex-1 basis-60 text-[13px] text-warn-ink">
              <strong>
                Showing the closest {parties.length} of {totalMatches}
              </strong>{" "}
              similar parties. Narrow your search by adding the city or the rest of the name.
            </p>
            {onNarrow ? (
              <label className="flex items-center gap-2 text-[13px] text-body">
                Narrow your search
                <input
                  type="text"
                  placeholder="City or full name"
                  onChange={(e) => onNarrow(e.target.value)}
                  className="h-8 w-44 rounded-[4px] border border-line bg-surface px-2.5 text-[13px] text-ink"
                />
              </label>
            ) : null}
          </div>
        ) : null}

        <p className="text-[11px] font-semibold tracking-wider text-muted uppercase">Party (city) · district, state · address</p>

        <div role="radiogroup" aria-labelledby={nameId} className="flex flex-col gap-2">
          <span id={nameId} className="sr-only">
            Similar parties
          </span>
          {parties.map((p) => {
            const on = chosen === p.id;
            return (
              <label
                key={p.id}
                className={cx(
                  "flex cursor-pointer items-start gap-3 rounded-[6px] border px-3 py-3",
                  on ? "border-brand bg-brand-soft ring-1 ring-brand" : "border-line bg-surface hover:bg-canvas",
                )}
              >
                <input
                  type="radio"
                  name="party-confirm"
                  checked={on}
                  onChange={() => setChosen(p.id)}
                  className="mt-0.5 h-[18px] w-[18px] shrink-0 cursor-pointer accent-brand"
                />
                <span className="flex min-w-0 flex-col gap-0.5">
                  <span className="text-[15px] font-semibold text-ink">{displayPartyName(p.name, p.city)}</span>
                  <span className="text-[13px] text-body">{p.districtState ?? "District and state not recorded"}</span>
                  <span className="text-[13px] text-muted">{p.address ?? "Address not recorded"}</span>
                  {p.isFirstPick ? (
                    <Badge tone="brand" className="mt-1 self-start">
                      Your first pick
                    </Badge>
                  ) : null}
                </span>
              </label>
            );
          })}
        </div>
      </div>
    </Modal>
  );
}
