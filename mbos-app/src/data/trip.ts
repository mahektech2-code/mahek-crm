import { all } from '../db';
import { isoDate } from '../lib/format';

/* ---------------------------------------------------------------------------
 * THE TOUR'S START AND END, which the phone only READS.
 *
 * HR alone starts, ends and corrects a tour. The salesman sees what HR
 * recorded, as it arrives on a sync. Nothing here writes.
 * ------------------------------------------------------------------------- */

export type Trip = {
  id: string;
  startDate: string;
  endDate: string;
  /** JSON list of towns. */
  cities: string;
  travelMode: string | null;
  state: string;
  startedAt: number | null;
  endedAt: number | null;
  endedOn: string | null;
};

const COLUMNS = 'id, startDate, endDate, cities, travelMode, state, startedAt, endedAt, endedOn';

export const townsOf = (t: Trip): string => {
  try {
    const list = JSON.parse(t.cities) as string[];
    return list.filter(Boolean).join(', ');
  } catch {
    return '';
  }
};

/** Tours that are running, coming, or finished in the last week. */
export async function tripsToShow(): Promise<Trip[]> {
  return all<Trip>(
    `SELECT ${COLUMNS} FROM tours
      WHERE state NOT IN ('Rejected','Withdrawn','Cancelled','Declined') AND endDate >= ?
      ORDER BY startDate
      LIMIT 3`,
    [isoDate(new Date(Date.now() - 7 * 86_400_000))],
  ).catch(() => []);
}
