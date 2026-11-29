import type { IconName } from '../components/ui/Icon';
import React from 'react';
import { create } from 'zustand';
import { useFocusEffect } from 'expo-router';
import { getKv, setKv } from '../db';
import { patchArrival, readArrival, type Arrival } from '../data/arrival';
import { getCustomer, type Customer } from '../data/customers';
import { unreadCount } from '../data/notifications';
import { daysAwaitingAnswer } from '../data/journey';
import { pendingCount } from '../sync/queue';
import { isoDate } from '../lib/format';
import { moveDraft, type DraftCart } from '../data/day-shape';
import type { FollowUpMode, OutcomeKey } from '../data/fixtures';
import type { ToastAction, ToastTone } from '../components/ui/overlays';
import type { UpdateOffer } from '../engines/refresh';

/**
 * One store, holding what the design's single `this.state` held.
 *
 * Navigation is NOT in here — expo-router owns that, so the hardware back
 * button and the gesture do the obvious thing on both platforms. What is in
 * here is everything a screen must still be true about after you have
 * navigated away and come back: the day you started, the order in your cart,
 * the photographs you took on a visit you have not saved yet.
 *
 * Nothing here talks to a network, and nothing here IS the data. Every list,
 * figure and record comes from SQLite through `src/data/*`; what this holds is
 * the half-finished work a screen must still be true about after you have
 * navigated away — which customer you are looking at, what is in the cart, the
 * photographs you took on a visit you have not saved yet.
 */

export type GpsState = 'acquiring' | 'locked' | 'off';
/**
 * What became of the spoken half of a visit note.
 *
 * It replaced a five-value recorder state — idle, rec, busy, done, failed —
 * which was a state MACHINE living in global storage while the machine itself
 * lived on the screen. Two of the five were unreachable: nothing ever set
 * `done`, so the "AI transcribed" badge it drew could not appear, and a
 * successful recording set `failed`, so the visit-saved screen reported a
 * voice note that had uploaded perfectly as one still waiting for signal.
 *
 * These three are facts about the visit rather than steps of a recording, so
 * there is nothing here for a screen to leave stale. `dictated` means the
 * words are in the note already and the audio goes with it; `queued` means
 * there was no signal, the audio goes, and the office writes it out.
 */
export type VoiceState = 'none' | 'dictated' | 'queued';
export type LoginMethod = 'password' | 'otp';
/** `leadForm` is asked for on one screen and answered on another — the `+`
 *  sheet offers "Add lead" from anywhere, and the Leads screen opens the form
 *  as it arrives rather than making him find the button again. */
export type SheetKind = 'action' | 'journeyMore' | 'filters' | 'rowMore' | 'leadForm' | null;
export type FormKind = 'complaint' | 'sample' | null;

/**
 * The records raised from inside the visit in progress, so the visit can name
 * them and the office can link them. Lists for the order and the payment,
 * because a shop can place two orders on one visit — and keeping only the last
 * left the first linked to nothing, which is the bug this replaced.
 */
export type VisitLinked = {
  complaintId?: string;
  sampleId?: string;
  orderIds?: string[];
  paymentIds?: string[];
};

/**
 * The visit form's own answers, held here rather than in the screen.
 *
 * They were `useState` on the visit screen, so a tab tap kept them and a reap
 * did not — and the Suspect decision, the requirement and "no follow-up" are
 * exactly the answers a salesman types and then walks away from for a minute.
 * Here, they are in the draft `persistVisitDraft` writes to the arrival.
 */
export type VisitForm = {
  decision?: string | null;
  decisionWhy?: string;
  reqWhat?: string;
  reqLitres?: string;
  reqCans?: string;
  aiDraftId?: string | null;
  /** He said there is no next contact to set. See the save. */
  noFollowUp?: boolean;
  /** Whether he chose the date himself, rather than the cycle choosing it. */
  nextDatePicked?: boolean;
};

/** What the visit-saved screen reads about the visit it is a receipt for. */
export type VisitSaved = {
  id: string;
  /** Saved as not checked — the manager will read the reason. */
  unverified: boolean;
  /** The follow-up date that was actually set, or null where none was. */
  followUpDate: string | null;
};

