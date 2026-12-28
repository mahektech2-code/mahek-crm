import Link from "next/link";
import type { TourSummary } from "@/lib/services/journey-service";
import { tourRangeLabel, tourRoute, tourSpan } from "@/lib/tour-runs";
import { SalesIcon } from "@/components/console/icons";
import { plural } from "@/components/console/words";

/* ---------------------------------------------------------------------------
 * OUTSTATION TOURS on the Journeys screens — the small marks they share.
 *
 * The TOUR tag beside a figure or a name, and the band over the run of days a
 * tour covers in the Propose days list. docs/agents/app-ids-and-journeys.md,
 * OUTSTATION TOURS.
 * ------------------------------------------------------------------------- */

/** The dashed "TOUR" tag. */
export function TourTag() {
  return (
    <span className="inline-flex flex-none items-center rounded-[3px] border border-dashed border-brand px-1.5 py-px text-[10px] leading-[14px] font-bold tracking-[0.06em] text-brand-hover uppercase">
      Tour
    </span>
  );
}

/** Where a tour stands, in the words its band and its row print. */
export function tourStatusWords(tour: TourSummary): string {
  if (tour.state === "rejected") return "Sent back";
  if (tour.state === "pending") return "He asked for it — waiting on your review";
  if (tour.endedOn && tour.endedOn < tour.endDate) return `Approved — he came home on ${tourRangeLabel(tour.endedOn, tour.endedOn)}`;
  if (tour.proposedById) return "Proposed as one: he agrees to the tour, not day by day";
  return "Approved — outstation mode on these days";
}

/** The band over the days a tour covers. */
export function TourBand({ tour, stay = "" }: { tour: TourSummary; stay?: string }) {
  const span = tourSpan(tour.startDate, tour.endDate);
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 bg-brand-soft/60 px-4 py-2 text-[12px]">
      <span className="flex items-center gap-1.5 font-semibold tracking-[0.04em] text-brand-hover uppercase">
        <SalesIcon name="route" size={14} />
        Tour · {tourRoute(tour.cities) || "away"} · {tourRangeLabel(tour.startDate, tour.endDate)} ·{" "}
        {plural(span.nights, "night")}
      </span>
      <span className="flex-1" />
      <span className="text-brand-hover">{tourStatusWords(tour)}</span>
      {tour.approvalId && (tour.state.endsWith("approved") || (tour.state === "pending" && !stay)) ? (
        <Link
          href={`/sales/journeys?tab=team&tour=${tour.approvalId}`}
          scroll={false}
          className="font-semibold text-brand-hover"
        >
          {tour.state.endsWith("approved") ? "Tour times" : "Review tour"}
        </Link>
      ) : null}
    </div>
  );
}
