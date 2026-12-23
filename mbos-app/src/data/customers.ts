import { productMatches } from '../lib/product-match';
import { findLookalikes, identifyingWords } from '../lib/party-match';
import { all, getKv, newId, one, run } from '../db';
import {
  CUSTOMER_PAGE,
  cityOriginsQuery,
  customerCountQuery,
  customerFilterCountsQuery,
  customerPageQuery,
  customerTimelineQuery,
  type BookView,
  type CustomerFilter,
  type CustomerSort,
  type Origin,
} from './customer-query';
import { enqueue } from '../sync/queue';
import { LOCAL_ORDERS_FOR_SHOP_SQL, mergeShopOrders } from './order-money';
import { istDate } from '../lib/format';
import { insertAndQueue, insertLocal, stamp } from './write';
import { SHOP_CREATE_REFUSED_SQL, shopOrderRefusal } from './shop-refusal';

/*
 * WHAT A CARD SAYS ABOUT A ROW lives in `lib/account-label.ts` and is
 * re-exported here, where every caller already looked for it.
 *
 * It left because this file imports the database and therefore cannot be
 * tested without a handset — and these three decide the words on four hundred
 * rows a salesman reads a day. `customerStage` shipped with a branch comparing
 * against two values the `customer_status` enum cannot produce, so it could
 * never fire, and nothing anywhere noticed: there was no test that could.
 */
export { accountLine, accountType, customerStage } from '../lib/account-label';

/**
 * The retention band, exactly as the server computes and sends it.
 *
 * Declared HERE, in the data layer, because this is the wire shape — the
 * component that draws it imports this rather than keeping its own copy of the
 * four words. Two copies of a four-value union is how the fifth rendering of
 * customer health came to exist in the first place.
 */
export type HealthBandValue = 'active' | 'at-risk' | 'dormant' | 'lost';

/**
 * WHERE OUTSTANDING TURNS RED — ONE NUMBER, NOT TWO.
 *
 * `dues > 300000` was written out as a literal on the list card and again on
 * the record head, in two files, which is a business number living in a screen
 * and a second copy of it waiting to disagree. The day one moves, the list and
 * the record say different things about the same shop one tap apart — the
 * drift the health thresholds beside it were made configuration to end.
 *
 * It is PAISE, like every other money figure on the handset, and it is a
 * constant here rather than a `getConfig` key because there is no such key in
 * MahekOne's own registry to read: an `mbos.*` key the server never sends is a
 * setting a manager can see and cannot change, which is worse than an honest
 * constant. Adding it there is the fix; this is the half that stops the two
 * copies drifting in the meantime.
 */
export const OUTSTANDING_ALERT_PAISE = 30_000_000;

/**
 * Reading the book.
 *
 * Every one of these hits SQLite and returns. Nothing here is async because of
 * a network — it is async because storage is, and that is a millisecond, not a
 * tower.
 */

export type Customer = {
  id: string;
  name: string;
  contactPerson: string | null;
  phone: string | null;
  city: string | null;
  area: string | null;
  beat: string | null;
  territoryRegion: string | null;
  gstin: string | null;
  dealerCode: string | null;
  customerType: string | null;
  potential: string | null;
  gpsLat: number | null;
  gpsLng: number | null;
  gpsAccuracyM: number | null;
  creditLimitPaise: number | null;
  creditDays: number | null;
  creditBlocked: number;
  creditBlockReason: string | null;
  outstandingPaise: number;
  submittedNotInvoicedPaise: number;
  /**
   * The lead's own facts, from `LEAD_FACTS` in `customer-query.ts`. Absent on
   * every other read of this table — `getCustomer` selects `*` from
   * `customers` alone — which is why all three are optional rather than
   * nullable: undefined means nobody asked, and null would claim we did.
   */
  isLead?: number;
  leadFunnelStage?: string | null;
  leadStage?: string | null;
  healthScore: number | null;
  /**
   * The retention band, computed by the server from the customer's own buying
   * cycle — 'active' | 'at-risk' | 'dormant' | 'lost'. Null where they have
   * never ordered, which is not a band: they have not stopped buying, they
   * have not started.
   */
  healthBand: HealthBandValue | null;
  /** 'new' | 'regular' — the server derives it from invoiced orders; null where none yet. */
  relationshipStage?: 'new' | 'regular' | null;
  /** 'predictable' | 'variable' | 'unpredictable' — the server derives it from invoiced orders; null = not enough history. */
  cyclePredictability?: 'predictable' | 'variable' | 'unpredictable' | null;
  /** How much the gaps between orders vary, whole percent. */
  cycleVariationPct?: number | null;
  /** The SERVER's status word: Active | At Risk | Inactive | Lost | Deactivated | Dead. Null = the server has not said; keep the local band. */
  statusWord?: string | null;
  /** When the server says a reorder is due (YYYY-MM-DD), from the Call Log's own rule. */
  reorderDueOn?: string | null;
  /** 'due' | 'overdue' | null, only meaningful where `statusWord` is present. */
  reorderState?: 'due' | 'overdue' | null;
  healthComponents: string | null;
  lastOrderDate: string | null;
  lastVisitDate: string | null;
  visitFrequencyDays: number | null;
  cycleDays: number | null;
  payBehaviour: string | null;
  status: string | null;
  /** Goods come here; the invoice does not. See `billingChoicesFor`. */
  thirdParty: number;
  /** JSON: who invoices this shop instead. `[]` on a direct customer. */
  distributors: string | null;
  /** The tier `price_list` is keyed on for this account — "DEALER", and so on. */
  priceTag: string | null;
  /** When this row was last refreshed from MahekOne. Shown wherever a
   *  decision hangs on the figures — credit limit and outstanding above all. */
  lastSyncedAt: number;
  /** Squared degrees from the origin the page was sorted by, when there was
   *  one. `metresFromDist2` is the only thing that reads it. */
  dist2?: number | null;
  /** `customer` or `lead`. Null on a row synced before migration v12. */
  kind?: string | null;
  /**
   * A shop he ADDED here, as the outbox left it — 'synced' on every row the
   * office sent. 'rejected' or 'blocked' is the office having refused it, and
   * `syncMessage` says why. Optional: a build's own query may not select it.
   */
  syncState?: string;
  syncMessage?: string | null;
  /** The office's written address — see the customers migration that added it. */
  address?: string | null;
  /** The office's clock on this row (epoch ms), returned as `baseUpdatedAt` on an edit. */
  serverUpdatedAt?: number | null;
  /** A lead filed away on this phone (archived, not converted) — see `filedLeadClause`. */
  isFiledLead?: number;
};

