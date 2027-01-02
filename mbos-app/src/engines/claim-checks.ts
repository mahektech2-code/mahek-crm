/* ---------------------------------------------------------------------------
 * "Claim a bill" — what the chips mean, and the three check lines under them.
 *
 * PURE: no clock, no database, no React. `app/claim.tsx` reads the handset's
 * own claims, travel and policy and hands them in; this decides what is drawn.
 *
 * A CHECK THAT CANNOT BE WORKED OUT IS NOT DRAWN. A tick is a statement the
 * office will hold him to ("you showed me it matched your travel"), so a line
 * with nothing behind it — no amount yet, no policy on the phone, no trip that
 * day — is left off rather than ticked. A check that FAILS is drawn in its
 * warning tone with the real reason, never hidden.
 * ------------------------------------------------------------------------- */

import type { ExpenseKind } from './generated/expense-policy';
import type { ClaimPreview } from './claim-preview';
import { dmy, inrFromPaise } from '../lib/format';

export type ChipKey = 'fuel' | 'travel' | 'hotel' | 'food' | 'local' | 'other' | 'freshup';

/**
 * The design's six chips plus Fresh-up, and the policy KIND and legacy CATEGORY each
 * is saved under (see `CLAIM_KINDS` — the two are different vocabularies).
 *
 * FUEL HAS NO KIND OF ITS OWN. The policy pays his own bike or car by the
 * kilometre, from the trip; a pump bill is priced as an `other` bill, which is
 * exactly how the office prices it today, and the word "Fuel" leads the note so
 * whoever checks it reads what it was.
 */
export const CLAIM_CHIPS: { key: ChipKey; label: string; word: string; kind: ExpenseKind; category: string }[] = [
  { key: 'fuel', label: 'Fuel', word: 'fuel', kind: 'other', category: 'other' },
  { key: 'travel', label: 'Travel', word: 'travel', kind: 'travel', category: 'travel' },
  { key: 'hotel', label: 'Hotel', word: 'hotel', kind: 'lodging', category: 'lodging' },
  { key: 'food', label: 'Food', word: 'food', kind: 'food', category: 'food' },
  { key: 'local', label: 'Local', word: 'local travel', kind: 'local_transport', category: 'travel' },
  { key: 'other', label: 'Other', word: 'other bills', kind: 'other', category: 'other' },
  /* A room or dormitory to bathe and change after a night on a train or bus.
     Not a hotel night: its own cap, and HR approves it. */
  { key: 'freshup', label: 'Fresh-up', word: 'fresh-up', kind: 'fresh_up', category: 'lodging' },
];

export function chipFor(key: ChipKey) {
  return CLAIM_CHIPS.find((c) => c.key === key) ?? CLAIM_CHIPS.find((c) => c.key === 'other')!;
}

/** What the bill read suggested, accepted only if it is one of the chips. */
export function chipFromRead(category: string | null | undefined): ChipKey | null {
  return CLAIM_CHIPS.some((c) => c.key === category) ? (category as ChipKey) : null;
}

/* ------------------------------------------------------------ the travel */

/** A travel leg as far as distance goes — `TravelLeg`, structurally. */
export type LegDistance = {
  startedAt: number | null;
  endedAt: number | null;
  manualMetres: number | null;
  odometerStartKm: number | null;
  odometerEndKm: number | null;
  /** 1 where the session's own meter pair already prices these kilometres. */
  claimExcluded: number;
};

/**
 * Whether the app recorded travel on the day, and how far, from the legs this
 * handset holds.
 *
 * The kilometres prefer the policy engine's own `totalMetres` for that day
 * (`engineMetres`), which applies the office's choice between odometer and
 * typed distance. Without a policy, the legs are summed the same way the engine
 * would see them on the phone — the odometer pair where both readings are
 * there, else the typed distance — skipping the legs the session's meter
 * already covers, so a visit inside the punch-in is not counted twice.
 *
 * The phone never holds the GPS trail, so a day travelled with neither a meter
 * nor a typed distance is a trip with NO kilometre figure: "Matches your travel
 * on 15 Dec", not "· 0 km".
 */
export function travelOnDay(legs: readonly LegDistance[], engineMetres: number | null): { trip: boolean; km: number | null } {
  const trip = legs.some(
    (l) =>
      (l.startedAt != null && l.endedAt != null && l.endedAt > l.startedAt) ||
      (l.manualMetres ?? 0) > 0 ||
      (l.odometerEndKm ?? 0) > (l.odometerStartKm ?? 0),
  );
  if (!trip) return { trip: false, km: null };
  let metres = engineMetres != null && engineMetres > 0 ? engineMetres : 0;
  if (!metres) {
    for (const l of legs) {
      if (l.claimExcluded) continue;
      if (l.odometerStartKm != null && l.odometerEndKm != null && l.odometerEndKm > l.odometerStartKm) {
        metres += (l.odometerEndKm - l.odometerStartKm) * 1000;
      } else if ((l.manualMetres ?? 0) > 0) {
        metres += l.manualMetres!;
      }
    }
  }
  const km = Math.round(metres / 1000);
  return { trip: true, km: km > 0 ? km : null };
}

