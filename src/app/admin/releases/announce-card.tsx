"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { updateConfigSettings } from "@/lib/actions/crm";

/**
 * ANNOUNCING A SALESMAN APP RELEASE — what the update sheet on the phone says
 * about it, and when and to whom it starts asking.
 *
 * Every field is an `mbos.update.*` setting, written in one audited save
 * through the same action the Settings screen uses, so the pull carries it to
 * the handsets. The phone applies the notes, the start time and the share only
 * when it is offered exactly the version named here, and it asks only at a
 * safe moment whatever this says (`mbos-app/src/engines/update-moment.ts`).
 *
 * The start time is typed as a wall-clock time in the office's zone and stored
 * with the zone spelled out, so the phone never has to guess it.
 */

export type AnnounceValues = {
  forVersion: string;
  notes: string;
  announceAt: string;
  rolloutPct: number;
  remindAfterHours: number;
};

const IST = "+05:30";
const SHARES = [10, 25, 50, 100];
const REMIND = [6, 12, 24];

/** "2026-11-29T19:00:00+05:30" → "2026-11-29T19:00" for the box; anything else → "". */
function toLocalBox(stored: string): string {
  const m = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})(:\d{2})?\+05:30$/.exec(stored.trim());
  return m ? m[1] : "";
}

export function AnnounceCard({ values }: { values: AnnounceValues }) {
  const router = useRouter();
  const [forVersion, setForVersion] = React.useState(values.forVersion);
  const [notes, setNotes] = React.useState(values.notes);
  const [when, setWhen] = React.useState<"now" | "at">(toLocalBox(values.announceAt) ? "at" : "now");
  const [at, setAt] = React.useState(toLocalBox(values.announceAt));
  const [share, setShare] = React.useState(values.rolloutPct);
  const [remind, setRemind] = React.useState(values.remindAfterHours);
  const [state, setState] = React.useState<"idle" | "saving" | "saved" | string>("idle");

  const touch = () => setState("idle");
  const lines = notes.split("\n").filter((l) => l.trim()).length;
  const timeMissing = when === "at" && !at;

  const save = async () => {
    if (timeMissing) return;
    setState("saving");
    const r = await updateConfigSettings([
      { key: "mbos.update.forVersion", value: forVersion.trim() },
      { key: "mbos.update.notes", value: notes.trim() },
      { key: "mbos.update.announceAt", value: when === "at" ? `${at}:00${IST}` : "" },
      { key: "mbos.update.rolloutPct", value: share },
      { key: "mbos.update.remindAfterHours", value: remind },
    ]);
    if (r.ok) {
      setState("saved");
      router.refresh();
    } else setState(r.error);
  };

  const box =
    "rounded-control border border-line-strong bg-surface px-3 text-sm text-ink focus:border-brand focus:outline-none";

  return (
    <div className="flex flex-col gap-5 p-[18px]">
      <div className="flex flex-col gap-1.5">
        <label htmlFor="announce-version" className="text-sm font-semibold text-ink">
          Release
        </label>
        <input
          id="announce-version"
          value={forVersion}
          onChange={(e) => {
            setForVersion(e.target.value);
            touch();
          }}
          placeholder="1.20.0"
          className={`${box} h-10 w-[140px] font-mono font-semibold`}
        />
        <p className="m-0 text-[13px] text-muted">
          The version name as the phone shows it. What you write below is shown only beside this version.
        </p>
      </div>

      <div className="flex flex-col gap-1.5">
        <label htmlFor="announce-notes" className="text-sm font-semibold text-ink">
          What&apos;s new (shown in the pop-up)
        </label>
        <textarea
          id="announce-notes"
          rows={4}
          value={notes}
          onChange={(e) => {
            setNotes(e.target.value);
            touch();
          }}
          placeholder={"Orders save faster on weak signal\nShop photos upload in the background"}
          className={`${box} resize-y py-2.5 leading-[22px]`}
        />
        <p className={`m-0 text-[13px] ${lines > 5 ? "text-danger" : "text-muted"}`}>
          One line per change, in plain words. Three read well on a phone; the phone shows five at most.
        </p>
      </div>

      <fieldset className="m-0 flex flex-col gap-2 border-0 p-0">
        <legend className="mb-2 text-sm font-semibold text-ink">Start showing the pop-up</legend>
        <label className="flex min-h-11 items-center gap-2.5 text-sm text-ink">
          <input
            type="radio"
            name="announce-when"
            checked={when === "now"}
            onChange={() => {
              setWhen("now");
              touch();
            }}
            className="h-5 w-5 accent-brand"
          />
          Right away
        </label>
        <label className="flex min-h-11 flex-wrap items-center gap-2.5 text-sm text-ink">
          <input
            type="radio"
            name="announce-when"
            checked={when === "at"}
            onChange={() => {
              setWhen("at");
              touch();
            }}
            className="h-5 w-5 accent-brand"
          />
          From
          <input
            type="datetime-local"
            aria-label="Start date and time"
            value={at}
            onChange={(e) => {
              setAt(e.target.value);
              setWhen("at");
              touch();
            }}
            className={`${box} h-10`}
          />
        </label>
        <p className="m-0 text-[13px] text-muted">
          India time. Even after this, a phone asks only at a safe moment: not on the road, not at a shop, nothing
          half-filled.
        </p>
      </fieldset>

      <div className="flex flex-wrap gap-4">
        <div className="flex min-w-[200px] flex-1 flex-col gap-1.5">
          <label htmlFor="announce-share" className="text-sm font-semibold text-ink">
            Who gets it
          </label>
          <select
            id="announce-share"
            value={share}
            onChange={(e) => {
              setShare(Number(e.target.value));
              touch();
            }}
            className={`${box} h-10`}
          >
            {(SHARES.includes(share) ? SHARES : [...SHARES, share].sort((a, b) => a - b)).map((p) => (
              <option key={p} value={p}>
                {p === 100 ? "Every salesman" : `A few first (${p}%)`}
              </option>
            ))}
          </select>
        </div>
        <div className="flex min-w-[200px] flex-1 flex-col gap-1.5">
          <label htmlFor="announce-remind" className="text-sm font-semibold text-ink">
            &ldquo;Remind me later&rdquo; waits
          </label>
          <select
            id="announce-remind"
            value={remind}
            onChange={(e) => {
              setRemind(Number(e.target.value));
              touch();
            }}
            className={`${box} h-10`}
          >
            {(REMIND.includes(remind) ? REMIND : [...REMIND, remind].sort((a, b) => a - b)).map((h) => (
              <option key={h} value={h}>
                {h} hours
              </option>
            ))}
          </select>
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-end gap-3">
        {state !== "idle" && state !== "saving" ? (
          <span className={state === "saved" ? "text-sm text-success" : "text-sm text-danger"}>
            {state === "saved" ? "Saved. Phones pick it up on their next sync." : state}
          </span>
        ) : null}
        <button
          type="button"
          onClick={() => void save()}
          disabled={state === "saving" || timeMissing}
          title={timeMissing ? "Pick a date and time, or choose Right away" : undefined}
          className="h-10 rounded-control bg-brand px-5 text-sm font-bold text-white disabled:opacity-50"
        >
          {state === "saving" ? "Saving…" : when === "at" ? "Schedule" : "Save"}
        </button>
      </div>
    </div>
  );
}
