/* ---------------------------------------------------------------------------
 * The wire shapes of PROTOCOL.md §4 and §6.
 *
 * Pure types and pure vocabulary, in their own file with no `server-only` on
 * it, because both ends of the contract have to be able to read them: the
 * route that parses a request, the service that answers it, and — when the
 * handset is written against a generated client — the app itself.
 *
 * Nothing here validates. Validation is Zod in the action, at the point the
 * payload is about to become a row.
 * ------------------------------------------------------------------------- */

/** PROTOCOL §6. Every refusal names one of these, and nothing invents another. */
export const REJECTION_CODES = [
  "credit_blocked",
  "credit_exceeded",
  /* A bill past `mbos.credit.overdueDaysBlockOrders` days overdue. A debt
     policy, not the limit — so its own code, and its own answer: collect. */
  "overdue_blocked",
  "product_inactive",
  "price_changed",
  "bill_settled",
  "outstanding_stale",
  /*
   * The shop the goods were to go to is not on MahekOne any more.
   *
   * Its own code rather than `validation`, because it is not a malformed
   * payload — the handset sent something that was true when the salesman
   * stood in the shop and has since stopped being true, which is the same
   * shape as `outstanding_stale` and wants the same "sync and take it again"
   * answer rather than "this app has a bug".
   */
  "delivery_party_unknown",
  "duplicate",
  /*
   * The day this record belongs to has already been submitted and locked.
   *
   * Its own code rather than `validation` for the same reason
   * `outstanding_stale` has one: nothing is wrong with what the handset sent,
   * it has simply arrived after the door closed. The answer is "ask for the
   * day to be reopened", not "retry" and not "this app has a bug" — and the
   * handset needs to be able to tell those apart to say the right sentence.
   */
  "day_locked",
  /*
   * WHAT THE RECORD NAMES IS GONE — a document withdrawn from the library
   * between the pull that put it on the phone and the tap that sent it.
   *
   * Its own code for the third time and for the third version of one reason:
   * nothing the salesman sent is malformed, so `validation` — which the
   * handset renders as "correct it and send it again" — sends him to fix an
   * entry that is already right. There is nothing for him to correct: either he
   * names a different document or the office publishes that one again, and only
   * a code of its own can carry that difference. `product_inactive` is the
   * nearest by shape and names a PRODUCT, so it would read wrong on
   * `/rejections` and would be wrong in any count by code.
   *
   * An unrecognised code costs a guidance line and never the refusal itself:
   * `/rejections` prints the office's own sentence verbatim whatever the code
   * says, which is why two codes here have never had one.
   */
  "not_found",
  "validation",
  "not_permitted",
] as const;

export type RejectionCode = (typeof REJECTION_CODES)[number];

/**
 * The kinds of leave, matching the `mbos_leave_type` enum exactly.
 *
 * Here rather than beside the handler that validates against it, because the
 * configuration registry needs the same list to type an entitlement per kind,
 * and a registry that cannot import a server action would otherwise have kept
 * a second copy of it — the drifting half always being the one somebody reads.
 */
export const LEAVE_TYPES = ["casual", "sick", "earned", "loss_of_pay"] as const;
export type LeaveType = (typeof LEAVE_TYPES)[number];

/**
 * The kinds somebody has a balance OF.
 *
 * `loss_of_pay` is what leave becomes when the balance is gone, so it has no
 * entitlement and no balance row — a person is not allotted a number of unpaid
 * days a year. Anything reading an entitlement reads this list, not the one
 * above it.
 */
export const PAID_LEAVE_TYPES = LEAVE_TYPES.filter(
  (t): t is Exclude<LeaveType, "loss_of_pay"> => t !== "loss_of_pay",
);
export type PaidLeaveType = (typeof PAID_LEAVE_TYPES)[number];

/**
 * What a person is shown, as against what the column stores.
 *
 * A stored enum is not a label — the same rule the complaint categories
 * already follow. This one reached a screen: the balance channel sent the enum
 * value straight through, so the handset's leave form drew a button reading
 * "loss_of_pay" beside one reading "Loss of pay", which are the same thing
 * twice in two spellings on the one screen where somebody is deciding whether
 * a day off costs them money.
 *
 * The handset compares kinds case-insensitively and `leaveTypeOf` reads the
 * words around the word, so a label goes out and comes back as its enum
 * without either end having to be taught anything.
 */
