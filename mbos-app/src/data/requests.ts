import { all, newId, one, run } from '../db';
import { insertAndQueue, stamp, updateAndQueue } from './write';
import { leaveDays, overlaps, balanceAfter, type LeaveCalendar } from '../engines/leave';
import { isoDate } from '../lib/format';
import { wireComplaintCategory } from '../lib/wire';
import type { ClaimedLine } from './travel';
import type { ExpenseKind } from '../engines/generated/expense-policy';

/**
 * The things that need somebody's permission: expenses, leave, samples.
 *
 * All three go through ONE approval engine rather than three. An approval is a
 * record of its own, and the subject's state is derived from it — an expense is
 * approved because its approval says so, never because something set a flag on
 * the expense. Six kinds of approval with six sets of rules is how one of them
 * ends up more generous than the others without anybody deciding that.
 */

export type ApprovalType =
  | 'order_over_credit' | 'order_over_threshold' | 'expense_claim'
  | 'leave' | 'tour' | 'sample' | 'attendance_regularisation' | 'out_of_territory'
  | 'territory';

/**
 * Ask somebody in the office to say yes.
 *
 * This used to write the row and stop. It marked itself `queued`, which is the
 * word this app uses for "on its way", and it was on its way nowhere: a
 * salesman standing in a shop over his credit limit was waiting on a request
 * that existed on his own handset and no server had ever heard of. It goes out
 * like every other write now.
 *
 * `dependsOn` is the subject. An approval that overtook the expense or the
 * leave request it is about would reach the office naming a record nobody
 * could open.
 */
export async function raiseApproval(args: {
  type: ApprovalType;
  subjectType: string;
  subjectId: string;
  reason: string;
  deviceId: string;
  /** Raised from inside the subject's own save transaction (an order). */
  inTransaction?: boolean;
}): Promise<string> {
  return insertAndQueue({
    inTransaction: args.inTransaction,
    table: 'approvals',
    entityType: 'approval',
    dependsOn: [args.subjectId],
    row: {
      id: newId('approval'),
      type: args.type,
      subjectType: args.subjectType,
      subjectId: args.subjectId,
      reason: args.reason,
      requestedAt: Date.now(),
      state: 'pending',
      clientCreatedAt: Date.now(),
      deviceId: args.deviceId,
      syncState: 'queued',
    },
  });
}

/* ------------------------------------------------------------- expenses */

export type Expense = {
  id: string; spentOn: string; category: string; amountPaise: number;
  /**
   * The PRECISE kind the policy prices on, as opposed to the legacy four-value
   * `category` beside it. The column has been written by `claimExpense` since
   * the policy module landed and this type never named it, so the one screen
   * that reopens a claim had to fall back to the category — and `travel` is
   * the category `local_transport` is stored under, so correcting a rejected
   * auto fare silently resent it as something else. Null on rows written
   * before the column existed.
   */
  kind: string | null;
  billPhotoId: string | null; remarks: string | null; state: string;
  approvedAmountPaise: number | null; rejectionReason: string | null; syncState: string;
  /**
   * 1 where the OFFICE wrote this line from his punches and trips — the meal
   * and kilometre allowances. He never logged it, so it is never offered back
   * to him to fix, and it never waits for anybody: it is his by the work log.
   */
  allowance: number;
  /** What his manager said on the decision — a part approval has a reason too. */
  decisionNote: string | null;
};

/**
 * What this handset holds, newest first.
 *
 * **CAPPED WHERE A SCREEN ASKS FOR A CAP, and the screen says what it is a
 * slice of.** Every claim ever made was selected and mounted at once inside the
 * Expenses screen's single ScrollView — at two claims a day that is some seven
 * hundred rows of five `Text` nodes each after a year, with no paging and no
 * filter, and the claim somebody is looking for is the newest one anyway.
 *
 * The limit is OPTIONAL rather than a default, because `more.tsx` counts the
 * pending claims off the whole list for a badge and a cap there would quietly
 * undercount it. A capped caller reads its totals from `expenseTotals` instead,
 * which is SQL over every row — a figure derived from a slice is a figure that
 * silently shrinks as the slice ages out.
 *
 * `clientCreatedAt` is the tiebreaker: `spentOn` is a DATE, so a day with three
 * claims on it has three rows the planner may order however it likes, and two
 * of them can swap places between one read and the next.
 */