export type Confirm = {
  title: string;
  body: string;
  reasonLabel?: string;
  confirmLabel: string;
  /** Version 3 lets a confirm say what staying put means ("Keep going"). */
  cancelLabel?: string;
  /** The confirm button's colour: amber (default), navy, or red for a loss. */
  tone?: 'warn' | 'navy' | 'danger';
  /** What the reason box suggests typing. */
  placeholder?: string;
  /** A short line under the title — the record the confirm is about. */
  subtitle?: string;
  /** A tile at the top: a date (`top` big, `bottom` small) or an icon. */
  lead?: { top?: string; bottom?: string; icon?: IconName; tint?: string; bg?: string };
  run: (reason: string) => void;
} | null;

/** A version that just landed, and what the office said is new in it. */
export type JustUpdated = { version: string; notes: string[] };

type State = {
  /** Bumped every time a pull lands. A screen a push opened re-reads on it, so
      the record the push was about appears when it arrives rather than on the
      next visit. See `whenPulled`. */
  pullSeq: number;
  /* ---- session ---- */
  signedIn: boolean;
  method: LoginMethod;
  mob: string;
  pw: string;
  dial: string;
  remember: boolean;

  /* ---- the day ---- */
  checkedIn: boolean;
  gps: GpsState;

  /* ---- transient chrome ---- */
  toast: string | null;
  toastTone: ToastTone;
  /** The word above the message; null for the tone's own. */
  toastLabel: string | null;
  toastAction: ToastAction | null;
  sheet: SheetKind;
  confirm: Confirm;
  confirmReason: string;
  confirmErr: boolean;
  /** A new build to offer — see `components/shell/UpdatePrompt.tsx`. */
  updateOffer: UpdateOffer | null;
  /**
   * A new version that exists, whether or not the sheet is up — what the
   * "update is waiting" card on Home offers after he has said later.
   */
  waitingUpdate: UpdateOffer | null;
  /** The version that just landed, for the "MBOS is up to date" card. */
  justUpdated: JustUpdated | null;

  /* ---- customers ---- */
  custQ: string;
  custId: string;
  pTab: number;
  tlFilter: string;

  /* ---- the visit being captured ---- */
  /** Media ids, not flags — the photograph is queued the moment it is taken,
   *  long before the visit it will belong to exists. */
  shots: { shop?: string; cust?: string };
  voice: VoiceState;
  note: string;
  outcome: OutcomeKey | null;
  nextDate: string;
  /** Visit, call or WhatsApp — how the next contact on `nextDate` happens. */
  nextMode: FollowUpMode;
  visitStart: number | null;
  /**
   * The shop he has just pressed "Start visit" on, waiting for the question
   * that comes before the visit: how is he getting there.
   *
   * Store state and not a route, because the answer is a CAMERA on the metered
   * modes and pushing a screen would take the flow off the stack half-way
   * through — the same reason `askConfirm` and the selfie camera are overlays.
   * `TravelGate` in `AppFrame` is the one place it is answered, which is what
   * lets all four Start-visit buttons ask by setting one field.
   */
  travelTo: { customerId: string; customerName: string } | null;
  /**
   * The shop he has arrived at and not yet walked into.
   *
   * Arriving ends the journey; checking in starts the dwell clock. Between the
   * two he is standing outside a shop, and this is the only thing that says
   * so — see `data/arrival.ts` for why it is a record on disk rather than a
   * flag in memory. Null is the ordinary state: he is either travelling, in a
   * shop, or between them with nothing outstanding.
   */
  arrival: Arrival | null;
  visitSpent: string | null;
  /**
   * Why the next visit is off the plan.
   *
   * Set on the route screen, spent by the visit. It has to live here rather
   * than travel as a route param because the two are separated by a THIRD
   * screen — the reason is given on the route, the shop is chosen on the
   * Customers list, and the visit is where both arrive. `visits` has carried
   * `deviationReason` and `wasPlanned` since it was written and the handset
   * sent null for the first of them on every visit ever logged; the button
   * that was supposed to fill it raised a toast and wrote nothing, on a screen
   * whose own words are "your manager sees the reason".
   *
   * It is written down as well as held — see `rememberOffPlan` below.
   */
  offPlanReason: string | null;
  /**
   * When that sentence was typed.
   *
   * Not decoration: it is what the route screen prints beside the pending
   * reason so he can tell this morning's from one he typed an hour ago and
   * abandoned, and it is what the expiry is measured on. Written by the `set`
   * action rather than by the caller, so the two cannot disagree.
   */
  offPlanReasonAt: number | null;
  /** What this visit has already produced, so returning to it shows the work is done. */
  visitDone: Partial<Record<OutcomeKey, string>>;
  /**
   * The complaint and sample raised from inside this visit, and the recording
   * kept for its note. Here rather than in the visit screen's own state
   * because a visit now runs while he is elsewhere in the app — held by the
   * screen, they went with it, and the visit saved linked to nothing.
   */
  visitLinked: VisitLinked;
  visitVoiceNoteId: string | null;
  visitForm: VisitForm;
  visitSaved: VisitSaved | null;
  form: FormKind;
  formDraft: Record<string, string>;
  formErr: string | null;

  /* ---- order ---- */
  cart: Record<string, string>;
  oQ: string;

  /* ---- payment ---- */
  payMode: string | null;
  payAmt: string;
  payChq: string;

  /**
   * Which shop the cart and the payment fields above were built for.
   *
   * See `draftMovedShop`. It is not read by any screen — it exists so the
   * store can tell "he navigated away and came back" from "he is standing in
   * a different shop", which are the two cases a draft has to answer
   * differently.
   */
  cartFor: string;
  /** The checked-in visit's cart, set aside while another shop is open. See `moveDraft`. */
  visitCartStash: DraftCart | null;

  /* ---- people ---- */
  catQ: string;

  /* ---- profile ---- */
  pfSaved: Record<string, string>;
  pfPrefs: { wifi: boolean; push: boolean };
};

