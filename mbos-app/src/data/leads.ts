import { all, one, run } from '../db';
import { insertAndQueue, stamp, updateAndQueue } from './write';
import { DUPLICATE_REFUSAL_SQL, LEAD_CREATE_REFUSED_SQL, LEAD_SHOP_SQL, leadShopParams, leadVisitRefusal, type LeadShopInput } from './lead-shop';
import { getConfig } from './config';
import { isoDate } from '../lib/format';
import { wireNotes, wireSource } from '../lib/wire';
import {
  capStageOf,
  matchDuplicate,
  normaliseMobile,
  followUpRefusal,
  viewMatch,
  type DuplicateMatch,
  type LeadThresholds,
  type VisitCapThresholds,
} from '../engines/leads';
import {
  CONVERTED_LEAD,
  DUPLICATE_CUSTOMERS_SQL,
  DUPLICATE_LEADS_SQL,
  LEAD_PAGE,
  leadBookQuery,
  leadCountQuery,
  rungCountsQuery,
  type LeadBookFilter,
} from './lead-query';

export type { LeadBookFilter };
export { LEAD_PAGE };

/**
 * Leads — a shop that is not yet on the book.
 *
 * Two things make this module more than a list. The first is that a lead is
 * never deleted: Lost and Archived are both states it keeps sitting in, because
 * a shop that said no in March is exactly who somebody wants to find in
 * September. The second is the duplicate check, which reads customers as well
 * as leads — the number a salesman is about to type is quite often already
 * somebody's account, and the answer to that is to open the record rather than
 * refuse the save and leave him with nowhere to go.
 */