export type CustomerPage = {
  rows: Customer[];
  /** How many MATCH, from SQL. Never how many happen to be loaded. */
  total: number;
  hasMore: boolean;
};

/**
 * One page of the book, nearest first — the SQL is in `customer-query.ts`.
 *
 * This function is the only thing that touches the database; everything about
 * WHAT is asked lives next door, pure, where a test can run it against a real
 * SQLite and check that a distance ordering actually orders by distance.
 */
export async function listCustomersPage(args: {
  query?: string;
  origin?: Origin;
  /** Customers, leads, or the whole book. See `BookView`. */
  view?: BookView;
  filter?: CustomerFilter;
  sort?: CustomerSort;
  /** The caller's business date — what "due" is measured against. */
  today?: string;
  offset?: number;
  limit?: number;
  /** Skip the COUNT where the caller already has it — every page after the first. */
  knownTotal?: number;
} = {}): Promise<CustomerPage> {
  const offset = args.offset ?? 0;

  /* The SAME view and filter go to both, or the screen prints a total over a
     list that does not match it. A later page reuses the first page's total:
     counting ten thousand rows again to append thirty is the one cost here that
     grows with the book and buys nothing. */
  if (args.knownTotal != null) {
    const page = customerPageQuery({ ...args, offset });
    const rows = await all<Customer>(page.sql, page.params);
    return { rows, total: args.knownTotal, hasMore: offset + rows.length < args.knownTotal };
  }
  const count = customerCountQuery(args.query, args.view, args.filter, args.today);
  const totalRow = await one<{ n: number }>(count.sql, count.params);
  const total = totalRow?.n ?? 0;

  const page = customerPageQuery({ ...args, offset });
  const rows = await all<Customer>(page.sql, page.params);

  return { rows, total, hasMore: offset + rows.length < total };
}

/**
 * The shops on HIS book that `picked` could be mistaken for — see
 * `lib/party-match.ts` for what counts.
 *
 * A lead is checked against leads and a customer against customers, never
 * across: `view` is the whole of that rule, and it reuses the SAME EXISTS the
 * Customers/Leads chips filter on, so what counts as a lead here cannot differ
 * from what the list calls one.
 *
 * It reads the phone's own book, so it needs no signal — and it can only see
 * what is on THIS book. A shop of the same name that belongs to another
 * salesman's territory is not on his phone and is not offered.
 *
 * The scan asks the search for the first identifying word, cut to its first
 * three letters where the word is long enough for a one-letter slip to count
 * (`Bhawani` must find `Bhavani`), then lets the pure engine decide.
 */
export async function lookalikeShops(picked: Customer): Promise<{ parties: Customer[]; total: number }> {
  const words = identifyingWords(picked.name);
  if (!words.length) return { parties: [], total: 0 };
  const first = words[0];
  const query = first.length >= 6 ? first.slice(0, 3) : first;
  const page = await listCustomersPage({ query, view: picked.isLead ? 'leads' : 'customers', limit: 400 });
  return findLookalikes(picked, page.rows);
}

/** How many shops each chip on the Customers tab would show. See the query. */
export type CustomerFilterCounts = Record<CustomerFilter, number>;

export async function customerFilterCounts(args: {
  query?: string;
  view?: BookView;
  today?: string;
}): Promise<CustomerFilterCounts> {
  const q = customerFilterCountsQuery(args.query, args.view, args.today);
  const row = await one<Record<string, number | null>>(q.sql, q.params);
  const n = (k: string) => Number(row?.[k] ?? 0);
  return {
    all: n('all'),
    owing: n('owing'),
    followUp: n('followUp'),
    reorder: n('reorder'),
    visitDue: n('visitDue'),
    neverVisited: n('neverVisited'),
    unpinned: n('unpinned'),
  };
}