type Actions = {
  set: <K extends keyof State>(patch: Pick<State, K> | Partial<State>) => void;
  /**
   * The app's only message channel, and therefore its only ERROR channel.
   *
   * `tone` is optional and defaults to the confirmation this has always drawn,
   * so the hundred-odd existing call sites keep working unchanged — but a
   * refusal must pass `'warn'`. Every one of them used to arrive under a green
   * tick: "No number on this customer", "that shop is billed to somebody who is
   * not on your book", "the ticket could not be added just now". A refusal
   * somebody half-read, marked with a tick, reads as a confirmation, and he
   * walks away from the shop believing it went.
   */
  notify: (msg: string, tone?: ToastTone, extra?: { label?: string; action?: ToastAction }) => void;
  clearToast: () => void;
  offerUpdate: (o: UpdateOffer) => void;
  dismissUpdate: () => void;
  signIn: () => void;
  signOut: () => void;
  startDay: () => void;
  beginVisit: (custId: string) => void;
  askTravel: (to: { customerId: string; customerName: string }) => void;
  /** He has walked in. The dwell clock starts on this instant and no other. */
  checkedIntoShop: (at: number) => void;
  setArrival: (a: Arrival | null) => void;
  markVisitDone: (k: OutcomeKey, line: string) => void;
  setQty: (skuId: string, qty: string) => void;
  dropLine: (skuId: string) => void;
  askConfirm: (c: NonNullable<Confirm>) => void;
  closeConfirm: () => void;
};

/**
 * The follow-up date starts EMPTY, not on a guessed day.
 *
 * The visit screen fills it from the customer's own measured buying cycle the
 * moment the record is read — a date baked in here would be the same day for a
 * shop that reorders weekly and one that reorders quarterly.
 */
const NO_DATE_YET = '';

/**
 * A DRAFT BELONGS TO A SHOP, and it used to follow him to the next one.
 *
 * `cart`, `oQ`, `payMode`, `payAmt` and `payChq` live up here so half-finished
 * work survives NAVIGATION — he opens the customer record to check a balance
 * mid-order and comes back to his three lines. Nothing cleared them when
 * `custId` changed, so those three lines were still on the screen at the next
 * shop, priced and credit-checked against it, and the "42500" typed at one
 * counter pre-filled the amount box at the next with Collect already live. On
 * the order side it was worse than it looked: `inCart` is the cart's ids
 * resolved through the products THIS shop knows, so a line the next shop has
 * never bought vanished off the screen with its quantity still in the cart,
 * and reappeared at the shop after that.
 *
 * Changing shop clears the draft; setting the SAME id again changes nothing,
 * because that is exactly the navigation the draft exists to survive.
 *
 * EXCEPT THE SHOP HE IS CHECKED INTO, whose cart is set aside rather than
 * cleared and comes back when he returns — see `moveDraft`, which is pure and
 * tested in `data/day-shape.test.ts`.
 */
