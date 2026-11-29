/* ---------------------------------------------------------------------------
 * HOME TIME IN WORDS — the one place a home-time figure becomes a sentence.
 *
 * The attendance register and the day check both draw it, and two copies of
 * "what does no_trail mean" typed into two screens drift inside a release.
 * Pure and client-safe. docs/agents/home-time-and-field-integrity.md.
 * ------------------------------------------------------------------------- */

export type HomeFacts = {
  homeMeasured: string | null;
  homeDeductSeconds: number | null;
  homeGapSeconds: number | null;
  nearHome: string | null;
  furthestFromHomeM: number | null;
  nearHomeVisits: number | null;
  clockSkewMs: number | null;
  homeRestoredAt: Date | string | null;
  locationDowngradedTo: string | null;
  /** Readings the phone marked as fake that day, or null where it could not say. */
  mockFixes?: number | null;
};

/** "1h 27m", "27m", "0m". */
export function durationWords(seconds: number | null | undefined): string {
  const s = Math.max(0, Math.round(seconds ?? 0));
  const h = Math.floor(s / 3600);
  const m = Math.round((s % 3600) / 60);
  return h ? `${h}h ${String(m).padStart(2, "0")}m` : `${m}m`;
}

export function distanceWords(metres: number | null | undefined): string {
  const m = Math.max(0, metres ?? 0);
  return m >= 1000 ? `${(m / 1000).toFixed(1)} km` : `${Math.round(m / 10) * 10} m`;
}

/** Why a day carries no home figure, or null where it does. */
export function unmeasuredWords(measured: string | null): string | null {
  switch (measured) {
    case "measured":
      return null;
    case "no_pin":
      return "no home pin";
    case "no_trail":
      return "no trail to measure";
    case "leave_or_holiday":
      return "leave or holiday";
    case "not_started":
      return "not punched in";
    default:
      return "not measured yet";
  }
}

export const DOWNGRADE_WORDS: Record<string, string> = {
  while_using: "location set to “while using the app”",
  denied: "location permission turned off",
  undetermined: "location permission reset",
  services_off: "location switched off on the phone",
};

export type HomeFlag = { tone: "warn" | "danger" | "neutral" | "success"; word: string; title: string };

/**
 * The flags a day carries, worst first. A leave or holiday day carries none,
 * whatever else is stored about it.
 */
export function homeFlags(f: HomeFacts): HomeFlag[] {
  if (f.homeMeasured === "leave_or_holiday") return [];
  const flags: HomeFlag[] = [];
  if (f.mockFixes) {
    flags.push({
      tone: "danger",
      word: "Fake GPS",
      title: `The phone marked ${f.mockFixes} reading${f.mockFixes === 1 ? "" : "s"} this day as coming from a fake-location app. They were left out of home time; the day shows only what the real readings prove.`,
    });
  }
  if (f.locationDowngradedTo) {
    flags.push({
      tone: "danger",
      word: "Location weakened",
      title: `While punched in, ${DOWNGRADE_WORDS[f.locationDowngradedTo] ?? "location was weakened"}. The trail has gaps from then.`,
    });
  }
  if (f.nearHome === "stayed_near") {
    flags.push({
      tone: "danger",
      word: "Stayed near home",
      title: `Never went far enough from home: furthest ${distanceWords(f.furthestFromHomeM)}${
        f.nearHomeVisits ? `, ${f.nearHomeVisits} visit${f.nearHomeVisits === 1 ? "" : "s"} inside the circle` : ""
      }. Flagged, not deducted.`,
    });
  }
  if (f.clockSkewMs && Math.abs(f.clockSkewMs) >= 60_000) {
    const minutes = Math.round(Math.abs(f.clockSkewMs) / 60_000);
    flags.push({
      tone: "warn",
      word: "Phone clock wrong",
      title: `The phone's clock is ${minutes} min ${f.clockSkewMs > 0 ? "fast" : "slow"}. Home time was corrected for it.`,
    });
  }
  if ((f.homeGapSeconds ?? 0) >= 30 * 60) {
    flags.push({
      tone: "warn",
      word: "Trail gaps",
      title: `${durationWords(f.homeGapSeconds)} of the punched-in time has no trail: the phone was off, out of signal or stopped. Counted as neither home nor work.`,
    });
  }
  if (f.homeRestoredAt) {
    flags.push({ tone: "success", word: "Home time counted back", title: "A manager counted the home time back." });
  }
  return flags;
}