/**
 * Names for a handful of ids.
 *
 * The Tasks screen used to read the WHOLE book to turn a task's customer id
 * into a name — five thousand rows held in memory to render a dozen labels.
 * A task list shows the tasks it has, so it asks for the names it needs.
 */
export async function customerNames(ids: string[]): Promise<Map<string, string>> {
  const wanted = [...new Set(ids.filter(Boolean))];
  if (!wanted.length) return new Map();
  const rows = await all<{ id: string; name: string }>(
    `SELECT id, name FROM customers WHERE id IN (${wanted.map(() => '?').join(',')})`,
    wanted,
  );
  return new Map(rows.map((r) => [r.id, r.name]));
}

/** The towns this book actually sells into, each with its centre. */
export async function cityOrigins(): Promise<{ city: string; lat: number; lng: number; n: number }[]> {
  const q = cityOriginsQuery();
  return all<{ city: string; lat: number; lng: number; n: number }>(q.sql, q.params);
}

/**
 * The whole book, for a caller that genuinely needs every row.
 *
 * Kept, and kept honest: this is a LOOKUP, not a list to draw. Anything that
 * renders what this returns has the bug `CUSTOMER_PAGE` exists to prevent.
 */
export async function listCustomers(query = ''): Promise<Customer[]> {
  const q = customerPageQuery({ query, limit: -1 });
  return all<Customer>(q.sql, q.params);
}

export type CustomerOrder = {
  id: string;
  customerId: string;
  orderedAt: string | null;
  status: string | null;
  valuePaise: number | null;
  lines: number | null;
  orderNo: string | null;
  /** One he took on this phone that the office has not accepted yet. */
  pending?: boolean;
};

export type CustomerPayment = {
  id: string;
  customerId: string;
  receivedAt: string | null;
  amountPaise: number | null;
  mode: string | null;
  reference: string | null;
  status: string | null;
};

/**
 * One open bill, as Accounts holds it.
 *
 * `balancePaise` is what is still open. On an `unstated` bill that is the full
 * amount purely because nobody has recorded anything against it either way —
 * it is NOT a debt, the office keeps it out of the outstanding figure, and the
 * screen has to say which kind of number it is rather than printing it beside
 * real balances.
 */
export type CustomerBill = {
  id: string;
  customerId: string;
  billNo: string | null;
  billDate: string | null;
  dueDate: string | null;
  amountPaise: number | null;
  paidPaise: number | null;
  balancePaise: number | null;
  overdueDays: number | null;
  disputed: number | null;
  paymentPosition: string | null;
  /** Settled, part paid or open, as Accounts holds it. */
  status: string | null;
  /** What was on it, as the JSON text the wire sent. See `billLines`. */
  lines: string | null;
  /** That list's length, so a card can say "4 items" without parsing it. */
  lineCount: number | null;
};

/** One line of a bill. The shape the server builds in `billLines`. */
export type BillLine = { product: string; qty: number; amountPaise: number | null };

/**
 * What was on a bill, parsed.
 *
 * The lines ride on the bill row as JSON text — see the handset migration that
 * added the column for why that is a column and not a table. Parsed HERE
 * rather than at the screen, and never trusted: this string came off a wire
 * and through a SQLite column, and a card that throws while rendering a list
 * takes the whole customer record down with it. An unreadable one is no lines,
 * which is what the screen already has a sentence for.
 */
export function billLines(bill: { lines: string | null }): BillLine[] {
  if (!bill.lines) return [];
  try {
    const parsed = JSON.parse(bill.lines) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((l): l is BillLine => !!l && typeof (l as BillLine).product === 'string')
      .map((l) => ({
        product: l.product,
        qty: Number(l.qty) || 0,
        amountPaise: l.amountPaise == null ? null : Number(l.amountPaise),
      }));
  } catch {
    return [];
  }
}

/**
 * What the office knows this shop bought and paid.
 *
 * Read-only, and capped at ten of each by the server. The screen says so —
 * a list that is a slice has to admit it, or the salesman reads ten orders as
 * the whole history and tells the customer so.
 */
export async function customerOrders(id: string): Promise<CustomerOrder[]> {
  const [office, local] = await Promise.all([
    all<CustomerOrder>(
      'SELECT * FROM customer_orders WHERE customerId = ? ORDER BY orderedAt DESC, id DESC',
      [id],
    ),
    /* AND WHAT HE PUNCHED HERE THAT THE OFFICE HAS NOT SENT BACK YET — billed
       to this shop or delivered to it. The tab used to show an order only
       after it had gone up, been accepted and come down on a later pull, so
       the order he took five minutes ago in this shop was not on its record. */
    all<{ id: string; customerId: string; orderedAtMs: number; status: string | null; valuePaise: number | null; lines: number | null; orderNo: string | null }>(
      LOCAL_ORDERS_FOR_SHOP_SQL,
      [id, id],
    ),
  ]);
  return mergeShopOrders(office, local.map((l) => ({ ...l, customerId: id })), istDate);
}

export async function customerPayments(id: string): Promise<CustomerPayment[]> {
  return all<CustomerPayment>(
    'SELECT * FROM customer_payments WHERE customerId = ? ORDER BY receivedAt DESC, id DESC',
    [id],
  );
}

