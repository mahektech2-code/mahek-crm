/**
 * HOW THE DISPATCH DESK'S QUEUE IS GROUPED. Pure.
 *
 * Our own vehicle's orders stand on top with no heading. Every other order
 * sits under who takes it: a transporter by name, and a Porter by its vehicle
 * number, because "Porter" names the service and not the vehicle being loaded.
 */
import { isMahekVehicle, isPorter } from "./logistics";

type Carried = { transporter: string | null; vehicleNo: string | null };

export type QueueGroup<T> = { key: string; heading: string; missing: boolean; rows: T[] };

export function groupQueue<T extends Carried>(rows: readonly T[]): { ours: T[]; groups: QueueGroup<T>[] } {
  const ours: T[] = [];
  const found = new Map<string, QueueGroup<T> & { rank: number }>();
  for (const row of rows) {
    if (isMahekVehicle(row.transporter)) {
      ours.push(row);
      continue;
    }
    const name = row.transporter?.trim().replace(/\s+/g, " ") ?? "";
    /* "MH 04 AB 1111", "mh-04-ab-1111" and "MH04AB1111" are one vehicle. */
    const plate = row.vehicleNo?.replace(/[\s-]+/g, "").toUpperCase() ?? "";
    const g = isPorter(name)
      ? plate
        ? { key: `porter:${plate}`, heading: row.vehicleNo!.trim().toUpperCase(), missing: false, rank: 1 }
        : { key: "porter:", heading: "Porter · no vehicle number", missing: true, rank: 2 }
      : name
        ? { key: `carrier:${name.toLowerCase()}`, heading: name, missing: false, rank: 0 }
        : { key: "carrier:", heading: "No transporter", missing: true, rank: 3 };
    const at = found.get(g.key);
    if (at) at.rows.push(row);
    else found.set(g.key, { ...g, rows: [row] });
  }
  const groups = [...found.values()]
    .sort((a, b) => a.rank - b.rank || a.heading.localeCompare(b.heading))
    .map(({ key, heading, missing, rows }) => ({ key, heading, missing, rows }));
  return { ours, groups };
}