export async function listExpenses(limit?: number): Promise<Expense[]> {
  return limit == null
    ? all<Expense>('SELECT * FROM expenses ORDER BY spentOn DESC, clientCreatedAt DESC')
    : all<Expense>('SELECT * FROM expenses ORDER BY spentOn DESC, clientCreatedAt DESC LIMIT ?', [limit]);
}

/**
 * The figures a capped list cannot answer for itself.
 *
 * "₹4,200 waiting on your manager" is a statement about the whole book, and
 * reading it off the rows the screen happens to be holding would drop an
 * expense that has been waiting for two months — the one most worth chasing —
 * out of the total the moment it fell past the window.
 *
 * `month` is `YYYY-MM`, the screen's own month, so the clock is read once by
 * the caller rather than here.
 */
export async function expenseTotals(month: string): Promise<{
  count: number;
  pendingCount: number;
  pendingPaise: number;
  approvedMonthPaise: number;
  allowanceMonthPaise: number;
}> {
  const row = await one<{ n: number; pn: number; pending: number; approved: number; allowances: number }>(
    `SELECT count(*) AS n,
            COALESCE(SUM(CASE WHEN allowance = 0 AND state = 'Pending' THEN 1 ELSE 0 END), 0) AS pn,
            COALESCE(SUM(CASE WHEN allowance = 0 AND state = 'Pending' THEN amountPaise ELSE 0 END), 0) AS pending,
            COALESCE(SUM(CASE WHEN allowance = 0 AND state = 'Approved' AND substr(spentOn, 1, 7) = ?
                              THEN COALESCE(approvedAmountPaise, amountPaise) ELSE 0 END), 0) AS approved,
            COALESCE(SUM(CASE WHEN allowance = 1 AND substr(spentOn, 1, 7) = ?
                              THEN amountPaise ELSE 0 END), 0) AS allowances
       FROM expenses`,
    [month, month],
  );
  return {
    count: row?.n ?? 0,
    pendingCount: row?.pn ?? 0,
    pendingPaise: row?.pending ?? 0,
    approvedMonthPaise: row?.approved ?? 0,
    allowanceMonthPaise: row?.allowances ?? 0,
  };
}

/**
 * The claims already standing on one day, for pricing what a new one earns.
 *
 * `listExpenses` cannot answer this and should not be made to: it is the whole
 * list this handset holds, newest first, and its type does not carry `kind` —
 * which is the column the policy actually prices on, and the one place
 * `category` is not a synonym for it, since `local_transport` is stored under
 * the category `travel`. A day priced off the category puts every auto fare
 * under the wrong cap.
 *
 * **A REFUSED CLAIM EATS NO HEADROOM.** The office turned it down, it will pay
 * nothing, and counting it would tell a salesman he has less left today than he
 * has — the same failure the day's headroom exists to fix, pointing the other
 * way. It matters most on the one screen that reopens a refused line:
 * correcting a ₹300 claim writes a NEW row rather than editing the old one, so
 * a rejected ₹300 counted here would read as ₹300 already spent the moment he
 * opened it to put it right.
 */
/**
 * WHETHER THE APP RECORDED A TRIP ON THIS DAY — a leg with a start and an
 * end, a typed distance or two odometer readings. "Bills OR travel logs": the
 * policy may accept that as the proof for a travel claim (`travelLogCounts`),
 * and the claim sheet asked for a bill regardless.
 */