function draftMovedShop(nextCustId: string, s: State): Partial<State> {
  const visitShopId = s.arrival && s.arrival.checkedInAt != null ? s.arrival.customerId : null;
  return moveDraft(s, nextCustId, visitShopId) as Partial<State>;
}

/**
 * THE OFF-PLAN REASON IS A RECORD, NOT SCREEN STATE, and it lived only here.
 *
 * It is typed on the route screen, the shop is chosen on the Customers list,
 * and the visit two screens later is what spends it — and this store is memory.
 * Android reaps this app between any two of those, so the reason was routinely
 * gone by the time the visit saved, which then wrote `deviationReason: null`
 * with nothing anywhere saying the sentence had been lost. It is the same
 * argument `travel_legs` makes about a journey in progress, one screen over: a
 * sentence somebody has typed is a record, and a record goes to SQLite.
 *
 * THE DAY IT WAS TYPED ON IS STORED WITH IT, and that is the expiry. A window
 * of minutes or hours is the DANGEROUS direction — dropping a reason he is
 * about to spend loses it exactly the way the app kill did, silently — while no
 * expiry at all is the other half of the same finding, attaching a sentence
 * about one shop to an unrelated visit next week. Within the day it is held and
 * SHOWN: the route screen draws it as pending, says when it was typed, and
 * offers to let it go.
 */
const OFF_PLAN_KEY = 'mbos.offPlanReason';

type OffPlanPending = { reason: string; at: number; day: string };

/**
 * Write the pending reason down, or rub it out. Fire and forget on purpose:
 * the reason is already in memory either way, so a failed write costs the app
 * kill and never the visit in front of him.
 */
function rememberOffPlan(reason: string | null, at: number | null): void {
  void (async () => {
    try {
      if (!reason || at == null) {
        await setKv(OFF_PLAN_KEY, '');
        return;
      }
      const pending: OffPlanPending = { reason, at, day: isoDate(new Date(at)) };
      await setKv(OFF_PLAN_KEY, JSON.stringify(pending));
    } catch {
      /* Nothing to tell him: the sentence is on the screen he is looking at. */
    }
  })();
}

/**
 * Put the shop he is standing at back on the screen, after a kill.
 *
 * Run once at launch beside `restoreOffPlanReason`, and for the same reason:
 * the arrival is on disk, the bar that offers the check-in reads it from the
 * store, and without this the bar is missing for exactly as long as the app
 * has been reaped — which on the road is most of the day. `readArrival` is
 * what rubs out an arrival belonging to an earlier day, so nothing here has to
 * know about the boundary.
 */
export async function restoreArrival(): Promise<void> {
  try {
    if (useStore.getState().arrival) return;
    const value = await readArrival();
    if (!value) return;
    /* The draft first, then the arrival: the arrival landing is what lets the
       draft writer run, and writing before the draft is back would write an
       empty form over the one on disk. */
    if (value.checkedInAt != null) restoreVisitDraft(value);
    useStore.setState({ arrival: value });
  } catch {
    /* Housekeeping must never stop the app opening. The worst this costs is a
       bar that appears on the next launch instead of this one, and the visit
       screen reads the same record directly. */
  }
}

/**
 * Put a reason typed before the app was killed back on the screen that took it.
 *
 * Run once at launch from `BootProvider`. A reason from an earlier day is
 * rubbed out rather than restored — a deviation is recorded against the day it
 * was made, and a Tuesday sentence arriving on Wednesday's first walk-in is the
 * leak this exists to close.
 */