/**
 * The open bills behind the shop's outstanding, oldest first.
 *
 * Oldest first because that is the order they are chased in and the order the
 * automatic spread settles them in — so the list a salesman reads and the
 * allocation the server would make on its own tell the same story.
 *
 * These are the office's, read-only, and replaced wholesale on every pull. A
 * settled bill is gone from the next pass rather than left here to be offered.
 */
export async function customerBills(id: string): Promise<CustomerBill[]> {
  /* The STATEMENT's window. An open bill older than it is on the phone now —
     for collecting and for the overdue rule — but its earlier receipts are
     not, so drawing it into a running balance would open on a debt the
     screen cannot account for. It stays on the collection picker. */
  const from = await getKv('statementFrom');
  return from
    ? all<CustomerBill>(
        'SELECT * FROM customer_bills WHERE customerId = ? AND (billDate IS NULL OR billDate >= ?) ORDER BY billDate ASC, id ASC',
        [id, from],
      )
    : all<CustomerBill>('SELECT * FROM customer_bills WHERE customerId = ? ORDER BY billDate ASC, id ASC', [id]);
}

/**
 * The ones with something still owed on them — what a collection is allocated
 * against.
 *
 * ITS OWN READ, and it did not need to be one until this window arrived. The
 * channel used to carry open bills and nothing else, so `customerBills` WAS
 * this list and the payment screen could read it directly. It carries settled
 * bills now, because the customer record grew a statement — and a settled bill
 * offered on the payment picker is a bill the salesman names, the server
 * refuses with `bill_settled`, and the refusal reads as the app being wrong.
 *
 * The balance rather than the status, deliberately: `status` is the office's
 * word for the bill and the balance is the arithmetic, and it is the
 * arithmetic the server validates the allocation against.
 */
/**
 * Who owes money, most first — what the payment screen offers before anything
 * is typed. A salesman opening "Collect payment" from the + button is almost
 * always standing in front of one of these, and a blank list waiting for a
 * name is a list he has to fill from memory. The office's own outstanding
 * figure, never one worked out on the phone.
 */
export async function customersOwing(limit = 20): Promise<Customer[]> {
  return all<Customer>(
    `SELECT * FROM customers WHERE coalesce(outstandingPaise, 0) > 0
      ORDER BY outstandingPaise DESC, name ASC LIMIT ?`,
    [limit],
  );
}

export async function openCustomerBills(id: string): Promise<CustomerBill[]> {
  /* NOT AN UNSTATED BILL. Its balance is the full amount only because nobody
     has said whether it is owed or paid (`paymentPosition`), and the office
     keeps it out of outstanding for that reason — so offering it to collect
     against would file money against a bill that may already be settled. */
  return all<CustomerBill>(
    `SELECT * FROM customer_bills
      WHERE customerId = ? AND coalesce(balancePaise, 0) > 0
        AND coalesce(paymentPosition, '') <> 'unstated'
      ORDER BY billDate ASC, id ASC`,
    [id],
  );
}

/**
 * The oldest day this handset holds a bill or a receipt for.
 *
 * Read off the rows themselves rather than from the window the server sent,
 * and the difference is the point: the office's boundary says what it stopped
 * SENDING, and this says what is actually here — which on a shop that has
 * bought from us for three months is three months, not thirteen. A screen
 * saying "everything since August 2025" over a list that starts in June is a
 * screen nobody trusts twice.
 *
 * Null where there is nothing, which the screen answers with its own sentence
 * rather than a date.
 */
export async function statementReach(id: string): Promise<string | null> {
  const row = await one<{ from: string | null }>(
    `SELECT min(d) AS "from" FROM (
       SELECT billDate AS d FROM customer_bills WHERE customerId = ? AND billDate IS NOT NULL
       UNION ALL
       SELECT receivedAt AS d FROM customer_payments WHERE customerId = ? AND receivedAt IS NOT NULL
     )`,
    [id, id],
  );
  return row?.from ?? null;
}

/** Whole days since a `YYYY-MM-DD`, or null when there is no date to count from. */
export function daysSince(date: string | null, today: string): number | null {
  if (!date) return null;
  const a = new Date(date + 'T00:00:00').getTime();
  const b = new Date(today + 'T00:00:00').getTime();
  return Math.max(0, Math.round((b - a) / 86_400_000));
}

export async function getCustomer(id: string): Promise<Customer | null> {
  return one<Customer>('SELECT * FROM customers WHERE id = ?', [id]);
}

/**
 * Customers with no coordinates.
 *
 * The brief requires these to be surfaced and countable: route optimisation
 * and visit validation both depend on coordinates, and if most of the book is
 * missing them then capturing them is an early field task rather than a
 * background nicety.
 */