export const LEAVE_LABELS: Record<LeaveType, string> = {
  casual: "Casual",
  sick: "Sick",
  earned: "Earned",
  loss_of_pay: "Loss of pay",
};

/**
 * What the outbox may carry. The server refuses anything else by name rather
 * than guessing — an entity type nobody implemented must not be accepted and
 * silently dropped, because the handset would mark it `synced` and the record
 * would exist nowhere.
 */
export const SYNC_ENTITY_TYPES = [
  "visit",
  "order",
  /* A change to an order accounts have already approved — asked for, not made. */
  "order_change_request",
  "payment",
  "complaint",
  "sample",
  "lead",
  "task",
  "expense",
  "attendance",
  "customer",
  "leave",
  /**
   * Asking to work away from the usual beat for several days — a station
   * visit, a distant market. Goes through the same generic approval channel
   * as leave and an expense, gated by `mbosApprovalTypeEnum`'s `"tour"`.
   */
  "tour",
  /**
   * His answer to the cities and areas allocated to him: accepted as they
   * stand, or a request for different ones — decided on the Approvals queue
   * as type `territory`.
   */
  "territory_request",
  /**
   * What was heard about a competitor at a shop — captured on the handset
   * since the app shipped, and never queued: `mbos_competitor_records` had
   * a table and a read query and no write path anywhere.
   */
  "competitor",
  /**
   * §E — the Prospect validation call: what the SHOP said, as against what the
   * salesman reported.
   *
   * Its own entity rather than a lead update, because the two answers are meant
   * to be able to differ and the difference is the only thing this call
   * produces that nothing else could. Writing it onto the lead would overwrite
   * the salesman's account with the office's and destroy exactly that.
   */
  "lead_validation",
  /**
   * §R — a note about a customer that the customer must never see.
   *
   * `mbos_internal_notes` has had a table and a read path since the module
   * shipped, and no write anywhere: the bootstrap narrowed them by role and
   * sent nothing, because nothing could put one there. The same shape
   * `mbos_competitor_records` was in.
   */
  "internal_note",
  /**
   * §10.4 — one of the eleven ways of reaching out, recorded against a lead.
   *
   * The office has had this since the communication panel shipped; the phone
   * standing in the shop had the ELEVEN compiled into it and no way to use one,
   * which is the same shape `internal_note` above was in. A call logged and a
   * price list sent are both this, because both answer the one question the
   * record is for: has anybody been in touch, and how often.
   */
  "lead_communication",
  /** A negotiation on a Qualified lead: price and terms, repeatable. */
  "lead_negotiation",
  /** A Prospect asked to order now. A mark only; verification still applies. */
  "lead_fast_order",
  /** A held or returned Prospect sent to the manager for verification. */
  "lead_submit",
  /**
   * Sample / Trial, Step 1: "Sample requested?" answered No. It starts no sample;
   * it is a dated line on the lead's history that the office has to be able to
   * read, so it travels. Idempotent on the handset's id.
   */
  "sample_not_requested",
  "approval",
  /**
   * The salesman's answer to a proposed day: agreed, or refused with a reason
   * and what he wants instead. A plan is agreed rather than issued, and this
   * is the half of that conversation the handset speaks.
   */
  "plan_day",
  /**
   * The shops he picked for a day he has agreed. The other half of the same
   * conversation: the office says which city, and the man who walks it says
   * which doors — he knows which of them are worth the walk on a Tuesday.
   */
  "plan_stops",
  /**
   * One stop he will not make today, and why. The office's day sheets have
   * always drawn a skipped stop and its reason; nothing on the phone could
   * set one, so a stop he decided against stayed planned and counted as a
   * miss with no sentence against it.
   */
  "stop_skip",
  /**
   * The day itself: when he left, when he got back, where he went and whether
   * he slept in a hotel.
   *
   * It exists because food cannot be ENTERED. Requirement 26 works the meals
   * out from the departure and return times, so something has to carry them —
   * and once something does, it is also the only row that is per-person-per-
   * day, which makes it what the daily summary totals and what the EOD lock
   * locks.
   */
  "expense_day",
  /**
   * One movement: mode, from, to, and up to three readings of how far.
   *
   * Not an expense with a category of travel. A leg carries a purpose, a
   * customer, an odometer pair and a GPS track, and folding it into a row
   * holding a category and an amount throws away everything from requirement
   * 16 to requirement 23 along with the whole of sales-per-kilometre.
   */
  "travel_leg",
  /**
   * The salesman closing his day. Separate from `expense_day` because
   * submitting is a DECISION rather than another edit — it prices the day,
   * routes it, and locks it, and an update that happened to set a timestamp
   * would do none of that.
   */
  "expense_day_submit",
  /**
   * A notification he opened on the phone — by tapping its push or on the
   * bell. Without it the office's copy stayed unread for ever, so the web bell
   * of somebody who holds both kept counting what he had already read.
   */
  "notification_read",
  /**
   * "I am at home — save this": a PROPOSED home pin, standing at home. Only a
   * manager's approval makes it the pin home time is measured against. See
   * docs/agents/home-time-and-field-integrity.md.
   */
  "home_pin",
  /**
   * The salesman's own reminder. Private to him: no manager screen, score,
   * escalation or location log reads it. Sent so a new phone still has it.
   */
  "todo",
] as const;