export async function recordedTripOn(spentOn: string): Promise<boolean> {
  const row = await one<{ n: number }>(
    `SELECT COUNT(*) AS n FROM travel_legs
      WHERE day = ?
        AND ((startedAt IS NOT NULL AND endedAt IS NOT NULL AND endedAt > startedAt)
             OR COALESCE(manualMetres, 0) > 0
             OR COALESCE(odometerEndKm, 0) > COALESCE(odometerStartKm, 0))`,
    [spentOn],
  );
  return (row?.n ?? 0) > 0;
}

export async function expensesOn(spentOn: string): Promise<ClaimedLine[]> {
  const rows = await all<{
    id: string;
    kind: string | null;
    category: string;
    amountPaise: number;
    billPhotoId: string | null;
  }>(
    /* What HE logged. An allowance is not a claim against a cap: the meal
       allowance is `food` too, and counting it would tell him his food bills
       had no room left on a day the policy pays both. */
    `SELECT id, kind, category, amountPaise, billPhotoId FROM expenses
      WHERE spentOn = ? AND state <> 'Rejected' AND allowance = 0`,
    [spentOn],
  );
  return rows.map((r) => ({
    id: r.id,
    kind: ((r.kind ?? r.category) as ExpenseKind) ?? 'other',
    claimedPaise: r.amountPaise,
    hasProof: r.billPhotoId != null,
  }));
}

/**
 * The claim is recorded, whatever it is worth. That part never changed: the
 * salesman spent the money, and refusing to record it does not unspend it, it
 * just means nobody finds out.
 *
 * What this no longer does is work out whether he is over. It used to read
 * `mbos.expenses.categoryCapsPaise` and sum the CALENDAR MONTH against it — a
 * third reading of a key the registry called a daily cap and the server read
 * per claim — and return an `overCap` flag the screen turned into a sentence.
 * The policy is the one authority on what a claim is worth now, and
 * `engines/claim-preview.ts` asks it the same question the office will,
 * against the right DAY and against what is already standing on that day. This
 * function writes the row; the screen that called it already knows the answer.
 */
export async function claimExpense(args: {
  userId: string;
  spentOn: string;
  /**
   * The LEGACY enum the column has always held: travel, food, lodging, other.
   *
   * `kind` below is the precise one the policy prices on, and the two are
   * deliberately separate. `local_transport` is a kind and is NOT a category —
   * `mbos_expense_category` has four values and the server refuses anything
   * else, so sending a kind here would have every auto fare rejected with
   * "invalid category", which is a refusal the salesman cannot act on.
   */
  category: string;
  /** travel | food | lodging | local_transport | other. Defaults to the category. */
  kind?: string;
  amountPaise: number;
  billPhotoId: string | null;
  /**
   * Every file behind the claim, the bill first. `billPhotoId` is kept as the
   * first of them for the local row and for an office that reads one column.
   */
  attachmentIds?: string[];
  remarks: string;
  /** Who it was paid to, and the bill number. What a duplicate is caught on. */
  vendorName?: string | null;
  billNumber?: string | null;
  /** Requirement 43 — why he is claiming something he knows is over. */
  exceptionReason?: string | null;
}): Promise<{ expenseId: string }> {
  const base = await stamp('expense');

  /* Every claim belongs to a DAY. It is what the meal allowance is worked out
     from, what the summary totals and what the office locks — a line floating
     free of one is a line no daily total can ever include. Opening the day is
     idempotent, so claiming an expense on a day nobody opened opens it. */
  const { openDay } = await import('./travel');
  const expenseDayId = await openDay({ userId: args.userId, day: args.spentOn });

  const id = await insertAndQueue({
    table: 'expenses',
    entityType: 'expense',
    row: {
      ...base,
      userId: args.userId,
      spentOn: args.spentOn,
      category: args.category,
      amountPaise: args.amountPaise,
      billPhotoId: args.billPhotoId,
      remarks: args.remarks,
      state: 'Pending',
      kind: args.kind ?? args.category,
      expenseDayId,
      vendorName: args.vendorName ?? null,
      billNumber: args.billNumber ?? null,
      exceptionReason: args.exceptionReason ?? null,
    },
    /* `spentOn` and `remarks` are this table's words; MahekOne reads
       `expenseDate` and `description`, and the first of them is REQUIRED — so
       every claim made in the field was refused for want of a date it was
       carrying all along. PROTOCOL.md §4.1. */
    payloadExtras: {
      expenseDate: args.spentOn,
      description: args.remarks || undefined,
      kind: args.kind ?? args.category,
      expenseDayId,
      vendorName: args.vendorName ?? undefined,
      billNumber: args.billNumber ?? undefined,
      exceptionReason: args.exceptionReason ?? undefined,
      attachmentIds: args.attachmentIds?.length ? args.attachmentIds : undefined,
    },
    /* The day has to reach the office first, or the line arrives naming a day
       that is not there yet. PROTOCOL.md §3. */
    dependsOn: [expenseDayId],
  });

  /* Every file, not only the first: each was queued as `pending` when it was
     picked, and one left behind uploads parented to nothing. The server binds
     them too, for the ones that went up before this claim existed. */
  const files = [...new Set([...(args.billPhotoId ? [args.billPhotoId] : []), ...(args.attachmentIds ?? [])])];
  for (const mediaId of files) {
    await run('UPDATE media_queue SET parentId = ? WHERE id = ?', [id, mediaId]);
  }
  await raiseApproval({
    type: 'expense_claim',
    subjectType: 'expense',
    subjectId: id,
    reason: args.remarks,
    deviceId: base.deviceId,
  });

  return { expenseId: id };
}