export async function customersWithoutGps(): Promise<{ rows: Customer[]; total: number }> {
  /* Capped and counted like every other read of the book. Nothing calls this
     yet, which is exactly why the cap goes on now: 487 of the 1,076 shops on a
     real handset have no coordinate, so the screen this is waiting for would
     mount half the territory on its first render and freeze the app the way
     the pick list did. */
  const counted = await one<{ n: number }>(
    'SELECT COUNT(*) AS n FROM customers WHERE gpsLat IS NULL OR gpsLng IS NULL',
  );
  const rows = await all<Customer>(
    `SELECT * FROM customers
      WHERE gpsLat IS NULL OR gpsLng IS NULL
      ORDER BY name LIMIT ${CUSTOMER_PAGE}`,
  );
  return { rows, total: counted?.n ?? rows.length };
}

/**
 * FOLLOW-UPS OWED, counted by SHOP and from the latest visit only.
 *
 * The Home figure counted visits with a date of today or later — so a promise
 * one day late dropped out of it, which is the opposite of what a reminder is
 * for, and two visits to one shop counted twice. It also opened Tasks, which
 * does not list visit follow-ups at all, so the number could not be traced.
 * This counts shops whose latest visit set a date that is due or missed, and
 * the tile opens the Customers list on exactly that filter.
 */
export async function followUpsOwed(today: string): Promise<{ owed: number; missed: number; dueToday: number }> {
  const row = await one<{ owed: number; missed: number; dueToday: number }>(
    `SELECT COUNT(*) AS owed,
            COALESCE(SUM(CASE WHEN d < ? THEN 1 ELSE 0 END), 0) AS missed,
            COALESCE(SUM(CASE WHEN d = ? THEN 1 ELSE 0 END), 0) AS dueToday
       FROM (SELECT (SELECT v.nextFollowUpDate FROM visits v WHERE v.customerId = c.id
                      ORDER BY v.checkInAt DESC LIMIT 1) AS d
               FROM customers c)
      WHERE d IS NOT NULL AND d <= ?`,
    [today, today, today],
  );
  return { owed: row?.owed ?? 0, missed: row?.missed ?? 0, dueToday: row?.dueToday ?? 0 };
}

/**
 * What the book owes, in one figure and one count.
 *
 * The number on Home and the number on the collections list have to be the
 * same number, so both read this rather than each summing their own rows.
 */
export async function collectionDue(): Promise<{ totalPaise: number; customers: number }> {
  const row = await one<{ total: number; n: number }>(
    'SELECT COALESCE(SUM(outstandingPaise), 0) AS total, COUNT(*) AS n FROM customers WHERE outstandingPaise > 0',
  );
  return { totalPaise: row?.total ?? 0, customers: row?.n ?? 0 };
}

export type TimelineEvent = {
  id: string;
  customerId: string;
  eventType: string;
  sourceApp: string;
  sourceRecordId: string | null;
  occurredAt: number;
  actor: string | null;
  summary: string;
  meta: string | null;
};

/**
 * One stream, written by both apps.
 *
 * A telecaller's call from yesterday sits in here beside this morning's visit,
 * which is the entire reason the two apps share a table rather than each
 * keeping their own history.
 *
 * THE FILTER IS THE DATABASE'S, and `customerTimelineQuery` carries the whole
 * argument for why. It used to be a window of a hundred rows narrowed in the
 * screen, which answered "nothing" for a kind that simply was not in the
 * window — and the screen then said so as a fact. The cap is `TIMELINE_PAGE`
 * of the kind asked for, newest first, so a full page means there is older
 * history rather than none of this kind.
 */
export async function customerTimeline(customerId: string, filter = 'All'): Promise<TimelineEvent[]> {
  const q = customerTimelineQuery(customerId, filter);
  return all<TimelineEvent>(q.sql, q.params);
}

export async function competitorRecords(customerId: string) {
  return all<{
    id: string; competitorName: string; ratePaise: number | null; rateNote: string | null;
    creditTerms: string | null; delivery: string | null; strengths: string | null;
    weaknesses: string | null; capturedAt: number;
  }>('SELECT * FROM competitor_records WHERE customerId = ? ORDER BY capturedAt DESC', [customerId]);
}

/**
 * Writing down what was heard.
 *
 * The button above this used to toast "Name and rate is enough" and write
 * nothing — the form the salesman filled in went nowhere. This is the write
 * path that button was always missing.
 */
export async function recordCompetitor(args: {
  customerId: string;
  visitId?: string | null;
  competitorName: string;
  ratePaise: number | null;
  rateNote?: string | null;
  creditTerms?: string | null;
  delivery?: string | null;
  strengths?: string | null;
  weaknesses?: string | null;
}): Promise<string> {
  const base = await stamp('competitor');
  return insertAndQueue({
    table: 'competitor_records',
    entityType: 'competitor',
    dependsOn: args.visitId ? [args.visitId] : [],
    row: {
      ...base,
      customerId: args.customerId,
      visitId: args.visitId ?? null,
      competitorName: args.competitorName,
      ratePaise: args.ratePaise,
      rateNote: args.rateNote ?? null,
      creditTerms: args.creditTerms ?? null,
      delivery: args.delivery ?? null,
      strengths: args.strengths ?? null,
      weaknesses: args.weaknesses ?? null,
      capturedAt: Date.now(),
    },
  });
}