export type Lead = {
  id: string;
  name: string;
  company: string | null;
  mobile: string | null;
  city: string | null;
  source: string | null;
  estimatedPotentialPaise: number | null;
  assigneeId: string | null;
  stage: string;
  nextFollowUpDate: string | null;
  /** A JSON array of `{ at, text }`, oldest first. Appended, never replaced. */
  notes: string | null;
  convertedCustomerId: string | null;
  lostReason: string | null;
  archived: number;
  lastActivityDate: string | null;
  /**
   * Where the shop is. The server has sent these on every pull since leads
   * existed; this table had no columns for them until v13, so `upsert` dropped
   * both on arrival and every lead on every handset had a null place.
   */
  gpsLat: number | null;
  gpsLng: number | null;
  /**
   * Who runs the conversion once the lead is qualified. Information, not
   * ownership — the lead is still this salesman's to visit. The name is sent
   * with the id because the handset holds no user table to resolve one.
   */
  leadManagerId: string | null;
  leadManagerName: string | null;
  /**
   * Who raises this account's paperwork. The NAME beside the id, for the same
   * reason `leadManagerName` carries one: this phone holds no user table, so
   * an id alone can only say whether the seat is empty and never who holds it.
   * §7 gives the back office real work at several rungs, and "somebody at the
   * office is holding this" is a worse sentence than a name when there is one.
   */
  backOfficeAmName: string | null;
  /* §A and §C — what he learns in the shop. See the v14 migration for why
     consumption is in litres and not in cans. */
  address: string | null;
  customerType: string | null;
  gstin: string | null;
  requirement: string | null;
  monthlyVolumeLitres: number | null;
  decisionMaker: string | null;
  shopPhotoId: string | null;
  competitorName: string | null;
  /** As the office counts it. `visitsHere()` adds what has not synced yet. */
  visitCount: number;
  /**
   * Visits this phone has recorded and not yet sent — filled by the lead
   * book's own query and absent everywhere else, so the card can count the way
   * the visit screen counts (`visitsHere`) without a read per row.
   */
  pendingVisits?: number;
  /** Why it is not moving. Set for On hold, and for a Suspect kept past the cap. */
  holdReason: string | null;
  /**
   * When the lead was RAISED, as the office holds it. Epoch milliseconds.
   *
   * Deliberately NOT `clientCreatedAt` below, which is the moment this handset
   * first pulled the row: `upsertLeads` binds `now` into that column and its
   * `ON CONFLICT` clause never updates it, so on every lead the OFFICE raised
   * it says today — and says something different again after a reinstall. An
   * age drawn off it reads "today" on a four-year-old lead, which is why the
   * book drew days-on-this-rung instead and could not draw an age at all.
   *
   * Two facts, two columns. `clientCreatedAt` means exactly what it says for a
   * lead the salesman raised himself, and the outbox reasons about it.
   *
   * Null is a lead whose creation date has not arrived yet, which must read as
   * unknown rather than as raised the moment this phone pulled it.
   */
  createdAt: number | null;
  clientCreatedAt: number;
  syncState: string;

  /* ---------------------------------------------------------- the funnel
   *
   * Every one of these is a column on the row this app already had, so a lead
   * raised before the funnel existed reads back with them null — and null on
   * `salesType` is what `ladderFor()` calls the LEGACY ladder, which is the
   * six rungs this app shipped with. That is the whole reason the funnel could
   * land without a migration that moves rows: an old lead goes on climbing
   * exactly what it was climbing.
   *
   * `stage` above and `funnelStage` here are kept in step by `legacyStageFor`.
   * See the v13 migration for why there are two.
   */
  salesType: string | null;
  funnelStage: string | null;
  stageSince: string | null;

  /* `customerType`, `decisionMaker` and `gstin` are the same three facts the
     capture form above already declares, under exactly those names — one
     column each, not two. `monthlyLitres` and `competitor` are NOT: they are
     the wire's own words for what the office holds, and `openLeads` sends
     them under these names while the capture form writes the two beside them.
     See the funnel migration for why both pairs of columns are on the row. */
  monthlyLitres: number | null;
  competitor: string | null;
  requiredProductId: string | null;
  requiredProductName: string | null;
  contactPerson: string | null;
  creditDaysWanted: number | null;
  application: string | null;
  prospectReasonCode: string | null;

  /**
   * §11.6 — the BACK OFFICE's answer about the GST, never this phone's.
   *
   * `gstin` above is the number the salesman wrote down; this is whether
   * anybody checked it against the portal, which on the web is `validateGstin`
   * and is deliberately not the collector's to assert. It arrives on the pull
   * and is written by nothing here — 1, 0 and null all read as "the gate stays
   * shut" and only the office can make it 1. Null is this phone not having
   * heard yet, which is not the same fact as a refusal and must not be drawn
   * as one.
   */
  gstVerified: number | null;

  /** JSON, keyed by condition id. Read as a whole by the gate engine. */
  qualification: string | null;
  distributorProfile: string | null;

  nextAction: string | null;
  nextActionDate: string | null;
  nextActionOwnerId: string | null;
  nextActionOutcome: string | null;

  suspectDecidedAt: number | null;
  suspectIsProspect: number | null;
  suspectReasonCode: string | null;

  verifiedAt: number | null;
  /** A shop Prospect not yet submitted for the manager's verification. */
  submitHeld: number;
  /** The office's answer to "may I verify this"; null where it has not said. */
  canVerify: number | null;
  submittedAt: number | null;
  returnedAt: number | null;

  thirdParty: number;
  distributorCustomerId: string | null;
  distributorName: string | null;
  distributorSalesmanId: string | null;
  distributorSalesmanName: string | null;

  expectedOrderDate: string | null;
  expectedOrderValuePaise: number | null;
  /** §5.5 — the SIZE of the promise, in cans. A commitment is a date AND a
      quantity (Mahek's own answer), and a date alone is a forecast nobody can
      hold an order against. Cans because qualification has already demanded a
      product, so there IS a pack size — §L's litres argument is about capture,
      where there is not. */
  expectedOrderQuantityCans: number | null;
  /** What is in the way, as a CODE from `leads.orderBlockers`. Never a label:
      a stored label stops resolving the moment somebody rewords the list, and
      "how many did we lose on credit terms this quarter" is the question this
      exists to make askable. */
  expectedOrderBlockerCode: string | null;
  lostReasonCode: string | null;

  /* ------------------------------------------- the facts the gates read
   *
   * `engines/funnel/lead-gates.ts` is the server's file byte for byte, so this
   * app has known all twenty-three rungs and every condition on them since the
   * funnel shipped — and held none of the facts they turn on. An absent field
   * is `undefined`, `undefined >= 1` is false, and every rung above Negotiation
   * was shut behind a sentence a salesman could not act on: "There is no order
   * on this account yet", on a shop that had ordered three times.
   *
   * All of them are the OFFICE's, counted over the whole account. Nothing here
   * writes one, and a handset that counted its own orders would tell somebody a
   * rung was open and watch the save refuse it in different words.
   *
   * Null is this phone not having heard rather than a zero: the gate reads both
   * the same way, and only one of them is a fact worth putting on a screen.
   */
  countingOrderCount: number | null;
  deliveredOrderCount: number | null;
  confirmedPaymentCount: number | null;
  /** §23 — how many distributors invoice this shop. The gate asks how many. */
  distributorCount: number | null;
  /** §12 — the two steps, the terms and the signed agreement. Down only. */
  managementReviewApproved: number | null;
  distributorApprovalApproved: number | null;
  commercialTermsAgreed: number | null;
  agreementOnFile: number | null;
  /**
   * §5.3 — the day somebody last confirmed the four conversion figures, and
   * deliberately not a verdict about whether they are stale. The threshold is
   * `leads.figuresFreshDays`, which this phone already holds, so it answers
   * against its own clock rather than against the moment of a pull it may not
   * have had for a week.
   */
  figuresConfirmedAt: number | null;
  /** §5.3 — the sales manager's verdict. Only the two negative ones hold. */
  qualificationReview: string | null;
  /** §4.2 — who places the order, where that is not who approves it. */
  buyer: string | null;
  /* The office's own marks. `holdReasonCode` is the CODE behind the sentence in
     `holdReason` — a stored label stops resolving the day somebody rewords the
     list, and only a code can be counted. */
  priority: string | null;
  holdResumeDate: string | null;
  holdReasonCode: string | null;
  sourceDetail: string | null;
  /* §7 — what `roleAction` forks on, and the seat it resolves a vantage from. A
     commitment is a day AND a size, decided on the server so this phone cannot
     hold a second opinion about one lead. */
  hasCommitment: number | null;
  hasOrder: number | null;
  backOfficeAmId: string | null;
};

