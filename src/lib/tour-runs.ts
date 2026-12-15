import { addDays } from "@/lib/business-date";
import { placeKey } from "@/lib/place-parse";

/* ---------------------------------------------------------------------------
 * OUTSTATION TOURS, READ OFF A PLAN — PURE, no I/O.
 *
 * The office proposes cities a day at a time. Two or more days in a row whose
 * cities are all outside his hometowns are a TOUR whether anybody calls it one
 * or not: he sleeps away, the expense policy pays him a hotel and his meals,
 * and the day may run past midnight on a bus. The Journeys screen reads the
 * run off the saved plan and offers to propose it as a tour in one go.
 *
 * "Outside his hometowns" is the expense rule's own reading
 * (`lib/expense-hometown.ts`): names folded by `placeKey`, a town home where
 * any comma-separated part of it is one of his. With NO hometown set there is
 * no detection at all — every day would otherwise read as away.
 * ------------------------------------------------------------------------- */

export type PlanDayCities = {
  /** "YYYY-MM-DD". */
  date: string;
  /** Every city the day names, primary first. Empty is a day with no city. */
  cities: readonly string[];
};

export type TourNight = { date: string; city: string };

export type AwayRun = {
  from: string;
  to: string;
  days: string[];
  /** The towns in the order he reaches them, each once: "Wardha → Amravati". */
  route: string[];
  /** The night of every day but the last, in the town he starts the next day in. */
  nights: TourNight[];
};

/** The shortest run that is a tour rather than a day trip. */
export const MIN_TOUR_DAYS = 2;

function isHome(city: string, homes: Set<string>): boolean {
  const parts = city.split(",").map(placeKey).filter(Boolean);
  return parts.some((p) => homes.has(p));
}

/** A day is away when it names a city and none of its cities is home. */
export function dayIsAway(cities: readonly string[], hometowns: readonly (string | null)[]): boolean {
  const homes = new Set(hometowns.map(placeKey).filter(Boolean));
  if (!homes.size) return false;
  const named = cities.map((c) => c.trim()).filter(Boolean);
  return named.length > 0 && !named.some((c) => isHome(c, homes));
}

/**
 * Runs of `MIN_TOUR_DAYS` or more CONSECUTIVE calendar days, each away from
 * every hometown. A gap in the dates — a day with no plan — ends a run, and so
 * does a day at home.
 */
export function awayRuns(
  days: readonly PlanDayCities[],
  hometowns: readonly (string | null)[],
): AwayRun[] {
  const homes = hometowns.map(placeKey).filter(Boolean);
  if (!homes.length) return [];
  const sorted = [...days].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));

  const runs: PlanDayCities[][] = [];
  let current: PlanDayCities[] = [];
  for (const d of sorted) {
    const away = dayIsAway(d.cities, hometowns);
    const follows = current.length > 0 && addDays(current[current.length - 1].date, 1) === d.date;
    if (away && follows) {
      current.push(d);
      continue;
    }
    if (current.length) runs.push(current);
    current = away ? [d] : [];
  }
  if (current.length) runs.push(current);

  return runs.filter((r) => r.length >= MIN_TOUR_DAYS).map(toRun);
}

function cleanCities(cities: readonly string[]): string[] {
  return cities.map((c) => c.trim()).filter(Boolean);
}

function toRun(run: PlanDayCities[]): AwayRun {
  const route: string[] = [];
  const seen = new Set<string>();
  for (const d of run) {
    for (const c of cleanCities(d.cities)) {
      const k = placeKey(c);
      if (!seen.has(k)) {
        seen.add(k);
        route.push(c);
      }
    }
  }
  return {
    from: run[0].date,
    to: run[run.length - 1].date,
    days: run.map((d) => d.date),
    route,
    nights: nightsFor(run),
  };
}

/**
 * Where he sleeps: the night of each day but the last is spent in the town the
 * NEXT day starts in — he travels on in the evening — and the last night is
 * home, which is not a night of the tour.
 */
export function nightsFor(days: readonly PlanDayCities[]): TourNight[] {
  const out: TourNight[] = [];
  for (let i = 0; i < days.length - 1; i++) {
    const next = cleanCities(days[i + 1].cities)[0] ?? cleanCities(days[i].cities).at(-1);
    if (next) out.push({ date: days[i].date, city: next });
  }
  return out;
}

/** Every date from `from` to `to`, both included. */
export function tourDates(from: string, to: string): string[] {
  const out: string[] = [];
  for (let d = from; d <= to && out.length < 400; d = addDays(d, 1)) out.push(d);
  return out;
}

/** Days away and the nights between them: 16–18 Dec is 3 days, 2 nights. */
export function tourSpan(from: string, to: string): { days: number; nights: number } {
  const days = tourDates(from, to).length;
  return { days, nights: Math.max(0, days - 1) };
}

/** Which tour, if any, overlaps this run. A refused tour is not cover. */
export function runIsCovered(
  run: Pick<AwayRun, "from" | "to">,
  tours: readonly { startDate: string; lastDay: string; state: string }[],
): boolean {
  return tours.some((t) => t.state !== "rejected" && t.startDate <= run.to && t.lastDay >= run.from);
}

/**
 * The advance the expense policy implies: a hotel for every night and the
 * day's meals for every day. Null where the policy prices neither.
 */
export function policyAdvancePaise(
  span: { days: number; nights: number },
  rates: { hotelPerNightPaise: number | null; dailyPaise: number | null } | null,
): number | null {
  if (!rates || (rates.hotelPerNightPaise == null && rates.dailyPaise == null)) return null;
  return span.nights * (rates.hotelPerNightPaise ?? 0) + span.days * (rates.dailyPaise ?? 0);
}

/** "day 2 of 3" — which day of the tour this is, or null outside it. */
export function tourDayOf(
  tour: { startDate: string; lastDay: string; endDate: string },
  day: string,
): { n: number; of: number } | null {
  if (day < tour.startDate || day > tour.lastDay) return null;
  return { n: tourDates(tour.startDate, day).length, of: tourDates(tour.startDate, tour.endDate).length };
}

/*
 * Spelled by hand rather than with Intl: these are drawn in client components
 * rendered on the server and in the browser, and the two ICU builds disagree
 * about punctuation — a hydration mismatch on every label (see team-tab.tsx).
 */
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "16–18 Dec", "30 Dec – 2 Jan", "16 Dec". */
export function tourRangeLabel(from: string, to: string): string {
  const [, fm, fd] = from.split("-").map(Number);
  const [, tm, td] = to.split("-").map(Number);
  if (from === to) return `${fd} ${MONTHS[fm - 1]}`;
  if (fm === tm && from.slice(0, 4) === to.slice(0, 4)) return `${fd}–${td} ${MONTHS[tm - 1]}`;
  return `${fd} ${MONTHS[fm - 1]} – ${td} ${MONTHS[tm - 1]}`;
}

/** "Wardha → Amravati". */
export function tourRoute(cities: readonly string[]): string {
  return cities.map((c) => c.trim()).filter(Boolean).join(" → ");
}