export async function searchProducts(query: string, limit = 20) {
  const like = `%${query.trim().toLowerCase()}%`;
  /* The SKU code is searched too, and an exact code comes first: "216" typed
     at a counter means Product 216, not every name with a 216 in it. */
  const code = query.trim().toLowerCase();
  return all<{ id: string; name: string; sku: string | null; packSize: string | null; cansPerBox: number | null; millilitresPerCan: number | null; sellingPricePaise: number | null; formulation: string | null; brand: string | null }>(
    `SELECT * FROM products
      WHERE active = 1 AND (lower(name) LIKE ? OR lower(COALESCE(formulation,'')) LIKE ? OR lower(COALESCE(brand,'')) LIKE ?
                            OR lower(COALESCE(sku,'')) LIKE ? OR lower(COALESCE(packSize,'')) LIKE ?)
      ORDER BY lower(COALESCE(sku,'')) = ? DESC, name LIMIT ?`,
    [like, like, like, like, like, code, limit],
  );
}

/* THE ORDER SCREEN'S SEARCH. Sample and lead pickers keep `searchProducts` above. */
export async function searchOrderProducts(query: string, limit = 250) {
  /* The whole catalogue on the phone, matched by the office's own rule: words
     in any order, pack size included, "500 ml" as "0.5 liter". An exact SKU
     code comes first: "216" typed at a counter means Product 216. */
  const code = query.trim().toLowerCase();
  const rows = await all<{ id: string; name: string; sku: string | null; packSize: string | null; cansPerBox: number | null; millilitresPerCan: number | null; sellingPricePaise: number | null; formulation: string | null; brand: string | null }>(
    `SELECT * FROM products WHERE active = 1 ORDER BY name`,
  );
  const exact = (r: (typeof rows)[number]) => (!!code && (r.sku ?? '').toLowerCase() === code ? 1 : 0);
  return rows
    .filter((r) => exact(r) || productMatches(code, `${r.name} ${r.formulation ?? ''} ${r.brand ?? ''} ${r.sku ?? ''} ${r.packSize ?? ''}`))
    .sort((x, y) => exact(y) - exact(x))
    .slice(0, limit);
}

/**
 * Full product records for a set of ids, for "reorder the last order" —
 * `order_lines` keeps only a name and a quantity, never the packing a fresh
 * line needs to derive boxes and litres from.
 */
/**
 * The SKU code for each product id, from the catalogue on the phone. Includes
 * retired products: an order line or a sample from last year still names the
 * product it was, and its code is still how somebody finds it.
 */
export async function skusFor(ids: string[]): Promise<Map<string, string>> {
  if (!ids.length) return new Map();
  const rows = await all<{ id: string; sku: string | null }>(
    `SELECT id, sku FROM products WHERE id IN (${ids.map(() => '?').join(',')})`,
    ids,
  );
  return new Map(rows.filter((r) => r.sku).map((r) => [r.id, r.sku as string]));
}

export async function productsByIds(ids: string[]) {
  if (!ids.length) return [];
  const marks = ids.map(() => '?').join(',');
  return all<{ id: string; name: string; sku: string | null; packSize: string | null; cansPerBox: number | null; millilitresPerCan: number | null; sellingPricePaise: number | null; formulation: string | null; brand: string | null }>(
    // Retired since the last order is not re-offered silently.
    `SELECT * FROM products WHERE active = 1 AND id IN (${marks})`,
    ids,
  );
}



/* ------------------------------------------------- who we bill for a shop */

export type BillingChoice = {
  id: string;
  name: string;
  /** Who serves this shop usually, from the arrangement the office recorded. */
  isPrimary: boolean;
  /**
   * Whether this account is on THIS handset.
   *
   * A billing party has to be a customer in the salesman's own book, because
   * that is the account whose credit limit, term and outstanding decide
   * whether the order can be taken at all. A distributor who belongs to
   * somebody else is still SHOWN — naming who bills the shop is useful even
   * when he cannot write the order — but it cannot be chosen, and the screen
   * says which of the two it is rather than leaving a row that does nothing.
   */
  onBook: boolean;
};

/**
 * Everybody this shop's order could be billed to, best first.
 *
 * THE SHOP ITSELF IS ALWAYS AN OPTION, including where it is marked third
 * party. That is deliberate: a shop we usually serve through a distributor
 * sometimes buys direct, and refusing to express that would make the salesman
 * either abandon the order or file it against a distributor who is not paying
 * for it. `account-types.ts` on the server says the same thing — a third-party
 * customer is still a customer underneath, which is exactly what lets us bill
 * one when it starts ordering.
 *
 * The ORDER of the list is the answer to "who usually": the primary
 * distributor first where there is one, then the others, then the shop itself
 * on a third-party account — and the shop first where it is not, because
 * billing whoever you are standing in front of is the ordinary case.
 */
