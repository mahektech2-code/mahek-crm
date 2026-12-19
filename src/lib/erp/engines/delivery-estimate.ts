/* ---------------------------------------------------------------------------
 * HOW LONG THIS ROAD USUALLY TAKES. Pure: the history comes in as an argument.
 *
 * Average days from dispatch to delivery over the newest `sample` deliveries,
 * from the first of these that has any:
 *   1. the same billing party, by the same transporter
 *   2. the same city, by the same transporter
 *   3. the same billing party, by any transporter
 * The party is who is BILLED, not the shop the goods are delivered to; the city
 * is still where they are going.
 * A delivery that took more than `maxDays` is left out — usually it was marked
 * Delivered weeks after it arrived — and so is one that had not been delivered
 * before the shipment being estimated left. So is a transporter's LR "delivered"
 * on its own LR date: an LR with no date typed is dated the day it was uploaded,
 * so 0 days there is a missing date. Our own vehicle really does deliver same day.
 *
 * The answer is for our own desk. The date a customer is told stays the one a
 * person typed (`erp_transports.expected_delivery_on`).
 * ------------------------------------------------------------------------- */

import { addDays, daysBetween } from "./logistics";
import { transporterKey } from "./lr-read";

export type PastDelivery = {
  partyId: string;
  transporter: string | null;
  city: string | null;
  dispatchedOn: string | null;
  deliveredOn: string | null;
  /** It travelled under a transporter's LR. */
  viaLr: boolean;
};

export type Shipment = {
  partyId: string;
  transporter: string | null;
  city: string | null;
  dispatchedOn: string | null;
};

export type Estimate = { avgDays: number; expectedOn: string };

/**
 * Two spellings of one town, matched whole and exactly — never by similarity.
 * Each pair must already be in the curated list in `scripts/build-india-towns.ts`
 * (a test holds it to that) AND have been checked as safe without a state name;
 * that list is of districts, scoped by state, so it is not switched on wholesale.
 */
export const CITY_ALIASES: Readonly<Record<string, string>> = { baleshwar: "balasore" };

export function cityKey(city: string | null | undefined): string {
  const key = (city ?? "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
  return CITY_ALIASES[key] ?? key;
}

/**
 * Why a finished delivery's dates deserve a look, or null. It only flags: what
 * the average leaves out is decided in `estimateDelivery`, and a flag changes
 * nothing about that.
 */
export function suspiciousDates(c: { lrId: string | null; lrDate: string | null; invoiceDate: string | null; deliveredOn: string | null }, maxDays: number): string | null {
  if (!c.lrId || !c.deliveredOn) return null;
  if (!c.lrDate) return "No LR date";
  const days = daysBetween(c.lrDate, c.deliveredOn);
  if (days < 0) return "Delivered before the LR date";
  if (days === 0) return "Delivered on the LR date: check the LR date";
  if (days > maxDays) return `${days} days from LR to delivery: check both dates`;
  if (c.invoiceDate && c.lrDate < c.invoiceDate) return "LR dated before the invoice";
  return null;
}

/**
 * The day a consignment left. With an LR it is the LR date and nothing else.
 * With none there is a date only where none is ever coming — our own vehicle,
 * or a transporter that delivers direct — and then it is the bill date.
 */
export function dispatchDay(c: { lrId: string | null; lrDate: string | null; billDate: string | null; noLrExpected: boolean }): string | null {
  if (c.lrId) return c.lrDate;
  return c.noLrExpected ? c.billDate : null;
}

export function estimateDelivery(s: Shipment, history: PastDelivery[], cfg: { sample: number; maxDays: number }): Estimate | null {
  const dispatched = s.dispatchedOn;
  if (!dispatched) return null;
  const usable = history
    .flatMap((h) => {
      if (!h.dispatchedOn || !h.deliveredOn || h.deliveredOn >= dispatched) return [];
      const days = daysBetween(h.dispatchedOn, h.deliveredOn);
      return days < 0 || days > cfg.maxDays || (h.viaLr && days === 0) ? [] : [{ ...h, deliveredOn: h.deliveredOn, days, tk: transporterKey(h.transporter), ck: cityKey(h.city) }];
    })
    .sort((a, b) => b.deliveredOn.localeCompare(a.deliveredOn));
  const tk = transporterKey(s.transporter);
  const ck = cityKey(s.city);
  const tiers = [
    usable.filter((h) => tk && h.tk === tk && h.partyId === s.partyId),
    usable.filter((h) => tk && ck && h.tk === tk && h.ck === ck),
    usable.filter((h) => h.partyId === s.partyId),
  ];
  const found = tiers.find((t) => t.length);
  if (!found) return null;
  const taken = found.slice(0, cfg.sample);
  const avgDays = taken.reduce((a, h) => a + h.days, 0) / taken.length;
  return { avgDays, expectedOn: addDays(dispatched, Math.ceil(avgDays)) };
}