/* ---------------------------------------------------------------- leave */

export type LeaveRequest = {
  id: string; kind: string; fromDate: string; toDate: string; halfDay: string | null;
  days: number; reason: string; state: string; lossOfPay: number; syncState: string;
  /** What the office or the phone said about sending it, where it did not go. */
  syncMessage?: string | null;
  clientCreatedAt: number;
  /** Who decided it, when, and what they said — off the approval, once there is one. */
  approverName: string | null; decidedAt: number | null; decisionNote: string | null;
};

const DECIDED = `approvals a WHERE a.subjectType = 'leave' AND a.subjectId = l.id AND a.state <> 'pending' ORDER BY a.decidedAt DESC`;

/** His requests, newest first, each with the decision on it where one has been made. */
export async function listLeave(): Promise<LeaveRequest[]> {
  return all<LeaveRequest>(
    /* Subqueries rather than a join: a request can carry more than one
       approval row, and a join would list it once per row. */
    `SELECT l.*,
            (SELECT a.approverName FROM ${DECIDED} LIMIT 1) AS approverName,
            (SELECT a.decidedAt FROM ${DECIDED} LIMIT 1) AS decidedAt,
            (SELECT a.decisionNote FROM ${DECIDED} LIMIT 1) AS decisionNote
       FROM leave_requests l
      ORDER BY l.clientCreatedAt DESC`,
  );
}

export async function leaveBalances() {
  return all<{ kind: string; entitled: number; used: number; available: number }>('SELECT * FROM leave_balances');
}

/**
 * THE OFFICE'S WORKING WEEK AND ITS HOLIDAYS, for counting leave the way the
 * office debits it.
 *
 * HIS holidays only — the rows the office marks `universal`, which since
 * holidays carry a level means "this one reaches you": company-wide, his
 * state, district, city or area, or given to him by name. It is the reading
 * `leaveCalendarFor` takes on the server, so the count on the form is the
 * count the office debits. `workingDay.workingDays` rides down on the pull;
 * Monday to Saturday is the company default if it has not arrived yet.
 */
export async function leaveCalendar(): Promise<LeaveCalendar> {
  const { getConfig } = await import('./config');
  const workingDays = await getConfig<number[]>('workingDay.workingDays', [1, 2, 3, 4, 5, 6]);
  const rows = await all<{ onDate: string }>('SELECT onDate FROM holidays WHERE universal = 1');
  return {
    workingDays: Array.isArray(workingDays) && workingDays.length ? workingDays : [1, 2, 3, 4, 5, 6],
    holidays: new Set(rows.map((r) => r.onDate)),
  };
}