export type LeadNote = { at: number; text: string };

export type LeadResult<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      message: string;
      duplicate?: DuplicateMatch;
      /** What a shut gate still wants, one sentence each — present only when
          the refusal is a gate, so a screen can send him to fill it in. */
      missing?: string[];
    };

/* ------------------------------------------------------------------ reads */

/**
 * The list, in the order the work should be done.
 *
 * The statement is `leadBookQuery`, in `lead-query.ts`, so that it can be put
 * through a real SQLite by a test rather than only by a handset.
 */
export async function listLeads(filter: LeadBookFilter = {}, query = ''): Promise<Lead[]> {
  const q = leadBookQuery(filter, query);
  return all<Lead>(q.sql, q.params);
}

/**
 * One page of the book, and how many match. The list asks for these; the
 * whole-book `listLeads` above is for the callers that count or pick from it.
 * A later page reuses the first page's total rather than counting again.
 */
export async function listLeadsPage(
  filter: LeadBookFilter,
  query: string,
  offset: number,
  knownTotal?: number,
): Promise<{ rows: Lead[]; total: number; hasMore: boolean }> {
  const page = leadBookQuery(filter, query, { limit: LEAD_PAGE, offset });
  const rows = await all<Lead>(page.sql, page.params);
  let total = knownTotal;
  if (total == null) {
    const c = leadCountQuery(filter, query);
    total = (await one<{ n: number }>(c.sql, c.params))?.n ?? 0;
  }
  return { rows, total, hasMore: offset + rows.length < total };
}

/**
 * How many leads stand under each stage chip, over the same search and the
 * same "when". One COUNT per chip, each served by `idx_leads_book`; the counts
 * describe the book, not the picked chip, so picking one never zeroes the rest.
 */
export async function leadViewCounts(
  views: readonly LeadBookFilter['view'][],
  base: Omit<LeadBookFilter, 'view' | 'rung'>,
  query: string,
): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const view of views) {
    const c = leadCountQuery({ ...base, view }, query);
    out[view ?? 'all'] = (await one<{ n: number }>(c.sql, c.params))?.n ?? 0;
  }
  return out;
}

/** How many leads a search finds, without reading them. */
export async function countLeads(filter: LeadBookFilter, query: string): Promise<number> {
  const c = leadCountQuery(filter, query);
  return (await one<{ n: number }>(c.sql, c.params))?.n ?? 0;
}