/* ------------------------------------------------------------ the checks */

export type CheckTone = 'ok' | 'warn' | 'danger';
export type ClaimCheck = { key: 'dup' | 'travel' | 'allowance' | 'day'; tone: CheckTone; text: string };

/** A claim already on this handset — his own, any state but refused. */
export type StandingClaim = { id: string; spentOn: string; amountPaise: number; billNumber: string | null };

/**
 * The day the claim is for, refused where the office would refuse it: older
 * than `mbos.expenses.backdatedDaysAllowed`, or not yet come. The same two
 * sentences the Expenses screen's calendar gives.
 */
export function dayRefusal(day: string, todayIso: string, oldestIso: string, maxAgeDays: number): string | null {
  if (day < oldestIso) return `Older than ${maxAgeDays} days. You cannot claim it`;
  if (day > todayIso) return 'That day has not come yet';
  return null;
}

export function claimChecks(args: {
  chip: ChipKey;
  amountPaise: number;
  day: string;
  billNumber: string | null;
  /** His claims on this handset (refused ones and allowances left out). */
  standing: readonly StandingClaim[];
  /** The travel on `day`, or null while it is still being read. */
  travel: { trip: boolean; km: number | null } | null;
  /** The policy's answer for this claim, or null where the phone holds no policy. */
  preview: ClaimPreview | null;
  /** Why the day cannot be claimed, if it cannot. */
  refusal: string | null;
}): ClaimCheck[] {
  const out: ClaimCheck[] = [];
  const chip = chipFor(args.chip);

  if (args.refusal) out.push({ key: 'day', tone: 'danger', text: args.refusal });

  /* NOT CLAIMED BEFORE — the same amount on the same day, or the same bill
     number on any day. Only once there is an amount to compare. */
  if (args.amountPaise > 0) {
    const bill = args.billNumber?.trim().toLowerCase() || null;
    const same = args.standing.find(
      (c) =>
        (c.spentOn === args.day && c.amountPaise === args.amountPaise) ||
        (bill != null && (c.billNumber?.trim().toLowerCase() || null) === bill),
    );
    out.push(
      same
        ? {
            key: 'dup',
            tone: 'warn',
            text: `You already claimed ${inrFromPaise(same.amountPaise)} on ${dmy(same.spentOn)}. Is this the same bill?`,
          }
        : { key: 'dup', tone: 'ok', text: 'Not claimed before' },
    );
  }

  /* MATCHES YOUR TRAVEL — for a pump bill or a fare, and only on a day the
     app recorded travel. No trip that day is no line, not a red one: plenty of
     honest fares are bought on a day he travelled by bus and logged nothing. */
  if ((args.chip === 'fuel' || args.chip === 'travel') && args.travel?.trip) {
    out.push({
      key: 'travel',
      tone: 'ok',
      text: `Matches your travel on ${dmy(args.day)}${args.travel.km ? ` · ${args.travel.km} km` : ''}`,
    });
  }

  /* WITHIN YOUR ALLOWANCE — the policy engine's own answer for this day, the
     one the office pays on. A hotel night the policy has never priced comes
     back "eligible nothing", which is not the same as over a limit, so it is
     not drawn. */
  const p = args.preview;
  if (p && !p.unpriced && args.amountPaise > 0) {
    const priceless = chip.kind === 'lodging' && p.eligiblePaise === 0 && p.remainingBeforePaise === null;
    if (!priceless) {
      out.push(
        p.excessPaise > 0
          ? {
              key: 'allowance',
              tone: 'warn',
              text: `${inrFromPaise(p.excessPaise)} over your ${chip.word} allowance. Your manager decides`,
            }
          : { key: 'allowance', tone: 'ok', text: `Within your ${chip.word} allowance` },
      );
    }
  }
  return out;
}

/* ------------------------------------------------------------ the words */

/** "HP petrol pump · Bhiwandi · 15 Dec" — whatever of it was read. */
export function billLine(read: { merchant: string | null; place: string | null }, day: string): string {
  return [read.merchant, read.place, dmy(day)].filter(Boolean).join(' · ');
}

/**
 * "Santosh checks, then HR. Paid back with your salary." — the manager's first
 * name from the session the office issued. No date is promised: the handset
 * has no pay date it could stand behind.
 */
export function routeLine(reportsToName: string | null | undefined): string {
  const first = (reportsToName ?? '').trim().split(/\s+/)[0];
  return `${first || 'Your manager'} checks, then HR. Paid back with your salary.`;
}

/** The note the claim carries, so whoever checks it reads what it was. */
export function claimRemarks(chip: ChipKey, read: { merchant: string | null; place: string | null }): string {
  return [chipFor(chip).label, read.merchant, read.place].filter(Boolean).join(' · ');
}
