/**
 * OUTSTATION TOURS — the pure half.
 *
 * An APPROVED tour that has not ended covers its dates, start to end, or start
 * to `endedOn` where he came home early. On those days the working day may
 * stay open to `mbos.attendance.tourMaxDayHours` instead of
 * `mbos.location.serviceMaxDayHours`, the base sheet is not asked at the
 * punch-in, and the punch-out asks how the day ends.
 *
 * One rule, one place: `tourOn` answers "is he on tour that day" for every
 * screen and for the hour limit, so Home cannot draw a tour the tracker does
 * not honour. No I/O, no clock — the day is an argument.
 * docs/agents/mbos-travel-punch-and-visits.md, "Outstation tours on the handset".
 */

export type TourNight = { date: string; city: string };

/** The columns of `tours` this rule reads. */
export type TourRowFacts = {
  id: string;
  startDate: string;
  endDate: string;
  endedOn: string | null;
  state: string;
  cities: string | null;
  nights: string | null;
  advancePaise: number | null;
  estimatedCostPaise: number | null;
  travelMode: string | null;
};

export type ActiveTour = {
  id: string;
  startDate: string;
  /** The last day ON tour — `endedOn` where he came home early. */
  lastDay: string;
  /** 1-based. "day 2 of 3". */
  dayIndex: number;
  dayCount: number;
  cities: string[];
  /** Where he works today. */
  cityToday: string | null;
  /** Where he slept last night, where the tour says so. */
  lastNight: string | null;
  /** Where he sleeps tonight; null on the last day — tonight is home. */
  tonight: string | null;
  /** Tomorrow's town, for "I have arrived in …". */
  nextCity: string | null;
  isLastDay: boolean;
  nights: TourNight[];
  /** The advance APPROVED, in paise; null where none was given. */
  advancePaise: number | null;
  travelMode: string | null;
};

/** `YYYY-MM-DD` + n days, calendar arithmetic in UTC so no zone can move it. */
export function addDays(day: string, n: number): string {
  const [y, m, d] = day.split('-').map(Number);
  const at = new Date(Date.UTC(y, m - 1, d + n));
  return at.toISOString().slice(0, 10);
}

/** Days from `a` to `b`; 0 when equal. */
export function daysBetween(a: string, b: string): number {
  const [ay, am, ad] = a.split('-').map(Number);
  const [by, bm, bd] = b.split('-').map(Number);
  return Math.round((Date.UTC(by, bm - 1, bd) - Date.UTC(ay, am - 1, ad)) / 86_400_000);
}

function parseList<T>(json: string | null, keep: (x: unknown) => x is T): T[] {
  if (!json) return [];
  try {
    const v: unknown = JSON.parse(json);
    return Array.isArray(v) ? v.filter(keep) : [];
  } catch {
    return [];
  }
}

export function parseCities(json: string | null): string[] {
  return parseList(json, (x): x is string => typeof x === 'string' && x.trim() !== '').map((c) => c.trim());
}

export function parseNights(json: string | null): TourNight[] {
  return parseList(
    json,
    (x): x is TourNight =>
      !!x && typeof (x as TourNight).date === 'string' && typeof (x as TourNight).city === 'string',
  );
}

/**
 * The town for day `k` (0-based) of an `n`-day tour, off the cities he typed.
 * One city per day where he typed as many; otherwise spread in order, so
 * "Wardha, Amravati" over four days is two and two.
 */
export function cityForDay(cities: string[], k: number, n: number): string | null {
  if (!cities.length) return null;
  if (n <= 1) return cities[0];
  const i = Math.min(cities.length - 1, Math.floor((k * cities.length) / n));
  return cities[Math.max(0, i)];
}

/**
 * The nights a tour asks for, before he edits them: every date but the last,
 * each in the NEXT day's town — he sleeps where he starts tomorrow.
 */
export function defaultNights(startDate: string, endDate: string, cities: string[]): TourNight[] {
  const n = daysBetween(startDate, endDate) + 1;
  if (n < 2) return [];
  const out: TourNight[] = [];
  for (let k = 0; k < n - 1; k++) {
    out.push({ date: addDays(startDate, k), city: cityForDay(cities, k + 1, n) ?? '' });
  }
  return out;
}

/**
 * The approved tour covering `day`, or null.
 *
 * Approved only — a pending tour is a question, and honouring it would let a
 * man give himself 30-hour days by asking. A tour ended early (`endedOn`)
 * stops covering the day after it. Where two overlap (an office proposal on
 * top of his own), the one that started latest wins: it is the newer plan.
 */
export function tourOn(rows: TourRowFacts[], day: string): ActiveTour | null {
  const covering = rows
    .filter((t) => t.state === 'Approved')
    .filter((t) => {
      const last = t.endedOn && t.endedOn < t.endDate ? t.endedOn : t.endDate;
      return t.startDate <= day && day <= last;
    })
    .sort((a, b) => (a.startDate < b.startDate ? 1 : a.startDate > b.startDate ? -1 : 0));
  const t = covering[0];
  if (!t) return null;

  const lastDay = t.endedOn && t.endedOn < t.endDate ? t.endedOn : t.endDate;
  const planned = daysBetween(t.startDate, t.endDate) + 1;
  const k = daysBetween(t.startDate, day);
  const cities = parseCities(t.cities);
  const nights = parseNights(t.nights);
  const nightOf = (d: string) => nights.find((x) => x.date === d)?.city?.trim() || null;
  const isLastDay = day === lastDay;

  return {
    id: t.id,
    startDate: t.startDate,
    lastDay,
    dayIndex: k + 1,
    dayCount: planned,
    cities,
    cityToday: cityForDay(cities, k, planned),
    lastNight: k > 0 ? nightOf(addDays(day, -1)) ?? cityForDay(cities, k, planned) : null,
    tonight: isLastDay ? null : nightOf(day) ?? cityForDay(cities, k + 1, planned),
    nextCity: isLastDay ? null : cityForDay(cities, k + 1, planned),
    isLastDay,
    nights,
    advancePaise: t.advancePaise ?? null,
    travelMode: t.travelMode ?? null,
  };
}

/**
 * How long a working day may stay open, in hours.
 *
 * The tour's ceiling applies when the open session STARTED on a tour day — a
 * night bus boarded on day 2 is still day 2's session at 7am on day 3, and a
 * session opened at home the day before the tour is not stretched by it.
 */
export function dayHoursLimit(args: { onTour: boolean; serviceHours: number; tourHours: number }): number {
  const service = Math.max(1, args.serviceHours);
  if (!args.onTour) return service;
  return Math.max(service, args.tourHours);
}

/** "Wardha → Amravati", or one town where today and tonight agree. */
export function tourRouteLabel(t: Pick<ActiveTour, 'cityToday' | 'tonight' | 'cities'>): string {
  const from = t.cityToday ?? t.cities[0] ?? 'On tour';
  return t.tonight && t.tonight !== from ? `${from} → ${t.tonight}` : from;
}

/**
 * Advance against what he spent: owed to him, owed back, or square. Paise.
 * `advance` null is no advance at all, which is everything owed to him.
 */
export function settle(spentPaise: number, advancePaise: number | null): {
  kind: 'company_owes' | 'return' | 'square';
  paise: number;
} {
  const diff = spentPaise - (advancePaise ?? 0);
  if (diff > 0) return { kind: 'company_owes', paise: diff };
  if (diff < 0) return { kind: 'return', paise: -diff };
  return { kind: 'square', paise: 0 };
}