/** The rungs under the picked band. The statement is `rungCountsQuery`. */
export async function rungsInBook(
  filter: LeadBookFilter,
  query = '',
): Promise<{ rung: string; count: number }[]> {
  const q = rungCountsQuery(filter, query);
  if (!q) return [];
  return all<{ rung: string; count: number }>(q.sql, q.params);
}

export async function getLead(id: string): Promise<Lead | null> {
  return one<Lead>('SELECT * FROM leads WHERE id = ?', [id]);
}

/** Still being worked — what the More screen counts on its row. */
export async function openLeadCount(): Promise<number> {
  /*
   * THE LAST READER OF THE SIX-WORD COLUMN, and it had to stop being one.
   *
   * It counted `stage NOT IN ('Converted','Lost')` — the legacy column, in the
   * legacy vocabulary. That was close enough while `legacyStageFor` kept the
   * two in step, and "close enough, kept in step by a function maintained
   * somewhere else" is exactly the shape that drifts: `Converted` was not even
   * offered as a chip until this release, so the column could already hold a
   * word no screen would show.
   *
   * `viewMatch` is the reading the whole book takes now — the chips, the badge
   * on the row and this badge on More — so a lead counted here as still being
   * worked is one the salesman can actually find when he taps it. That is the
   * only promise a badge makes, and two readings of "still open" is how it
   * comes to be broken.
   *
   * Both arms of the match are needed, exactly as they are on the book: a row
   * carries `funnelStage`, or the six-word column where nothing has ever sent
   * one. Dropping either loses half the leads.
   */
  const done = (['converted', 'lost'] as const).map(viewMatch);
  const clauses: string[] = [];
  const args: string[] = [];
  for (const m of done) {
    if (!m) continue;
    if (m.rungs.length) {
      clauses.push(`funnelStage IN (${m.rungs.map(() => '?').join(',')})`);
      args.push(...m.rungs);
    }
    if (m.legacy.length) {
      clauses.push(
        `(funnelStage IS NULL AND stage IN (${m.legacy.map(() => '?').join(',')}))`,
      );
      args.push(...m.legacy);
    }
  }

  const where = clauses.length ? ` AND NOT (${clauses.join(' OR ')})` : '';
  /* AND NOT CONVERTED BY THE CUSTOMER ROW either — `CONVERTED_LEAD` is the
     same rule the Customers "Leads" chip negates (`leadCustomerClause`), so a
     shop the office now invoices, or marked third party, is not counted here
     as still being worked while that chip has already moved it to Customers.
     The two can still differ by lost leads (a lead, not being worked) and by a
     lead row with no customers row (nothing for the chip to draw). */
  const row = await one<{ n: number }>(
    `SELECT COUNT(*) AS n FROM leads WHERE archived = 0${where} AND NOT ${CONVERTED_LEAD}`,
    args,
  );
  return row?.n ?? 0;
}


export function notesOf(lead: Pick<Lead, 'notes'>): LeadNote[] {
  if (!lead.notes) return [];
  try {
    const parsed: unknown = JSON.parse(lead.notes);
    return Array.isArray(parsed) ? (parsed as LeadNote[]) : [];
  } catch {
    /* A lead written before notes were a list still has its sentence, and a
       note nobody can read back is a note that was never taken. */
    return [{ at: 0, text: lead.notes }];
  }
}

/** The three thresholds the screens read, fetched together rather than three deep. */
export async function leadThresholds(): Promise<LeadThresholds> {
  const [staleDays, archiveDays, escalateAfterDays] = await Promise.all([
    getConfig<number>('mbos.leads.staleDays'),
    getConfig<number>('mbos.leads.archiveDays'),
    getConfig<number>('mbos.leads.escalateAfterDays'),
  ]);
  return { staleDays, archiveDays, escalateAfterDays };
}

/**
 * The two numbers the visit cap is measured in.
 *
 * Configuration, and the SAME two the server checks `decide` against — which
 * is what lets the rule live in two runtimes without a shared module. They
 * arrive on every pull with the rest of the `mbos.*` keys, so an office that
 * changes them changes both ends at once.
 */