/**
 * Applying for leave.
 *
 * Overlapping requests are BLOCKED, and checked against both pending and
 * approved — a second request for a day already asked for is not a second day
 * off, it is a mistake that quietly doubles a deduction.
 */
export async function applyForLeave(args: {
  userId: string;
  kind: string;
  span: 'half' | 'one' | 'many';
  fromDate: string;
  toDate: string | null;
  half: 'Morning' | 'Afternoon' | null;
  reason: string;
}): Promise<{ ok: true; id: string; unpaidSentence: string | null } | { ok: false; message: string }> {
  const existing = await all<LeaveRequest>(
    `SELECT * FROM leave_requests WHERE state IN ('Pending','Approved')`,
  );

  const span = {
    span: args.span === 'many' ? ('range' as const) : ('single' as const),
    from: args.fromDate,
    to: args.toDate ?? args.fromDate,
    half: args.half ? (args.half === 'Morning' ? ('first_half' as const) : ('second_half' as const)) : null,
  };

  const counted = leaveDays(span, await leaveCalendar());
  /* NOTHING TO TAKE is refused here, in the office's own words, rather than
     queued for the office to refuse an hour later. */
  if (counted.days <= 0) return { ok: false, message: `${counted.sentence} Nothing was saved.` };
  const { days } = counted;

  /* Pending counts as well as approved — two requests for the same week sit in
     the same inbox and get approved separately by somebody reading them one at
     a time. */
  const clash = overlaps(
    span,
    existing.map((e) => ({ id: e.id, from: e.fromDate, to: e.toDate, status: e.state })),
    ['Pending', 'Approved'],
  );
  if (clash.blocked) {
    return { ok: false, message: clash.sentence };
  }

  const balances = await leaveBalances();
  const entitlement = balances.find((b) => b.kind.toLowerCase() === args.kind.toLowerCase());
  const after = balanceAfter(days, { balanceDays: entitlement?.available ?? 0, kind: args.kind });

  const base = await stamp('leave');
  const id = await insertAndQueue({
    table: 'leave_requests',
    entityType: 'leave',
    /* Asking for leave is paperwork and often done from home. Pinning a
       location to it records where somebody lives, to answer nothing. */
    location: false,
    row: {
      ...base,
      userId: args.userId,
      kind: args.kind,
      fromDate: args.fromDate,
      toDate: args.toDate ?? args.fromDate,
      halfDay: args.half,
      days,
      reason: args.reason,
      state: 'Pending',
      lossOfPay: after.unpaidDays > 0,
      /* What the balance was when it was asked for, so a later recompute
         cannot rewrite what the person was told at the time. */
      balanceSnapshot: entitlement ?? null,
    },
  });

  await raiseApproval({ type: 'leave', subjectType: 'leave', subjectId: id, reason: args.reason, deviceId: base.deviceId });
  return { ok: true, id, unpaidSentence: after.unpaidSentence || null };
}

/* --------------------------------------------------------------- tours */

export type Tour = {
  id: string; userId: string; startDate: string; endDate: string;
  cities: string; purpose: string | null; estimatedCostPaise: number | null;
  notes: string | null; state: string; decisionNote: string | null; syncState: string;
  /** JSON `[{ date, city }]` — where he sleeps the night of each date. */
  nights: string | null;
  travelMode: string | null;
  /** The last day actually on tour, where he came home early. */
  endedOn: string | null;
  /** The advance APPROVED; `estimatedCostPaise` is the advance asked. */
  advancePaise: number | null;
};

export async function listTours(): Promise<Tour[]> {
  return all<Tour>('SELECT * FROM tours ORDER BY startDate DESC');
}

/**
 * Asking to work away from the usual beat for several days.
 *
 * The same shape as `applyForLeave` one level up: the record is written
 * first, pending, and `raiseApproval` is the separate item that actually
 * asks the office to decide it — the sync dispatcher refuses to let a
 * handset approve its own request, so the two have to stay two writes.
 */