export type SyncEntityType = (typeof SYNC_ENTITY_TYPES)[number];

export type SyncOp = "create" | "update";

export type SyncItem = {
  queueId: string;
  entityType: SyncEntityType;
  entityId: string;
  op: SyncOp;
  /** `<entityId>:<op>:<payloadHash>`. Mandatory — see PROTOCOL §4. */
  idempotencyKey: string;
  clientCreatedAt: number;
  dependsOn?: string[];
  payload: Record<string, unknown>;
  /**
   * Where the salesman was when he did this.
   *
   * A SIBLING of the payload rather than a field inside it, deliberately: the
   * idempotency key is a hash of the payload, and the same order enqueued
   * twice from two spots on a street must stay one order rather than becoming
   * two. Where somebody was standing is a fact about the act, not part of the
   * record's content.
   */
  location?: ActivityLocation;
};

/**
 * One reading, with everything needed to judge it.
 *
 * Coordinates may be absent — indoors in a concrete godown there is no fix,
 * and a save is never blocked for one — in which case `reason` says why. That
 * is a different fact from no location at all, which is what an omitted field
 * means, and both reach the screens as different sentences.
 */
export type ActivityLocation = {
  lat?: number | null;
  lng?: number | null;
  /** Part of the reading. A 500 m fix is recorded as a 500 m fix. */
  accuracyM?: number | null;
  /** When the FIX was taken, epoch ms by the handset's clock. */
  capturedAt?: number | null;
  /** Its age at the moment of the act. Age is as much part of the reading. */
  ageSeconds?: number | null;
  /** `fresh` — taken for this act. `trail` — one the day's tracking had. */
  source?: "fresh" | "trail" | null;
  /** Only where there are no coordinates. */
  reason?: "denied" | "unavailable" | "off" | null;
};

export type SyncRequest = {
  deviceId: string;
  cursor?: string | null;
  items?: SyncItem[];
};

export type SyncResult =
  | {
      queueId: string;
      status: "accepted";
      serverId: string;
      /** The number from the configured series, where the entity gets one. */
      serverNumber?: string;
      serverReceivedAt: number;
    }
  | {
      queueId: string;
      status: "rejected";
      code: RejectionCode;
      message: string;
      /** Client ids in this batch that depended on the refused record. */
      blocks: string[];
    }
  | {
      queueId: string;
      status: "retry";
      /** `server_error`: the save threw — counted, and held after a few (`mbos_sync_failures`). */
      code: RejectionCode | "dependency_missing" | "server_error";
      message: string;
    }
  | {
      queueId: string;
      status: "conflict";
      serverVersion: Record<string, unknown>;
      resolution: "server_wins" | "client_wins";
    };