export async function restoreOffPlanReason(): Promise<void> {
  try {
    /* Whatever is in hand is newer than whatever is on disk, always: the only
       way the store holds one already is that somebody typed it in this
       session. It also makes a second call do nothing, which is what a
       restore should do. */
    if (useStore.getState().offPlanReason) return;
    const raw = await getKv(OFF_PLAN_KEY);
    if (!raw) return;
    const pending = JSON.parse(raw) as OffPlanPending | null;
    if (!pending?.reason || pending.day !== isoDate(new Date())) {
      await setKv(OFF_PLAN_KEY, '');
      return;
    }
    useStore.setState({ offPlanReason: pending.reason, offPlanReasonAt: pending.at });
  } catch {
    /* A value that will not parse is one nothing can spend. It is cleared
       rather than left to be re-read and re-thrown on every launch — and the
       clearing is itself allowed to fail, because this runs at startup and
       housekeeping must never be what stops the app opening. */
    void setKv(OFF_PLAN_KEY, '').catch(() => {});
  }
}

export const useStore = create<State & Actions>((set, get) => ({
  pullSeq: 0,
  signedIn: false,
  method: 'password',
  mob: '',
  pw: '',
  dial: '+91',
  remember: true,

  checkedIn: false,
  gps: 'acquiring',

  toast: null,
  toastTone: 'success',
  toastLabel: null,
  toastAction: null,
  sheet: null,
  confirm: null,
  confirmReason: '',
  confirmErr: false,
  updateOffer: null,
  waitingUpdate: null,
  justUpdated: null,

  custQ: '',
  custId: '',
  pTab: 0,
  tlFilter: 'All',

  shots: {},
  voice: 'none',
  note: '',
  outcome: null,
  nextDate: NO_DATE_YET,
  nextMode: 'visit',
  visitStart: null,
  travelTo: null,
  arrival: null,
  visitSpent: null,
  offPlanReason: null,
  offPlanReasonAt: null,
  visitDone: {},
  visitLinked: {},
  visitVoiceNoteId: null,
  visitForm: {},
  visitSaved: null,
  form: null,
  formDraft: {},
  formErr: null,

  cart: {},
  oQ: '',

  payMode: null,
  payAmt: '',
  payChq: '',
  cartFor: '',
  visitCartStash: null,

  catQ: '',

  pfSaved: {},
  pfPrefs: { wifi: true, push: true },

  /* Every screen that opens a shop does it through here — the customers list,
     the record, the map, a task, the rejections screen — so this is the one
     place that can notice the shop changed. See `draftMovedShop`. */
  set: (patch) => {
    const given = patch as Partial<State>;
    /* The off-plan reason is mirrored to the kv HERE rather than at the two
       call sites, and that placement is the whole of it: the screen that SPENDS
       the reason clears it with this same `set`, so a clear intercepted
       anywhere else would leave a spent sentence on disk to be restored onto
       the next walk-in after a kill. One door in, one door out. */
    let p = given;
    if (given.offPlanReason !== undefined) {
      const at = given.offPlanReason ? Date.now() : null;
      rememberOffPlan(given.offPlanReason, at);
      p = { ...given, offPlanReasonAt: at };
    }
    const custId = p.custId;
    set(custId !== undefined ? { ...p, ...draftMovedShop(custId, get()) } : p);
  },

  notify: (msg, tone = 'success', extra) =>
    set({ toast: msg, toastTone: tone, toastLabel: extra?.label ?? null, toastAction: extra?.action ?? null }),
  clearToast: () => set({ toast: null, toastTone: 'success', toastLabel: null, toastAction: null }),
  offerUpdate: (o) => set({ updateOffer: o }),
  dismissUpdate: () => set({ updateOffer: null }),

  /* The password goes the moment it has been used. It sat in this store as
     plain text until sign-out, which on a phone that is never signed out of
     is for ever. */
  signIn: () => set({ signedIn: true, pw: '' }),

  /**
   * Signing out keeps the day, the cart and the queue exactly where they were.
   * The design says four records have not been sent yet and that they stay on
   * this phone — clearing them here would make that sentence a lie.
   */
  signOut: () => set({ signedIn: false, pw: '' }),

  startDay: () => set({ checkedIn: true, gps: 'locked' }),

  beginVisit: (custId) =>
    set({
      custId,
      /* This writes `custId` through zustand's own setter rather than the
         action above, so it has to ask the same question itself — starting a
         visit at the next shop is the commonest way the cart moved. */
      ...draftMovedShop(custId, get()),
      gps: 'acquiring',
      shots: {},
      voice: 'none',
      note: '',
      outcome: null,
      nextDate: NO_DATE_YET,
      nextMode: 'visit',
      /*
       * NOT `Date.now()` any more, and that is the whole shape of the change.
       *
       * "Start visit" used to mean "I am standing in the shop", so the dwell
       * clock began here. It now means "I am setting off" — the mode is asked,
       * the meter is photographed, and the journey happens between this moment
       * and the arrival. Starting the clock here would count the ride as time
       * in the shop, which is the one number the dwell check exists to be
       * honest about. `arrivedAt` sets it.
       */
      visitStart: null,
      visitSpent: null,
      visitDone: {},
      visitLinked: {},
      visitVoiceNoteId: null,
      visitForm: {},
      visitSaved: null,
      sheet: null,
      /* `offPlanReason` is deliberately NOT reset here. It is set on the route
         screen BEFORE the shop is chosen, and choosing the shop is what calls
         this — clearing it would throw away the reason on the way to the very
         visit it was written for. The visit clears it once, on save. */
    }),

  askTravel: (to) => set({ travelTo: to }),

  /**
   * He has gone INTO the shop. The dwell clock starts HERE and nowhere else.
   *
   * This used to be the arrival, and moving it is the whole of the change: an
   * arrival is a bike parked outside, and the walk to the counter, the wait
   * and the call taken on the way in were all being counted as time with the
   * customer — the same error the ride itself used to make, one step further
   * down. The arrival still ends the journey; this starts the visit.
   *
   * It takes the instant rather than reading the clock itself, because the
   * caller has already written that instant down — two readings of `Date.now()`
   * a few lines apart would put the record and the screen a second or two out
   * of step for no reason anybody could later explain.
   */
  checkedIntoShop: (at) => set({ visitStart: at, travelTo: null }),

  setArrival: (a) => set({ arrival: a }),

  markVisitDone: (k, line) => set({ visitDone: { ...get().visitDone, [k]: line } }),

  setQty: (skuId, qty) => set({ cart: { ...get().cart, [skuId]: qty } }),
  dropLine: (skuId) => {
    const next = { ...get().cart };
    delete next[skuId];
    set({ cart: next });
  },

  askConfirm: (c) => set({ confirm: c, confirmReason: '', confirmErr: false }),
  closeConfirm: () => set({ confirm: null, confirmReason: '', confirmErr: false }),
}));