export async function requestTour(args: {
  userId: string;
  startDate: string;
  endDate: string;
  cities: string[];
  purpose: string;
  /** The advance he needs, in paise — the office approves this or less. */
  estimatedCostPaise: number | null;
  notes?: string;
  /** Where he sleeps each night, `[{ date, city }]`. */
  nights?: { date: string; city: string }[];
  /** The trip's travel mode key, if he said. */
  travelMode?: string | null;
  /** He is leaving now, with no request made: meals wait for approval. */
  startedAt?: number | null;
}): Promise<{ ok: true; id: string } | { ok: false; message: string }> {
  if (args.endDate < args.startDate) {
    return { ok: false, message: 'The end date is before the start date.' };
  }

  const base = await stamp('tour');
  const id = await insertAndQueue({
    table: 'tours',
    entityType: 'tour',
    // Paperwork, done wherever he happens to be sitting — see `journey.ts`'s
    // `answer()` for the same reasoning on agreeing a proposed day.
    location: args.startedAt != null,
    row: {
      ...base,
      ...(args.startedAt != null ? { startedAt: args.startedAt } : {}),
      userId: args.userId,
      startDate: args.startDate,
      endDate: args.endDate,
      cities: JSON.stringify(args.cities),
      purpose: args.purpose,
      estimatedCostPaise: args.estimatedCostPaise,
      notes: args.notes ?? null,
      state: 'Pending',
      nights: JSON.stringify(args.nights ?? []),
      travelMode: args.travelMode ?? null,
    },
    /* The lists go up as lists; the columns hold their JSON. */
    payloadExtras: {
      cities: args.cities,
      nights: (args.nights ?? []).filter((n) => n.city.trim()).map((n) => ({ date: n.date, city: n.city.trim() })),
      travelMode: args.travelMode ?? undefined,
    },
  });

  await raiseApproval({
    type: 'tour',
    subjectType: 'tour',
    subjectId: id,
    reason: args.purpose,
    deviceId: base.deviceId,
  });

  return { ok: true, id };
}

/**
 * Withdraw a request — or, where the office never took it, let it go.
 *
 * A request the office REFUSED (or one the phone gave up sending) does not
 * exist there, so a Withdraw queued against it was answered "try again later"
 * for ever: the office cannot withdraw what it does not hold, and the card read
 * Waiting with a Withdraw button that did nothing. So the request, its approval
 * and anything else waiting on it are taken off this phone instead.
 */
export async function withdrawLeave(id: string): Promise<'withdrawn' | 'removed'> {
  const neverLanded = await one<{ id: string }>(
    `SELECT id FROM sync_queue WHERE entityId = ? AND entityType = 'leave' AND op = 'create'
        AND state IN ('rejected','failed','blocked') LIMIT 1`,
    [id],
  );
  if (neverLanded) {
    const { discardRefused } = await import('../sync/queue');
    await discardRefused(neverLanded.id);
    return 'removed';
  }
  await updateAndQueue({ table: 'leave_requests', entityType: 'leave', id, patch: { state: 'Withdrawn' } });
  return 'withdrawn';
}

/* ----------------------------------------------------------- complaints */

/**
 * What the customer said, in his words, going to the desk team today.
 *
 * A complaint needs nobody's permission — it is a fact about an order that has
 * already gone wrong, and routing it through an approval would delay the one
 * thing that has to move fast. Photographs bind to it the way every other
 * attachment does: taken before the record existed, claimed when it does.
 */