/**
 * WHY THE BOOK IS THE SIZE IT IS.
 *
 * Not a table channel — applied by hand like `config` and `expensePolicy`, and
 * replaced wholesale on every pass, because a territory taken away has to
 * disappear and there is only ever one answer.
 *
 * It rides on the DELTA as well as the bootstrap on purpose: territory is
 * changed in the office in the middle of a working day, and the shops leave the
 * handset the moment it is. A phone whose book had emptied while it still
 * believed it held an area would show "nothing in your book" — the exact
 * sentence this exists to stop it showing.
 */
export type TerritoryState = {
  /** False means nowhere has been allocated, which now means no book. */
  allocated: boolean;
  /** The rule does not apply to this person — a manager or an admin. */
  exempt: boolean;
  /** What to print. The narrowest name of each branch, already deduplicated. */
  places: string[];
  /**
   * WHERE A LEAD MAY BE RAISED — every row the book is narrowed by, region
   * rows included, because `customerIdsInScope` reads them all and a lead the
   * picker offered must be one the book then finds. Each says what it is and
   * what it was picked under, so the lead form can fill in the state as well as
   * the town. Empty with `exempt` means nothing narrows this person at all.
   */
  areas: { kind: string; value: string; parent: string | null }[];
};

export type PullDelta = {
  cursor: string;
  territory: TerritoryState;
  customers: unknown[];
  products: unknown[];
  timeline: unknown[];
  config: Record<string, unknown>;
  /**
   * Switches, sentences and banners the office set — `engines/mbos-remote.ts`.
   * Its own field, never folded into `config`, so it cannot touch the
   * settings the trail reads. Null when it could not be read this pass.
   */
  remote?: import("../engines/mbos-remote").RemotePayload | null;
  notifications: unknown[];
  /**
   * `{ mediaId, transcript, visitId }` per voice note that has been written
   * out. It is what releases the audio on the handset: the recording is kept
   * until its transcript is confirmed STORED rather than merely uploaded,
   * because it is the only copy of what the customer said.
   */
  transcripts: unknown[];
  /**
   * Today's route and anything planned after it, in the handset's own column
   * names — a pull row IS a local row. Sent on every pass rather than only at
   * sign-in, because a plan made in the office this afternoon has to reach the
   * salesman without him signing out.
   */
  journeyStops: unknown[];
  /**
   * What a customer on a given price tag pays, per can.
   *
   * Replaced WHOLESALE on the handset rather than merged, because a rate that
   * was withdrawn has to disappear and a per-row upsert leaves it behind — an
   * order priced from a rate nobody sells at any more.
   */
  priceList: unknown[];
  /**
   * Which shops' rates are filed under a key other than their tag — shops on a
   * tag split across office price lists, or untagged shops a list resolves
   * for — and which products their list prints a dash for. Both replaced
   * wholesale. See `phonePriceTables`. Optional: an older server sends neither.
   */
  priceKeys?: { customerId: string; priceKey: string }[];
  priceUnoffered?: { priceKey: string; productId: string }[];
  /**
   * ORDERED, NOT YET INVOICED, per billing party — open field and CRM orders
   * (pending approval or approved, not yet on a bill) inside
   * `mbos.credit.openOrderWindowDays`, in paise. Sent whole every pass; the
   * handset zeroes what is not listed. See `openOrderedFor`.
   */
  openOrdered?: { customerId: string; paise: number }[];
  /**
   * The office's word on each receipt HE reported — reported, held,
   * confirmed, rejected or reversed — with the reason and the receipt number,
   * so Collections can say what Accounts decided. See `myReceiptStates`.
   */
  myPayments?: { id: string; status: string; receiptNo: string | null; reason: string | null; decidedAt: number | null }[];
  /** Live promotions. Eligibility and benefit are data, so no rule ships. */
  schemes: unknown[];
  /**
   * The travel modes a leg may name, and how each is reimbursed.
   *
   * Upserted by key. A mode DEACTIVATED in the office stops being offered
   * because it stops being sent, and a leg already recorded against it keeps
   * resolving — the same rule retired quick notes follow.
   */
  travelModes: unknown[];
  /**
   * The expense policy in force, narrowed to this salesman.
   *
   * **Replaced wholesale**, like the price list, and for the same reason: a
   * withdrawn rule has to disappear, and a per-row merge leaves a rate on the
   * phone that the office will not pay. Null means no policy covers today, and
   * the handset says exactly that rather than showing an eligible ₹0.
   */
  expensePolicy: unknown | null;
  /** The library — a price sheet, a policy, a customer's own agreement. */
  documents: unknown[];
  /** Training, and which of it is compulsory. */
  courses: unknown[];
  /**
   * What went away, as `{ entity, ids }` per table.
   *
   * The channel that has no other way of existing: a deleted row has no
   * `updated_at` for a delta to notice, so without a tombstone the handset
   * keeps a withdrawn document, a removed stop and a reassigned customer for
   * ever. Reference data only — nothing the salesman authored is deleted by a
   * sync.
   */
  deletions: { entity: string; ids: string[] }[];
  /**
   * The days themselves, and how far each has got in being agreed. A stop only
   * exists once a day is planned, so without this the handset cannot show the
   * days it is being ASKED about — which is most of a month.
   */
  planDays: unknown[];
  /**
   * What leave he has left, per kind.
   *
   * The handset builds its list of leave kinds from these, so sending none
   * meant the only thing it could offer was Loss of pay — somebody with twelve
   * days of casual leave shown no way to ask for any of it.
   */
  leaveBalances: unknown[];
  /**
   * `{ id, onDate, name, scope, universal, updatedAt }`. Only `universal`
   * rows (scope was null on the server) bind the local attendance engine —
   * a regionally-scoped one is shown but not auto-applied, since the
   * handset has no reliable way to match free-text scope to its own beat.
   */
  holidays: unknown[];
  /**
   * Requests this salesman made and what the office decided about them. The
   * handset has applied this channel since it was written and the server never
   * sent one, so every approval a salesman asked for read Pending for ever —
   * there was nothing to send until the Sales Dashboard existed to decide them.
   */
  approvals: unknown[];
  /** His own field orders as the office stands on them — status, reason, lines. */
  myOrders: unknown[];
  /** Where each complaint he raised has got to — `{ id, status }`. */
  myComplaints: unknown[];
  /** Changes he asked for on approved orders, and their answers. */
  orderChanges: unknown[];
  /** What he said about his allocated areas, and the office's answer. */
  territoryRequests: unknown[];
  /**
   * His tours that changed since the cursor, or whose decision did — the
   * bootstrap's `myTours` rows (`myToursFor`). Optional: the no-cursor reply
   * sends none.
   */
  myTours?: unknown[];
  /**
   * His own month, scored: the six figures, what was asked for each, and the
   * product mix behind the third of them.
   *
   * Sent from the CACHE rather than derived per pull. Deriving it would mean a
   * pass over the whole company's order book on every sync from every handset,
   * several times an hour, to answer a question about one person. The row
   * carries `computedAt` and the screen prints it, so the handset says how old
   * the figure is rather than implying it is live — which is the same rule the
   * credit limit and the outstanding balance already follow.
   */
  performance: unknown[];
  /**
   * His customers' own monthly targets — target, achieved and what is still
   * waiting for approval, per shop, this month and last. REPLACED wholesale on
   * the handset, so it is optional: absent (the cursorless reply) changes
   * nothing there, and an empty list says he has none.
   */
  customerTargets?: unknown[];
  /**
   * His expenses and allowances over the window an expense may still be
   * logged in, with the office's current state and amount on each. Sent
   * WHOLE, like `customerTargets`, because a decision on an approval and an
   * allowance re-worked from the trail move nothing a cursor could follow.
   * Optional for the same reason: absent changes nothing on the phone.
   */
  expenseBook?: { from: string; rows: unknown[] };
  /**
   * A task the office raised or reassigned, coming down on every pass and not
   * only at sign-in — the same reasoning `journeyStops` already carries: a
   * task a manager assigns this afternoon has to reach the handset without
   * the salesman signing out and back in. Every status, not only open ones,
   * so a task the office cancelled or completed on somebody's behalf reaches
   * the handset the same way a new one does.
   */
  tasks: unknown[];
  /** His own reminders — see the `todo` entity. */
  todos: unknown[];
  /**
   * `{ period, employeeCode, employeeStatus, netSalaryPaise, conveyancePaise,
   * otherSalaryPaise, pfEsicApplicable, dateOfJoining, daysWorked,
   * daysOnLeave, reimbursedPaise }`, current month and last. Read-only, the
   * same as `performance` — this app writes no pay figure anywhere.
   */
  salary: unknown[];
  /**
   * A lead the OFFICE holds, and a sample the office has moved on.
   *
   * Both were on the bootstrap from the day it was written and on no delta at
   * all — and the handset applied neither, so a lead raised at a desk reached
   * the phone only if its owner signed out and back in, and never at all in
   * practice. They come down on every pass now, for the same reason
   * `journeyStops` and `tasks` do: work that appears in the office this
   * afternoon has to arrive without the salesman signing out.
   *
   * They are the two OWNED tables that also have an office end, so a pulled
   * row must never overwrite one this handset has not sent yet — that rule is
   * enforced where the row lands, in `sync/pull.ts`, not here.
   */
  leads: unknown[];
  samples: unknown[];
  /**
   * §8 and §5.2 — the office's own call to the shop, and every check anybody
   * has made on one of the nine findings.
   *
   * Both went UP and came back on no channel at all, so a salesman saw only
   * the calls he had made himself and watched his own figures be replaced with
   * nothing saying who replaced them. The validations land in the table the
   * handset already writes, under the id the row was minted with — a call made
   * on the phone comes back as itself rather than as a second copy — and carry
   * the `syncState = 'synced'` guard `leads` and `samples` carry, enforced
   * where the row lands. The checks are reference: nothing on the phone writes
   * that table.
   */
  leadValidations: unknown[];
  leadFieldChecks: unknown[];
  /**
   * What the office knows this shop bought and paid, ten of each per customer.
   *
   * Their own tables on the handset rather than `orders` and `payments`, which
   * are OWNED there — the salesman authors those and they feed his outbox. A
   * sync writing into them would put the office's rows in the queue that sends
   * his.
   */
  customerOrders: unknown[];
  customerPayments: unknown[];
  /**
   * The open bills behind `outstandingPaise`, read off the Accounts ledger.
   * Read-only here, like the two above it — what the salesman collects is
   * still his own `payments` row, and still `reported` until accounts find it.
   */
  customerBills: unknown[];
  /** The oldest day those two channels reach back to. See `statementFrom`. */
  statementFrom: string;
  /**
   * THE WHOLE BOOK, AS IDS — what this handset is allowed to hold right now.
   *
   * A pull says what EXISTS and a tombstone says what STOPPED, and between
   * them sat a gap wide enough to walk a salesman through: a tombstone is
   * written when somebody EDITS an allocation, so every other way a book can
   * shrink wrote none. A role changed from under him, an account reassigned,
   * a customer's city corrected — each quietly narrowed what the server would
   * send and never told the phone to let go of what it already had.
   *
   * The case that made it plain: an associate with no territory at all. The
   * server correctly returns NO customers for him — `customerIdsInScope`
   * short-circuits before it asks — and his handset went on showing a book it
   * had downloaded under an older rule, for ever, because nothing had ever
   * been asked to reconcile the two. He could open shops he is not allowed to
   * see, and no screen anywhere was wrong about anything.
   *
   * So the authoritative set travels with every pull rather than the
   * DIFFERENCE being guessed at by whoever remembered to write one. It is the
   * same list the payload was already built from — `customerIdsInScope` is
   * computed once at the top of both builders — so it costs a serialisation
   * and no query. Beside the ten orders and ten receipts a customer that the
   * delta already re-sends unconditionally, a few thousand ids is nothing.
   *
   * ABSENT AND EMPTY MEAN DIFFERENT THINGS, and the whole safety of this rests
   * on it. `undefined` is an older server that does not speak this — the
   * handset must touch nothing. `[]` is this server saying the book is empty,
   * which is a real and correct answer for an unallocated salesman, and the
   * handset must act on it.
   */
  bookIds?: string[];

};

export type SyncResponse = {
  results: SyncResult[];
  pull: PullDelta;
};
