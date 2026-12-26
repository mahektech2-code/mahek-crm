"use client";

import { useState, useTransition } from "react";
import { RATING_COMMENT_MAX, RATING_REASONS, ratingReasonLabel } from "@/lib/erp/engines/order-rating";
import type { OrderTrackingView } from "@/lib/erp/order-tracking";
import { rateOrder } from "./actions";

/* ---------------------------------------------------------------------------
 * RATE OUR SERVICE, on the billing party's tracking page once the order is
 * delivered. Nothing is saved until Submit is pressed, so a link preview or a
 * stray tap records nothing.
 * ------------------------------------------------------------------------- */

type Rating = NonNullable<OrderTrackingView["rating"]>;

function Star({ filled, size }: { filled: boolean; size: number }) {
  return (
    <svg aria-hidden width={size} height={size} viewBox="0 0 24 24" fill={filled ? "currentColor" : "none"} stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" className={filled ? "text-warn" : "text-muted"}>
      <path d="M12 3.5l2.6 5.4 5.9.8-4.3 4.1 1.1 5.8L12 16.8l-5.3 2.8 1.1-5.8-4.3-4.1 5.9-.8z" />
    </svg>
  );
}

const card = "rounded-card border bg-surface px-4 py-3";

export function RatingCard({ token, rating, until, ratedOn }: { token: string; rating: Rating; until: string | null; ratedOn: string | null }) {
  const [editing, setEditing] = useState(false);
  const [stars, setStars] = useState(rating.stars ?? 0);
  const [reasons, setReasons] = useState<string[]>(rating.reasons);
  const [comment, setComment] = useState(rating.comment ?? "");
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();

  const asking = rating.mode === "new" || (editing && rating.mode === "edit");
  const low = stars > 0 && stars <= rating.lowStars;

  if (!asking) {
    const given = rating.stars ?? 0;
    return (
      <section aria-label="Your rating" className={`${card} border-line`}>
        <h2 className="text-base font-semibold text-ink">Thank you for your rating</h2>
        {rating.mode === "edit" && given <= rating.lowStars ? <p className="mt-0.5 text-sm text-body">Our team will look into it.</p> : null}
        <p className="mt-2 text-xs text-muted">Your rating</p>
        <div role="img" aria-label={`${given} of 5 stars`} className="flex gap-1">
          {[1, 2, 3, 4, 5].map((n) => (
            <Star key={n} filled={n <= given} size={28} />
          ))}
        </div>
        {rating.reasons.length ? (
          <ul className="mt-2 flex flex-wrap gap-1.5">
            {rating.reasons.map((r) => (
              <li key={r} className="rounded-full bg-divider px-2.5 py-1 text-xs font-medium text-body">
                {ratingReasonLabel(r)}
              </li>
            ))}
          </ul>
        ) : null}
        {rating.comment ? <p className="mt-2 text-sm break-words text-ink">“{rating.comment}”</p> : null}
        {rating.mode === "edit" ? (
          <>
            <button type="button" onClick={() => setEditing(true)} className="mt-3 min-h-11 w-full rounded-control border border-line bg-surface px-3 text-sm font-semibold text-ink">
              Edit rating
            </button>
            {until ? <p className="mt-1.5 text-xs text-muted">You can change it until {until}.</p> : null}
          </>
        ) : ratedOn ? (
          <p className="mt-2 text-xs text-muted">Rated on {ratedOn}</p>
        ) : null}
      </section>
    );
  }

  const submit = () =>
    start(async () => {
      setError(null);
      try {
        const res = await rateOrder(token, { stars, reasons: low ? reasons : [], comment });
        if (res.ok) setEditing(false);
        else setError(res.error);
      } catch {
        setError("We could not save your rating. Please reload the page and try again.");
      }
    });

  return (
    <section aria-label="Rate our service" className={`${card} border-brand-softer`}>
      <h2 className="text-base font-semibold text-ink">Rate our service</h2>
      <p className="mt-0.5 text-sm text-body">{low ? "We are sorry. What went wrong?" : "How was your experience with this order?"}</p>
      <div role="group" aria-label="Stars" className="mt-2 flex justify-between">
        {[1, 2, 3, 4, 5].map((n) => (
          <button key={n} type="button" aria-label={`${n} ${n === 1 ? "star" : "stars"}`} aria-pressed={stars === n} onClick={() => setStars(n)} className="flex h-13 w-14 items-center justify-center">
            <Star filled={n <= stars} size={38} />
          </button>
        ))}
      </div>
      {stars === 0 ? <p className="text-center text-xs text-muted">Tap a star to rate</p> : null}
      {low ? (
        <fieldset className="mt-2">
          <legend className="text-xs text-muted">Choose all that apply (optional)</legend>
          <div className="mt-1.5 flex flex-wrap gap-2">
            {RATING_REASONS.map((r) => {
              const on = reasons.includes(r.code);
              return (
                <button
                  key={r.code}
                  type="button"
                  aria-pressed={on}
                  onClick={() => setReasons(on ? reasons.filter((x) => x !== r.code) : [...reasons, r.code])}
                  className={`min-h-10 rounded-full border px-3 text-sm font-medium ${on ? "border-brand bg-brand-soft text-brand" : "border-line bg-surface text-body"}`}
                >
                  {r.label}
                </button>
              );
            })}
          </div>
        </fieldset>
      ) : null}
      <label className="mt-3 block text-xs text-muted">
        Comment (optional)
        <textarea
          value={comment}
          onChange={(e) => setComment(e.target.value)}
          maxLength={RATING_COMMENT_MAX}
          rows={3}
          className="mt-1 block w-full rounded-control border border-line bg-surface px-3 py-2 text-base text-ink"
        />
      </label>
      {error ? (
        <p role="alert" className="mt-2 text-sm text-danger">
          {error}
        </p>
      ) : null}
      <button type="button" disabled={!stars || pending} onClick={submit} className="mt-3 min-h-11 w-full rounded-control bg-brand px-3 text-sm font-semibold text-white disabled:opacity-40">
        {pending ? "Saving…" : "Submit"}
      </button>
    </section>
  );
}