export async function visitCapThresholds(): Promise<VisitCapThresholds> {
  const [visitsBeforeDecision, maxSuspectVisits] = await Promise.all([
    getConfig<number>('mbos.leads.visitsBeforeDecision'),
    getConfig<number>('mbos.leads.maxSuspectVisits'),
  ]);
  return { visitsBeforeDecision, maxSuspectVisits };
}

/**
 * Visits to this shop, counting the ones still in the outbox.
 *
 * The server's count plus anything this handset has recorded and not yet sent.
 * Without the second half a salesman who made visit two offline would be shown
 * "Visit 1 / 3" and asked for no decision on visit three — the cap would fire
 * one visit late, every time the phone was out of signal, which is exactly when
 * he is in the field.
 */
export async function visitsHere(leadId: string, serverCount: number): Promise<number> {
  const rows = await all<{ n: number }>(
    `SELECT COUNT(*) AS n FROM visits WHERE customerId = ? AND syncState <> 'synced'`,
    [leadId],
  );
  return serverCount + Number(rows[0]?.n ?? 0);
}

/**
 * Is this shop still a Suspect, and how many times have we been?
 *
 * Null for anything that is not a lead — which is most of the book, and the
 * answer the visit screen wants: a real customer is never asked to justify a
 * visit. A lead IS a `customers` row, so the visit screen holds the customer
 * and has to come here for the half that lives on the lead.
 *
 * The count is the office's plus whatever this handset has not managed to send,
 * because a salesman who made visit two in a market with no signal must still
 * be asked for a decision on visit three.
 */
export async function suspectFor(
  customerId: string,
): Promise<{ stage: string; visits: number } | null> {
  const row = await one<{
    stage: string;
    funnelStage: string | null;
    suspectDecidedAt: number | null;
    thirdParty: number | null;
    visitCount: number;
  }>(
    'SELECT stage, funnelStage, suspectDecidedAt, thirdParty, visitCount FROM leads WHERE id = ? AND archived = 0',
    [customerId],
  );
  if (!row) return null;
  /* `capStageOf`, not `row.stage` — see there for the Prospect that was asked
     to be decided all over again. */
  return { stage: capStageOf(row), visits: await visitsHere(customerId, row.visitCount ?? 0) };
}

/* ------------------------------------------------------------- duplicates */

/**
 * Whoever already has this number, customer or lead.
 *
 * Both books are read here rather than in the screen, so the answer is the
 * same whether it was asked before a save or by somebody checking. The
 * comparison is on the normalised number, because the same shop is written
 * three ways by three people and none of the strings match.
 */
export async function findDuplicate(mobile: string, exceptLeadId?: string): Promise<DuplicateMatch | null> {
  const wanted = normaliseMobile(mobile);
  if (wanted.length < 10) return null;

  /*
   * A LEAD IS A CUSTOMERS ROW TOO, so the customers half has to say which it
   * is. It did not, and every existing lead was reported as "This customer is
   * already in your list" — the wrong sentence for a shop he should be
   * opening on the funnel, not serving. `isLead` is the office's kind or a
   * live lead row, and never where the mark or the ledger settles it.
   *
   * A lead FILED AWAY is a lead too, and that is a reversal. Its row was left
   * out here, while the Customers list showed the same shop as a customer —
   * so the two disagreed about one shop, and a lost lead could be raised a
   * second time on the same number as though nobody had ever worked it. The
   * Customers list now labels it "Lost / filed lead" and opens the lead
   * record; this sends him to the same record, to bring it back.
   */
  /* ONE RULE with the Customers list: a live lead or a filed one is a lead
     (and opens the lead record), anything else is a customer — see
     `DUPLICATE_CUSTOMERS_SQL`. */
  const [customers, leads] = await Promise.all([
    all<{ id: string; name: string; phone: string | null; isLead: number; isFiled: number }>(DUPLICATE_CUSTOMERS_SQL),
    all<{ id: string; name: string; mobile: string | null; isFiled: number }>(DUPLICATE_LEADS_SQL),
  ]);

  /* The lead being edited is a customers row under the same id, so it is left
     out of BOTH halves — or it matches itself. */
  return matchDuplicate(
    wanted,
    customers.filter((c) => c.id !== exceptLeadId),
    leads.filter((l) => l.id !== exceptLeadId),
  );
}

/* ----------------------------------------------------------------- writes */