export async function logComplaint(args: {
  customerId: string;
  category: string;
  description: string;
  /** Normal, Urgent or Critical, as the severity the column stores. */
  priority?: string;
  photoIds?: string[];
  visitId?: string | null;
}): Promise<string> {
  const base = await stamp('complaint');
  const id = await insertAndQueue({
    table: 'complaints',
    entityType: 'complaint',
    row: {
      ...base,
      customerId: args.customerId,
      visitId: args.visitId ?? null,
      category: args.category,
      description: args.description,
      photoIds: args.photoIds ?? [],
      status: 'open',
    },
    /* The categories on the buttons are the design's words and MahekOne's
       column is an enum, so the picker's own string was refused outright —
       a complaint lost at the door is the one record here that had to move
       fast. PROTOCOL.md §4.1.

       `severity` rides here rather than as a column because nothing on this
       phone ever reads it back: the office decides the deadline and the office
       displays it. The outbox snapshots the payload at enqueue, so it survives
       every retry without a schema migration. Omitted where nobody picked, so
       the server applies `complaints.defaultSeverity` exactly as it does for a
       handset still on the old build. */
    payloadExtras: {
      category: wireComplaintCategory(args.category),
      ...(args.priority ? { severity: args.priority } : {}),
    },
    dependsOn: args.visitId ? [args.visitId] : [],
  });

  for (const mediaId of args.photoIds ?? []) {
    await run('UPDATE media_queue SET parentId = ? WHERE id = ?', [id, mediaId]);
  }
  return id;
}

export type Complaint = {
  id: string;
  customerId: string;
  visitId: string | null;
  category: string;
  description: string;
  status: string;
  clientCreatedAt: number;
  syncState: string;
};

/**
 * This shop's complaints, newest first.
 *
 * A complaint was WRITE-ONLY for as long as it has existed: `logComplaint`
 * wrote the row and sent it, and nothing on the handset ever selected one
 * back. So the salesman raised it standing in the shop, and the next time the
 * same customer asked him what had happened about it he had no way to answer —
 * not even to say it had been sent. The thing he is most likely to be asked
 * about on his next visit was the one thing the record could not tell him.
 *
 * `status` is the office's word and arrives on the sync, so an answer shows up
 * here without anybody on this end doing anything.
 */
export async function complaintsFor(customerId: string): Promise<Complaint[]> {
  return all<Complaint>(
    `SELECT id, customerId, visitId, category, description, status, clientCreatedAt, syncState
       FROM complaints WHERE customerId = ? ORDER BY clientCreatedAt DESC LIMIT 50`,
    [customerId],
  );
}

/* -------------------------------------------------------------- samples */

export type Sample = {
  id: string; customerId: string; productName: string | null; state: string;
  /** The SKU code, joined off the catalogue on the phone. */
  sku?: string | null;
  requestedAt: number; followUpDate: string | null; trialOutcome: string | null; syncState: string;
  /* The three assertions, in the order they happen. See `SampleProgress`. */
  dispatchedAt: number | null;
  courierName: string | null;
  trackingNumber: string | null;
  deliveredAt: number | null;
  receivedAt: number | null;
  trialStartedAt: number | null;
  trialCompletedAt: number | null;
  satisfaction: string | null;
  additionalRequirement: string | null;
  rejectionReason: string | null;
  /* The row has carried these since the table was written; the type simply
     never named them, so the one screen that wants them could not read them. */
  cans: number | null;
  reason: string | null;
  convertedOrderId: string | null;
};

/**
 * This shop's trials, newest first.
 *
 * Two kinds of row land here and both belong: everything the salesman raised on
 * this handset, at whatever state it reached, and the OPEN trials the office
 * knows about — `openSamples` sends `trial_outcome = 'pending'` and nothing
 * else, so a sample somebody closed at a desk months ago is not on the phone.
 * The screen says that rather than letting a short list read as the whole
 * story.
 */
export async function customerSamples(customerId: string): Promise<Sample[]> {
  return all<Sample>(
    'SELECT s.*, p.sku AS sku FROM samples s LEFT JOIN products p ON p.id = s.productId WHERE s.customerId = ? ORDER BY s.requestedAt DESC, s.id DESC',
    [customerId],
  );
}

export async function listSamples(): Promise<Sample[]> {
  return all<Sample>('SELECT s.*, p.sku AS sku FROM samples s LEFT JOIN products p ON p.id = s.productId ORDER BY s.requestedAt DESC');
}