/**
 * The customer every screen means when it says "the customer".
 *
 * It is a read of the local store rather than a lookup in a list held in
 * memory, which is why it can be null: a handset that has not bootstrapped has
 * no book yet, and a screen that assumed one would render somebody else's
 * figures under this customer's name.
 */
export function useCustomer(): Customer | null {
  const id = useStore((s) => s.custId);
  const [row, setRow] = React.useState<Customer | null>(null);

  useFocusEffect(
    React.useCallback(() => {
      let live = true;
      if (!id) {
        setRow(null);
        return;
      }
      void getCustomer(id).then((c) => {
        if (live) setRow(c);
      });
      return () => {
        live = false;
      };
    }, [id]),
  );

  return row;
}

/**
 * A count polled from the local store.
 *
 * The bell and the status strip sit on every screen, so they cannot wait for a
 * focus event on a screen that never re-focuses. Ten seconds is slower than a
 * write and far cheaper than a subscription over a table we do not otherwise
 * observe.
 */
function usePolledCount(read: () => Promise<number>, everyMs = 10_000): number {
  return usePolledCountOrNull(read, everyMs) ?? 0;
}

/**
 * The same poll, but `null` until the first read has answered.
 *
 * The bell needs the difference: it rings when the count RISES, and a count
 * that starts every screen at 0 and then becomes 3 a frame later is a rise on
 * every navigation — the bell would ring each time somebody opened a screen.
 */
