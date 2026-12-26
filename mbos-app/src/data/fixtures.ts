/**
 * The words the design owns. There is no data in this file.
 *
 * It used to hold placeholder RECORDS as well — a payslip, a league position,
 * a document library, a training list and a month's target — for the five
 * screens with no source behind them. Each carried a grey caption admitting it
 * was not live, and that was not enough: a caption sits under the figure, and
 * a figure with a progress bar beside it is read as fact at a glance. Home's
 * target panel was the worst of them, being the first screen after sign-in.
 * All of it is gone. Documents and training read the local store, which the
 * pull has been filling all along; salary, performance and the target say
 * plainly that the office does not send them yet.
 *
 * What is left is of one kind only: VOCABULARY and LABELS. The seven visit
 * outcomes and the five complaint categories are the words on the buttons —
 * they belong with the screens rather than in a payload, and `lib/wire.ts`
 * translates them on the way out. The two Home arrays are label-and-tone
 * scaffolds; every figure beside them is a query against SQLite.
 *
 * Nothing that could be mistaken for a record may be added here again.
 */

/* ------------------------------------------------------- visit vocabulary */

export type OutcomeKey = 'visited' | 'order' | 'payment' | 'complaint' | 'sample' | 'closed_now' | 'closed';

/* Short on purpose: these are chips that wrap three to a row, read at a
   shop counter. A long label pushed them into a two-column grid of tall boxes
   that ate a whole screen of a form with plenty below it. */
export const OUTCOMES: { k: OutcomeKey; label: string }[] = [
  { k: 'visited', label: 'Just a visit' },
  { k: 'order', label: 'Order' },
  { k: 'payment', label: 'Payment' },
  { k: 'complaint', label: 'Complaint' },
  { k: 'sample', label: 'Sample' },
  { k: 'closed_now', label: 'Owner away' },
  { k: 'closed', label: 'Shop closed' },
];

/**
 * The word for a stored outcome. The visits table keeps the KEY — `closed_now`,
 * `order` — and two screens printed it as it was, so a salesman read
 * "closed_now" under "Last time". Anything unrecognised (an older build's
 * value, the office's `not_available`) is shown as it came rather than
 * dropped: an odd word beats a missing fact.
 */
export function outcomeLabel(key: string | null | undefined): string | null {
  if (!key) return null;
  if (key === 'not_available') return 'Owner away';
  return OUTCOMES.find((o) => o.k === key)?.label ?? key;
}

/** How the next contact happens. The visit form asks it beside the date, and
 *  it decides what the follow-up task says: "Call Sharma Paints" is a job
 *  somebody can do from a desk, "Follow up with" was not. */
export type FollowUpMode = 'visit' | 'call' | 'whatsapp';

export const FOLLOW_UP_MODES: { k: FollowUpMode; label: string; task: string }[] = [
  { k: 'visit', label: 'Visit', task: 'Visit' },
  { k: 'call', label: 'Call', task: 'Call' },
  { k: 'whatsapp', label: 'WhatsApp', task: 'WhatsApp' },
];

/**
 * THE SAME TEN THE OFFICE OFFERS. They were five of the handset's own
 * invention — "Damaged goods", "Wrong material", "Rate dispute" — so a
 * salesman and a telecaller filing the same complaint filed it under different
 * headings, and the count by category could not be read across the two.
 *
 * They are a literal here and configuration in MahekOne (`complaints.
 * categories`) because nothing on this wire sends them: the list reaches the
 * phone only in a new APK. Keep them in step with `src/lib/constants.ts` by
 * hand until a channel carries them — `wire.ts` maps each to the enum the
 * column holds, and anything it does not recognise becomes `other` rather than
 * being refused.
 */
export const COMPLAINT_CATEGORIES = [
  'Product Quality',
  'Short Quantity',
  'Leakage / Packaging',
  'Wrong Product',
  'Delivery Delay',
  'Price Issue',
  'Billing Issue',
  'Transport Issue',
  'Sales Service',
  'Other',
] as const;

/**
 * HOW BADLY THIS ONE NEEDS ANSWERING.
 *
 * The same three the office offers, stored in the same `severity` column,
 * which is what `complaints.slaHours` keys the resolution deadline off. The
 * salesman standing in the shop is the person who can actually tell an
 * ordinary grumble from a line that has stopped, and until now he had no way
 * to say so — every complaint from a handset took the configured default.
 *
 * Normal is `medium` because that IS the configured default, so a phone still
 * on an older build goes on sending nothing and its complaints keep landing
 * exactly where they always did.
 */
export const COMPLAINT_PRIORITIES = [
  { value: 'medium', label: 'Normal' },
  { value: 'high', label: 'Urgent' },
  { value: 'critical', label: 'Critical' },
] as const;

/* ------------------------------------------------------------------ home */

/** The labels on the day-ahead strip. The three figures beside them are real. */
export const DAY_AHEAD = [
  { l: 'stops planned' },
  { l: 'outstanding' },
  { l: 'follow-ups due' },
] as const;

/** The labels and tones of the six dashboard cells. Every value is a query. */
/*
 * The six numbers, and WHERE EACH ONE OPENS — where anything does.
 *
 * Every tile used to answer a tap with "<name> — opens the list behind this
 * number", and none of them opened anything. Four of the six have no list to
 * open: `/order` and `/pay` are FORMS, not ledgers, and MBOS has no visits list
 * or receipts list at all. Routing them somewhere plausible would be worse than
 * the toast — a tap on "Cash in hand" landing on a blank payment form is the
 * app losing your place, not answering you.
 *
 * So the two with a real destination navigate, and the rest are numbers. A
 * figure that does not open is ordinary; a figure that says it opens and does
 * not is what teaches people to stop tapping things.
 */
/*
 * The six figures, and where each one opens.
 *
 * THREE OF THEM WENT NOWHERE. A tile with no `route` renders identically to
 * one with a route and does nothing when pressed, which is worse than a tile
 * that is visibly not a button — the figure invites the tap, and the silence
 * reads as the app having missed it. Two of the three had nowhere to go until
 * `orders` and `collections` existed; the third is the customer book, where
 * every row already carries what that shop owes.
 */
export const DASH_CARDS: { l: string; tone?: 'danger' | 'amber'; route?: string }[] = [
  { l: 'Today’s sales', route: 'orders' },
  { l: 'Visits', route: 'journey' },
  /* OUTSTANDING, not "due": the figure is everything the book owes, bills not
     yet due included, and it opens the list of who owes rather than the whole
     book. */
  { l: 'Outstanding', tone: 'danger', route: 'accounts' },
  { l: 'Cash in hand', tone: 'amber', route: 'collections' },
  { l: 'Tasks', tone: 'amber', route: 'tasks' },
  { l: 'To-dos', tone: 'amber', route: 'todos' },
  /* Opens the shops whose follow-up is due or missed — the same rule the
     figure counts, so the number can be traced to its rows. */
  { l: 'Follow-ups', route: 'customers?filter=followUp' },
];