export async function createLead(args: {
  name: string;
  company?: string | null;
  mobile: string;
  city?: string | null;
  /* The locality, where the area he picked was a beat. */
  area?: string | null;
  /* The state the shop is in, from the area he picked. Not a column here — it
     travels to the office, which files the lead under it so that it lands in
     his territory (`handleLead`). */
  state?: string | null;
  /* The district, where the area he picked was a district chip — travels to
     the office so a town it has never heard of is filed under the district he
     picked rather than refused (`placeNewLead`). Not a column here. */
  district?: string | null;
  source?: string | null;
  /* WHAT "OTHER" HAS TO SAY, and it used to ride in the note.
     `customers.lead_source_detail` is the server's column and `handleLead`
     writes it; `leads.sourceDetail` is this phone's and the pull fills it.
     Nothing carried it UP, so the form prefixed the sentence onto the note to
     keep it from being lost — which put it where a person reads it and where
     no report can count it. This is the step between. */
  sourceDetail?: string | null;
  estimatedPotentialPaise?: number | null;
  assigneeId?: string | null;
  nextFollowUpDate?: string | null;
  note?: string | null;
  /* §A. All optional: a salesman who has a name and a number outside a closed
     shop must still be able to write the lead down. What he could not do
     before was come back and add the rest. */
  address?: string | null;
  customerType?: string | null;
  requirement?: string | null;
  monthlyVolumeLitres?: number | null;
  decisionMaker?: string | null;
  shopPhotoId?: string | null;
  competitorName?: string | null;
  /* The person, where the lead's name is the shop's — `customers.contact_person`
     at the far end. Not a column here: the row's `name` already carries it. */
  contactPerson?: string | null;
  /* Optional at capture; asked for at the qualify step whatever happens here. */
  gstin?: string | null;
  today?: string;
  /**
   * §2 — which of the three ladders this lead climbs.
   *
   * Asked FIRST on the form, before a name is typed, because it decides what
   * the rest of the funnel asks: a distributor answers thirty questions and a
   * shop answers twelve, and finding that out after the fact means going round
   * again. Optional here and nowhere else — a lead raised by the office, or by
   * a build of this app older than the funnel, has none, and `ladderFor(null)`
   * is the six rungs that has always meant.
   */
  salesType?: string | null;
}): Promise<LeadResult<string>> {
  const today = args.today ?? isoDate(new Date());

  const late = followUpRefusal(args.nextFollowUpDate ?? null, today);
  if (late) return { ok: false, message: late };

  const mobile = normaliseMobile(args.mobile);
  const duplicate = await findDuplicate(mobile);
  if (duplicate) {
    return {
      ok: false,
      duplicate,
      message:
        duplicate.kind === 'customer'
          ? duplicate.name + ' already has this number. This customer is already in your list.'
          : duplicate.filed
            ? duplicate.name + ' is a lost or filed lead on this number. Open it and bring it back rather than adding it again.'
            : duplicate.name + ' is already a lead on this number.',
    };
  }

  const base = await stamp('lead');
  /*
   * The freshest fix already known, which is almost always one the day's trail
   * took minutes ago — so this costs no battery and, more importantly, no
   * TIME. `whereNow()` never waits on the radio: a salesman outside a shop with
   * the customer waiting must not watch a spinner while the GPS settles, and a
   * lead with no pin is far better than a lead nobody wrote down.
   */
  const { whereNow } = await import('../native/where');
  const fix = await whereNow().catch(() => null);
  const notes: LeadNote[] = args.note?.trim() ? [{ at: Date.now(), text: args.note.trim() }] : [];

  /* Bound the way a visit binds its photographs: the shop front is shot while
     the shop is in front of you, so it begins life under the parent `pending`
     and is claimed the moment the record it belongs to exists. The server
     binds its own copy too (`bindMbosMedia`) — this is what makes the UPLOAD
     carry the right parent rather than relying on the fix-up afterwards. */
  const id = await insertAndQueue({
    table: 'leads',
    entityType: 'lead',
    /* This table's columns and the wire's fields are not the same words —
       PROTOCOL.md §4.1. `company`, a capitalised stage and notes as a list are
       ours; MahekOne reads `companyName`, a lower-case stage and one string.
       Every lead a salesman created was refused on all three at once — and
       then went on being refused on the fourth, the source, which this pass
       missed. */
    payloadExtras: {
      companyName: args.company?.trim() || undefined,
      /* A lead on a ladder is raised onto its FOOT, which is `suspect` on all
         three of them; one with no sales type is raised onto `new`, which is
         the foot of the legacy ladder and what this app has always sent. */
      stage: args.salesType ? 'suspect' : 'new',
      notes: wireNotes(notes),
      /* §2 — which ladder, sent FLAT rather than nested. `leadCreateSchema`
         names `salesType` at the top level and `safeParse` strips whatever it
         does not name, without a word: wrapped in a `funnel` object this
         arrived as nothing at all, and the lead was raised on the legacy
         ladder with the salesman's answer lost between the two ends. */
      salesType: args.salesType ?? undefined,
      /* WHERE HE IS STANDING, which is the whole of the lead map.
         `enqueue` already attaches a position to the sync ITEM — that records
         where the act happened. This is different and both are wanted: this is
         where the SHOP is, and it goes on the customer row, where a pin is
         read from. A lead captured at the shop door has them equal; one typed
         up in the evening has an activity location and no shop pin, which is
         the honest answer rather than a guess. */
      gpsLat: fix?.lat ?? undefined,
      gpsLng: fix?.lng ?? undefined,
      address: args.address?.trim() || undefined,
      customerType: args.customerType ?? undefined,
      requirement: args.requirement?.trim() || undefined,
      monthlyVolumeLitres: args.monthlyVolumeLitres ?? undefined,
      decisionMaker: args.decisionMaker?.trim() || undefined,
      /* The fourth of the four, and the one that outlived the fix above: the
         source went out as the salesman's own word against an enum that only
         ever held codes, so every lead was still refused after the other three
         were mended. See `wireSource`. */
      source: wireSource(args.source),
      sourceDetail: args.sourceDetail?.trim() || undefined,
      state: args.state?.trim() || undefined,
      district: args.district?.trim() || undefined,
      contactPerson: args.contactPerson?.trim() || undefined,
    },
    row: {
      ...base,
      name: args.name.trim(),
      company: args.company?.trim() || null,
      mobile: mobile || null,
      city: args.city?.trim() || null,
      area: args.area?.trim() || null,
      source: args.source ?? null,
      sourceDetail: args.sourceDetail?.trim() || null,
      estimatedPotentialPaise: args.estimatedPotentialPaise ?? null,
      assigneeId: args.assigneeId ?? null,
      salesType: args.salesType ?? null,
      funnelStage: args.salesType ? 'suspect' : null,
      stageSince: today,
      /* The six-word column the chips and `leadAlert` read. A suspect is a
         lead nobody has been to see yet, which is what New has always meant
         here — `legacyStageFor` is what keeps the two in step from now on. */
      stage: 'New',
      nextFollowUpDate: args.nextFollowUpDate ?? null,
      notes,
      archived: 0,
      address: args.address?.trim() || null,
      customerType: args.customerType ?? null,
      gstin: args.gstin?.trim() || null,
      requirement: args.requirement?.trim() || null,
      monthlyVolumeLitres: args.monthlyVolumeLitres ?? null,
      decisionMaker: args.decisionMaker?.trim() || null,
      shopPhotoId: args.shopPhotoId ?? null,
      competitorName: args.competitorName?.trim() || null,
      visitCount: 0,
      holdReason: null,
      gpsLat: fix?.lat ?? null,
      gpsLng: fix?.lng ?? null,
      leadManagerId: null,
      leadManagerName: null,
      /* Staleness is measured from here, so it starts today rather than null —
         a lead created this morning has not gone quiet. */
      lastActivityDate: today,
    },
  });

  if (args.shopPhotoId) {
    await run('UPDATE media_queue SET parentId = ? WHERE id = ?', [id, args.shopPhotoId]);
  }

  await ensureLeadShop({
    id,
    name: args.name,
    company: args.company ?? null,
    contactPerson: args.contactPerson ?? null,
    mobile: mobile || null,
    city: args.city ?? null,
    area: args.area ?? null,
    customerType: args.customerType ?? null,
    gpsLat: fix?.lat ?? null,
    gpsLng: fix?.lng ?? null,
  });

  return { ok: true, value: id };
}