function usePolledCountOrNull(read: () => Promise<number>, everyMs = 10_000): number | null {
  const [n, setN] = React.useState<number | null>(null);

  React.useEffect(() => {
    let live = true;
    const tick = () => {
      void read().then((v) => {
        if (live) setN(v);
      });
    };
    tick();
    const t = setInterval(tick, everyMs);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [read, everyMs]);

  return n;
}

/** `null` until read — see `usePolledCountOrNull`. For the bell. */
export function useUnreadCountOrNull(): number | null {
  return usePolledCountOrNull(unreadCount, 5_000);
}

/** The status strip's third cell, and the More list's Sync badge, read this. */
export function usePendingCount(): number {
  return usePolledCount(pendingCount);
}

/**
 * Days the office has proposed and he has not answered.
 *
 * `daysAwaitingAnswer` has existed since the plan conversation was built and
 * nothing called it: the Journey screen derives its own "days to agree" list
 * from `planDays`, so the list was right and there was NOTHING ANYWHERE ELSE
 * that said to go and look at it. A plan is agreed rather than issued, and the
 * office is waiting on the answer to lay out a week — but the only way to find
 * out he had been asked was to happen to open the tab. This is what puts it on
 * the tab itself.
 */
export function useDaysToAgreeCount(): number {
  return usePolledCount(daysAwaitingAnswer);
}

/* ══════════════════════════════════════ the visit draft, on disk */

/**
 * Which parts of the store ARE the visit in progress.
 *
 * The cart is here because an order punched inside a visit is built on the
 * order screen while the visit is open — it is the visit's work as much as
 * the note is — and `cartFor` with it, so a restored cart is put back only on
 * the shop it was built for.
 */
const DRAFT_KEYS = [
  'note',
  'outcome',
  'shots',
  'voice',
  'visitLinked',
  'visitDone',
  'visitVoiceNoteId',
  'nextDate',
  'nextMode',
  'visitForm',
  'cart',
  'cartFor',
] as const;

type DraftKey = (typeof DRAFT_KEYS)[number];

function draftOf(s: State): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of DRAFT_KEYS) out[k] = s[k];
  /* He is looking at another shop: the visit's cart is the one set aside,
     and that is the one the visit's draft keeps. */
  const stash = s.visitCartStash;
  if (stash && s.arrival && stash.cartFor === s.arrival.customerId) {
    out.cart = stash.cart;
    out.cartFor = stash.cartFor;
  }
  return out;
}

/**
 * Put a visit's draft back, after a reap.
 *
 * Called by the visit screen at the same moment it puts the clock back — the
 * one sign that the store was emptied under a visit that is still open. A key
 * the draft does not carry is left as it stands, and the cart only comes back
 * onto the shop it was built for.
 */
export function restoreVisitDraft(arrival: Arrival): void {
  const d = arrival.draft;
  if (!d) return;
  const patch: Partial<Record<DraftKey, unknown>> = {};
  for (const k of DRAFT_KEYS) if (d[k] !== undefined) patch[k] = d[k];
  if (patch.cartFor !== arrival.customerId) {
    delete patch.cart;
    delete patch.cartFor;
  }
  useStore.setState(patch as Partial<State>);
}

let draftTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * Written a beat after it settles rather than on every keystroke — a note is
 * dictated or typed a letter at a time, and a disk write per letter buys
 * nothing the next one does not. Only while he is checked in: before the door
 * there is nothing typed, and after the save the arrival is gone.
 */
async function persistVisitDraft(): Promise<void> {
  const s = useStore.getState();
  const a = s.arrival;
  if (!a || a.checkedInAt == null) return;
  try {
    const current = await readArrival();
    /* The arrival on disk moved on — saved, called off, or a different shop. */
    if (!current || current.customerId !== a.customerId || current.checkedInAt == null) return;
    await patchArrival({ draft: draftOf(useStore.getState()) });
  } catch {
    /* A draft that did not land costs a reap, never the visit in front of him. */
  }
}

useStore.subscribe((s, prev) => {
  if (!s.arrival || s.arrival.checkedInAt == null) return;
  if (DRAFT_KEYS.every((k) => s[k] === prev[k])) return;
  if (draftTimer) clearTimeout(draftTimer);
  draftTimer = setTimeout(() => {
    draftTimer = null;
    void persistVisitDraft();
  }, 400);
});