export async function billingChoicesFor(customer: Customer): Promise<BillingChoice[]> {
  let arrangement: { id: string; name: string; isPrimary: boolean }[] = [];
  try {
    arrangement = JSON.parse(customer.distributors || '[]');
  } catch {
    /* A malformed blob must not take the order screen down with it: the shop
       itself is always billable, so the salesman is never stuck. */
    arrangement = [];
  }

  const ids = arrangement.map((d) => d.id);
  const onBook = new Set<string>();
  if (ids.length) {
    const rows = await all<{ id: string }>(
      `SELECT id FROM customers WHERE id IN (${ids.map(() => '?').join(',')})`,
      ids,
    );
    for (const r of rows) onBook.add(r.id);
  }

  const distributors: BillingChoice[] = arrangement.map((d) => ({
    id: d.id,
    name: d.name,
    isPrimary: Boolean(d.isPrimary),
    onBook: onBook.has(d.id),
  }));
  distributors.sort((a, b) => Number(b.isPrimary) - Number(a.isPrimary));

  const itself: BillingChoice = {
    id: customer.id,
    name: customer.name,
    isPrimary: false,
    // It is the customer whose screen we are on, so it is on the book by
    // definition — there is no way to reach here otherwise.
    onBook: true,
  };

  return customer.thirdParty ? [...distributors, itself] : [itself, ...distributors];
}


/**
 * Everybody on this handset we could put an invoice against.
 *
 * Direct customers only: a shop already marked as one we deliver to and do not
 * bill cannot be the one billed for another. Same rule the console's picker
 * enforces and the server checks again on the way in.
 */
/*
 * AND NOT A LEAD. A lead has never ordered and cannot hold anybody's invoice —
 * the server refuses a biller that is not `kind = 'customer'` — so offering
 * one here let a salesman pick it, take the order, and have both the shop and
 * the order refused hours later.
 */
const BILLABLE = `thirdParty = 0 AND COALESCE(kind, 'customer') = 'customer'
  AND NOT EXISTS (SELECT 1 FROM leads l WHERE l.id = customers.id AND l.archived = 0
    AND COALESCE(l.funnelStage, '') <> 'won' AND COALESCE(l.stage, '') <> 'Converted')`;

export async function billableCustomers(q?: string): Promise<Customer[]> {
  const term = (q ?? '').trim();
  if (!term) {
    return all<Customer>(`SELECT * FROM customers WHERE ${BILLABLE} ORDER BY name LIMIT 50`);
  }
  const like = `%${term}%`;
  return all<Customer>(
    `SELECT * FROM customers
      WHERE ${BILLABLE} AND (name LIKE ? OR city LIKE ? OR phone LIKE ?)
      ORDER BY name LIMIT 50`,
    [like, like, like],
  );
}

/* --------------------------------------- a shop opened standing inside it */

/**
 * A delivery shop that is not on the book yet.
 *
 * The case is a salesman in an outlet nobody has recorded, taking an order his
 * distributor will be invoiced for. Without this he either abandons the order
 * or files it as though the distributor received the goods, and where the
 * lorry actually went is lost — which is the very thing the delivery party
 * exists to record.
 *
 * IT IS WRITTEN LOCALLY FIRST and queued, like every other thing this app
 * creates. He is standing in a shop with no signal; the order that follows
 * depends on this row and goes out behind it.
 *
 * THE DUPLICATE IS NOT THIS FUNCTION'S PROBLEM, deliberately. Two salesmen
 * will type a shop's name two ways and neither is wrong, so the office decides
 * — the server writes a conflict against the phone number and somebody merges.
 * Refusing here would teach him to retype the name until it went through,
 * which is how three spellings of one shop get onto the book.
 */
export async function addFieldShop(args: {
  name: string;
  phone: string;
  city: string;
  contactPerson?: string | null;
  /** Who invoices it. Required — a shop we do not bill must say who does. */
  distributorCustomerId: string;
  /**
   * Their NAME, for the row this writes locally.
   *
   * The pull will send it again on the next sync, but that may be hours away
   * and the order he opened this shop to take is happening now — the order
   * screen reads the billing party's name out of this blob, and an empty one
   * would draw "Bill to" with nothing after it.
   */
  distributorName: string;
  gpsLat?: number | null;
  gpsLng?: number | null;
  /**
   * The state and district of the area he picked — the office files a village
   * its tree does not know under that district (`handleCustomerCreate`).
   * Optional: absent, the town is placed from its name as before.
   */
  state?: string | null;
  district?: string | null;
}): Promise<{ ok: true; customerId: string } | { ok: false; message: string }> {
  const name = args.name.trim();
  const phone = args.phone.trim();
  const city = args.city.trim();

  if (!name) return { ok: false, message: 'The shop needs a name.' };
  /* The town is NOT NULL on the office's side, and being refused at sync for a
     field he was never asked for is the worst way to find that out. */
  if (!city) return { ok: false, message: 'Which town is it in?' };
  if (phone.replace(/\D/g, '').length < 6) {
    return { ok: false, message: 'Add a working phone number, so the office can call them.' };
  }
  if (!args.distributorCustomerId) {
    return { ok: false, message: 'Say who is billed for this shop.' };
  }

  const customerId = newId('customer');
  const row = {
    id: customerId,
    name,
    /* Nobody named is nobody named. Filling the shop's own name in made every
       such row read "Sai Paints · Sai Paints · Nashik". */
    contactPerson: args.contactPerson?.trim() || null,
    phone,
    city,
    /* Marked and arranged in the same breath. A shop flagged as one we do not
       bill, with nobody recorded as billing it, is the row the office already
       has a tidying list for. */
    thirdParty: 1,
    distributors: JSON.stringify([
      { id: args.distributorCustomerId, name: args.distributorName, isPrimary: true },
    ]),
    /* WHERE HE IS STANDING, which is where the shop is — he opens one at its
       counter. It went up on the wire and was never written here, so the shop
       had no pin on his own phone until a pull brought the office's copy:
       missing from the map and Nearby, and a check-in with no radius to ask. */
    gpsLat: args.gpsLat ?? null,
    gpsLng: args.gpsLng ?? null,
    /* His own work until the office answers — the outbox writes its answer back
       here (`ENTITY_TABLE.customer`), so a refusal is on the card. */
    syncState: 'queued',
    /* Credit, health and outstanding are the office's to decide. A new account
       arrives with none of them rather than with a confident zero. */
    lastSyncedAt: 0,
  };

  await insertLocal('customers', row);

  await enqueue({
    entityType: 'customer',
    entityId: customerId,
    op: 'create',
    payload: {
      id: customerId,
      name,
      contactPerson: row.contactPerson,
      phone,
      city,
      thirdParty: true,
      distributorCustomerId: args.distributorCustomerId,
      gpsLat: args.gpsLat ?? undefined,
      gpsLng: args.gpsLng ?? undefined,
      state: args.state ?? undefined,
      district: args.district ?? undefined,
    },
  });

  return { ok: true, customerId };
}