/** Write the lead's shop row on this phone — see `lead-shop.ts`. */
export async function ensureLeadShop(l: LeadShopInput): Promise<void> {
  await run(LEAD_SHOP_SQL, leadShopParams(l));
}

export { leadVisitRefusal };

/** Read off the outbox, not the row: an edit re-queues the row and would wipe the refusal. */
export async function leadCreateRefused(id: string): Promise<boolean> {
  return !!(await one<{ refused: number }>(LEAD_CREATE_REFUSED_SQL, [id]));
}

/**
 * The shop the office meant when it refused this lead as a duplicate, where
 * it is on this phone — so the refusal can open it. Null for any other refusal,
 * or where the shop it names has not reached this phone.
 */
export async function shopThatRefusedLead(id: string, mobile: string | null): Promise<DuplicateMatch | null> {
  const refusal = await one<{ code: string | null }>(DUPLICATE_REFUSAL_SQL, [id]);
  if (refusal?.code !== 'duplicate' || !mobile) return null;
  return findDuplicate(mobile, id);
}

/* `setStage` was here — the six-word ladder's own move, written before the
   funnel and called by nothing since `advanceStage` and `markLost` replaced it.
   It survived only because `reachable.test.ts` matches names, and the sign-in
   screen happens to have a state setter called `setStage`. Deleted, with
   `stageRefusal` behind it, rather than left looking like a second way in. */