/**
 * §10 — the sample asked for from inside a visit, with the same three answers
 * the samples screen asks for.
 *
 * This used to take a free-text `reason` and nothing else, so a trial raised
 * standing in the shop reached the office as one sentence in `feedbackNotes`
 * with `reason_code` and `application` null and the quantity hardcoded to a
 * single can. `requestLeadSample` in `data/lead-samples.ts` has asked all
 * three properly since the funnel shipped, and the office reads the same three
 * columns whichever door the request came through — so one door answering §10
 * and the other not is one door's worth of samples nobody can count, compare
 * or judge.
 *
 * The CODE is why they want a trial and the APPLICATION is what they will put
 * it on, and neither substitutes for the other: the code is what somebody
 * counts at the end of a quarter, and the application is what makes the trial
 * judgeable at all. `reason` keeps carrying the application, exactly as
 * `requestLeadSample` writes it — it is the note MahekOne has always kept
 * against a sample, and the code now says the why beside it.
 *
 * It is NOT validated here beyond being present. The screen asks the three
 * questions and refuses before it calls this; asking twice would be two
 * readings of one rule, and it is the screen's a salesman would be looking at
 * when they disagreed.
 */
export async function requestSample(args: {
  customerId: string;
  productId: string | null;
  productName: string;
  cans: number;
  /** §10's coded answer — one of `leads.sampleReasons`. */
  reasonCode: string;
  /** What they will put it on, in his own words. */
  application: string;
  followUpDate: string;
  /*
   * The visit this was punched from, where there is one.
   *
   * It is routinely ABSENT at this point and that is not a bug: the sample is
   * raised from inside a visit that has not been saved yet, so the visit has
   * no id to name. `saveVisit` carries it into this row and into this queue
   * item once it has one — see `carryVisitId` there.
   */
  visitId?: string | null;
}): Promise<string> {
  const application = args.application.trim();
  const base = await stamp('sample');
  const id = await insertAndQueue({
    table: 'samples',
    entityType: 'sample',
    row: {
      ...base,
      customerId: args.customerId,
      productId: args.productId,
      productName: args.productName,
      cans: args.cans,
      reasonCode: args.reasonCode,
      application,
      /* The same column `requestLeadSample` fills, with the same value and for
         the same reason: the code says why and the application says what it is
         for, so the free-text note carries the second. */
      reason: application,
      requestedAt: Date.now(),
      state: 'Requested',
      followUpDate: args.followUpDate,
    },
    /* Cans are `cans` here and `quantityCans` on the wire, and the reason for
       the sample is the note MahekOne keeps against it. Neither was refused —
       both were silently dropped, so a sample reached the office naming a
       customer and nothing else. PROTOCOL.md §4.1. */
    payloadExtras: {
      quantityCans: args.cans,
      requestedDate: isoDate(new Date()),
      feedbackNotes: application || undefined,
      reasonCode: args.reasonCode,
      application,
      visitId: args.visitId ?? undefined,
    },
    dependsOn: args.visitId ? [args.visitId] : [],
  });

  /* The approval names the CODE rather than the sentence: it is what the desk
     sorts a morning's requests by, and `requestLeadSample` raises its own the
     same way. */
  await raiseApproval({ type: 'sample', subjectType: 'sample', subjectId: id, reason: args.reasonCode, deviceId: base.deviceId });
  return id;
}

/*
 * A sample after it is asked for lives in `data/lead-samples.ts`, not here.
 *
 * `overdueSamples`, `updateSample`, `sampleRefusal` and `SampleProgress` stood
 * in this file and were called by nothing: the funnel module took the same
 * `samples` table over and answered the same questions in more detail, and the
 * two screens that show a sample — `app/samples.tsx` and `app/sample.tsx` —
 * both read it. Two modules over one table is how the same question gets two
 * answers, so the half nobody was reading has gone rather than been wired to a
 * second screen. `requestSample` and `customerSamples` stay because the visit
 * drawer and the customer record still call them.
 */