/* ------------------------------------------------------- correcting a shop */

export type ShopEdit = {
  contactPerson?: string;
  phone?: string;
  /** Only for a shop with NO pin — see `editShop`. */
  pin?: { lat: number; lng: number; accuracyM: number };
};

/**
 * WHAT HE KNOWS BETTER THAN THE BOOK: who runs the shop, the number that
 * answers, and — where the shop has never been pinned — where it is.
 *
 * The office has accepted these on the wire all along (`handleCustomerEdit`);
 * nothing on the phone ever sent one, while two screens told him to "save a
 * location" he had no way to save.
 *
 * A PIN IS SET, NEVER MOVED, from here. A pinned shop's pin decides the
 * check-in radius, and letting the salesman move it from wherever he stands
 * would be the override AGENTS.md refuses — one edit and the radius never
 * refuses him there again. Moving a wrong pin is the request a refused
 * check-in already offers, answered by a manager. An unpinned shop is pinned
 * by the first check-in anyway; this is the same act without a visit.
 */
export async function editShop(customerId: string, edit: ShopEdit): Promise<{ ok: true } | { ok: false; message: string }> {
  const current = await one<{ gpsLat: number | null; gpsLng: number | null; serverUpdatedAt: number | null }>(
    'SELECT gpsLat, gpsLng, serverUpdatedAt FROM customers WHERE id = ?',
    [customerId],
  );
  if (!current) return { ok: false, message: 'That shop is not on this phone.' };

  /* WHICH COPY HE EDITED. The office keeps the losing version and tells whoever
     made it when a field edit lands on a row a desk changed since this phone's
     copy (`handleCustomerEdit`) — and it can only know that if the edit says
     which copy it was made against. Absent on a row pulled before the office
     sent its clock, which the office reads as "no base", as before. */
  const payload: Record<string, unknown> = { customerId };
  if (current.serverUpdatedAt != null) payload.baseUpdatedAt = current.serverUpdatedAt;
  const local: [string, unknown][] = [];
  if (edit.contactPerson !== undefined) {
    const v = edit.contactPerson.trim();
    payload.contactPerson = v;
    local.push(['contactPerson', v || null]);
  }
  if (edit.phone !== undefined) {
    const v = edit.phone.trim();
    if (v && v.replace(/\D/g, '').length < 6) return { ok: false, message: 'That phone number is too short.' };
    payload.phone = v;
    local.push(['phone', v || null]);
  }
  if (edit.pin) {
    if (current.gpsLat != null && current.gpsLng != null) {
      return { ok: false, message: 'This shop already has a pin. If it is wrong, say so when you check in.' };
    }
    payload.gpsLat = edit.pin.lat;
    payload.gpsLng = edit.pin.lng;
    payload.gpsAccuracyM = Math.round(edit.pin.accuracyM);
    local.push(['gpsLat', edit.pin.lat], ['gpsLng', edit.pin.lng], ['gpsAccuracyM', Math.round(edit.pin.accuracyM)]);
  }
  if (!local.length) return { ok: false, message: 'Nothing has changed.' };

  await run(
    `UPDATE customers SET ${local.map(([c]) => c + ' = ?').join(', ')}, syncState = 'queued', syncMessage = NULL WHERE id = ?`,
    [...local.map(([, v]) => v as string | number | null), customerId],
  );
  await enqueue({ entityType: 'customer', entityId: customerId, op: 'update', payload });
  return { ok: true };
}

/**
 * Why no order can be taken for this shop on this phone, or null. Only a shop
 * the office REFUSED to open — see `shop-refusal.ts`. A shop whose create is
 * merely still on its way is fine: the order waits behind it in the outbox.
 */
export async function shopOrderBlock(customerId: string, name: string): Promise<string | null> {
  const refused = await one<{ reason: string }>(SHOP_CREATE_REFUSED_SQL, [customerId]);
  return refused ? shopOrderRefusal(name, refused.reason) : null;
}