/** A sentence somebody typed about this shop. Appended; nothing overwrites. */
export async function addNote(id: string, text: string, today = isoDate(new Date())): Promise<LeadResult<null>> {
  const said = text.trim();
  if (!said) return { ok: false, message: 'Nothing to save yet.' };

  const lead = await getLead(id);
  if (!lead) return { ok: false, message: 'That lead is no longer on this phone.' };

  const notes = notesOf(lead);
  notes.push({ at: Date.now(), text: said });

  await updateAndQueue({
    table: 'leads',
    entityType: 'lead',
    id,
    patch: { notes, lastActivityDate: today },
    payloadExtras: { notes: wireNotes(notes) },
  });
  return { ok: true, value: null };
}

/* `setFollowUp` was here, behind the record's own "Next follow-up on" picker.
   The picker is gone — `setNextAction` already makes the next action's day the
   follow-up day, and a second control setting one date without the other is
   how the two came apart — and nothing else called it. */

/**
 * Out of the way, not gone.
 *
 * Archiving is a filter on every read in this module, so the record keeps its
 * notes, its stage and its reason and comes back the moment somebody looks for
 * it. Nothing here deletes a row.
 */
export async function setArchived(id: string, archived: boolean, today = isoDate(new Date())): Promise<void> {
  await updateAndQueue({
    table: 'leads',
    entityType: 'lead',
    id,
    patch: { archived, lastActivityDate: today },
  });
}

/**
 * Bump the clock on a lead.
 *
 * Staleness, the archive prompt and the untouched-lead escalation are all
 * measured from `lastActivityDate`, so anything that counts as working the
 * lead has to move it. The stage and note paths call this for themselves;
 * this is for everything else — a call placed, a visit made.
 */
export async function touchLead(id: string, today = isoDate(new Date())): Promise<void> {
  await updateAndQueue({
    table: 'leads',
    entityType: 'lead',
    id,
    patch: { lastActivityDate: today },
  });
}

/* ---------------------------------------------------------------- convert */

/*
 * `convertToCustomer` was here, and it is DELETED rather than fixed.
 *
 * It was offered on every live lead, a Suspect included, so one tap stepped
 * over every rung §28 exists to hold — and it minted a customer under a fresh
 * id this handset made up, while the office promoted the EXISTING lead row and
 * answered with the lead's own id, which nothing here read. So the customer
 * the salesman was sent to take orders from existed on his phone and nowhere
 * else: every order and visit against it was refused as "not on MahekOne", and
 * the lead update waiting behind it could retry for ever.
 *
 * Nothing replaces it, because nothing needs to. A lead takes an order as it
 * stands, the office turns it into a customer on that order, and the ladder
 * carries its own `first_order`, `second_order` and `customer` rungs for what
 * the relationship has become. A button that does the same thing by skipping
 * the gates is the one way round them.
 */
