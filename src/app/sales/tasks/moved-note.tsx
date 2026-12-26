import { shortDate } from "@/lib/format";

/** What the salesman did to the day: the first date, the new one and why. */
export function MovedNote({
  t,
}: {
  t: { originalDueDate: string | null; snoozedTo: string | null; snoozeReason: string | null };
}) {
  if (!t.snoozedTo) return null;
  return (
    <span className="block max-w-[220px] whitespace-normal text-[12px] text-muted">
      {/* A task moved before the first date was kept has none to show. */}
      {t.originalDueDate
        ? `Moved from ${shortDate(t.originalDueDate)} to ${shortDate(t.snoozedTo)}`
        : `Moved to ${shortDate(t.snoozedTo)}`}
      {t.snoozeReason ? <span className="block">{t.snoozeReason}</span> : null}
    </span>
  );
}
