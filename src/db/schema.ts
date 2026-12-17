import {
  pgTable,
  text,
  integer,
  smallint,
  bigint,
  bigserial,
  serial,
  numeric,
  boolean,
  doublePrecision,
  timestamp,
  date,
  jsonb,
  uniqueIndex,
  index,
  pgEnum,
  primaryKey,
  check,
  type AnyPgColumn,
} from "drizzle-orm/pg-core";
import { relations, sql } from "drizzle-orm";

/* ---------------------------------------------------------------------------
 * MahekOne — shared schema.
 *
 * Every app in the suite reads and writes these tables. The Telecaller CRM is
 * the first consumer; dispatch, orders and attendance join later. Nothing here
 * is CRM-private, so nothing has to be duplicated or synced.
 *
 * Universal rules (requirements §3.1):
 *  1. Every record carries created/updated timestamps and actors.
 *  2. Nothing representing a customer interaction is ever hard-deleted.
 *     Corrections are new records plus an audit entry, never overwrites.
 *  3. Customer deactivation is a status change, never a deletion.
 *  4. Money is whole paise. Never decimal, never float, never text arithmetic.
 *  5. Business dates are evaluated in IST — see lib/business-date.ts.
 *  6. Derived values are cached here for speed, never the source of truth.
 *     Every one has a documented recompute path in lib/recompute.ts.
 * ------------------------------------------------------------------------- */

/* ------------------------------------------------------------------- enums */

/**
 * Accounts approve orders and nothing else about them is special. Kept a role
 * rather than a capability on the Orders app, so that being able to OPEN the
 * app and being able to ACCEPT an order stay separable.
 */
/**
 * A LEVEL, NOT A JOB TITLE.
 *
 * It held `telecaller` and `accounts` beside `manager` and `admin` — two job
 * titles from two particular apps sitting in a list of seniority levels — so a
 * grant for any third app had no honest word for "ordinary worker". The same
 * three now apply in every app, and the app the grant is held under is what
 * says which job it is. See `lib/access-control.ts` for the matrix.
 */
export const roleEnum = pgEnum("role", ["associate", "manager", "admin"]);

/**
 * Whose records somebody sees in one app: their own, their own and their HRMS
 * team's, or the whole company's. See `lib/access/permission-rules.ts`.
 */
export const accessPositionEnum = pgEnum("access_position", ["associate", "manager", "everyone"]);

/**
 * §9's three answers about one field somebody already wrote down.
 *
 * `confirmed` is "we asked again and got the same answer" — evidence, and the
 * whole of what a second visit buys. `corrected` is the before/after pair.
 * `unverified` is "we asked and could not establish it", which leaves the
 * value where it is exactly as a confirmation does and means the opposite
 * thing; folding the two together is what destroys the only reason to record
 * the third at all.
 */
export const fieldCheckVerdictEnum = pgEnum("field_check_verdict", [
  "confirmed",
  "corrected",
  "unverified",
]);

/** How a login code reached somebody's phone. */
export const otpChannelEnum = pgEnum("otp_channel", ["sms", "whatsapp"]);

export const customerStatusEnum = pgEnum("customer_status", [
  "active",
  "inactive",
  "deactivated",
]);

export const callDirectionEnum = pgEnum("call_direction", ["outbound", "inbound"]);

export const connectionEnum = pgEnum("connection_status", [
  "connected",
  "no_answer",
  "busy",
  "switched_off",
  "wrong_number",
]);

export const callOutcomeEnum = pgEnum("call_outcome", [
  "order_placed",
  "will_order_later",
  "no_requirement_now",
  "payment_promised",
  "payment_dispute",
  "complaint_raised",
  "not_reachable",
  "call_back_requested",
  "refused",
]);

/**
 * What kind of interaction this was. An "order received" is NOT a call: it
 * arrived by WhatsApp or the ERP with nobody speaking to anybody, and counting
 * it as one inflates calls attempted, connect rate and every conversion metric.
 */
export const interactionTypeEnum = pgEnum("interaction_type", [
  "outbound_call",
  "inbound_call",
  "order_received",
]);

/**
 * The union of both outcome sets. Which values are legal depends on the
 * interaction type, and that is enforced in the save operation — an inbound
 * record with "not_interested" is rejected at the boundary, not just hidden
 * by the interface.
 */
export const interactionOutcomeEnum = pgEnum("interaction_outcome", [
  /* outbound */
  "order_taken",
  "no_order",
  "no_answer",
  "payment_promised",
  "follow_up",
  "not_interested",
  /* inbound (order_taken, payment_promised and follow_up are shared) */
  "complaint",
  "transport_follow_up",
  "casual_talk",
]);

/**
 * WHO WAS ON THE OTHER END, as a job rather than a name.
 *
 * A price question from the owner and the same question from a store boy are
 * different calls, and only one of them is worth a salesman's morning. There
 * is no contact master to read this from — `customers.contact_person` is a
 * single free-text field holding whoever last answered the phone — so it is
 * asked on the call, and `caller_name` beside it is what a contact master
 * would eventually be built out of.
 */
export const callerRoleEnum = pgEnum("caller_role", [
  "owner",
  "purchase",
  "accounts",
  "store",
  "production",
  "other",
]);

/**
 * WHY THE CUSTOMER RANG — the question this module did not ask.
 *
 * `interaction_outcome` is how a call ENDED. This is what the customer wanted
 * when they picked up the phone, and on an inbound call the two are routinely
 * different: somebody rings to ask a price and the call ends as a follow-up.
 * Collapsed onto the outcome, the first half was not recorded at all, and
 * "how many people rang us about price this quarter" was a grep over free
 * text rather than something anybody could count.
 *
 * NULL is the fourth answer and it is what let this ship: every call logged
 * before the column existed carries none, and nothing backfills one. Guessing
 * a reason from an outcome is a decision dressed up as a migration — the
 * outcome is genuinely a different fact, so the guess would be wrong on
 * exactly the calls this column exists to tell apart.
 *
 * Inbound only, for now. An outbound call's reason is whatever the queue put
 * the customer in front of us for, which is already recorded as the queue
 * reason — asking the telecaller to restate it would be a second answer that
 * can disagree with the first.
 */
export const callReasonEnum = pgEnum("call_reason", [
  "place_order",
  "price_quotation",
  "product_enquiry",
  "stock_availability",
  "payment_outstanding",
  "delivery_transport",
  "complaint",
  "technical_support",
  "followup_previous",
  "other",
]);

/**
 * What kind of thing the next step is, kept apart from WHEN it is.
 *
 * `booked` is a date the customer is expecting and we owe them; `scheduled` is
 * a date the rules produce and may move; `decide` means nothing will bring
 * them back on its own; `none` means nothing is coming at all. Rendering a
 * prediction and a promise identically is how an estimate gets read down a
 * phone as a commitment.
 */
export const nextStepKindEnum = pgEnum("next_step_kind", [
  "booked",
  "scheduled",
  "decide",
  "none",
]);

/** Required attribution: reporting must tell routine calling from collections. */
export const sourceModuleEnum = pgEnum("source_module", [
  "call_queue",
  "payment_follow_up",
  "inactive_watch",
  "customer_record",
  "ad_hoc",
]);

/**
 * Where the order came from. `external` means the external ORDER SYSTEM the
 * office types into — it is not a catch-all for "not the CRM", which is why
 * field orders taken on a handset get their own value rather than borrowing
 * one that already means something else. A source that lies is a source no
 * report can be built on.
 */
/**
 * `erp`: taken in the ERP and written into the book by `lib/erp/book.ts` once
 * the ERP is where orders are taken (`erp.orders.live`).
 */
export const orderSourceEnum = pgEnum("order_source", ["crm", "external", "mbos", "erp"]);
/**
 * An order taken on a call is not yet an order the business has agreed to:
 * accounts check the customer first. New CRM orders start at
 * `pending_approval` and become `confirmed` when approved, or `declined`.
 *
 * `captured` remains for the orders written before approval existed — they
 * were accepted at the time, and moving them into "pending" would rewrite
 * history that already settled. See lib/order-status.ts for which of these
 * count as a sale.
 */
export const orderStatusEnum = pgEnum("order_status", [
  "captured",
  "pending_approval",
  "declined",
  "confirmed",
  "dispatched",
  /**
   * §N — after the godown and before the shop.
   *
   * `dispatched` is us saying it left. These two are where it got to, and both
   * count as a sale exactly as `dispatched` does: goods on a lorry are goods
   * sold. See `PURCHASE_STATUSES`, which is the ONE list that decides that and
   * which the SQL is now derived from rather than restating.
   */
  "in_transit",
  "delivered",
  "cancelled",
]);

export const billStatusEnum = pgEnum("bill_status", [
  "unpaid",
  "partially_paid",
  "paid",
]);

/**
 * Whether anybody has actually SAID what this bill's payment position is.
 *
 * `bill_status` answers paid/part/unpaid and is derived from `paid_amount`, so
 * it has no way to express "nobody has told us" — a bill nobody has spoken for
 * comes out `unpaid`, which is a claim of debt. That is the whole problem: the
 * Order Details tab records what was BILLED and never what was RECEIVED, so a
 * bill projected from it carries no payment evidence in either direction.
 *
 * The old answer was to assume settled and write a confirmed receipt for the
 * full amount, because assuming owed invents the entire order book as debt and
 * puts every customer on the collections list. Both assumptions are wrong, and
 * assuming settled is the one that hides money: it marked all the customers and
 * all the bills paid on the sheet's authority, with no person behind it.
 *
 * So there is a third position and it is stated rather than guessed.
 * `unstated` counts as NEITHER paid nor owed — the bill exists, it shows on the
 * customer record, and it is held out of outstanding, aging, the collections
 * worklist and the slow-payer flag until the app or the Tally receivables
 * report says something. Nothing chases a debt nobody has vouched for, and
 * nothing is written off either.
 *
 * DEFAULT `stated`, deliberately: every row that existed when this column
 * arrived keeps exactly the behaviour it had, so adding it moved no figure on
 * any screen. Only the projection writes `unstated`, and only on INSERT.
 */
export const billPaymentPositionEnum = pgEnum("bill_payment_position", [
  "stated",
  "unstated",
]);

/**
 * The two account managers an account has.
 *
 * Sales is who sells to them and whose book the account is in; back office is
 * who does the dispatch, the billing and the paperwork. They move
 * independently — a salesperson resigning says nothing about who raises the
 * invoices — which is why a change names one of these rather than moving
 * "the owner".
 */
/**
 * Which seat moved. Three of them, and they answer three questions: SALES is
 * who sells to the account and whose book it is, SALES_MANAGER is who that
 * salesperson answers to, BACK_OFFICE is dispatch, billing and paperwork.
 *
 * `sales_manager` is appended rather than slotted in beside `sales`: enum
 * order is not display order anywhere, and reordering a live enum rewrites
 * every row that uses it to buy nothing.
 */
export const amRoleEnum = pgEnum("am_role", [
  "sales",
  "sales_manager",
  "back_office",
  /**
   * Who runs the RELATIONSHIP once a lead has become a customer — §Q's real
   * requirement, which the brief had riding on `kind` instead. It is a fourth
   * value here rather than a table of its own because "a seat on this account
   * moved, from whom, to whom, why, and who did it" is one question with one
   * answer shape, and `customer_am_changes` already answers it three times.
   */
  "relationship",
]);

/**
 * Money the customer says arrived is not money the business has seen. A
 * receipt reported by a telecaller on a collections call sits at `reported`
 * until accounts find it in the bank; only `confirmed` moves the ledger.
 *
 * Rejecting is not deleting. A transfer that never landed is a fact about the
 * account — the telecaller has to ring back and say something — so the row
 * stays and carries the reason.
 */
export const receiptStatusEnum = pgEnum("receipt_status", [
  "reported",
  /**
   * Accounts have SEEN the claim and deliberately parked it while they look
   * for the money in the bank statement.
   *
   * Not a shade of `reported`. That one means nobody has looked yet, and the
   * quiet it buys the customer EXPIRES — otherwise anybody could take
   * themselves off the collections list by saying they had paid, and the
   * account would simply stop appearing. A hold is somebody in accounts
   * deciding, with their name and their reason on the row, and the quiet it
   * buys does not expire: chasing a customer for money we are in the middle of
   * finding is worse than a call not made. What replaces the expiry is
   * visibility — a hold ages in plain sight on the list it sits on.
   *
   * It touches no money. Every money path keys on `confirmed`, so nothing else
   * had to be taught about this one either.
   */
  "held",
  "confirmed",
  "rejected",
  /**
   * Money that counted and then did not — a cheque that cleared and bounced,
   * the same transfer entered twice, money applied to the wrong customer.
   *
   * Deliberately not `rejected`. That one means accounts looked and never
   * found it, so it never counted and the statement says "never arrived";
   * saying that about a payment the customer genuinely made and that genuinely
   * failed later is wrong on the one document that has to hold up when a
   * balance is disputed. Every money path keys on `confirmed`, so a reversal
   * stops counting without anything else being taught about it.
   */
  "reversed",
]);

/** Three stored values only. "Due" and "overdue" are derived on read. */
export const reminderStatusEnum = pgEnum("reminder_status", [
  "pending",
  "completed",
  "dismissed",
]);

export const reminderTypeEnum = pgEnum("reminder_type", [
  "call_back",
  "payment_promise",
  "order_confirmation",
  "send_information",
  "check_stock",
  "other",
]);

/**
 * WHAT CLOSED A REMINDER, which is a different question from who.
 *
 * `person` is somebody pressing the button, which is now a capability rather
 * than something everybody holds. The other three are evidence: a call in the
 * interaction log, an order, a receipt accounts confirmed — and
 * `closed_by_source_id` names that row, so the claim can be opened and read
 * rather than taken on trust.
 *
 * Null on a row closed before this existed. Not backfilled to `person`:
 * guessing is exactly what this column was added to stop.
 */
export const reminderClosureSourceEnum = pgEnum("reminder_closure_source", [
  "person",
  "call",
  "order",
  "payment",
]);

export const complaintStatusEnum = pgEnum("complaint_status", [
  "open",
  "in_progress",
  "awaiting_customer",
  "resolved",
  "closed",
  "rejected",
]);

/**
 * Reconciled to one set covering both the old list and the categories the
 * inbound complaint outcome introduced. Existing records are mapped onto this
 * during migration rather than left pointing at values that no longer exist.
 */
export const complaintCategoryEnum = pgEnum("complaint_category", [
  "product_quality",
  "packaging_damage",
  "dispatch_delay",
  "billing_issue",
  "delivery",
  "pricing",
  "service",
  "shortage",
  /*
   * APPENDED, because `alter type ... add value` appends and the list here has
   * to match what the database actually holds.
   *
   * Wrong Product is the one category in the business's new list with nowhere
   * to go: goods arriving that are not the goods ordered is not a quality
   * fault, not a packaging fault and not a shortage, and folding it into
   * `other` would lose exactly the distinction somebody asked for the category
   * to draw. Every other new label maps onto a member that already existed —
   * see `lib/complaint-labels.ts`, which holds both directions.
   */
  "wrong_product",
  "other",
]);

/*
 * `critical` is the fourth PRIORITY, and it is a fourth severity rather than a
 * relabelling of `high`: the business wants Normal, Urgent and Critical to be
 * three different answers, and three answers cannot be stored in two values.
 * `complaints.slaHours` is keyed by this column, so each one carries its own
 * deadline. `low` is no longer offered on any form and stays for the rows that
 * already hold it.
 */
export const severityEnum = pgEnum("severity", [
  "low",
  "medium",
  "high",
  "critical",
]);

/**
 * §6.2 — where a credit note request has got to. The CRM owns the REQUEST and
 * nothing beyond it: approving, rejecting and issuing all happen in the
 * external system, and this column only records what came back. Until there is
 * an Accounts app to route to, everything sits at "requested".
 */
export const creditNoteStatusEnum = pgEnum("credit_note_status", [
  "requested",
  "under_review",
  "approved",
  "rejected",
  "issued",
  /* Issued, then taken back: its receipt is reversed, never deleted (0360). */
  "cancelled",
]);

export const messageStatusEnum = pgEnum("message_status", [
  "prepared",
  "copied",
  "sent_manually",
  "queued",
  "sent",
  "delivered",
  "read",
  "failed",
  "cancelled",
]);

export const sendModeEnum = pgEnum("send_mode", ["manual", "automatic"]);
/**
 * "both" is a standing instruction on a customer, never a message: a message
 * goes to exactly one place, so a both-ways customer produces two rows. The
 * enum is shared, so read `waMessages.destKind` as personal-or-group only.
 */
export const destKindEnum = pgEnum("dest_kind", ["personal", "group", "both"]);

export const templateCategoryEnum = pgEnum("template_category", [
  "order_confirmation",
  "payment_reminder",
  "routine_check_in",
  "reactivation",
  "other",
]);

export const followUpChannelEnum = pgEnum("follow_up_channel", ["whatsapp", "call"]);

export const watchOutcomeEnum = pgEnum("watch_outcome", [
  "contacted",
  "reminder_set",
  "deactivation_requested",
  "not_actually_inactive",
]);

export const helpTypeEnum = pgEnum("help_type", [
  "sop",
  "call_script",
  "system_guide",
  "policy",
]);

export const settingTypeEnum = pgEnum("setting_type", [
  "integer",
  "decimal",
  "text",
  "boolean",
  "structured",
]);

export const runStatusEnum = pgEnum("run_status", [
  "active",
  "paused",
  "completed",
  "cancelled",
]);

/* ---------------------------------------------------------------- §4 files */

/**
 * What an attachment hangs off. An attachment is created BEFORE its parent
 * exists — the upload starts the moment a file is chosen, and the interaction
 * or complaint it belongs to is only written when the form saves — so both
 * parent columns are nullable and a row with neither is an orphan waiting to
 * be bound or swept.
 */
export const attachmentParentEnum = pgEnum("attachment_parent", [
  "interaction",
  "complaint",
  "follow_up_attempt",
  /** Proof of payment: a transfer screenshot, a cheque, a deposit slip. */
  "payment_receipt",
  /**
   * A screenshot of the fault, sent with the report itself. The first two
   * parents behind a file that has no customer at all — which is why
   * `canRead` asks who may see the THREAD rather than falling through to a
   * customer's scope.
   */
  "feedback",
  /** A screenshot attached to one reply in the thread, either direction. */
  "feedback_message",
  /* ------------------------------------------------------------------
   * MBOS parents. A shop photograph, a bill photograph, a check-in selfie
   * and a sample handover are all files somebody has to be able to OPEN
   * later, and `/api/attachments/[id]` decides that from the parent kind —
   * so a file whose parent has no kind is a file nobody can read.
   *
   * They are declared here and USED by nothing yet, deliberately: Postgres
   * refuses to use an enum value in the transaction that adds it, and
   * drizzle-kit applies every pending migration in one. Declaring them a
   * migration early is what lets the MBOS routes use them at all.
   * ------------------------------------------------------------------ */
  "mbos_visit",
  "mbos_expense",
  "mbos_attendance",
  "mbos_sample",
  "mbos_task",
  "mbos_document",
  /**
   * Training material. It could have borrowed `mbos_document` and that would
   * have been wrong where it matters: `canRead` decides who may open a file
   * FROM the parent kind, so a course deck filed as a document would be read
   * under the document rules — role lists and a customer's scope, neither of
   * which a course has.
   */
  "mbos_course",
  /**
   * A photograph of an odometer, or a bus ticket. Its own parent kind rather
   * than `mbos_expense`, because `canRead` decides who may open a file FROM
   * the parent kind — and a leg is read under the salesman's own scope while
   * an expense is read under a claim's.
   */
  "mbos_travel_leg",
  /**
   * §12 — the signed distributor agreement, and its own parent kind for the
   * usual reason: `canRead` decides who may open a file FROM the parent kind.
   *
   * Filed as `mbos_document` it would be read under the document rules, which
   * are role lists and a customer's scope — a commercial contract handed to
   * every salesman holding the field app. Left unparented, which is what it was
   * before this value existed, `sweepOrphans` deletes the bytes within
   * `attachments.orphanCleanupHours` and marks the row removed: the same
   * nightly job that quietly destroyed every field photograph for months.
   *
   * `parentId` is the CUSTOMER, because the agreement is about the account and
   * not about the application row — a profile can be superseded and the
   * contract it produced is still the contract.
   */
  "distributor_agreement",
  /**
   * The policy document as HR issued it. Nothing parses it; it is the source
   * of record, so that the rates typed beside it can always be checked
   * against the thing they were typed from.
   */
  "expense_policy",
  /**
   * A photograph of the shop, taken while raising a lead.
   *
   * Its own kind rather than `mbos_visit`, because `canRead` decides who may
   * open a file FROM the parent kind and there is no visit behind a lead at
   * the moment the picture is taken. A lead IS a `customers` row, so this one
   * resolves straight through the customer's own scope.
   */
  "mbos_lead",
  /**
   * A price list somebody uploaded to be parsed — the PDF, scan or photograph
   * itself. No customer behind it: who may open one is whoever may read price
   * lists at all, asked in `canRead` under its own branch.
   */
  "price_list_document",
  /* ERP parents (docs/erp). Each is read under the ERP screen it belongs to —
     see `canReadErpAttachment` — never under a customer's scope. */
  /** Evidence on a purchase test: the pH, colour, paint and density photos and the video. */
  "erp_test",
  /** A supplier bill photographed onto a purchase (AI-1). */
  "erp_purchase",
  /** A complaint photograph, or the issued credit-note file. */
  "erp_request",
  /** The lorry receipt, photographed (AI-8). */
  "erp_transport",
  /** An uploaded help video. */
  "erp_video",
  /** A vendor's quotation, photographed or as its PDF. */
  "erp_quotation",
  /** A lorry receipt the dispatch team uploaded to the Logistics LR desk (0250). */
  "erp_lr",
  /** Retired with the petty cash module (0249). Postgres cannot drop an enum
      value, so it stays declared; nothing writes it. */
  "erp_petty",
  /** A vendor return's photographs and documents, a return outward's (0258). */
  "erp_vendor_return",
  /** A customer return's photographs and transport papers (0258). */
  "erp_customer_return",
  /** A waste disposal's certificate or receipt (0258). */
  "erp_waste",
  /** A can's own photographs, up to three (0263). */
  "erp_raw_material",
  /** A can group's photographs, up to three (0263). */
  "erp_material_group",
  /** An SFG lot's QC evidence photographs and video, keyed by lot code (0265). */
  "erp_sfg_qc",
  /** A Petty Cash transaction's bill, invoice or slip (0283). */
  "erp_money_txn",
  /** An order's Tally invoice PDF (0292), parent id the order number — read under Orders, and by the customer through the tracking link once the invoice is available. */
  "erp_invoice",
  /* HRMS parents: read under the HRMS screen the record lives on (see
     lib/hrms/attachments.ts), never under a customer's scope. */
  "hrms_attendance",
  "hrms_employee",
  "hrms_office",
  "hrms_asset",
  "hrms_document",
  "hrms_journey",
  /** A vendor's invoice (proforma, tax invoice, debit note…) on a payout. Read
      by whoever holds Accounts → Vendor payouts. */
  "vendor_payout_invoice",
  /** The photograph of a loaded truck the dispatch team takes as proof (factory app). */
  "factory_task",
  /** A screenshot somebody attached when closing a task (the Tasks app). Read by
      whoever can see the task — see `canSeeTask` in lib/tasks/service.ts. */
  "task",
  /** A scan of a Locker asset — a licence, a policy, an agreement. Read by
      whoever may open that asset's category in the Locker (lib/locker/access.ts). */
  "locker_asset",
  /** A file a meeting was read from — the PDF, scan or document uploaded on
      the Meetings app. Read by whoever holds Meetings (lib/meetings/service.ts). */
  "meeting",
]);

/**
 * Removed is a state, not a deletion. Nothing representing a customer
 * interaction is destroyed here (§3.1 rule 2), and a payment proof especially
 * may be wanted by accounts long after somebody tidied it off a screen.
 */
export const attachmentStatusEnum = pgEnum("attachment_status", [
  "uploading",
  "available",
  "failed",
  "removed",
]);

export const appIdEnum = pgEnum("app_id", [
  "crm",
  "field",
  /** The office end of MBOS. `field` is the handset; these are two audiences. */
  "sales",
  "accounts",
  "people",
  "reports",
  "hrms",
  "admin",
  /** Performance across every app, on one screen. Granted deliberately. */
  "founder",
  /** Website Enquiries — its own app, granted separately from CRM/Accounts/HRMS. */
  "enquiries",
  /** The factory, the godowns and fulfilment: purchase to dispatch. */
  "erp",
  /** The CMS for mahek-website — its own app, granted separately like `enquiries`. */
  "website",
  /** Hiring and onboarding — the pipeline that ends in a provisioned account. */
  "hire",
  /** The factory floor's phone app: mixing, filling, packing, dispatch. */
  "factory",
  /** Documentation — every app's guide, rules and developer reference, in one place. */
  "docs",
  /** Tasks — every task a person has, from every app, in one place. */
  "tasks",
  /** Studio — personalised festival and promotional posters for leads and customers. */
  "studio",
  /** Locker — the company's licences, policies, contracts, subscriptions and the password vault. */
  "locker",
  /** Meetings — notes and transcripts read by AI into summaries and suggested tasks. */
  "meetings",
  /**
   * The AI connector — MahekOne inside Claude or ChatGPT, over MCP. Granting it
   * lets somebody connect an assistant to their own account; there is no web
   * screen behind it. See `src/lib/mcp/` and docs/agents/mcp-connector.md.
   */
  "connector",
]);

/* --------------------------------------------------------- §2 configuration */

/**
 * Every business threshold lives here, never as a constant in code. Values are
 * JSON so one table serves integers, decimals, text, booleans and structures.
 * Defaults and validation live in lib/config/registry.ts.
 */
export const appSettings = pgTable("app_settings", {
  key: text("key").primaryKey(),
  value: jsonb("value").notNull(),
  valueType: settingTypeEnum("value_type").notNull(),
  category: text("category").notNull(),
  label: text("label").notNull(),
  description: text("description").notNull().default(""),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  updatedById: text("updated_by_id"),
});

/**
 * Credentials for outside services, set from the Admin Console.
 *
 * A DELIBERATELY separate table from `app_settings`, because everything that
 * makes that table good makes it wrong for a secret: settings are rendered on
 * a screen, exported and imported as JSON, and written to `audit_log` with
 * their before and after values. A key stored there would be readable in four
 * places at once, and one of them is a log nobody prunes.
 *
 * `value` is the secret and NOTHING selects it except the code that is about
 * to make the call. Screens read `last4` and `updatedAt` — enough to tell one
 * key from another and to know when it changed, useless to whoever is looking
 * over somebody's shoulder.
 *
 * It is stored as written rather than encrypted, and the screen says so. There
 * is nowhere to keep an encryption key that the app can read and a database
 * backup cannot — a key in the environment would put us back to needing shell
 * access, which is the problem this table exists to solve. What it buys is a
 * credential a manager can rotate from a screen; what it costs is that a
 * database dump carries it. Treat a dump accordingly.
 */
export const appSecrets = pgTable("app_secrets", {
  /** `openai.apiKey`, `anthropic.apiKey`, `gateway.apiKey`. */
  name: text("name").primaryKey(),
  value: text("value").notNull(),
  /** The tail of the key, for telling one from another on a screen. */
  last4: text("last4").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  updatedById: text("updated_by_id"),
});

/**
 * WHAT IS KNOWN ABOUT AN OLA MAPS KEY THAT RAN OUT.
 *
 * MahekOne may hold several Ola accounts' keys and spends them in order,
 * moving to the next only once Ola has actually refused the one in force for
 * quota. This is where that refusal is remembered, so a redeploy does not go
 * back to hammering a key that is already finished, and so two instances of
 * the app agree about which one is live.
 *
 * KEYED ON THE CREDENTIAL'S NAME and deliberately not two columns on
 * `app_secrets`: a key may come from the environment instead of the console,
 * in which case there is no `app_secrets` row to hang anything off. The fact
 * is about the account behind the name.
 *
 * Nothing spendable is stored here — not the value, not even its last four.
 */
export const olaKeyHealth = pgTable("ola_key_health", {
  /** A `SecretName`; `olamaps.apiKey` through `olamaps.apiKey5`. */
  name: text("name").primaryKey(),
  /** When Ola last refused it for quota. The cooldown runs from here. */
  spentAt: timestamp("spent_at", { withTimezone: true }),
  /** `YYYY-MM` in Asia/Kolkata — the month that refusal belongs to. */
  spentMonth: text("spent_month"),
  /** Which signal retired it: `http_429`, `http_403_quota`, `body_quota`. */
  spentSignal: text("spent_signal"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/* ------------------------------------------------------------------ §3.2 user */

export const users = pgTable(
  "users",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    /**
     * EITHER OF THESE SIGNS SOMEBODY IN, and neither is guaranteed.
     *
     * `signIn` has always matched the last ten digits of the work number as
     * readily as the whole email, so both are credentials — but only one of
     * them is a thing every person here HAS. A field salesman is issued a
     * handset and a number and no company mailbox, and requiring an address
     * for him meant the office typed one in that nobody would ever read, which
     * is a fact invented to satisfy a column.
     *
     * So the constraint is "at least one", and it lives in `setAccess` where
     * the two can be weighed together rather than on either column, which can
     * only ever see half the answer.
     *
     * Both are unique where present. `users_email_key` has always said so;
     * `users_phone_key` is partial, because Postgres lets a unique index hold
     * any number of NULLs and there is nothing to spread about an absent
     * number. Without it two accounts could share a work number and `signIn`
     * would take whichever row came back first — silently signing somebody in
     * as a colleague, or refusing them because it checked the other one's
     * password.
     */
    email: text("email"),
    phone: text("phone"),
    passwordHash: text("password_hash").notNull(),
    role: roleEnum("role").notNull().default("associate"),
    initials: text("initials").notNull(),
    /** The manager a telecaller reports to — drives a manager's team scope. */
    reportsToId: text("reports_to_id"),
    /**
     * What the SHEETS call this person, where that is not what MahekOne calls
     * them — and the one thing that gives a field salesman a book.
     *
     * A salesperson is a NAME, not an account: `customers.sales_person_name`
     * holds "Prakash Vasudev Prasad" as the party sheet spells it, and nothing
     * has ever joined that string back to a login. So a field salesman signed
     * in to MBOS, `scopedToUsers` matched him against `sales_am_id` and
     * `back_office_am_id`, found him in neither, and his handset showed an
     * empty book — correctly, and with nothing on any screen able to say why.
     *
     * This is the join. It is DELIBERATE rather than inferred from
     * `users.name`: matching on that would mean renaming somebody, or hiring a
     * second person with the same name, silently changing who can see which
     * customers. A scope rule that moves on its own is the one kind this
     * codebase cannot have. `npm run salesman:link` proposes the links by
     * folding the two sets of names together and refuses the ambiguous ones
     * rather than picking.
     *
     * NULL is the ordinary state for everybody who is not a field salesman,
     * and it costs nothing: the match is only ever asked inside MBOS, and a
     * null answers no.
     */
    salesPersonName: text("sales_person_name"),
    /**
     * WHICH HRMS EMPLOYEE THIS ACCOUNT IS, said rather than guessed.
     *
     * The second link of exactly the same kind as `salesPersonName` above, for
     * the same reason and with the same rule about not inferring it. Pay, days
     * worked and reimbursements are all read by joining `users` to `employees`
     * on `lower(email)` or `company_mobile = users.phone`, and on the real
     * book that heuristic finds nobody: 56 of 71 employees carry no email at
     * all, the accounts are `@mahek.in` while the sheet holds personal gmail
     * addresses, and the work numbers on the accounts are not the company
     * mobiles in the sheet. So every field salesman's salary read blank, on a
     * screen where a missing number and a zero one look identical.
     *
     * It CANNOT be fixed by matching harder, and that is the load-bearing
     * part. The book carries `Pritesh Doshi` and `Pritesh Bipin Doshi` as two
     * rows at two different salaries sharing one company mobile, so a name
     * match picks one and is wrong half the time about somebody's pay. Held,
     * never auto-picked — the same rule the catalogue import follows for a
     * name carried by two legacy product ids.
     *
     * Written in two places and nowhere else: `setAccess`, where an account is
     * created FROM an employee and the answer is already in hand, and
     * `npm run employee:link`, which proposes the unambiguous ones and refuses
     * the rest rather than choosing. NULL is the ordinary state and costs
     * nothing — every read falls back to the old heuristic where this is null,
     * which is why adding it moved no figure on any screen.
     *
     * The constraint itself lives in the migration and NOT in a
     * `.references()` here, for the reason `reportsToId` above carries none:
     * `employees` references `sheetSyncRuns`, which references `users`, so
     * declaring that arrow closes a cycle and TypeScript gives up inferring
     * all three tables — `users implicitly has type any`, and every query in
     * the app silently loses its checking at once. The database still has the foreign key
     * and the `on delete set null`; Drizzle simply does not need to know.
     */
    employeeId: text("employee_id"),
    /**
     * An administrator said this account is NOT an employee — a shared desk
     * login, an outside accountant. It leaves the "Not linked to HRMS" list
     * and is never guessed onto a payroll row. See `person-directory.ts`.
     */
    notEmployee: boolean("not_employee").notNull().default(false),
    active: boolean("active").notNull().default(true),
    /**
     * Moves whenever anything deciding what this person may see moves — apps,
     * screens, level, active, password, reporting lines. Database triggers
     * (0415) keep it; never written by hand. The AI connector reads it on
     * every call and keys its caches by it.
     */
    accessVersion: integer("access_version").notNull().default(0),
    lastLoginAt: timestamp("last_login_at", { withTimezone: true }),
    /**
     * How far from home this salesman must go before his day stops being
     * flagged "stayed near home", in km. NULL is the company's
     * `mbos.attendance.nearHomeKm`; 0 switches the flag off for him — a man
     * whose whole beat is his own neighbourhood. A manager's decision, never
     * derived. See docs/agents/home-time-and-field-integrity.md.
     */
    mbosNearHomeKm: doublePrecision("mbos_near_home_km"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    createdById: text("created_by_id"),
    updatedById: text("updated_by_id"),
  },
  (t) => [
    uniqueIndex("users_email_key").on(t.email),
    uniqueIndex("users_phone_key").on(t.phone).where(sql`${t.phone} is not null`),
    index("users_reports_to_idx").on(t.reportsToId),
    /* One account per employee. Two accounts claiming one payroll row would
       show the same salary twice with no way to tell which was meant. */
    uniqueIndex("users_employee_key")
      .on(t.employeeId)
      .where(sql`${t.employeeId} is not null`),
  ],
);

export const appAccess = pgTable(
  "app_access",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    app: appIdEnum("app").notNull(),
    /**
     * The role this grant is held under.
     *
     * A person wears several hats and the account could hold one: Vikram is a
     * manager in the CRM and a clerk in Accounts, which are different powers
     * over different data rather than one power applied twice. Before this,
     * whoever set the account up picked the most powerful of the hats and
     * everything else came with it silently.
     *
     * NULL MEANS the account's primary role — which is what every row meant
     * before this column existed, and what `npm run app:grant` still writes: a
     * terminal that knows nothing about roles has to go on granting an app
     * that works.
     *
     * It decides CAPABILITIES as a union — hold one under any hat and you hold
     * it — and it now decides SCOPE per app as well. `src/proxy.ts` names the
     * app on the request and `resolveScope` reads the grant for THAT app, so a
     * manager hat on the Sales Dashboard no longer widens what the same person
     * sees in the CRM. Before that it did: `users.role` is the widest role held
     * anywhere, and an admin anywhere was an admin everywhere for reading.
     *
     * Resolving per app can only ever NARROW, because the derived role is the
     * widest of these. A row with no role here is the account's own, so a grant
     * written by `npm run app:grant` behaves exactly as it always did.
     */
    role: roleEnum("role"),
    /**
     * Whose records they see in this app, under the screen model. NULL until
     * the grant is converted (`access-screens-backfill`, or a save in the
     * Manage access dialog); set, it decides the scope and turns on the ticks.
     */
    position: accessPositionEnum("position"),
    grantedById: text("granted_by_id").references(() => users.id),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("app_access_user_app_key").on(t.userId, t.app),
    index("app_access_user_idx").on(t.userId),
    index("app_access_role_idx").on(t.role),
  ],
);

/**
 * Which screens inside an app somebody may open.
 *
 * `app_access` grants the CRM; this narrows it to the parts of the CRM they
 * work in. The module keys are `lib/modules.ts` — this table holds no labels,
 * because a label on a grant row is a second place for a screen's name to live
 * and they drift the first time one is renamed.
 *
 * NO ROWS FOR AN APP MEANS EVERY MODULE OF IT. That is not a shortcut, it is
 * the reason adding this moved nothing: every grant that existed before kept
 * meaning precisely what it meant, and a grant narrows only once somebody has
 * unticked something on the access screen. It also keeps `npm run app:grant`
 * and the provisioning path honest — neither knows about modules, and an app
 * granted from a terminal opens whole rather than opening empty.
 *
 * `app` is stored beside the key rather than parsed back out of it, so
 * revoking an app can delete its module rows in one statement.
 */
export const appModuleAccess = pgTable(
  "app_module_access",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    app: appIdEnum("app").notNull(),
    /** A key from `lib/modules.ts`, e.g. `crm.reminders`. */
    module: text("module").notNull(),
    grantedById: text("granted_by_id").references(() => users.id),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("app_module_access_user_module_key").on(t.userId, t.module),
    index("app_module_access_user_app_idx").on(t.userId, t.app),
  ],
);

/**
 * The screen model of access: one row per person per screen they may open.
 *
 * A row is Access — the screen and every ordinary action on it. `canEdit` is
 * any row, modal or detail edit there; `canDelete` is the special one and
 * needs Edit (the database refuses it without). `editByDelete` marks an Edit
 * that Delete brought along, so unticking Delete takes back only that one.
 * The rules live in `lib/access/permission-rules.ts`, which the dialog and the
 * save both run.
 *
 * Unlike `app_module_access`, NO ROWS MEANS NO SCREENS: every converted grant
 * is written out in full. Filled by `npm run jobs -- access-screens-backfill`
 * and by every save in the Manage access dialog; read by `hatsFor` for every
 * grant whose `app_access.position` is set.
 */
export const appScreenAccess = pgTable(
  "app_screen_access",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    app: appIdEnum("app").notNull(),
    /** A screen key: `lib/modules.ts`, or `lib/access/handset-screens.ts` for the Salesman App. */
    screen: text("screen").notNull(),
    canEdit: boolean("can_edit").notNull().default(false),
    canDelete: boolean("can_delete").notNull().default(false),
    editByDelete: boolean("edit_by_delete").notNull().default(false),
    grantedById: text("granted_by_id").references(() => users.id),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("app_screen_access_user_screen_key").on(t.userId, t.screen),
    index("app_screen_access_user_app_idx").on(t.userId, t.app),
    check("app_screen_access_delete_needs_edit", sql`not ${t.canDelete} or ${t.canEdit}`),
  ],
);

/**
 * One row per person per day they opened MahekOne.
 *
 * The name is a misnomer kept for now, and the misnomer had consequences: two
 * screens told people their attendance was recorded, which it is not. A
 * sign-in says somebody opened the app — from home, on a phone, at 2am — and
 * `signedOutAt` only fills in for the few who press Sign out rather than
 * closing the tab, so no hours can be derived from a pair of these.
 *
 * Attendance is a check-in system with its own screens and its own rules, and
 * it is not built yet. When it is, it takes this name and this table becomes
 * what it always was: a sign-in log. Until then, nothing may present it as a
 * record of who was at work.
 */
export const attendance = pgTable(
  "attendance",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    day: date("day").notNull(),
    signedInAt: timestamp("signed_in_at", { withTimezone: true }).notNull(),
    signedOutAt: timestamp("signed_out_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("attendance_user_day_key").on(t.userId, t.day),
    index("attendance_day_idx").on(t.day),
  ],
);

export const sessions = pgTable(
  "sessions",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    /**
     * When this session last proved its password. The Admin Console opens only
     * for a session confirmed within `auth.console.confirmMinutes`; null is a
     * session that has to confirm first. See `lib/console-confirm.ts`.
     */
    confirmedAt: timestamp("confirmed_at", { withTimezone: true }),
    /**
     * Opened on the factory floor with a PIN or its SMS code: good for /factory
     * and /api/factory only. `getCurrentUser` answers nobody for it anywhere
     * else, and it is never password-confirmed. See 0379_factory_only_sessions.
     */
    factoryOnly: boolean("factory_only").notNull().default(false),
    /**
     * An AI connector's access token (Claude, ChatGPT — over MCP). Good for
     * `/mcp` (and its old address `/api/mcp`) and nothing else: `getCurrentUser` answers nobody for it
     * anywhere else. Ending a person's sessions ends the connection too,
     * because a refresh needs this row to still exist. See `src/lib/mcp/`.
     */
    mcpGrantId: text("mcp_grant_id").references((): AnyPgColumn => mcpGrants.id, { onDelete: "cascade" }),
  },
  (t) => [index("sessions_user_idx").on(t.userId)],
);

/* ------------------------------------------------------------ AI connector */

/**
 * An assistant (Claude, ChatGPT, Claude Code) that registered itself with
 * MahekOne's OAuth server. Registration is open, as MCP clients expect; it
 * grants nothing — a person still signs in and agrees on the consent screen,
 * and only redirect addresses on `mcp.redirectHosts` are accepted.
 */
export const mcpClients = pgTable("mcp_clients", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  redirectUris: jsonb("redirect_uris").$type<string[]>().notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * One person's agreement that one assistant may act for them. The refresh
 * token is stored hashed; the access token is a `sessions` row pointing back
 * here. Revoking sets `revoked_at` and deletes those sessions.
 */
export const mcpGrants = pgTable(
  "mcp_grants",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    clientId: text("client_id")
      .notNull()
      .references(() => mcpClients.id, { onDelete: "cascade" }),
    /** "read", or "read write" — what the person ticked on the consent screen. */
    scopes: text("scopes").notNull(),
    refreshHash: text("refresh_hash").notNull(),
    /** The refresh token before the last rotation: presenting it again is a replay, and ends the grant. */
    prevRefreshHash: text("prev_refresh_hash"),
    /** The live access token's session row. Gone means the person's sessions were ended. */
    accessSessionId: text("access_session_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
  },
  (t) => [
    index("mcp_grants_user_idx").on(t.userId),
    uniqueIndex("mcp_grants_refresh_key").on(t.refreshHash),
  ],
);

/** A one-use, five-minute authorization code, stored hashed. PKCE S256 only. */
export const mcpAuthCodes = pgTable("mcp_auth_codes", {
  codeHash: text("code_hash").primaryKey(),
  clientId: text("client_id")
    .notNull()
    .references(() => mcpClients.id, { onDelete: "cascade" }),
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  redirectUri: text("redirect_uri").notNull(),
  codeChallenge: text("code_challenge").notNull(),
  scopes: text("scopes").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  usedAt: timestamp("used_at", { withTimezone: true }),
});

/**
 * Every tool call through the connector: who, which tool, how long, whether it
 * worked. Inputs are not kept — only a hash, so a repeated write inside
 * `mcp.duplicateWriteSeconds` returns the first answer instead of saving twice.
 */
export const mcpCalls = pgTable(
  "mcp_calls",
  {
    id: text("id").primaryKey(),
    grantId: text("grant_id")
      .notNull()
      .references(() => mcpGrants.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    tool: text("tool").notNull(),
    write: boolean("write").notNull().default(false),
    ok: boolean("ok").notNull(),
    ms: integer("ms").notNull(),
    error: text("error"),
    argsHash: text("args_hash"),
    /** A write's answer, so a duplicate can be given the same one. Reads keep nothing. */
    result: jsonb("result"),
    /** Rows the answer carried — what the daily budget counts. */
    rows: integer("rows").notNull().default(0),
    ip: text("ip"),
    /** The address the request came to — `/mcp`, or the old `/api/mcp` while anybody still uses it. */
    via: text("via"),
    /** Refused by a guardrail (access, budget, block) rather than failed. */
    refused: boolean("refused").notNull().default(false),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("mcp_calls_grant_at_idx").on(t.grantId, t.at.desc()),
    index("mcp_calls_user_at_idx").on(t.userId, t.at.desc()),
    index("mcp_calls_at_idx").on(t.at),
  ],
);

/** The connector's opinion about one person; no row = the organisation's defaults. */
export const mcpPeople = pgTable("mcp_people", {
  userId: text("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  blockedAt: timestamp("blocked_at", { withTimezone: true }),
  blockedById: text("blocked_by_id").references(() => users.id),
  blockedReason: text("blocked_reason"),
  /** default | allowed | denied — changes for this person alone. */
  writes: text("writes").notNull().default("default"),
  consentedAt: timestamp("consented_at", { withTimezone: true }),
  consentVersion: integer("consent_version"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/** A day's use per person — the budgets, and history after mcp_calls is swept. */
export const mcpDaily = pgTable(
  "mcp_daily",
  {
    day: date("day", { mode: "string" }).notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    calls: integer("calls").notNull().default(0),
    rows: integer("rows").notNull().default(0),
    writes: integer("writes").notNull().default(0),
    orders: integer("orders").notNull().default(0),
    refused: integer("refused").notNull().default(0),
  },
  (t) => [primaryKey({ name: "mcp_daily_pk", columns: [t.day, t.userId] })],
);

/** A money-like change shown to the person first; the change must bring this back. */
export const mcpPreviews = pgTable("mcp_previews", {
  tokenHash: text("token_hash").primaryKey(),
  grantId: text("grant_id")
    .notNull()
    .references(() => mcpGrants.id, { onDelete: "cascade" }),
  tool: text("tool").notNull(),
  argsHash: text("args_hash").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  usedAt: timestamp("used_at", { withTimezone: true }),
});

/**
 * One wrong password. `account` is the user id where the name typed matched
 * somebody, otherwise the name as normalised; `address` is the client IP.
 * Read by `lib/services/sign-in-throttle.ts` and nothing else.
 */
export const signInFailures = pgTable(
  "sign_in_failures",
  {
    id: text("id").primaryKey(),
    account: text("account").notNull(),
    address: text("address"),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("sign_in_failures_account_idx").on(t.account, t.at),
    index("sign_in_failures_address_idx").on(t.address, t.at),
  ],
);

/**
 * Reset links. Only the SHA-256 of the token is stored, so a copy of this table
 * cannot be turned into a working link — the same reason `users` keeps a hash
 * rather than a password. A link works once and expires; requesting a new one
 * marks every earlier link for that account used, so only the newest works.
 */
export const passwordResets = pgTable(
  "password_resets",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    tokenHash: text("token_hash").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    usedAt: timestamp("used_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("password_resets_token_key").on(t.tokenHash),
    index("password_resets_user_idx").on(t.userId),
  ],
);

/**
 * Sign-in-as-somebody links. Same shape as `password_resets` and the same
 * reason: only the SHA-256 of the token is stored, a link works once and
 * expires quickly, and `createdById` is who to hold responsible — an admin
 * minted this one, whoever holds the URL can spend it, and the row keeps
 * both facts. Never the account's own password; this bypasses it entirely,
 * which is exactly why generating one is restricted to admins and every use
 * is written to `audit_log` under the admin's id, not the person signed
 * into afterwards.
 */
export const impersonationTokens = pgTable(
  "impersonation_tokens",
  {
    id: text("id").primaryKey(),
    /** Who the link signs in as. */
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** The admin who minted it. */
    createdById: text("created_by_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    tokenHash: text("token_hash").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    usedAt: timestamp("used_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("impersonation_tokens_token_key").on(t.tokenHash),
    index("impersonation_tokens_user_idx").on(t.userId),
  ],
);

/* -------------------------------------------------------------- §3.3 customer */

/** A record is one or the other, and the difference decides what is shown. */
/**
 * Every rung of every ladder, in one enum.
 *
 * THE FIRST SIX ARE THE LADDER THIS SHIPPED WITH and they are kept exactly as
 * they were. A lead with no `leadSalesType` climbs those six and nothing about
 * it changed on the day the rest arrived — which is what let this land without
 * touching a single existing row, the console funnel, or the owner's cohort
 * conversion. `lib/engines/lead-ladder.ts` is what decides which rungs belong
 * to which ladder; nothing reads this list in order.
 *
 * `won` and `lost` stay terminal for all three ladders. `customer` and
 * `active_distributor` are the funnel's own final rungs and are NOT the same
 * statement as `customers.kind` — see the note on `leadSalesType`.
 */
export const mbosLeadStageEnum = pgEnum("mbos_lead_stage", [
  /* the original six */
  "new",
  "contacted",
  "qualified",
  "negotiation",
  /**
   * A live prospect that is not moving, and why.
   *
   * Genuinely different from `lost`, which is the end: nobody rings a lost
   * lead again and its reason is the only thing the record is still worth.
   * This one is a plant shutdown, a budget quarter, a decision maker abroad —
   * and folding the two into one word made every stalled lead look dead, which
   * is how a real prospect gets archived by the staleness sweep.
   */
  "on_hold",
  "won",
  "lost",
  /* shared by the direct-customer and third-party ladders */
  "suspect",
  "prospect",
  "qualification",
  "sample_trial",
  "sample_received",
  "sample_review",
  "first_order",
  "delivery",
  "payment",
  "second_order",
  "customer",
  /* the distributor appointment ladder */
  "management_review",
  "commercial_discussion",
  "distributor_approval",
  "distributor_agreement",
  "initial_stock_order",
  "active_distributor",
]);

/**
 * Which ladder a lead climbs, and the three ways Mahek sells.
 *
 * Direct is Mahek to the shop. Distributor is an appointment — the objective is
 * a signed distributor, not a sample. Third party is Mahek to a distributor to
 * the shop, where the goods reach a counter we do not invoice.
 *
 * NULL is the fourth answer and the load-bearing one: it means a lead raised
 * before any of this existed, and it climbs the original six rungs. Nothing
 * backfills it, because guessing which of three ladders somebody was on is a
 * decision dressed as a migration.
 */
export const leadSalesTypeEnum = pgEnum("lead_sales_type", [
  "direct",
  "distributor",
  "third_party",
]);

/**
 * Who answered a stage move, and under what authority.
 *
 * A gate that was overridden is not the same event as a gate that was passed,
 * and a month later the only thing that can tell them apart is this column.
 */
export const leadTransitionKindEnum = pgEnum("lead_transition_kind", [
  /* every condition was met */
  "passed",
  /* a manager moved it anyway, with a reason */
  "overridden",
  /* moved back down the ladder */
  "reverted",
  /* a Sales Manager chose a later stage from Qualification, skipping the rungs between */
  "skipped",
]);

export const customerKindEnum = pgEnum("customer_kind", ["lead", "customer"]);

/**
 * What the account IS in the trade — a dealer, a manufacturer who buys to
 * consume, a distributor who resells, a retailer. It decides which price list
 * applies and how the field team filters a customer list, and it is a fact
 * about the customer rather than a segment somebody assigns, which is why it
 * sits here and not on an MBOS-private table.
 */
export const customerTypeEnum = pgEnum("customer_type", [
  "dealer",
  "manufacturer",
  "distributor",
  "retailer",
  "private_limited_user",
]);

/** How much this account could be worth, in a salesman's judgement. */
export const customerPotentialEnum = pgEnum("customer_potential", [
  "high",
  "medium",
  "low",
]);

/**
 * §4.1 — HOW HARD TO PUSH, as against how much it is worth.
 *
 * Deliberately NOT `customerPotentialEnum` above, though the three words are
 * the same. Potential is a judgement about the ACCOUNT — what it could spend in
 * a month — and it is derived from figures. This is a judgement about the WORK:
 * which of forty leads a salesman should get to first. A big shop nobody can
 * reach this quarter is high potential and low priority, and one list cannot
 * hold both readings.
 *
 * Mahek's instruction is that the MANAGER controls it, which is the whole
 * reason it is a column rather than a sort order: a priority the person being
 * measured can set himself is a priority that follows whatever he feels like
 * doing. Null means nobody has judged it, and is not the same as low.
 */
export const leadPriorityEnum = pgEnum("lead_priority", ["high", "medium", "low"]);

/**
 * §5.3 — the sales manager's verdict on a salesman's qualification checklist.
 *
 * `incomplete` and `clarification` BLOCK, on Mahek's instruction, which is a
 * reversal: the review used to be recorded and change nothing, so a manager
 * could write "this is not finished" and watch the lead move on regardless.
 * The checklist alone decided. That made the review a comment rather than a
 * gate, and a comment nobody has to answer is one people stop writing.
 *
 * `verified` is the manager standing behind the salesman's answers. Null is a
 * checklist nobody has reviewed yet, which does NOT block — demanding a review
 * that nobody has been asked for would stop every lead in the book on the day
 * it shipped.
 */
export const leadQualificationReviewEnum = pgEnum("lead_qualification_review", [
  "verified",
  "incomplete",
  "clarification",
]);

/* ══════════════════════════════════════════════════ where a shop actually is

   THE PLACE MASTER, read off the book rather than typed into it.

   `customers.city` is what the sheet says, and on the real book that is 1,165
   distinct strings across 5,925 shops — 675 of them naming one shop, 355
   carrying a comma because whole postal addresses were dropped into the
   column. `beat`, `area` and `territory_region` are empty on every row. So a
   journey is proposed against a flat datalist of whatever anybody spelled, a
   territory is allocated by comparing that same text, and there is no third
   rung to allocate an area with.

   No rule over those strings can produce a hierarchy — the city is the first
   comma-separated field in one row and the sixth in the next. What produces
   one is the COORDINATE: 4,930 of these shops carry a pin somebody stood on,
   and a reverse geocode of one answers with the administrative tree the shop
   is actually in.

   It is a table and not a derivation like `knownPlaces`, because a tree needs
   ids: a journey stop, a territory row and a report all have to name the same
   node, and naming it by text is what put "bhiwendi" and "bhiwandi" in two
   territories. It still obeys that function's rule — every node is built from
   shops that resolved to it, so the picker can never offer somewhere no
   customer is.                                                              */

export const places = pgTable(
  "places",
  {
    id: text("id").primaryKey(),
    /**
     * `state` | `district` | `city` | `area`, coarsest first.
     *
     * TEXT AND NOT AN ENUM. A value added to an enum may not be USED in the
     * transaction that adds it and drizzle-kit runs every pending migration in
     * one, so a fifth rung would fail only on a database built from scratch —
     * which is CI, and never the machine it was written on. `PLACE_KINDS` in
     * `lib/place-parse.ts` is the vocabulary, pure and client-safe because the
     * picker is a client component.
     */
    kind: text("kind").notNull(),
    /** As shown. The first spelling seen wins and nothing rewrites it. */
    name: text("name").notNull(),
    /** `placeKey(name)` — the fold two spellings share, and what a match compares on. */
    key: text("key").notNull(),
    /**
     * What this was picked UNDER. Null on a state, the top of the tree.
     *
     * A real self-reference rather than the empty string `mbosUserTerritories`
     * uses for the same idea: that column stores a NAME and this stores an ID,
     * and a parent deleted out from under its children is the one thing an id
     * must not allow.
     */
    parentId: text("parent_id").references((): AnyPgColumn => places.id, {
      onDelete: "cascade",
    }),
    /**
     * How many shops resolve here. A CACHE, rebuilt with the tree.
     *
     * The picker prints it, because a city of 1 is usually a typo and a
     * district of 400 is where somebody means to start — the same reason
     * `knownPlaces` carries a count on every node.
     */
    shops: integer("shops").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    /*
     * TWO INDEXES FOR ONE RULE. Postgres treats two NULLs as distinct, so a
     * single unique index over (kind, key, parent_id) would happily create
     * Maharashtra twice. The partial pair says the rule at both ends of the
     * tree.
     */
    uniqueIndex("places_root_key")
      .on(t.kind, t.key)
      .where(sql`${t.parentId} is null`),
    uniqueIndex("places_child_key")
      .on(t.kind, t.key, t.parentId)
      .where(sql`${t.parentId} is not null`),
    index("places_parent_idx").on(t.parentId, t.kind),
  ],
);

/**
 * WHAT THE GEOCODER SAID ABOUT ONE SHOP, kept verbatim.
 *
 * The reason it is kept is the lesson the Taken Order tab already taught: a
 * hash-driven sync re-reads nothing when the RULE changes, so 294 rows stayed
 * muted on the strength of a decision already reversed in the code. A reverse
 * geocode costs a request per shop against somebody else's rate limit and
 * re-reading what is stored costs nothing — without this table, improving how
 * an answer is READ would mean spending 4,930 requests to find out whether the
 * improvement helped. `resolve-places-reparse` is the command that exists
 * because of it, the twin of `taken-order-reparse`.
 *
 * A SHOP IS ASKED ONCE. `lookedUpAt` is stamped whether or not an answer came
 * back, so a run does not spend its budget re-asking the unanswerable — the
 * discipline `geocode-job-service.ts` already keeps one table over.
 */
export const customerPlaceLookups = pgTable(
  "customer_place_lookups",
  {
    customerId: text("customer_id")
      .primaryKey()
      .references(() => customers.id, { onDelete: "cascade" }),
    /**
     * `gps` | `geocode` | `pincode` — WHICH EVIDENCE was asked.
     *
     * Not how good it is. A field pin and a geocoded address are both
     * coordinates and are not the same claim: one is somebody standing in the
     * shop, the other is Ola's reading of a line of text, which outside the
     * metros is the centre of a locality and can be several hundred metres
     * from the door.
     */
    source: text("source").notNull(),
    lat: doublePrecision("lat"),
    lng: doublePrecision("lng"),
    /** Exactly what came back. A parse is a reading of this and can be redone. */
    raw: jsonb("raw"),
    /**
     * False means we asked and got nothing usable — distinguishable from never
     * having asked, which is the absence of the row. Two different facts about
     * a shop, and no screen may render them alike.
     */
    ok: boolean("ok").notNull().default(false),
    lookedUpAt: timestamp("looked_up_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("customer_place_lookups_source_idx").on(t.source, t.ok)],
);

export const customers = pgTable(
  "customers",
  {
    id: text("id").primaryKey(),

    /* identity and contact */
    /**
     * The ORDER SHEET's key for this party (`SHEET:<NAME>`), written by the
     * projection and matched on every pass. Not the customer code, and never
     * edited on a screen — see `customerCode`.
     */
    externalCode: text("external_code"),
    /**
     * The customer code people read and quote — "CUS-00001". Set by the
     * database's own sequence on every insert, whatever path writes the row,
     * and never typed or changed (0294).
     */
    customerCode: text("customer_code")
      .notNull()
      .default(sql`('CUS-' || lpad(nextval('customer_code_seq')::text, 5, '0'))`)
      .unique("customers_customer_code_key"),
    name: text("name").notNull(),
    /**
     * The name the SHEETS call this party, kept the first time a person
     * renames it. The Sales Party, Taken Order and Order Details tabs name a
     * party by text, so a rename in the CRM or the ERP would otherwise stop
     * every one of them matching — and the order projection would write the
     * sheet's spelling back over the new name within the half hour. Null means
     * nobody has renamed it, which is every row before 0282. See
     * `lib/customer-rename.ts`.
     */
    sheetName: text("sheet_name"),
    /**
     * Not every account has a single named contact — a shop counter often
     * does not — so this is no longer required to save the record. Business
     * name and phone still are: those are what a bill and a call need.
     */
    contactPerson: text("contact_person"),
    phone: text("phone").notNull(),
    whatsappPhone: text("whatsapp_phone"),
    whatsappDest: destKindEnum("whatsapp_dest").notNull().default("personal"),
    whatsappGroupName: text("whatsapp_group_name"),
    altPhone: text("alt_phone"),
    /**
     * WHERE A PAYMENT REMINDER GOES, when it is not where everything else goes.
     *
     * A MIRROR of the `customer_contacts` row marked `for_payment_reminders`,
     * written by `syncContactMirrors` and by nothing else — the same way
     * `phone` mirrors the primary contact and `whatsapp_phone` the WhatsApp
     * one. The accounts person at a shop is routinely not the person who
     * orders, and a reminder about money sent to the counter is read by
     * whoever happens to be holding the phone. Null means "the WhatsApp
     * number", which is what every customer meant before contacts existed.
     */
    paymentWhatsappPhone: text("payment_whatsapp_phone"),
    address: text("address"),
    city: text("city").notNull(),
    region: text("region"),

    /* ---- what kind of record this is ----
     *
     * A lead has never ordered. It has an owner, a source and a date it was
     * added, and none of the commercial machinery below applies to it: no
     * buying cycle, no outstanding, no monthly target. A customer has ordered
     * and is run by two named account managers instead of a single owner.
     *
     * ownerId stays on both rows. For a lead it IS the owner. For a customer
     * it is history — salesAmId is who the record answers to — and it is kept
     * so a converted lead still records who found them.
     */
    kind: customerKindEnum("kind").notNull().default("customer"),
    leadSource: text("lead_source"),
    /**
     * The sentence behind `other`, and the only source that asks for one.
     *
     * Mahek's instruction, and the reason is what "Other" does to a list left
     * alone: it is the easiest answer on any dropdown, it costs the person
     * filling the form nothing, and a year later it is the biggest bar on the
     * chart with nothing behind it. Made to cost a sentence it is picked when
     * it is true — and the sentences are what say which eleventh source is
     * worth adding to `leads.sources`.
     *
     * Free TEXT and deliberately not a second code list: the whole point is to
     * catch the channel nobody has thought of yet, and a coded list of the
     * unknown is a contradiction.
     *
     * Kept when the source is later changed away from `other` rather than
     * cleared, because it is a record of what somebody believed on the day
     * they raised the lead.
     */
    leadSourceDetail: text("lead_source_detail"),

    /* ---- working a lead ----
     *
     * ONE LEAD. These were `mbos_leads`, a second table for the same noun:
     * the CRM had `kind = 'lead'` with no ladder, the handset had a ladder in
     * a table of its own, and `leadsCreatedIn` had to read both and
     * deduplicate them to answer "how many leads did we generate". Two tables
     * for one word is how the telecaller's list, the manager's dashboard and
     * the salesman's handset came to disagree about what a lead is.
     *
     * What that table held was never identity — it was the state of WORKING
     * one — so it belongs beside the account it describes. A lead IS an
     * account that has never ordered, which is the definition this codebase
     * already used everywhere else.
     *
     * They are null on a customer, and that is meaningful rather than
     * missing: a stage on an account that has been buying for four years
     * would put the whole book on a funnel it left long ago.
     *
     * Winning one is `kind` moving to `customer`. There is no
     * `convertedCustomerId` because there is no second row to point at, and
     * the calls, the timeline and the GPS fix come with it because they never
     * moved.
     */
    companyName: text("company_name"),
    leadStage: mbosLeadStageEnum("lead_stage"),
    /** Paise. What somebody THINKS it could be worth in a month, never measured. */
    leadEstimatedPotentialPaise: bigint("lead_estimated_potential_paise", { mode: "number" }),
    leadNextFollowUpDate: date("lead_next_follow_up_date"),
    leadNotes: text("lead_notes"),
    /** Required when the stage is `lost`: a loss nobody explained teaches nothing. */
    leadLostReason: text("lead_lost_reason"),
    /**
     * A lead nobody has touched for the configured window archives itself. A
     * flag rather than a delete, because a cold lead is exactly who a campaign
     * goes back to next year.
     */
    leadArchived: boolean("lead_archived").notNull().default(false),
    leadArchivedAt: timestamp("lead_archived_at", { withTimezone: true }),
    /**
     * PERMANENTLY DEAD — a subset of Lost, never a stage of its own.
     *
     * Set once, by `decideLeadDead`, when the requester's reporting manager
     * approves. `lead_stage` stays `lost`, so every Lost count, filter and
     * history reads exactly as before. NULL means not dead; once set, a
     * trigger (`customers_dead_lead_lock`, migration 0189) refuses every change
     * to the row's business state and this column can never be cleared.
     * Whether a request is merely PENDING is in `lead_dead_requests`.
     */
    leadDeadAt: timestamp("lead_dead_at", { withTimezone: true }),
    leadDeadById: text("lead_dead_by_id").references(() => users.id),
    leadDeadRequestId: text("lead_dead_request_id"),
    /**
     * Derived cache: the last day anything happened on this LEAD. Its own
     * column rather than `lastContactDate`, which is the CRM's cache of calls
     * and confirmed WhatsApp — folding the two would let a nightly recompute
     * of one silently move the staleness clock of the other.
     */
    leadLastActivityDate: date("lead_last_activity_date"),
    /** When it stopped being a lead. The row did not change identity. */
    leadConvertedAt: timestamp("lead_converted_at", { withTimezone: true }),

    /* ---- the funnel §2, §3 ----
     *
     * `leadSalesType` picks the ladder and is chosen before anything else is
     * typed, because it decides which questions the rest of the form asks.
     * Changing it later is its own action with its own reason: a lead half way
     * up the distributor ladder does not become a shop by somebody tapping a
     * different chip.
     *
     * IT IS NOT `customerType`, which is what the account IS in the trade and
     * decides a price list. A dealer can be sold to directly or through a
     * distributor, and both are true at once.
     */
    leadSalesType: leadSalesTypeEnum("lead_sales_type"),
    /**
     * The day the lead reached the stage it is on.
     *
     * Its own column rather than derived from the newest transition row: the
     * console sorts and ages by it on every list, and a correlated subquery per
     * row to answer "how long has this been sitting here" is the query that
     * makes a leads screen slow on the book that most needs one.
     */
    leadStageSince: date("lead_stage_since"),

    /* ---- §24 THE NEXT ACTION, and it is four answers rather than a date ----
     *
     * `leadNextFollowUpDate` above is the salesman's own diary and stays what
     * it always was. This is the spec's rule: an active lead may not sit with
     * nothing owed by anybody, so it names the action, the day, the person and
     * what that person is expected to come back with. A date alone was what
     * this had, and a date alone is how a lead sits for six weeks with everyone
     * assuming somebody else has it.
     *
     * Enforced in `advanceLeadStage`, not by a required field on one screen.
     */
    leadNextAction: text("lead_next_action"),
    leadNextActionDate: date("lead_next_action_date"),
    leadNextActionOwnerId: text("lead_next_action_owner_id").references(() => users.id),
    leadNextActionOutcome: text("lead_next_action_outcome"),

    /* ---- §7, §8 THE MANAGER'S SEAT, WHICH ARRIVED FROM BOTH DIRECTIONS ----
     *
     * `leadManagerId` below is not mine and is not duplicated here. The office's
     * own flow put a coordinating manager on a lead at qualification; the
     * specification's §7 puts one there at Prospect to make the verification
     * call. That is one seat with two reasons to fill it, and two columns would
     * have been two answers to "who is coordinating this" — with the screens
     * reading whichever their author happened to know about.
     *
     * `assignLeadManager` writes it and stamps `leadManagerDecidedAt` when a
     * PERSON chose rather than the territory rule.
     */    /** §8 — set by the manager's verification call, never by the salesman. */
    leadVerifiedAt: timestamp("lead_verified_at", { withTimezone: true }),
    leadVerifiedById: text("lead_verified_by_id").references(() => users.id),

    /* ---- §6, §9 what a prospect had to answer to become one ----
     *
     * These are the eight mandatory fields, stored as columns because every one
     * of them is asked about on a list or in a report — "which leads want
     * Nano", "what is the pipeline worth in litres". The fifty-five yes/no
     * qualification CONDITIONS are jsonb below, because those are only ever
     * read as a set.
     */
    leadCompetitor: text("lead_competitor"),
    leadRequiredProductId: text("lead_required_product_id").references(() => products.id),
    leadCreditDaysWanted: integer("lead_credit_days_wanted"),
    leadApplication: text("lead_application"),

    /**
     * §9, §11 — the qualification checklist's answers, keyed by condition id.
     *
     * Jsonb rather than fifty-five columns and a migration per question: the
     * conditions are configuration, a manager may add one, and the only reader
     * is `lib/engines/lead-gates.ts`, which takes the whole object. A value is
     * `true`, or a short string where the condition records something.
     */
    leadQualification: jsonb("lead_qualification")
      .$type<Record<string, boolean | string>>()
      .notNull()
      .default({}),

    /**
     * §4 — the Suspect decision, once it has been made.
     *
     * How many visits a suspect has had is NOT stored: it is counted from
     * `mbos_visits`, because a column would drift the first time a visit was
     * deleted or arrived late from a handset. What is stored is the answer, so
     * a lead the salesman decided against is not asked again every morning.
     */
    leadSuspectDecidedAt: timestamp("lead_suspect_decided_at", { withTimezone: true }),

    /* ---- §23 the third-party chain ----
     *
     * Who bills this shop lives in `customer_distributors` and always has. What
     * had no home is the distributor's OWN salesman — Rahul, in the spec's
     * example — because he has no MahekOne login and never will. Named on the
     * lead so the chain is recorded from the first visit rather than
     * reconstructed at conversion.
     */
    leadDistributorSalesmanId: text("lead_distributor_salesman_id"),

    /** §18 — what the manager was told when they asked for the first order. */
    leadExpectedOrderDate: date("lead_expected_order_date"),
    leadExpectedOrderValuePaise: bigint("lead_expected_order_value_paise", { mode: "number" }),
    /**
     * §3.4 — HOW MUCH they said they would take, beside WHEN.
     *
     * Mahek's answer is that a date alone is not a commitment: it wants the day
     * AND a quantity or a value. There was a column for the value and none for
     * the quantity, so "500 litres around the 25th" could only be recorded by
     * converting it into money nobody had quoted.
     *
     * CANS, because cans are what a customer says and what every other quantity
     * here stores; litres are derived from the SKU's own packing. At commitment
     * there is often no SKU yet, which is why either this or the value
     * satisfies the rule and neither is demanded on its own.
     */
    leadExpectedOrderCans: integer("lead_expected_order_cans"),
    /**
     * §5.5 — WHAT IS IN THE WAY, beside the day and the size.
     *
     * The two columns above say what was promised; this says whose work it is
     * that it has not happened yet. The five codes are four different desks —
     * ours to price, ours to allow, the godown's to fill, theirs to sign off —
     * plus the ordinary answer that nothing is stopping it, and a list that
     * mixed them would count four problems with four owners into one number.
     *
     * A CODE, from `leads.orderBlockers`, and never a label: a stored label
     * stops resolving the moment somebody rewords the list, and "how much are
     * we forecasting behind credit terms this quarter" is a question somebody
     * can ask of a code and cannot ask of a grep.
     *
     * NULL IS NOT `no_blocker`. That code is somebody being asked and saying
     * nothing is in the way; null is nobody having been asked, which is every
     * commitment recorded before this column existed. Only the first may be
     * drawn as a fact.
     */
    leadExpectedOrderBlockerCode: text("lead_expected_order_blocker_code"),
    /**
     * WHO COORDINATES THIS LEAD'S CONVERSION — a second seat, beside the owner.
     *
     * The office proposes that the sales manager over the salesman picks this
     * up once a lead is qualified, while the salesman goes on making the field
     * visits. Those are two people on one record, so they need two columns: a
     * lead's owner IS its handset scope — `ASSIGNED_TO_SQL` reads `owner_id`
     * for a lead, and the MBOS book is filtered on it — so moving the owner
     * would take the lead off the phone of the person still expected to walk
     * into the shop.
     *
     * It is read by `scopedToUsers`, which answers who may SEE a record, and
     * deliberately NOT by `ASSIGNED_TO_SQL`, which answers whose book it is.
     * That is the same split `backOfficeAmId` already lives under, and it has
     * the same consequence: one record legitimately appears on two lists.
     *
     * Null on customers, and on a lead nobody has qualified yet.
     */
    leadManagerId: text("lead_manager_id").references(() => users.id),
    /**
     * When a PERSON set that seat, as opposed to the qualification rule filling
     * it in from the org chart. The same mark as `salesManagerDecidedAt` and it
     * does the same job: an override has to survive the next org-chart change,
     * or it is not an override.
     */
    leadManagerDecidedAt: timestamp("lead_manager_decided_at", {
      withTimezone: true,
    }),

    /**
     * What they want to buy, in the customer's own words.
     *
     * Free text and deliberately not a product id: a shop says "thinner for a
     * spray booth", and resolving that to a SKU at capture would be the
     * salesman guessing on their behalf. It becomes a real order line later,
     * when somebody has asked which pack.
     */
    leadRequirement: text("lead_requirement"),
    /**
     * How much they get through in a month, in LITRES.
     *
     * Every other quantity in MahekOne is cans, because cans are what a
     * customer says when ordering and litres are derived from the SKU's own
     * packing. There is no SKU here — a prospect says "about two hundred
     * litres a month" long before anybody knows what they will buy it as, and
     * litres is the only unit that sentence survives in.
     */
    leadMonthlyVolumeLitres: doublePrecision("lead_monthly_volume_litres"),
    /**
     * Who signs. Distinct from `contactPerson`, who is whoever answers the
     * phone — on the accounts where this matters they are routinely different
     * people, and negotiating with the wrong one is the visit wasted.
     */
    leadDecisionMaker: text("lead_decision_maker"),
    /**
     * §L — what was agreed once negotiation opened.
     *
     * On the customer rather than the order, because terms are the standing
     * arrangement a salesman negotiated and the first order is priced UNDER
     * them rather than carrying them. A discount that needs authorising still
     * goes through `mbos_approvals`, which exists for exactly that: this is the
     * record of the position, not a second approval path.
     */
    leadDeliveryTerms: text("lead_delivery_terms"),
    /** A Prospect that asked to order now. Verification and Accounts approval still apply. */
    leadFastTrack: boolean("lead_fast_track").notNull().default(false),
    leadAgreedTerms: text("lead_agreed_terms"),
    /**
     * WHY IT IS NOT MOVING — one column for two questions that are the same
     * question.
     *
     * "It is staying a Suspect after three visits, why" and "it is On Hold,
     * why" are both somebody explaining a lead that has stopped progressing,
     * and two columns would give the screen two fields to read and the
     * salesman two places to type the same sentence.
     *
     * Not `leadLostReason`, which is a different question entirely: that one
     * is why we stopped, this is why we have not started.
     */
    leadHoldReason: text("lead_hold_reason"),
    /**
     * WHICH of the six, beside the remarks above.
     *
     * Mahek's answer: parking a lead picks from a list so "how many did we park
     * for a plant shutdown this quarter" is a question somebody can ask. The
     * sentence stays — it is what the person coming back on the resume date
     * actually needs to read — and on `other` it becomes mandatory, because a
     * code meaning "something else" with nothing after it is the row nobody can
     * act on.
     */
    leadHoldReasonCode: text("lead_hold_reason_code"),

    /*
     * A shop we deliver to, served through a distributor.
     *
     * NOT a third value of `kind`, deliberately. `kind` is exclusive, and this
     * is not: we may bill one of these directly, rarely, and an account we
     * invoiced last month is plainly still a shop we deliver to. Being a third
     * party is not what an account IS, it is how we WORK it — so it sits
     * beside the kind rather than inside it, and the record goes on being
     * whatever it already was for search, scope, history and everything else.
     *
     * What it means is narrow and it is the whole point: a marked account is
     * never PROSPECTED. It produces no "never ordered, chase them" row. Every
     * other reason still reaches the Call Log — an order it actually placed, a
     * debt, a promise — so a shop that starts buying directly comes back on
     * the strength of its own orders, without anybody remembering to unmark
     * it.
     *
     * Set by a person. Nothing derives it, and no import may write it: leads
     * were filled from a spreadsheet once already and that is the mess this
     * exists to sort out.
     */
    thirdParty: boolean("third_party").notNull().default(false),

    /* ownership and status */
    status: customerStatusEnum("status").notNull().default("active"),
    ownerId: text("owner_id").references(() => users.id),
    /** Who the CUSTOMER answers to. Null on leads. Drives scope. */
    salesAmId: text("sales_am_id").references(() => users.id),
    /**
     * The salesperson the customer master names, as text.
     *
     * Who actually sells to this account is a fact the Sales Party tab holds,
     * and most of those people have no MahekOne login — several are not people
     * at all ("Western Line Sale", "Company Own", "JAIPUR"). `salesAmId` can
     * only hold somebody with a `users` row, so the projection linked the few
     * that matched and dropped the rest on the floor; every screen then fell
     * back to the owner and showed a telecaller's name as the salesperson.
     *
     * This is a mirror of the sheet and a derived cache: it is never typed on
     * a screen, and `recomputeSalesPeople()` rebuilds it. `salesAmId` keeps
     * its job — it is what decides whose book a customer is in, and a name
     * with no account cannot be given a book.
     */
    salesPersonName: text("sales_person_name"),
    /**
     * Who the SALESPERSON answers to — the OWNER, on a lead that has no
     * salesperson yet.
     *
     * A third seat, and a different question to the two beside it. Sales is
     * who sells to this account; back office is who raises its paperwork; this
     * is the line manager above the sales seat — the person a manager reviews
     * a region's book with, and the person whose departure moves a hundred
     * accounts at once.
     *
     * It drives NOTHING outside itself. `ASSIGNED_TO_SQL` does not read it, no
     * queue is dated from it, no target counts against it and no scope
     * narrows by it — moving a sales manager moves no numbers between
     * anybody's people, which is exactly why it is a manager's to set while
     * `customer.reassign` stays accounts' and admin's.
     *
     * IT USED TO HAVE NO SOURCE TO RESTATE IT, and `sales_manager_decided_at`
     * did not exist for exactly that reason: nothing outside MahekOne stated
     * a sales manager, so there was nothing for a decided mark to hold off.
     * The org chart (`employee_reporting`) changed that — it is a real record
     * of who a salesperson reports to, kept inside MahekOne itself, and
     * `recomputeSalesManagers()` reads it nightly for every customer this
     * column has not been decided about, exactly the way `recomputeSalesPeople`
     * already reads the sheet for `salesPersonName`. The decided mark is what
     * makes that safe: a person's own pick has to survive the next org-chart
     * change the same way a reassignment has to survive the next sheet sync.
     */
    salesManagerId: text("sales_manager_id").references(() => users.id),
    /**
     * The same seat as a NAME, for somebody with no MahekOne login.
     *
     * The mirror of `backOfficeName`, and unlike it this one CAN be rebuilt:
     * `recomputeSalesManagers()` writes it from the org chart precisely when
     * the matched employee has no `users` account to give an id to, the same
     * "id first, name where there is none" rule `backOfficeName` already
     * follows.
     */
    salesManagerPersonName: text("sales_manager_person_name"),
    /**
     * When a PERSON decided this seat, as opposed to `recomputeSalesManagers`
     * last restating it from the org chart. The same job `am_decided_at` does
     * for the sales and back office seats: a null here is not "unassigned",
     * it is "nobody has ever overridden the org chart's own answer" — and it
     * is what the nightly recompute checks before touching the column, so a
     * manager's own choice is never quietly reverted by the next org-chart
     * change the way an unmarked reassignment used to be reverted by the
     * sheet. Set by `assignSalesManager` on every write, clear otherwise.
     */
    salesManagerDecidedAt: timestamp("sales_manager_decided_at", { withTimezone: true }),
    /** Dispatch, billing and paperwork. Null on leads, and may be unassigned. */
    backOfficeAmId: text("back_office_am_id").references(() => users.id),
    /**
     * The back office person the party master names, whether or not they hold
     * a MahekOne login — the mirror of `salesPersonName` beside it, and for
     * the same reason. None of the four in the sheet have an account, so
     * storing only the id left every screen saying "Unassigned" against a
     * customer the sheet names somebody for.
     */
    backOfficeName: text("back_office_name"),
    /**
     * When somebody in the app last DECIDED who this account answers to.
     *
     * Both account manager columns are the sheet's to state, and both mirrors
     * beside them are rebuilt from it — `recomputeSalesPeople()` rewrites
     * `salesPersonName` on every nightly pass, and `--reassign` overwrites the
     * ids outright. So an account manager changed in the app is a decision
     * standing in front of a source that will keep restating the old answer,
     * which is the shape of the two bugs that cost the most this month: an
     * order's approved status reset to `dispatched`, and a bill re-settled
     * fourteen hours after somebody marked it owed.
     *
     * This is the same mark as `orders.approvedAt` and `bills.paymentDecidedAt`
     * and it earns its place the same way: the projection never writes it, and
     * where it is set the sheet keeps its hands off both ids and both names.
     * Null means nobody has decided and the sheet is simply right, which is
     * true of every row that existed when this column arrived.
     */
    amDecidedAt: timestamp("am_decided_at", { withTimezone: true }),

    /**
     * WHO OWNS THE RELATIONSHIP — the fifth seat, and the answer to §Q.
     *
     * The brief asks for the account to become a customer on the second order
     * and for the relationship to pass to a customer manager in the same
     * breath. Those are two facts about two different things: what the account
     * IS, and who RUNS it. `kind` answers the first and flips on the first
     * order (see `lead-conversion-service.ts`); this answers the second, and
     * nothing derives one from the other.
     *
     * It is read by `scopedToUsers` — whoever is handed a relationship has to
     * be able to open it, or they have been given work that is invisible to
     * them — and deliberately NOT by `ASSIGNED_TO_SQL`. That is the same split
     * `backOfficeAmId` and `leadManagerId` already live under, and here it is
     * load-bearing: `ASSIGNED_TO_SQL` decides whose orders these are and whose
     * target they count toward, so reading this there would move revenue
     * between people as a side effect of naming a relationship manager. Moving
     * money is `customer.reassign`, which is accounts' and admin's for exactly
     * that reason; this is a manager's, and it can be because it moves none.
     *
     * Null on a lead, and on a customer nobody has handed over yet.
     */
    relationshipOwnerId: text("relationship_owner_id").references(() => users.id),
    /**
     * When the relationship was handed over, and the ONLY thing that says it
     * has been.
     *
     * Whether a handover is OUTSTANDING is derived — converted, and this still
     * null — never stored. A stored flag would be a cache with nothing
     * rebuilding it, and this codebase has the scars: every derived value here
     * is recomputed from the facts precisely so a screen and the ledger cannot
     * drift. There is nothing to recompute if the question is asked of the
     * column that already answers it.
     */
    handedOverAt: timestamp("handed_over_at", { withTimezone: true }),
    deactivatedAt: timestamp("deactivated_at", { withTimezone: true }),
    deactivatedById: text("deactivated_by_id").references(() => users.id),
    deactivationReason: text("deactivation_reason"),
    /**
     * A STATUS SOMEBODY DECIDED, AND THEREFORE ONE THE SHEET MAY NOT RESTATE.
     *
     * The same mark as `amDecidedAt` one field family over, and it exists
     * because the party projection shipped with exactly half the rule. It
     * already refused to REACTIVATE what a person had closed in the CRM, by
     * reading `deactivationReason`; nothing at all guarded the other
     * direction, because the Deactive branch writes unconditionally. So an
     * account somebody brought BACK was re-closed on the next pass, every
     * pass, for ever.
     *
     * Reading `deactivationReason` could never have covered both: a
     * reactivation CLEARS that column by design — a stale reason on a live row
     * is how a screen explains a deactivation that was reversed in March — so
     * the evidence of the decision is destroyed by the decision itself. It
     * needs a mark of its own.
     *
     * Null means NOT DECIDED, never "active": every row written before this,
     * and every account the spreadsheet alone has spoken for. Those go on
     * tracking the sheet exactly as they did, which is why adding this moved
     * no figure on any screen.
     */
    statusDecidedAt: timestamp("status_decided_at", { withTimezone: true }),
    /** Raised by a telecaller, decided by a manager. */
    deactivationRequested: boolean("deactivation_requested").notNull().default(false),
    /**
     * WHO ASKED, AND WHEN.
     *
     * The request was a boolean and a reason and nothing else. The asker's name
     * existed only inside the notification text sent to managers — a sentence,
     * in a table nobody joins, that cannot be listed, sorted or aged. A manager
     * looking at a pending request could see that somebody wanted a customer
     * closed and had no way to find out who, or whether the ask was from this
     * morning or from March.
     *
     * Null on requests raised before these columns existed, and the screen says
     * so rather than guessing. The notification carrying the name is still in
     * `notifications` for anybody who needs to dig one out.
     */
    deactivationRequestedById: text("deactivation_requested_by_id").references(
      () => users.id,
    ),
    deactivationRequestedAt: timestamp("deactivation_requested_at", {
      withTimezone: true,
    }),
    /**
     * The same pair, in the other direction. A deactivated customer who wants
     * to come back is a decision somebody has to take deliberately —
     * `recomputeInactivity` will not do it on the strength of an order — so
     * the ask needs somewhere to live while it waits for a manager.
     */
    reactivationRequested: boolean("reactivation_requested").notNull().default(false),
    reactivationReason: text("reactivation_reason"),
    reactivationRequestedById: text("reactivation_requested_by_id").references(
      () => users.id,
    ),
    reactivationRequestedAt: timestamp("reactivation_requested_at", {
      withTimezone: true,
    }),

    /* commercial terms */
    gstin: text("gstin"),
    /**
     * §11.6 — GST IS COLLECTED ONCE AND VALIDATED ONCE, AND THE TWO ARE
     * DIFFERENT PEOPLE.
     *
     * Taken per the specification, which is explicit that the salesman records
     * the number and the BACK OFFICE validates it, and that no other role's
     * screen asks for it again. Until this column existed the qualification
     * checklist carried a `gst_verified` TICK in `lead_qualification` — writable
     * by anybody holding `lead.work`, which is the salesman himself. So the man
     * who typed the number in the shop was also the man certifying it was real,
     * and "validated once" was a sentence on a checklist rather than a fact
     * about the account.
     *
     * A COLUMN and not a tick, for the reason the distributor ladder already
     * had one (`distributor_profiles.gst_verified`): a tick says somebody
     * pressed something, and this has to say WHO and WHEN, because it is the
     * answer to "can we invoice this business" and it is relied on by the
     * qualification gate.
     *
     * Default FALSE rather than null: an unvalidated GSTIN and no GSTIN at all
     * are both "we cannot stand behind this number", and a nullable boolean
     * would invite a third reading of a two-state fact.
     */
    gstVerified: boolean("gst_verified").notNull().default(false),
    gstVerifiedAt: timestamp("gst_verified_at", { withTimezone: true }),
    gstVerifiedById: text("gst_verified_by_id").references(() => users.id),
    /**
     * §4.2 — WHO DECIDES AND WHO ACTUALLY BUYS ARE TWO PEOPLE.
     *
     * `leadDecisionMaker` beside this one is who signs off a purchase; this is
     * who places the order. On a small shop they are the same man and this
     * stays null; on a fabricator the owner approves a supplier and a
     * storekeeper rings it in every month, and the storekeeper is who the
     * telecaller actually speaks to. Collapsing them loses the name of the
     * person we are going to be dealing with weekly.
     *
     * Which is why the qualification condition that reads it is CONDITIONAL:
     * the specification asks for the buyer "only if different from the
     * Decision Maker already on record", so a shop where one man does both is
     * not made to type his name twice.
     */
    leadBuyer: text("lead_buyer"),
    /**
     * §4.1 — the manager's judgement of how hard to push this lead.
     *
     * Set by a manager and by nobody else, which is checked in the action
     * rather than by hiding the control. Null means unjudged.
     */
    leadPriority: leadPriorityEnum("lead_priority"),
    /**
     * §5.3 — WHEN THE FOUR CONVERSION FIGURES WERE LAST STOOD BEHIND.
     *
     * The monthly requirement, the potential, the product and the competitor
     * are captured once, at Suspect to Prospect, and the qualification
     * checklist deliberately stops re-asking them. That is what Mahek chose,
     * AND he asked for the gap it leaves to be closed: a sample must not go out
     * on a requirement that was true in March.
     *
     * So this is not a second copy of those figures and cannot drift from them.
     * It is a date saying somebody looked at them and said they still hold. The
     * gate compares it against `leads.figuresFreshDays`; confirming is one act
     * on one screen, not four fields retyped.
     *
     * Null on every lead that existed before this column, which reads as "never
     * confirmed" — correct, and deliberately not backfilled from
     * `lead_stage_since`: a date invented here would assert that somebody
     * checked when nobody did, on exactly the figures this exists to protect.
     */
    leadFiguresConfirmedAt: timestamp("lead_figures_confirmed_at", { withTimezone: true }),
    leadFiguresConfirmedById: text("lead_figures_confirmed_by_id").references(() => users.id),
    /**
     * §5.3 — the manager's verdict on the qualification checklist, and the note
     * that goes with it.
     *
     * `incomplete` and `clarification` hold the lead at qualification until the
     * salesman answers and somebody reviews again. The note is what he is meant
     * to act on, so it is required when the verdict is not `verified` — a
     * refusal with no sentence teaches nothing.
     */
    leadQualificationReview: leadQualificationReviewEnum("lead_qualification_review"),
    leadQualificationReviewNote: text("lead_qualification_review_note"),
    leadQualificationReviewedAt: timestamp("lead_qualification_reviewed_at", {
      withTimezone: true,
    }),
    leadQualificationReviewedById: text("lead_qualification_reviewed_by_id").references(
      () => users.id,
    ),
    /**
     * §— ON HOLD NOW HAS TO SAY WHEN IT COMES BACK.
     *
     * Parking a lead already demanded a reason. Mahek's instruction adds a
     * RESUME DATE, and the reasoning is the failure the reason alone did not
     * prevent: "back after Diwali" is a sentence nobody is watching, so a
     * parked lead stayed parked until somebody happened to scroll past it. A
     * date is a thing a list can be built from.
     *
     * Required by the action whenever a lead is parked, alongside the reason
     * and the next action — all three, because a lead that comes back on a date
     * with nothing scheduled comes back to nobody.
     */
    leadHoldResumeDate: date("lead_hold_resume_date"),
    /**
     * A REQUEST TO BE PUT FORWARD AS A PROSPECT IS NOT A PROSPECT, and this is
     * where the request lives.
     *
     * The calling desk qualifies an online lead by phone and then ASKS for it to
     * become a Prospect; the sales manager verifies it, and only a successful
     * verification moves the rung. Between the ask and the answer the lead stays
     * a Suspect — there is no stage for "requested", and adding one to the enum
     * would put a rung on every ladder and on every handset that knows none of
     * it — so the pending question is a fact beside the stage rather than a
     * value of it.
     *
     * NULL is no live request: never asked, or asked and answered. `awaiting` is
     * with the manager; `followup` is the manager holding it; `returned` is the
     * manager sending it back to the desk. The who, when, why and words stay
     * after the answer, so the columns after it are history once this is null.
     */
    prospectRequestState: text("prospect_request_state"),
    prospectRequestedAt: timestamp("prospect_requested_at", { withTimezone: true }),
    prospectRequestedById: text("prospect_requested_by_id").references(() => users.id),
    /** A code from `leads.prospectReasons`, never a label. */
    prospectRequestReason: text("prospect_request_reason"),
    /** What the customer said, in the desk's words. */
    prospectRequestNote: text("prospect_request_note"),
    /**
     * §4.2 — the contact's own address, and it had nowhere to live.
     *
     * `users.email` is a MahekOne account; this is the customer's. Nothing on
     * the lead could hold one, so a shop that asked for its quotation by email
     * had that address written into a note.
     */
    email: text("email"),
    creditTermDays: integer("credit_term_days").notNull().default(30),
    /** Shown on the information tab; falls back to the configured default. */
    creditDays: integer("credit_days"),
    route: text("route"),
    customerSince: date("customer_since"),

    /* ---- derived and cached: never hand-edited, always recomputable ---- */
    /** From E1. */
    cycleDays: integer("cycle_days").notNull().default(30),
    cycleIsDefault: boolean("cycle_is_default").notNull().default(true),
    /**
     * How predictable the cycle is, 0–100, or null where it is a default.
     *
     * DERIVED, like the cycle itself: `recomputeBuyingCycle` writes it and
     * nothing else may. It never changes the predicted date — a wobbly cycle
     * is still the best estimate there is — it says how much weight to put on
     * that date, which is a different question and one a telecaller can act
     * on.
     */
    cycleConfidence: integer("cycle_confidence"),
    lastOrderDate: date("last_order_date"),
    lastOrderValue: bigint("last_order_value", { mode: "number" }).notNull().default(0),
    lastContactDate: date("last_contact_date"),
    /**
     * The last time somebody actually dialled — distinct from lastContactDate.
     * An unanswered call updates this but NOT contact: a ringing phone is not
     * contact, and letting it reset the check-in timer would quietly drop a
     * customer nobody has spoken to out of the queue.
     */
    lastCallDate: date("last_call_date"),
    /**
     * Set ONLY on confirmed send (manual) or actual send (automatic).
     * Never on copy — see lib/engines/queue.ts.
     */
    lastConfirmedWhatsappDate: date("last_confirmed_whatsapp_date"),
    activeInOrderSystem: boolean("active_in_order_system").notNull().default(false),
    outstanding: bigint("outstanding", { mode: "number" }).notNull().default(0),
    avgOrderValue: bigint("avg_order_value", { mode: "number" }).notNull().default(0),
    /*
     * The MEDIAN order over `queue.orderValueLookbackDays`, which is what a
     * sales call is ranked by — not the mean above it, because one unusual
     * order repeated should not decide where a shop sits on the calling list
     * for a year.
     *
     * A cache, derived and never hand-edited, written by `writeCycle` in
     * `lib/recompute.ts` from the same rows it already reads for the cycle and
     * the average beside it. It was a correlated `percentile_cont` per
     * candidate inside the queue's candidate scan — measured at 19,414 of that
     * statement's 30,510 shared buffers, the largest single component of the
     * most expensive query in the app.
     *
     * Zero means no orders in the window, which is the answer the subquery's
     * own `coalesce` gave, and is why the column is `notNull`.
     */
    typicalOrderPaise: bigint("typical_order_paise", { mode: "number" })
      .notNull()
      .default(0),
    slowPayer: boolean("slow_payer").notNull().default(false),

    /* flags */
    doNotContact: boolean("do_not_contact").notNull().default(false),

    /*
     * WhatsApp DND — no WhatsApp message goes to this customer, by any path,
     * automatic or by hand. Deliberately NOT `do_not_contact`: that one takes
     * the customer off the calling list as well, and a shop that asked us to
     * stop messaging it has not asked us to stop ringing. Set and cleared on
     * HQ's Contacts tab, always with a remark; the history is
     * `whatsapp_dnd_events`, and these four columns are its newest row.
     */
    whatsappDnd: boolean("whatsapp_dnd").notNull().default(false),
    whatsappDndReason: text("whatsapp_dnd_reason"),
    whatsappDndAt: timestamp("whatsapp_dnd_at", { withTimezone: true }),
    whatsappDndByName: text("whatsapp_dnd_by_name"),

    /*
     * THE LEAD TRASH. Set means this lead is in the trash: every list, count,
     * search, queue, message and handset sync leaves it out, and the Admin
     * Console's Trash is the one place it is listed, and restored from. The
     * row and everything pointing at it stay, so a restore brings back the
     * whole lead. Only a lead (`kind = 'lead'`) may be trashed. The history of
     * moves in and out is `lead_trash_events`.
     */
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    deletedById: text("deleted_by_id"),
    deletedByName: text("deleted_by_name"),
    deletedReason: text("deleted_reason"),

    /* ------------------------------------------------------------------
     * MBOS — field sales.
     *
     * The handset works the SAME customer master the CRM does. A second one
     * would give the business two answers to "who is this and what do they
     * owe", and the whole point of one database is that it cannot. Every
     * column here is nullable: the book was imported from a spreadsheet that
     * knows none of it, and a field team fills it in one shop at a time.
     * ------------------------------------------------------------------ */

    /**
     * Where the shop actually is, captured by standing in it. `gpsAccuracyM`
     * is the handset's own claim about the fix, and it is stored rather than
     * thrown away because a 900-metre fix and a 6-metre fix are not the same
     * pin — visit verification reads it before deciding anything.
     */
    gpsLat: doublePrecision("gps_lat"),
    gpsLng: doublePrecision("gps_lng"),
    gpsAccuracyM: integer("gps_accuracy_m"),
    /**
     * A PIN THAT WAS LOOKED UP, kept apart from the one above.
     *
     * `gpsLat` is where somebody stood; this is where an address resolved to,
     * and the two are different kinds of claim. Visit verification reads the
     * field pin before deciding whether a salesman was really at a shop, so a
     * geocode landing in that column would make an answer out of a guess on
     * the one screen where that matters most.
     *
     * 503 shops on the real book have an address and no pin at all, and those
     * are invisible on the territory map and unroutable in a day's plan. This
     * is what puts them roughly in the right place — roughly being the honest
     * word: asked for a Nagpur address the API answered with the LOCALITY
     * centre. `geocodedPrecision` carries Ola's own word for how exact the
     * answer is, so a screen can draw a guess differently from a measurement
     * rather than presenting them alike.
     */
    geocodedLat: doublePrecision("geocoded_lat"),
    geocodedLng: doublePrecision("geocoded_lng"),
    geocodedPrecision: text("geocoded_precision"),
    /** What was actually sent, so a bad answer can be told from a bad question. */
    geocodedQuery: text("geocoded_query"),
    geocodedAt: timestamp("geocoded_at", { withTimezone: true }),
    gpsCapturedAt: timestamp("gps_captured_at", { withTimezone: true }),

    /** The route a salesman walks, and where it sits. Free text, from the beat master. */
    beat: text("beat"),
    area: text("area"),
    /** Wider than `region`, which the sheet fills — this is the sales territory. */
    territoryRegion: text("territory_region"),

    /* ---- WHERE THIS SHOP ACTUALLY IS, resolved rather than typed ----
     *
     * The four columns above are what the SHEET says, and on the real book
     * that is 1,165 distinct `city` strings for 5,925 shops with `beat`,
     * `area` and `territory_region` empty on every row. These four are what a
     * reverse geocode of the shop's own pin says, which is a tree somebody can
     * pick down: state → district → city → area.
     *
     * DERIVED, never hand-edited — `resolvePlaces()` in
     * `place-service.ts` rebuilds them, and the raw evidence each one came
     * from is kept in `customer_place_lookups` so improving the READING costs
     * nothing. The sheet columns are left exactly as they are and go on being
     * overwritten by their projections; nothing here replaces one.
     *
     * Four ids and not one, so a screen asks its own question: the territory
     * picker wants the district, the journey picker wants the city, and a
     * report groups by the state without walking a parent chain.
     *
     * NULL IS THE HONEST ANSWER for a shop with no pin and no address.
     * Forcing it into the state its typed text happens to name would put a
     * guess in a column every screen reads as a fact.
     */
    resolvedStateId: text("resolved_state_id").references(() => places.id),
    resolvedDistrictId: text("resolved_district_id").references(() => places.id),
    resolvedCityId: text("resolved_city_id").references(() => places.id),
    resolvedAreaId: text("resolved_area_id").references(() => places.id),
    /**
     * `gps` | `geocode` | `pincode` | `manual` | `review` | `sheet` | `field` —
     * which evidence answered. `field` is a handset lead filed under the
     * district its salesman picked, its typed town unknown to the tree.
     */
    placeSource: text("place_source"),
    placeResolvedAt: timestamp("place_resolved_at", { withTimezone: true }),
    /**
     * A PERSON CHOSE THIS, and the rebuild leaves the row alone.
     *
     * The same mark as `amDecidedAt` and `orders.approvedAt`, guarding the
     * same thing: a job that runs unattended must not undo somebody's
     * decision. Separate from `placeSource` because they answer different
     * questions — the source says how to READ the figure, this says whether
     * anything may TOUCH it, which is the split `bills.paymentPosition` and
     * `bills.paymentDecidedAt` already keep.
     */
    placeDecidedAt: timestamp("place_decided_at", { withTimezone: true }),
    placeDecidedById: text("place_decided_by_id").references(() => users.id),

    customerType: customerTypeEnum("customer_type"),
    potential: customerPotentialEnum("potential"),
    /**
     * 2-§P — what this account could be worth in a month, in PAISE.
     *
     * `potential` beside it orders a book into three bands and cannot be
     * subtracted from anything; a gap needs a number. The lead columns already
     * hold this for a lead, and it stops being readable the moment the lead
     * becomes a customer — which is the point at which the question starts
     * being worth asking every quarter.
     *
     * A JUDGEMENT, never a measurement, and the two columns beside it are what
     * keep that visible: `products.priceSource` is still `unset`, so nothing in
     * MahekOne can derive what a shop could spend, and an estimate with no date
     * on it is one nobody can weigh. "He thought this in 2024" is most of what
     * a reader needs to know about a figure like this.
     *
     * There is no ANNUAL column and no CURRENT SALES column. The first is this
     * times twelve and the second is derivable from orders — a stored second
     * copy is a copy that can disagree, and two screens quoting two numbers for
     * one shop is how both stop being believed.
     */
    potentialMonthlyPaise: bigint("potential_monthly_paise", { mode: "number" }),
    potentialEstimatedAt: timestamp("potential_estimated_at", { withTimezone: true }),
    potentialEstimatedById: text("potential_estimated_by_id").references(() => users.id),

    /** Paise, like every other amount. Null means no limit has been set. */
    creditLimitPaise: bigint("credit_limit_paise", { mode: "number" }),
    /**
     * A DECISION, not a derivation: accounts block an account and say why. The
     * handset refuses an order against a blocked customer and the sync rejects
     * one that was written offline, quoting this reason back.
     */
    creditBlocked: boolean("credit_blocked").notNull().default(false),
    creditBlockReason: text("credit_block_reason"),

    /* ---- derived and cached: never hand-edited, always recomputable ----
     *
     * The health score is a CACHE, in exactly the sense `outstanding`,
     * `cycleDays` and `slowPayer` above are. It is computed from orders,
     * payments, visits and complaints against the weights in
     * `mbos.health.componentWeights`, and if one looks wrong the fix is to
     * re-run its recompute, never to type over the row. `healthComponents`
     * keeps the parts it was made of, so a salesman shown 42 can be told why.
     */
    healthScore: integer("health_score"),
    healthComponents: jsonb("health_components"),
    healthComputedAt: timestamp("health_computed_at", { withTimezone: true }),
    /** Derived from `mbos_visits`. Rebuilt, never typed. */
    lastVisitDate: date("last_visit_date"),
    /** How often this customer should be SEEN, as against called. */
    visitFrequencyDays: integer("visit_frequency_days"),
    /** The code the trade knows them by, searched on the customer list. */
    dealerCode: text("dealer_code"),
    /**
     * The tier `mbos_price_list` is keyed on — "DEALER", "DISTRIBUTOR" —
     * mirrored from `sheet_party_rows.tagPricelist` by the SAME name-matched
     * projection that already fills phone, WhatsApp and the sales rep link.
     * Without this a price list keyed on the tag has no way to reach a
     * particular customer's order: the tag exists on the sheet, the rate
     * exists on the list, and nothing joined the two until this column did.
     */
    priceTag: text("price_tag"),
    /**
     * WHO PAYS THE FREIGHT, which is the second half of which price list
     * applies. The Sales Party tab's `Payment type` is "Paid" or "To Pay" —
     * transport paid by us and built into the price, or paid by the shop on
     * delivery — and the office issues one list per answer: "Odisha Paid" is
     * "Odisha To Pay" plus twelve rupees a litre. Mirrored from
     * `sheet_party_rows.paymentType` by the same projection that fills
     * `priceTag`; null means the sheet never said, and the resolution engine
     * then accepts a list of either term.
     */
    freightTerm: text("freight_term"),
    /** "Door Delivery" or "Godown Delivery", as the party sheet spells it. Mirrored, never typed. */
    deliveryType: text("delivery_type"),
    /* The HRMS Sales desk's own fields for a customer (spec §14.1): how
       valuable the back office rates it, its segment, what to remember when
       calling, and the salesman tagged to it beside the one who sells. */
    rating: text("rating"),
    segmentation: text("segmentation"),
    specialInstructions: text("special_instructions"),
    taggedEmployeeName: text("tagged_employee_name"),

    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    createdById: text("created_by_id"),
    updatedById: text("updated_by_id"),
  },
  (t) => [
    index("customers_owner_idx").on(t.ownerId),
    /*
     * "Everything under Rahul" — asked on a book of eleven hundred, and asked
     * hardest on the day he leaves. Both halves of the seat are indexed: an
     * account whose sales manager has no login is held by the name alone, and
     * that is the row a transfer would otherwise scan the table for.
     */
    index("customers_sales_manager_idx").on(t.salesManagerId),
    index("customers_relationship_owner_idx").on(t.relationshipOwnerId),
    index("customers_resolved_district_idx").on(t.resolvedDistrictId),
    index("customers_resolved_city_idx").on(t.resolvedCityId),
    index("customers_sales_manager_name_idx").on(t.salesManagerPersonName),
    index("customers_name_idx").on(t.name),
    index("customers_phone_idx").on(t.phone),
    /**
     * The lead worklist, which the handset's pull and the manager's screen
     * both ask for: this user's unarchived leads, soonest follow-up first.
     * Partial, so it costs nothing on the customers that are not leads.
     */
    index("customers_lead_worklist_idx")
      .on(t.ownerId, t.leadArchived, t.leadNextFollowUpDate)
      .where(sql`kind = 'lead'`),
    index("customers_status_idx").on(t.status),
    uniqueIndex("customers_external_code_key").on(t.externalCode),
    /** The field team's two lists: a beat to walk, and a code to search by. */
    index("customers_beat_idx").on(t.beat),
    index("customers_dealer_code_idx").on(t.dealerCode),
    /*
     * THE OTHER THREE SEATS scopedToUsers ORs TOGETHER, and they have to be
     * indexed as a SET rather than one at a time: one unindexable arm of an OR
     * sends the whole clause to a sequential scan, so three of four buys
     * nothing at all.
     *
     * customers_lead_manager_idx above LOOKS like the lead manager's index and
     * is not. It carries lead_stage and is partial on it, for the lead
     * worklist, and asking for lead_manager_id alone does not imply lead_stage
     * is not null. So the seat gets its own, partial on the seat being filled.
     * relationship_owner_id already has one, unconditional, a few lines up.
     *
     * The FIRST arm, ASSIGNED_TO_SQL, is an expression index and Drizzle cannot
     * express one: it lives in drizzle/0138_stop_scanning_the_book.sql as
     * customers_assigned_to_idx, and src/lib/assigned-to-index.test.ts is what
     * keeps it agreeing with the constant it copies.
     */
    index("customers_back_office_idx")
      .on(t.backOfficeAmId)
      .where(sql`back_office_am_id is not null`),
    index("customers_lead_manager_seat_idx")
      .on(t.leadManagerId)
      .where(sql`lead_manager_id is not null`),
    /* A pending request to be put forward as a Prospect — see the column. */
    index("customers_prospect_request_idx")
      .on(t.prospectRequestState)
      .where(sql`prospect_request_state is not null`),
    check(
      "customers_prospect_request_state_check",
      sql`prospect_request_state is null or prospect_request_state in ('awaiting', 'followup', 'returned')`,
    ),
    check(
      "customers_prospect_request_has_when",
      sql`prospect_request_state is null or prospect_requested_at is not null`,
    ),
    /*
     * Also in 0138 and also inexpressible here, for the reason drizzle/0008 and
     * drizzle/0013 already give -- Drizzle has no way to name an operator
     * class: customers_city_trgm_idx and customers_contact_person_trgm_idx, the
     * two arms of global search's four-way OR that had nothing to use.
     */
  ],
);

/* ------------------------------------------------------------------ §3.4 call */

export const calls = pgTable(
  "calls",
  {
    id: text("id").primaryKey(),
    customerId: text("customer_id")
      .notNull()
      .references(() => customers.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id),
    direction: callDirectionEnum("direction").notNull().default("outbound"),

    /** Outbound call, inbound call, or an order that arrived with no call. */
    interactionType: interactionTypeEnum("interaction_type")
      .notNull()
      .default("outbound_call"),
    /** Null only for order_received, where the type is the whole classification. */
    outcome: interactionOutcomeEnum("outcome"),

    /** When the record was created. Never user-editable. */
    startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
    /**
     * Order-received only, and USER-ENTERED. Somebody logging Friday's
     * WhatsApp order on Monday must be able to say so — storing the log
     * timestamp instead would silently corrupt the buying cycle, and through
     * it the queue and the inactive watch.
     */
    orderDate: date("order_date"),

    durationSeconds: integer("duration_seconds"),
    /**
     * RETIRED for new records — kept so historical rows do not lose the
     * rang/busy/switched-off detail. The EOD missed count now reads the
     * outcome, not this.
     */
    connectionStatus: connectionEnum("connection_status"),
    legacyOutcome: callOutcomeEnum("legacy_outcome"),

    notes: text("notes"),
    /**
     * The quick notes the user actually clicked, as references. The merged
     * text in `notes` is what a human reads; these are what makes "how often
     * is 'Price high' the reason we lose an order" answerable at all.
     */
    quickNoteIds: jsonb("quick_note_ids").$type<string[]>().notNull().default([]),

    /* ------------------------------------------------- who rang, and why
     *
     * Both are INBOUND's, and both are null on every call logged before they
     * existed. Nothing backfills either: a reason guessed from an outcome
     * would be wrong on exactly the calls the column exists to tell apart,
     * and a caller role guessed from `contact_person` would assert that the
     * person who last answered is the person who rang this time.
     */
    callerRole: callerRoleEnum("caller_role"),
    /** Free text beside the role — a role with no name cannot be rung back. */
    callerName: text("caller_name"),
    callReason: callReasonEnum("call_reason"),

    /**
     * The answers the chosen reason asked for, keyed by field.
     *
     * JSONB rather than thirteen columns because the questions differ per
     * reason and most are null on any one row — a price enquiry's packaging
     * and a delivery chase's issue code have nothing to do with each other,
     * and a table of columns that are null 90% of the time is one nobody can
     * read. What is NOT in here is anything that has to be counted across
     * reasons or joined to: those are columns, above and below.
     *
     * `lib/call-reasons.ts` owns the shape and BOTH ends read it — the form
     * draws from `reasonFieldsFor` and `saveInteraction` validates against the
     * same function, so a box that is mandatory on the screen is mandatory in
     * the rule.
     */
    reasonDetail: jsonb("reason_detail").$type<Record<string, string>>(),

    /**
     * WHAT SOMEBODY UNDERTOOK TO DO, as codes.
     *
     * A list rather than one value: "send the price and have the salesman call
     * in" is one sentence a customer says and two things that have to happen,
     * and storing the first would lose the second silently.
     */
    /**
     * The answers the OUTCOME asked for, keyed by field.
     *
     * `reason_detail` above is inbound's "why did they ring"; this is "what
     * does this ending need to record", and it applies to both directions.
     * Same shape and same argument for jsonb over columns: the questions
     * differ per outcome and most are null on any one row — a No Order's
     * reason code and a complaint's priority have nothing to do with each
     * other. It is still queryable (`outcome_detail->>'whyNoOrder'`), which is
     * the whole point: "how many did we lose on credit terms this quarter" has
     * to be a question somebody can ask.
     *
     * `lib/call-outcomes.ts` owns the shape and both ends read it.
     */
    outcomeDetail: jsonb("outcome_detail").$type<Record<string, string>>(),

    /**
     * WHICH ATTEMPT THIS WAS, on a No Answer.
     *
     * Stamped rather than derived on read, because it is the answer as it
     * stood when the call was made — the same kind of mark as `next_step_*`
     * beside it. `customers.no_answer_count` is the live counter the queue's
     * own ladder reads and it is reset the moment somebody answers, so a call
     * logged as "attempt 3" would read as attempt 0 a week later, and the one
     * question this outcome exists to answer would have no answer left.
     */
    callAttempt: integer("call_attempt"),

    /**
     * WAS A SALES OPPORTUNITY ASKED ABOUT, AND WHAT WAS THE ANSWER — 'yes',
     * 'no', or null.
     *
     * Null is the answer for every call logged before this column existed and
     * for every call that never asked (outbound, Order Received): nobody was
     * asked. 'no' is somebody being asked and saying no, which used to leave no
     * trace at all and so was indistinguishable from silence. 'yes' is the
     * answer that also writes a `call_opportunities` row. Nothing backfills it:
     * an old call with no opportunity row might have been a No or might have
     * been skipped, and nothing on the row says which.
     */
    opportunityAnswer: text("opportunity_answer"),
    /**
     * WHAT THE SCREEN SHOWED, as the server read it when the call was saved.
     *
     * The live ledger, the ERP's transport record and the stock figure all move
     * after the call, so a call record read next quarter would describe a world
     * that no longer exists. This is the SNAPSHOT of the figures behind the
     * conversation — read by the server inside the save, never taken from the
     * browser — and it is a record of what was true on the day, so it is never
     * recomputed. Null on every call that predates it and on every reason that
     * has nothing to snapshot. `lib/call-detail.ts` owns the shape.
     */
    contextSnapshot: jsonb("context_snapshot").$type<Record<string, unknown>>(),

    nextActions: jsonb("next_actions").$type<string[]>().notNull().default([]),
    /**
     * The day it was undertaken FOR. Where one is given it becomes a reminder
     * — the same mechanism a promised payment already uses rather than a
     * second one beside it, so a next action cannot be a dropdown nobody acts
     * on.
     */
    nextActionDate: date("next_action_date"),

    sourceModule: sourceModuleEnum("source_module").notNull().default("ad_hoc"),
    /** Where in the day's queue this fell, when it came from the queue. */
    queuePosition: integer("queue_position"),

    /* what the call produced */
    orderId: text("order_id"),
    reminderId: text("reminder_id"),
    complaintId: text("complaint_id"),

    /* --------------------------------------------- what happens next
     *
     * WHAT THE TELECALLER WAS TOLD when they saved this call, in the words
     * they read on the screen.
     *
     * This is NOT a cache of the customer's current next step, and it must
     * never be recomputed. A cache answers "when is the next call" and is
     * rebuilt whenever the answer changes; this answers "what did we tell the
     * person who logged this call, on the day they logged it", and the moment
     * it is rebuilt that question has no answer left anywhere. It is the same
     * kind of row as `approvedAt` or `paymentDecidedAt` — a mark that somebody
     * was told something — and `lib/recompute.ts` deliberately does not touch
     * it.
     *
     * Written once, on save. The current next step is derived on read by
     * `nextStep` in `lib/engines/next-step.ts`, from live data, and the two are
     * allowed to differ: that difference is the record of what changed since.
     */
    nextStepKind: nextStepKindEnum("next_step_kind"),
    /** Null on `decide` and `none`, where there genuinely is no date. */
    nextStepDate: date("next_step_date"),
    /** The queue reason that was going to bring them back. */
    nextStepReason: text("next_step_reason"),
    nextStepHeadline: text("next_step_headline"),
    nextStepDetail: text("next_step_detail"),
    /** Why they were not on the list that same day, where something held them. */
    nextStepHeldToday: text("next_step_held_today"),

    /** Guards against a double-click duplicating a call and the EOD count. */
    idempotencyKey: text("idempotency_key"),

    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    createdById: text("created_by_id"),
    updatedById: text("updated_by_id"),
  },
  (t) => [
    index("calls_customer_idx").on(t.customerId),
    index("calls_user_started_idx").on(t.userId, t.startedAt),
    /*
     * The customer record's call branch. The trailing id is not decoration: it
     * is the keyset cursor's tiebreaker, and without it in the index the sort
     * is left to the planner -- which is a row on two pages and another on
     * none.
     */
    index("calls_customer_started_idx").on(t.customerId, t.startedAt.desc(), t.id.desc()),
    index("calls_started_idx").on(t.startedAt),
    uniqueIndex("calls_idempotency_key").on(t.idempotencyKey),
  ],
);

/* ---------------------------------------------------------------------------
 * A SALES OPPORTUNITY THE CALL CREATED.
 *
 * Its own table and deliberately NOT a lead. A lead here is an account that
 * has never ordered — about thirty places read `customers.kind` on exactly
 * that understanding — so an opportunity spotted on a call with a customer of
 * four years cannot be modelled as one without making every reader wrong. It
 * is not a jsonb field on the call either: the whole point of asking is that
 * somebody can later count what was spotted and what came of it, and an answer
 * buried in a detail blob is one nobody queries.
 *
 * What it does NOT have yet is a screen of its own to be worked on. That is
 * stated rather than hidden: every row also writes a `timeline_events` entry,
 * so an opportunity lands on the customer record where the next person to read
 * that account will see it, rather than sitting in a table nothing renders.
 * A worklist is the obvious next thing to build on top; the record being
 * honest is what makes building it possible.
 *
 * The value is PAISE like all money here, and it is what the telecaller was
 * told — never derived. `products.priceSource` is still `unset` and
 * `canValueOrders()` still answers no, so a figure computed from the catalogue
 * would be an invention.
 * ------------------------------------------------------------------------- */
export const callOpportunities = pgTable(
  "call_opportunities",
  {
    id: text("id").primaryKey(),
    customerId: text("customer_id")
      .notNull()
      .references(() => customers.id, { onDelete: "cascade" }),
    /** The call it came out of. Every row has one — this is the only writer. */
    callId: text("call_id").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id),

    /**
     * What they might buy, in their words. Free text rather than a product id
     * for the same reason `lead_requirement` is: resolving "thinner for a
     * spray booth" to a SKU at capture is the telecaller guessing on the
     * customer's behalf, mid-call.
     */
    product: text("product").notNull(),
    /** Their words again — "about 20 cans a month" is a real answer. */
    estimatedQuantity: text("estimated_quantity"),
    /** Paise. Null means nobody put a number on it, which is not zero. */
    estimatedValuePaise: bigint("estimated_value_paise", { mode: "number" }),
    expectedOrderDate: date("expected_order_date"),

    /**
     * WHERE IT STANDS, so it can be WORKED and not only read.
     *
     * `open → in_progress → won | lost`. The row used to be write-once: it
     * landed on the customer's timeline and nobody was told, so the only way
     * anything came of it was somebody happening to read that account. The
     * default is `open`, which is what every row that already exists is.
     * `won` is a person saying it turned into business — never derived from an
     * order, because an order on the same customer a week later does not prove
     * it was this opportunity.
     */
    status: text("status").notNull().default("open"),
    /**
     * WHO IS EXPECTED TO WORK IT. Null on every row written before this
     * existed, which the worklist reads as "whoever logged the call".
     */
    assignedUserId: text("assigned_user_id").references(() => users.id),
    /** What came of working it — the sentence somebody reads next. */
    workedNote: text("worked_note"),
    closedAt: timestamp("closed_at", { withTimezone: true }),
    closedById: text("closed_by_id"),

    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    createdById: text("created_by_id"),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    updatedById: text("updated_by_id"),
  },
  (t) => [
    index("call_opportunities_customer_idx").on(t.customerId),
    index("call_opportunities_call_idx").on(t.callId),
    index("call_opportunities_assignee_idx").on(t.assignedUserId, t.status),
  ],
);

/* ---------------------------------------------------------------------------
 * WHAT THE CALL ASSISTANT HEARD, WHAT IT PROPOSED, AND WHAT WAS SAVED.
 *
 * One row per time a telecaller asked the assistant to read a call. It keeps
 * three things, and each is there for a reason:
 *
 *   THE TRANSCRIPT, in the language it was spoken and in English. The client
 *   asked for the original to be kept "for future checking", and it is the
 *   only way anybody can later tell whether a wrong suggestion was the model
 *   mishearing or the customer changing their mind. The AUDIO is still never
 *   stored — `lib/dictation.ts` says why, and nothing here reverses it.
 *
 *   THE PROPOSAL, exactly as the card drew it. A suggestion is a claim about
 *   what the call was, and a claim nobody can read back later cannot be
 *   checked.
 *
 *   THE ANSWER — the outcome the call was actually saved as, written by
 *   `saveInteraction` in the call's own transaction. The difference between
 *   `suggested_outcome` and `saved_outcome` is the assistant's report card,
 *   and it is also the next training example: nothing labels data better
 *   than a telecaller correcting a suggestion.
 *
 * `call_id` is null until the call is saved, and stays null for a reading that
 * was abandoned — that is a fact worth counting too.
 * ------------------------------------------------------------------------- */
export const callAiDrafts = pgTable(
  "call_ai_drafts",
  {
    id: text("id").primaryKey(),
    /**
     * `call` — the CRM's call assistant; `visit` — the handset's visit
     * assistant. One table because both are the same record: what was heard,
     * what was proposed, and what it was finally saved as.
     */
    channel: text("channel").notNull().default("call"),
    customerId: text("customer_id")
      .notNull()
      .references(() => customers.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id),
    callId: text("call_id"),
    /** The visit a `visit` draft was saved as, written by the sync handler. */
    visitId: text("visit_id"),
    /** What was said, in the language it was said in. */
    spoken: text("spoken").notNull().default(""),
    /** The English the telecaller was shown. */
    english: text("english").notNull().default(""),
    language: text("language"),
    /** `sarvam`, `openai`, or `typed` where the note was typed rather than spoken. */
    heardBy: text("heard_by"),
    /** The model's structured reading, as it came back. Null where no model answered. */
    reading: jsonb("reading"),
    /** The card as drawn: every suggestion, question and duplicate. */
    analysis: jsonb("analysis").notNull(),
    /** Which model read it, e.g. `openai:gpt-5-mini`. Null where none did. */
    model: text("model"),
    classifierLabel: text("classifier_label"),
    classifierProbability: doublePrecision("classifier_probability"),
    suggestedOutcome: text("suggested_outcome"),
    /** The outcome of the suggestion the telecaller applied, if any. */
    appliedOutcome: text("applied_outcome"),
    savedOutcome: text("saved_outcome"),
    savedDetail: jsonb("saved_detail").$type<Record<string, unknown>>(),
    latencyMs: integer("latency_ms"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    savedAt: timestamp("saved_at", { withTimezone: true }),
  },
  (t) => [
    index("call_ai_drafts_customer_idx").on(t.customerId, t.createdAt.desc()),
    index("call_ai_drafts_user_idx").on(t.userId, t.createdAt.desc()),
    index("call_ai_drafts_call_idx").on(t.callId),
    index("call_ai_drafts_visit_idx").on(t.visitId),
  ],
);

/**
 * The classifier the assistant votes with, trained nightly from our own logged
 * calls. A row per training run rather than one overwritten row, so a model
 * that got worse can be seen getting worse — `evaluation` carries its
 * cross-validated accuracy from the night it was made.
 */
export const callIntelModels = pgTable(
  "call_intel_models",
  {
    id: text("id").primaryKey(),
    kind: text("kind").notNull(),
    model: jsonb("model").notNull(),
    trainedOn: integer("trained_on").notNull(),
    evaluation: jsonb("evaluation"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("call_intel_models_kind_idx").on(t.kind, t.createdAt.desc())],
);

/* ----------------------------------------------------------------- §3.5 order */

/* --------------------------------------------------------------- products */

/* ---------------------------------------------------------------------------
 * The catalogue is four levels, and only the bottom one can be ordered.
 *
 *   formulation → brand line → finished good → SKU
 *
 * A formulation is the actual liquid, and a customer never hears its name. A
 * brand line is what they ask for — the same liquid sells as Nano, Astar Nano
 * and M5x4 Thinner, which is exactly why search has to reach all three. A
 * finished good is brand plus pack size, and is what most people mean by "a
 * product". A SKU is a finished good in one packing configuration, and it is
 * the ONLY level an order line may point at: "Nano Thinner - 5 Liter
 * (6 Can/Box)" and "… (Loose)" are two SKUs of one finished good, and picking
 * between them is the order, not a detail of it.
 *
 * The three upper levels are grouping. Deleting one would orphan the SKUs
 * underneath, so they deactivate instead, the same way everything else here
 * that history refers to does.
 * ------------------------------------------------------------------------- */

/**
 * A group of products that a mix target can be set on.
 *
 * The brief names four — Universal, PU, Nano, Other — and the catalogue has
 * nineteen formulations, so a category cannot be a formulation and must not be
 * four strings typed into a screen. It is a row, formulations point at it, and
 * a manager can add "Epoxy" the day epoxy becomes strategic.
 *
 * Exactly one category is the RESIDUAL, which is what "Other" is: every
 * formulation nobody has classified, plus every order line whose product name
 * matched nothing in the catalogue, lands in it. Without a residual the shares
 * would not total 100% and every percentage on the screen would be wrong by an
 * amount nothing named.
 */
export const productCategories = pgTable(
  "product_categories",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    slug: text("slug").notNull(),
    /**
     * The catch-all. At most one row may carry it, which the partial unique
     * index below enforces — two residuals would mean unclassified value
     * counted twice and every share overstated.
     */
    isResidual: boolean("is_residual").notNull().default(false),
    active: boolean("active").notNull().default(true),
    displayOrder: integer("display_order").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("product_categories_slug_key").on(t.slug),
    uniqueIndex("product_categories_residual_key")
      .on(t.isResidual)
      .where(sql`is_residual`),
  ],
);

export const productFormulations = pgTable(
  "product_formulations",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    /** Lowercased, punctuation stripped — the match key, unique. */
    slug: text("slug").notNull(),
    notes: text("notes"),
    /*
     * Which mix category this liquid sells under — Universal, PU, Nano, Other.
     *
     * The classification hangs on the FORMULATION rather than on the brand or
     * the SKU because that is the level at which it is actually true: one
     * liquid sells as Nano, Astar Nano and M5x4 Thinner, and all three are the
     * same strategic product. Classifying brands would mean saying it three
     * times, and the day somebody says it twice and differently is the day the
     * mix percentages stop adding up.
     *
     * Null is not an error and not a backlog: it means the residual category,
     * which is what "Other" is. A new formulation is therefore Other until
     * somebody says otherwise, which is the safe direction — the alternative
     * is a product that silently belongs to no category and value that
     * disappears out of the denominator.
     */
    categoryId: text("category_id").references(() => productCategories.id),
    /**
     * The catch-all formulation — "Other".
     *
     * A mix is now set on FORMULATIONS rather than on the three categories
     * above them: Universal / PU / Nano is too broad to aim anybody at, and
     * the liquid is the thing a salesman actually sells. Nineteen rows is a
     * list somebody can pick three from; three rows was a list that told them
     * almost nothing.
     *
     * Shares have to add up, so there must be somewhere for value to go when
     * its product names no formulation at all — an unmatched order line, or a
     * SKU nobody has filed yet. That is this row. At most one may carry it,
     * enforced by the partial unique index below, exactly as on
     * `product_categories`: two residuals would count unclassified value twice
     * and overstate every share.
     *
     * It is a real row rather than a sentinel id because the mix tables hold a
     * foreign key, and a made-up id in a foreign key is a row nobody can join
     * to. `catalogue-import.ts` only ever creates and updates formulations —
     * it never deactivates one missing from the document — so it will not
     * remove this.
     */
    isResidual: boolean("is_residual").notNull().default(false),
    active: boolean("active").notNull().default(true),
    /**
     * MAY A MIX TARGET BE AIMED AT THIS LIQUID — which is not `active`.
     *
     * `active` answers whether the liquid is in the catalogue: retire it and its
     * SKUs stop being offered on orders. This answers the other question, and the
     * two are routinely different — a liquid can be very much on sale and still be
     * nothing to aim a salesman's month at. `mixCategories()` offered every active
     * one, so on this book a manager picked three bands out of nineteen
     * alphabetical rows every month with nothing marking the three that matter.
     *
     * TRUE by default, so nothing moved on the day it landed, and no stored band is
     * read through it: the bands on a target are read by id and never ask, because a
     * target somebody typed is a decision and taking a liquid off the offer list
     * mid-month must not silently drop a share out of a score. That is the
     * discipline `active` already keeps one line up.
     *
     * The residual may never be withheld — value from a product naming no
     * formulation has to land somewhere or the shares stop adding up — and that is a
     * CHECK constraint as well as a guard in the action, because a constraint is the
     * half that survives somebody writing SQL by hand.
     */
    offerForMix: boolean("offer_for_mix").notNull().default(true),
    /**
     * Where it sits in the offer list, smallest first.
     *
     * It has been on this table since it was created and was read by NOTHING:
     * `mixCategories()` ordered by name, so the column was a promise the one list
     * that needed it never kept. It is read now, which is what makes the three
     * liquids a manager actually aims at reachable without hunting an alphabet.
     */
    displayOrder: integer("display_order").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    /** Set when somebody edits this row in the Admin Console: the deploy-time catalogue import leaves it alone from then on (0287). */
    editedAt: timestamp("edited_at", { withTimezone: true }),
    /** Slugs it answered to before a rename, so the import finds it rather than recreating the old name (0287). */
    formerSlugs: text("former_slugs").array().notNull().default(sql`'{}'::text[]`),
  },
  (t) => [
    uniqueIndex("product_formulations_slug_key").on(t.slug),
    /* At most one "Other" — two would count unclassified value twice. */
    uniqueIndex("product_formulations_residual_key")
      .on(t.isResidual)
      .where(sql`is_residual`),
    /* The residual is where unclassified value lands, so it can no more be taken
       off the offer list than it can be retired. See `offerForMix`. */
    check("product_formulations_residual_offered", sql`not is_residual or offer_for_mix`),
  ],
);

export const productBrands = pgTable(
  "product_brands",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    slug: text("slug").notNull(),
    formulationId: text("formulation_id")
      .notNull()
      .references(() => productFormulations.id),
    active: boolean("active").notNull().default(true),
    displayOrder: integer("display_order").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    /** Set when somebody edits this row in the Admin Console: the deploy-time catalogue import leaves it alone from then on (0287). */
    editedAt: timestamp("edited_at", { withTimezone: true }),
    /** Slugs it answered to before a rename (0287). */
    formerSlugs: text("former_slugs").array().notNull().default(sql`'{}'::text[]`),
  },
  (t) => [
    uniqueIndex("product_brands_slug_key").on(t.slug),
    index("product_brands_formulation_idx").on(t.formulationId),
  ],
);

export const finishedGoods = pgTable(
  "finished_goods",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    slug: text("slug").notNull(),
    brandId: text("brand_id")
      .notNull()
      .references(() => productBrands.id),
    formulationId: text("formulation_id")
      .notNull()
      .references(() => productFormulations.id),
    /** Millilitres. 0.5 L and 0.8 L are both real sizes, so litres cannot be an integer. */
    millilitres: integer("millilitres").notNull(),
    active: boolean("active").notNull().default(true),
    displayOrder: integer("display_order").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    /** Set when somebody edits this row in the Admin Console: the deploy-time catalogue import leaves it alone from then on (0287). */
    editedAt: timestamp("edited_at", { withTimezone: true }),
    /** Slugs it answered to before a rename (0287). */
    formerSlugs: text("former_slugs").array().notNull().default(sql`'{}'::text[]`),
  },
  (t) => [
    uniqueIndex("finished_goods_slug_key").on(t.slug),
    index("finished_goods_brand_idx").on(t.brandId),
  ],
);

/** Per box where there is a box, per can where there is not. Never both. */
export const weightBasisEnum = pgEnum("weight_basis", ["box", "can"]);

/**
 * Where a SKU stands. `ok` is orderable; the other two are not, and both say
 * why on the screen rather than quietly vanishing.
 *
 *  - `needs_canonical_id` — more than one legacy Product ID carries this name,
 *    and order lines reference the NAME. Somebody picks which ID is the real
 *    one; the import will not, because getting it wrong silently rewrites
 *    which product a year of orders was for.
 *  - `held` — the legacy row has a packing configuration but no sellable name,
 *    so there is nothing a telecaller could put on an order.
 */
export const skuStatusEnum = pgEnum("sku_status", ["ok", "needs_canonical_id", "held"]);

export const products = pgTable(
  "products",
  {
    id: text("id").primaryKey(),
    /**
     * Normalised: spacing and casing fixed, "Can/box" standardised. Unique,
     * and the join key to legacy orders and bills, which reference the
     * description text rather than any ID.
     */
    name: text("name").notNull(),
    /** As the source spells it, for reconciling against records that kept the original string. */
    rawName: text("raw_name"),
    /** Where it is separable from the name — "5L", "200L". */
    packSize: text("pack_size"),
    /** Join key to the external order system. */
    externalCode: text("external_code"),

    /* ---- the levels above, null only on rows that predate the catalogue ---- */
    finishedGoodId: text("finished_good_id").references(() => finishedGoods.id),
    brandId: text("brand_id").references(() => productBrands.id),
    formulationId: text("formulation_id").references(() => productFormulations.id),

    /* ---- packing configuration ---- */
    /** "6 Can/Box", "Loose", "Drum" — as printed on the name. */
    packing: text("packing"),
    /** Millilitres in one can. Quantity is entered in cans; litres are derived from this. */
    millilitresPerCan: integer("millilitres_per_can"),
    /** 1 for loose and for drums, which are one container rather than a box of them. */
    cansPerBox: integer("cans_per_box").notNull().default(1),
    /**
     * The empty box or drum, in paise. This is a COST, not a price — a loose
     * SKU has no box and so has none. Nothing may value an order with it.
     */
    packingCostPaise: integer("packing_cost_paise"),
    /** Transport, not pricing. Read `weightBasis` before comparing two of these. */
    weightGrams: integer("weight_grams"),
    weightBasis: weightBasisEnum("weight_basis").notNull().default("box"),
    /**
     * Paise, and null until a price source is agreed. The catalogue document
     * carries no price at all, and an order valued from a packing cost would
     * be wrong in a way nobody would notice for a month.
     */
    sellingPricePaise: bigint("selling_price_paise", { mode: "number" }),

    status: skuStatusEnum("status").notNull().default("ok"),
    /**
     * Legacy Product IDs carrying this name. More than one is what
     * `needs_canonical_id` means; the chosen one lands in `externalCode`.
     * Reference only — the primary key is ours.
     */
    externalIds: jsonb("external_ids").$type<number[]>(),

    /** Discontinued products stay for history but leave the entry list. */
    active: boolean("active").notNull().default(true),
    displayOrder: integer("display_order").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    /** Set when somebody edits this row in the Admin Console: the deploy-time catalogue import leaves it alone from then on (0287). */
    editedAt: timestamp("edited_at", { withTimezone: true }),
  },
  (t) => [
    index("products_active_idx").on(t.active, t.displayOrder),
    // Partial: unique across the catalogue, which is what the join key needs,
    // without breaking rows that predate it and distinguish themselves by pack
    // size rather than by name.
    uniqueIndex("products_name_key")
      .on(t.name)
      .where(sql`finished_good_id is not null`),
    index("products_finished_good_idx").on(t.finishedGoodId),
    index("products_status_idx").on(t.status),
  ],
);

/**
 * A name that resolves to a SKU without being its name: the losing IDs of a
 * duplicate, and whatever the legacy system spelled differently. Aliases are
 * how an old order line still finds its product after a rename — they are read
 * on the way in and never offered on an order form.
 */
export const productAliases = pgTable(
  "product_aliases",
  {
    id: text("id").primaryKey(),
    productId: text("product_id")
      .notNull()
      .references(() => products.id, { onDelete: "cascade" }),
    /** The name or the legacy ID this alias answers to. */
    name: text("name").notNull(),
    externalId: integer("external_id"),
    /** Why it exists — a duplicate ID that lost, or a spelling seen in the wild. */
    reason: text("reason"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    createdById: text("created_by_id"),
  },
  (t) => [
    uniqueIndex("product_aliases_name_key").on(t.name),
    index("product_aliases_product_idx").on(t.productId),
  ],
);

/**
 * A legacy row that could not become a SKU, kept where somebody will see it.
 * Two kinds: packing configuration with no sellable name, and packaging
 * material that is not a product at all. Dropping either on the floor at
 * import time is how a catalogue quietly loses rows nobody can account for.
 */
export const catalogueExceptions = pgTable(
  "catalogue_exceptions",
  {
    id: text("id").primaryKey(),
    externalId: integer("external_id").notNull(),
    /** What the source called it, where it called it anything. */
    label: text("label"),
    reason: text("reason").notNull(),
    /** `held` — awaiting a name; `excluded` — deliberately not a product. */
    kind: text("kind").notNull().default("held"),
    /** Set when somebody names it and it becomes a SKU. */
    resolvedProductId: text("resolved_product_id").references(() => products.id),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    resolvedById: text("resolved_by_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("catalogue_exceptions_external_key").on(t.externalId)],
);

/** One row per product with a non-zero quantity. Blanks are not stored. */
export const interactionProductLines = pgTable(
  "interaction_product_lines",
  {
    id: text("id").primaryKey(),
    interactionId: text("interaction_id")
      .notNull()
      .references(() => calls.id, { onDelete: "cascade" }),
    productId: text("product_id")
      .notNull()
      .references(() => products.id),
    /**
     * CANS. The can is what a telecaller counts and what the customer says, so
     * it is what gets stored; litres and boxes are derived from the SKU's own
     * packing configuration in lib/catalogue.ts. Storing litres instead would
     * make "six" unrecoverable the moment a pack size changed.
     */
    quantity: integer("quantity").notNull(),
    /**
     * WHAT THE LIST SAID THIS CAN WAS WORTH on the day the line was taken,
     * ex-GST in paise, and the discount the telecaller gave against it in
     * basis points. Written once at capture from the customer's resolved
     * price list and never rebuilt: a revision published next month must not
     * rewrite what was quoted this month. Null on every line taken before
     * price lists existed, and on a line priced by hand where no list
     * resolved — which is not zero, and reads on screen as "no list rate".
     */
    listRateExGstPaise: bigint("list_rate_ex_gst_paise", { mode: "number" }),
    discountBp: integer("discount_bp"),
    /**
     * Who allowed a discount above the caller's own authority. Null means it
     * was inside what the person taking the order may give on their own —
     * see `pricing.associateMaxDiscountBp` and `pricing.managerMaxDiscountBp`.
     */
    discountAuthorisedById: text("discount_authorised_by_id").references(() => users.id),
  },
  (t) => [index("interaction_lines_idx").on(t.interactionId)],
);

/**
 * Quick notes are CONFIGURATION, not constants. The lists shipped with the
 * brief are labelled "examples" — a draft, not an agreed set. A manager must
 * be able to add "Diwali stock booking" in October without a deploy.
 */
export const quickNotes = pgTable(
  "quick_notes",
  {
    id: text("id").primaryKey(),
    interactionType: interactionTypeEnum("interaction_type").notNull(),
    /** Null for order_received, which has no outcome. */
    outcome: interactionOutcomeEnum("outcome"),
    /** Shown on the chip and appended to the notes when clicked. */
    label: text("label").notNull(),
    displayOrder: integer("display_order").notNull().default(0),
    active: boolean("active").notNull().default(true),
    /** Incremented on use, so the list can order itself by what people pick. */
    usageCount: integer("usage_count").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("quick_notes_lookup_idx").on(t.interactionType, t.outcome, t.displayOrder)],
);

/** Records that could not be mapped cleanly during migration — never guessed. */
export const migrationExceptions = pgTable("migration_exceptions", {
  id: text("id").primaryKey(),
  entityType: text("entity_type").notNull(),
  entityId: text("entity_id").notNull(),
  reason: text("reason").notNull(),
  detail: jsonb("detail"),
  resolvedAt: timestamp("resolved_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const orders = pgTable(
  "orders",
  {
    id: text("id").primaryKey(),
    /** What the person taking the order was told about delivering it. */
    deliveryInstructions: text("delivery_instructions"),
    customerId: text("customer_id")
      .notNull()
      .references(() => customers.id, { onDelete: "cascade" }),
    /*
     * Where the goods went, when that is not where the bill went.
     *
     * NULL MEANS THE BILLING PARTY RECEIVED THEM, which is the ordinary case
     * and true of every row that existed when this column arrived — so nothing
     * had to be rewritten and no existing order changed meaning.
     *
     * Money never follows this column. Credit, term, outstanding, receipts and
     * collections all stay with `customerId`, whatever the lorry did.
     */
    deliveryCustomerId: text("delivery_customer_id").references(
      () => customers.id,
    ),
    userId: text("user_id").references(() => users.id),
    /** Kept from day one: Inactive Watch produces false positives without it. */
    source: orderSourceEnum("source").notNull().default("crm"),
    externalRef: text("external_ref"),
    /**
     * The number a human quotes: `MBOS/26-27/0041`. Allocated server-side from
     * a series on first sync and NEVER the identity — two salesmen offline
     * would otherwise mint the same one. Null for orders that were never given
     * a number, which is most of the CRM's own.
     */
    orderNo: text("order_no"),
    /* ---- approval, §order-approval ---- */
    approvedById: text("approved_by_id"),
    approvedAt: timestamp("approved_at", { withTimezone: true }),
    /**
     * THE CUSTOMER'S OWN CONFIRMATION, which is not our approval.
     *
     * `status = 'confirmed'` is ACCOUNTS accepting the order — they checked the
     * credit and said we will supply it. This is the other party agreeing to
     * what was written down. They are routinely days apart and either can come
     * first, so one column could never have carried both.
     */
    customerConfirmedAt: timestamp("customer_confirmed_at", { withTimezone: true }),
    /** Read back on the call, a WhatsApp reply, a signature on the copy. */
    customerConfirmedNote: text("customer_confirmed_note"),
    /**
     * And their confirmation that the goods came — the third assertion, exactly
     * as on a sample. We dispatched it, the carrier says it arrived, the SHOP
     * says it has it. Never inferred from the status.
     */
    deliveryConfirmedAt: timestamp("delivery_confirmed_at", { withTimezone: true }),
    deliveryConfirmedById: text("delivery_confirmed_by_id").references(() => users.id),
    /**
     * What actually turned up, where it was not what was sent. Null means
     * nobody reported a discrepancy, which is NOT the same as "it was correct"
     * — nobody was asked. A short delivery is a fact about the delivery and
     * belongs beside it rather than only inside a complaint somebody raised.
     */
    deliveryDiscrepancy: text("delivery_discrepancy"),
    /** Required when declining — a refusal the telecaller cannot read is a row nobody can act on. */
    declineReason: text("decline_reason"),
    orderedAt: timestamp("ordered_at", { withTimezone: true }).notNull(),
    totalAmount: bigint("total_amount", { mode: "number" }).notNull(),
    /*
     * THE SAME SALE WITH THE TAX AND THE DISCOUNT TAKEN OFF, and it is a
     * SECOND column rather than a correction of the one above.
     *
     * `total_amount` is what the customer was billed — tax in, discount
     * applied — and it has to stay that, because the credit-limit check, the
     * approvals queue, the bill it becomes and the sentence on the timeline
     * are all the customer's own figure and are all right today.
     *
     * A target is set on neither of those. Mahek sets one on the sale net of
     * GST, and the order sheet's `Final Amount` is `Amount × (1 − discount) ×
     * (1 + GST)` — so revenue was being scored against a target in a different
     * unit, 17.6% adrift on this book, with nothing on any screen saying so.
     * This is that same sale in the unit the target is written in.
     *
     * NULL MEANS NOBODY STATED ONE, never zero. Only the sheet projection
     * fills it, because only the sheet carries a GST rate and a discount per
     * line; a CRM order is one total somebody typed with no tax anywhere
     * beside it, and inventing a net figure for it would be guessing at the
     * convention the telecaller used. Every reader coalesces to
     * `total_amount`, so an order with no net stated counts at its own value
     * rather than falling out of somebody's month.
     */
    netAmountPaise: bigint("net_amount_paise", { mode: "number" }),
    status: orderStatusEnum("status").notNull().default("captured"),
    callId: text("call_id"),
    lineItems: jsonb("line_items").$type<OrderLine[]>(),
    /*
     * THE VISIT THIS WAS TAKEN ON, where the handset says so.
     *
     * Not a foreign key, on purpose: the handset mints the visit's id at the
     * shop door and the order often reaches the office BEFORE the visit that
     * produced it — a key would refuse the order for the crime of arriving
     * first. `handleVisit` reads this column to fill the visit's own
     * `linked_*` once it lands, so the link is made whichever arrives first.
     */
    visitId: text("visit_id"),
    /**
     * WHICH PRICE LIST PRICED THIS ORDER, resolved for the customer on the day
     * it was taken and written once. The same discipline as
     * `calls.next_step_*`: it records what was quoted, and a list published
     * later does not rewrite it. Null on every order before lists existed, on
     * every order the sheet wrote, and on an order for a customer no list
     * resolved for — which the screen says in words rather than leaving blank.
     */
    priceListId: text("price_list_id"),
    /**
     * The payment term agreed when the order was taken, in days from the bill
     * date. Null means nobody stated one, and the customer's own term — then
     * the configured default — applies to the bill instead.
     */
    creditDays: integer("credit_days"),
    /**
     * What that term means in dates, measured from the order. Derived, and
     * kept so the telecaller and the customer are looking at the same day
     * before any bill exists. The bill's own due date supersedes it.
     */
    paymentDueDate: date("payment_due_date"),
    expectedDispatch: date("expected_dispatch"),
    cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    createdById: text("created_by_id"),
    updatedById: text("updated_by_id"),
  },
  (t) => [
    index("orders_customer_idx").on(t.customerId),
    index("orders_ordered_idx").on(t.orderedAt),
    /*
     * Whose order it was, newest first -- EOD and the performance actuals.
     * PARTIAL because an order the SHEET wrote names nobody in MahekOne, and
     * nobody is never the answer to "whose".
     */
    index("orders_user_ordered_idx")
      .on(t.userId, t.orderedAt.desc())
      .where(sql`user_id is not null`),
    /*
     * orders_customer_status_ordered_idx -- (customer_id, status, ordered_at
     * desc) INCLUDE (total_amount, user_id) -- is in
     * drizzle/0138_stop_scanning_the_book.sql instead. Drizzle cannot express
     * INCLUDE, and the covered columns are the whole point: they are what makes
     * the queue's median-order subplan stop going back to the heap.
     *
     * orders_customer_terms_idx -- (customer_id, ordered_at desc) INCLUDE
     * (credit_days) WHERE credit_days IS NOT NULL -- is in
     * drizzle/0290_orders_terms_index.sql for the same reason: it is what
     * `billCreditDaysSql` reads a bill's term off.
     *
     * orders_status_ordered_idx -- (status, ordered_at) INCLUDE
     * (total_amount) -- is in
     * drizzle/0313_orders_status_ordered_idx.sql for the same reason: it is
     * what every Accounts navigation counts the approval queue off.
     */
    uniqueIndex("orders_external_ref_key").on(t.externalRef),
    uniqueIndex("orders_order_no_key").on(t.orderNo),
  ],
);

/**
 * A CHANGE TO AN ORDER ACCOUNTS HAS ALREADY APPROVED, asked for rather than made.
 *
 * Until accounts decide an order its author edits it directly — nothing has
 * been promised against it yet. Once approved it is the office's commitment:
 * stock is allotted, the credit check passed on THAT value, and a salesman
 * rewriting it from a handset would move a figure somebody signed off without
 * them knowing. So the change becomes a request, accounts accept or decline it
 * with a reason, and the request's own row is how anybody follows it.
 *
 * `previous_*` is the order as it stood when the change was asked for, so a
 * decision is read against what the salesman saw — and so the history still
 * says what the order was after it has been changed. At most one request per
 * order is pending, held by a partial unique index rather than by a check a
 * second writer would not know about.
 */
export const orderChangeStatusEnum = pgEnum("order_change_status", ["pending", "accepted", "declined"]);

export const orderChangeRequests = pgTable(
  "order_change_requests",
  {
    id: text("id").primaryKey(),
    orderId: text("order_id").notNull().references(() => orders.id),
    customerId: text("customer_id").notNull().references(() => customers.id),
    requestedById: text("requested_by_id").notNull().references(() => users.id),
    /** What the order should become. */
    lineItems: jsonb("line_items").$type<OrderLine[]>().notNull(),
    totalAmountPaise: bigint("total_amount_paise", { mode: "number" }).notNull(),
    /** What it was when the change was asked for. */
    previousLineItems: jsonb("previous_line_items").$type<OrderLine[]>(),
    previousTotalPaise: bigint("previous_total_paise", { mode: "number" }),
    /** Why — required: accounts decide on the reason as much as the lines. */
    note: text("note").notNull(),
    status: orderChangeStatusEnum("status").notNull().default("pending"),
    decidedById: text("decided_by_id").references(() => users.id),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    /** Required on a decline; the salesman has to tell the shop something. */
    decisionNote: text("decision_note"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("order_change_requests_one_pending").on(t.orderId).where(sql`${t.status} = 'pending'`),
    index("order_change_requests_status_idx").on(t.status, t.createdAt),
    index("order_change_requests_requester_idx").on(t.requestedById, t.updatedAt),
  ],
);

export type OrderLine = {
  product: string;
  quantity: number;
  /** Paise. */
  unitPrice: number;
  amount: number;
  /**
   * The line net of GST and after its discount, in paise — `orders.
   * net_amount_paise` at the grain the product mix is computed on.
   *
   * Absent on every line written before this existed and on every line the
   * sheet did not author, which is the same "nobody stated one" the column
   * above means. The mix falls back to `amount`: a share computed over a
   * denominator missing half its lines is wrong in a way no screen could show.
   */
  netAmount?: number;
};

/* --------------------------------------------------------- §3.6 bill, payment */

export const bills = pgTable(
  "bills",
  {
    id: text("id").primaryKey(),
    customerId: text("customer_id")
      .notNull()
      .references(() => customers.id, { onDelete: "cascade" }),
    billNo: text("bill_no").notNull(),
    /**
     * The order this bill was raised against, where it is known. Orders carry
     * no human-facing number of their own, so this is what lets accounts find
     * a bill by the order number the customer quotes — previously the two were
     * joined only by matching `SHEET-n` against `SHEETPAY-n` by hand.
     */
    orderId: text("order_id").references(() => orders.id, { onDelete: "set null" }),
    billDate: date("bill_date").notNull(),
    /** Null means the default credit period applies — see E3. */
    dueDate: date("due_date"),
    amount: bigint("amount", { mode: "number" }).notNull(),
    paidAmount: bigint("paid_amount", { mode: "number" }).notNull().default(0),
    status: billStatusEnum("status").notNull().default("unpaid"),
    /**
     * Whether anybody has stated this bill's payment position — see
     * `billPaymentPositionEnum`. `unstated` is held out of every money figure
     * rather than counted as debt. The sheet may write it on INSERT and never
     * again; only the app moves a bill to `stated`.
     */
    paymentPosition: billPaymentPositionEnum("payment_position")
      .notNull()
      .default("stated"),
    disputed: boolean("disputed").notNull().default(false),
    /**
     * When somebody DECIDED what this bill's payment position is, as opposed to
     * the order sheet assuming it.
     *
     * The order sheet says nothing about payment, so a bill imported from it is
     * settled by assumption. That assumption must never overwrite a decision —
     * Tally's receivables report saying the money is still owed, a payment
     * recorded in Accounts, a receipt confirmed or rejected. This is the mark of
     * one, exactly as `orders.approvedAt` is for approvals, and the projection
     * never writes it and never settles a bill that carries it.
     *
     * It exists because the assumption DID overwrite a decision, twice over.
     * `leaveOwing` unsettles a bill by deleting its assumed receipt, which frees
     * the `SHEETPAY-<order number>` idempotency key — and a free key reads to
     * the importer as "never settled", so the next scheduled pass wrote a fresh
     * full-amount receipt. Applying the receivables report on 9 August marked
     * 395 bills owed; 348 of them, Rs 1.18 crore, were quietly settled again
     * fourteen hours later by a cron nobody was watching.
     */
    paymentDecidedAt: timestamp("payment_decided_at", { withTimezone: true }),
    externalRef: text("external_ref"),
    lastSyncedAt: timestamp("last_synced_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    createdById: text("created_by_id"),
    updatedById: text("updated_by_id"),
  },
  (t) => [
    uniqueIndex("bills_no_key").on(t.billNo),
    index("bills_customer_idx").on(t.customerId),
    index("bills_due_idx").on(t.dueDate),
    index("bills_order_idx").on(t.orderId),
    /** The ledger's own sort. Added by drizzle/0133, never mirrored here. */
    index("bills_bill_date_idx").on(t.billDate.desc()),
    /** One timeline branch of the customer record, tiebreaker included. */
    index("bills_customer_date_idx").on(t.customerId, t.billDate.desc(), t.id.desc()),
    /*
     * WHO OWES US. The predicate compares two COLUMNS, which no ordinary index
     * can answer -- so Outstanding read the whole ledger to find the four
     * hundred open bills in it. A partial index can, because the predicate is
     * evaluated at write time rather than at read time, and a bill leaves the
     * index by being settled.
     */
    index("bills_open_customer_idx")
      .on(t.customerId)
      .where(sql`amount > paid_amount`),
    /*
     * bills_bill_no_trgm_idx is in drizzle/0138: global search matched a bill
     * number with a leading wildcard against no index at all, and a leading
     * wildcard is something a b-tree cannot answer even if one existed.
     */
  ],
);

/**
 * One receipt is one arrival of money: a transfer, a cheque, a cash payment.
 * Which bills it settles is a separate question with a separate answer, and
 * `payments` below holds that answer as one row per bill. Fusing the two —
 * which is what a payment pinned to a single bill was — makes part payment,
 * a transfer covering three bills, and money received in advance all
 * impossible to record honestly.
 */
export const paymentReceipts = pgTable(
  "payment_receipts",
  {
    id: text("id").primaryKey(),
    customerId: text("customer_id")
      .notNull()
      .references(() => customers.id, { onDelete: "cascade" }),
    amount: bigint("amount", { mode: "number" }).notNull(),
    receivedAt: date("received_at").notNull(),
    mode: text("mode").notNull().default("Bank transfer"),
    /** UTR, cheque number, or whatever names this money in the bank. */
    reference: text("reference"),
    /*
     * THE VISIT THIS WAS TAKEN ON, where the handset says so.
     *
     * Not a foreign key, on purpose: the handset mints the visit's id at the
     * shop door and the receipt often reaches the office BEFORE the visit that
     * produced it — a key would refuse the receipt for the crime of arriving
     * first. `handleVisit` reads this column to fill the visit's own
     * `linked_*` once it lands, so the link is made whichever arrives first.
     */
    visitId: text("visit_id"),

    /**
     * The date written ON the instrument, where the instrument carries one.
     *
     * A cheque is the case this exists for, and it is a different fact from
     * `received_at`: a customer hands over a cheque on the 3rd dated the 20th,
     * and the money cannot reach the bank until the 20th however firmly it is
     * in our hands. Two dates, two questions — when did we get it, and when
     * can it be banked — and collapsing them into one loses whichever answer
     * somebody needed.
     *
     * It may be in the past or the future. A cheque dated last week is one
     * somebody should have banked already, which is exactly the kind of thing
     * that goes quiet in a drawer; a cheque dated next month is a customer who
     * should not be chased until then.
     *
     * Which modes carry one is `payments.datedModes`, because the mode list
     * itself is configuration and hardcoding "Cheque" here would put the two
     * out of step the day somebody adds "Demand draft".
     */
    instrumentDate: date("instrument_date"),
    /**
     * The receipt number a salesman reads back to the shop: `MRCP/26-27/0007`.
     * Allocated server-side from a series on first sync. It is OURS — the
     * bank's own name for the money is `reference`, and the two are not the
     * same fact. Null where nothing issued one.
     */
    receiptNo: text("receipt_no"),
    note: text("note"),
    status: receiptStatusEnum("status").notNull().default("reported"),
    /** Where it came from: accounts, a collections call, the bills screen, the sheet. */
    source: text("source").notNull().default("accounts"),
    reportedById: text("reported_by_id").references(() => users.id),
    confirmedById: text("confirmed_by_id").references(() => users.id),
    confirmedAt: timestamp("confirmed_at", { withTimezone: true }),
    rejectReason: text("reject_reason"),

    /* ------------------------------------------------------------ the hold
     *
     * Who parked it, when, and why. The reason is REQUIRED by the action that
     * writes it: a hold takes the customer off collections entirely, and a
     * telecaller who has just been told "the system says you are on hold"
     * needs something to say when the customer rings and asks why nobody has
     * been in touch. "Held" on its own gives them nothing.
     *
     * These stay on the row after the hold is resolved. A payment that was
     * held for nine days and then rejected is a story somebody will have to
     * account for, and clearing the columns on decision would erase it.
     */
    heldById: text("held_by_id").references(() => users.id),
    heldAt: timestamp("held_at", { withTimezone: true }),
    holdReason: text("hold_reason"),

    /* --------------------------------------------------- the cash deposit
     *
     * Cash a salesman collected and then paid into the bank, with the slip
     * photographed. It is the FIRST half of a two-step answer and it is not a
     * confirmation: the salesman says he banked it, and the back office says
     * it appeared on the statement, which is `confirmed` and nothing else.
     * Either half alone leaves somebody reconciling from memory later, and
     * cash in hand is a real personal liability for the person carrying it.
     *
     * Only cash has a deposit. A transfer is already in the bank, and a cheque
     * is banked by the office rather than by the man who took it.
     */
    depositedAt: timestamp("deposited_at", { withTimezone: true }),
    depositedById: text("deposited_by_id").references(() => users.id),
    /** The paying-in slip. An `attachments` id, like every other photograph. */
    depositProofId: text("deposit_proof_id").references(() => attachments.id),

    idempotencyKey: text("idempotency_key").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    createdById: text("created_by_id"),
    updatedById: text("updated_by_id"),
  },
  (t) => [
    uniqueIndex("payment_receipts_key").on(t.idempotencyKey),
    uniqueIndex("payment_receipts_receipt_no_key").on(t.receiptNo),
    index("payment_receipts_customer_idx").on(t.customerId),
    index("payment_receipts_status_idx").on(t.status),
    /** The record's receipts branch, paged by the same keyset cursor. */
    index("payment_receipts_customer_received_idx").on(
      t.customerId,
      t.receivedAt.desc(),
      t.id.desc(),
    ),
    index("payment_receipts_received_idx").on(t.receivedAt),
  ],
);

/**
 * An allocation line: this much of that receipt settles this bill. A null
 * `billId` is money received with no bill to put it against yet — an advance,
 * or the remainder of a round-figure transfer — which sits on account and is
 * offered against the next bill rather than being refused at the door.
 *
 * A line counts against a bill only when its receipt is `confirmed`. That one
 * rule is what keeps `bills.paidAmount` — and therefore outstanding, aging and
 * the collections worklist — a statement about money the business has seen.
 */
export const payments = pgTable(
  "payments",
  {
    id: text("id").primaryKey(),
    receiptId: text("receipt_id")
      .notNull()
      .references(() => paymentReceipts.id, { onDelete: "cascade" }),
    billId: text("bill_id").references(() => bills.id, { onDelete: "cascade" }),
    customerId: text("customer_id")
      .notNull()
      .references(() => customers.id, { onDelete: "cascade" }),
    amount: bigint("amount", { mode: "number" }).notNull(),
    paidAt: date("paid_at").notNull(),
    mode: text("mode").notNull().default("Bank transfer"),
    reference: text("reference"),
    externalRef: text("external_ref"),
    recordedById: text("recorded_by_id").references(() => users.id),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    createdById: text("created_by_id"),
    updatedById: text("updated_by_id"),
  },
  (t) => [
    index("payments_customer_idx").on(t.customerId),
    index("payments_paid_idx").on(t.paidAt),
    /*
     * Who recorded the money, for EOD and the collection actuals. PARTIAL for
     * the same reason the orders one is: an allocation line the sheet import
     * wrote names nobody.
     */
    index("payments_recorded_by_idx")
      .on(t.recordedById, t.paidAt.desc())
      .where(sql`recorded_by_id is not null`),
    index("payments_receipt_idx").on(t.receiptId),
    index("payments_bill_idx").on(t.billId),
  ],
);

/* -------------------------------------------- §3.7 payment follow-up state */

/** One open record per customer. Recomputed nightly and on any payment. */
export const followUpStates = pgTable(
  "follow_up_states",
  {
    customerId: text("customer_id")
      .primaryKey()
      .references(() => customers.id, { onDelete: "cascade" }),
    stage: integer("stage").notNull(),
    stageEnteredAt: timestamp("stage_entered_at", { withTimezone: true }).notNull(),
    oldestOverdueBillDate: date("oldest_overdue_bill_date"),
    daysOverdue: integer("days_overdue").notNull().default(0),
    totalOverdue: bigint("total_overdue", { mode: "number" }).notNull().default(0),
    overdueBillCount: integer("overdue_bill_count").notNull().default(0),
    lastChannel: followUpChannelEnum("last_channel"),
    lastFollowUpAt: timestamp("last_follow_up_at", { withTimezone: true }),
    nextChannel: followUpChannelEnum("next_channel").notNull(),
    /** True while a dispute holds the customer at their current stage. */
    held: boolean("held").notNull().default(false),
    heldReason: text("held_reason"),
    /**
     * The stage is derived from how overdue the account is, and rebuilt
     * nightly — but a customer who refuses to commit has told you something
     * their bill dates have not. This is the floor a telecaller can raise by
     * hand: the derived stage still moves, and never drops below this.
     *
     * Cleared when nothing is overdue, because the account has left the
     * worklist and the refusal no longer describes anything.
     */
    manualStageFloor: integer("manual_stage_floor"),
    floorReason: text("floor_reason"),
    floorSetAt: timestamp("floor_set_at", { withTimezone: true }),
    floorSetById: text("floor_set_by_id").references(() => users.id),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("follow_up_stage_idx").on(t.stage)],
);

export const followUpAttempts = pgTable(
  "follow_up_attempts",
  {
    id: text("id").primaryKey(),
    customerId: text("customer_id")
      .notNull()
      .references(() => customers.id, { onDelete: "cascade" }),
    stage: integer("stage").notNull(),
    channel: followUpChannelEnum("channel").notNull(),
    attemptedAt: timestamp("attempted_at", { withTimezone: true }).notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id),
    outcome: text("outcome"),
    promisedAmount: bigint("promised_amount", { mode: "number" }),
    promisedDate: date("promised_date"),
    reminderId: text("reminder_id"),
    idempotencyKey: text("idempotency_key"),
    /**
     * Set when the promise above no longer stands — entered by mistake, or
     * withdrawn by the customer. The attempt itself is a call that happened
     * and stays; a cancelled promise is simply never the live one, is never
     * judged kept or broken, and its chase reminder is dismissed. See
     * `cancelPromise` in `lib/services/payment-service.ts`.
     */
    promiseCancelledAt: timestamp("promise_cancelled_at", { withTimezone: true }),
    promiseCancelledById: text("promise_cancelled_by_id").references(() => users.id),
    promiseCancelReason: text("promise_cancel_reason"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    createdById: text("created_by_id"),
  },
  (t) => [
    index("follow_up_attempts_customer_idx").on(t.customerId),
    /** Whose collections call it was -- the other half of every EOD figure. */
    index("follow_up_attempts_user_idx").on(t.userId, t.attemptedAt.desc()),
    uniqueIndex("follow_up_attempts_idempotency_key").on(t.idempotencyKey),
  ],
);

/* ------------------------------------------------------------- §3.8 reminder */

export const reminders = pgTable(
  "reminders",
  {
    id: text("id").primaryKey(),
    customerId: text("customer_id")
      .notNull()
      .references(() => customers.id, { onDelete: "cascade" }),
    createdByUserId: text("created_by_user_id")
      .notNull()
      .references(() => users.id),
    assignedUserId: text("assigned_user_id")
      .notNull()
      .references(() => users.id),
    callId: text("call_id"),
    /**
     * Which enquiry this follows up, where there is one. One customer can
     * have more than one open enquiry, so `customerId` alone cannot say
     * which of them a reminder is for — this is the disambiguator. Null for
     * every reminder that has nothing to do with an enquiry, which is most
     * of them; set null (not cascaded) if the enquiry is ever removed, since
     * the promise the reminder records is real independently of it.
     */
    enquiryId: text("enquiry_id").references(() => enquiries.id, { onDelete: "set null" }),
    dueDate: date("due_date").notNull(),
    /** Mandatory — what was promised, in the telecaller's own words. */
    note: text("note").notNull(),
    type: reminderTypeEnum("type").notNull().default("call_back"),
    status: reminderStatusEnum("status").notNull().default("pending"),
    systemGenerated: boolean("system_generated").notNull().default(false),
    rescheduleCount: integer("reschedule_count").notNull().default(0),
    /**
     * A telecaller's own decision, same family as `amDecidedAt` and
     * `paymentDecidedAt`: while this reminder is pending and its due date is
     * still ahead, the queue holds off order/cycle reasons that would
     * otherwise put the customer back on a Call Log before the promised
     * date. Never inferred — set only through the hold action offered
     * alongside the promise itself.
     */
    holdOtherReasonsUntilDue: boolean("hold_other_reasons_until_due")
      .notNull()
      .default(false),
    closedAt: timestamp("closed_at", { withTimezone: true }),
    closedById: text("closed_by_id").references(() => users.id),
    /**
     * What closed it, and the row that is the evidence — see
     * `lib/engines/reminder-closure.ts`. `closedById` still says WHO, which on
     * an automatic closure is whoever made the call or took the order, not
     * whoever tidied the list.
     *
     * No foreign key, like `callId` above it: the evidence lives in three
     * different tables and a column that can point at any of them cannot
     * constrain to one.
     */
    closedBy: reminderClosureSourceEnum("closed_by"),
    closedBySourceId: text("closed_by_source_id"),
    closureNote: text("closure_note"),
    dismissReason: text("dismiss_reason"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    createdById: text("created_by_id"),
    updatedById: text("updated_by_id"),
  },
  (t) => [
    index("reminders_assigned_due_idx").on(t.assignedUserId, t.dueDate),
    index("reminders_customer_idx").on(t.customerId),
    index("reminders_status_idx").on(t.status),
    index("reminders_enquiry_idx").on(t.enquiryId),
  ],
);

/* ------------------------------------------------------------ §3.9 complaint */

export const complaints = pgTable(
  "complaints",
  {
    id: text("id").primaryKey(),
    customerId: text("customer_id")
      .notNull()
      .references(() => customers.id, { onDelete: "cascade" }),
    loggedByUserId: text("logged_by_user_id")
      .notNull()
      .references(() => users.id),
    callId: text("call_id"),
    category: complaintCategoryEnum("category").notNull(),
    /** Mandatory — the customer's own words. */
    description: text("description").notNull(),
    severity: severityEnum("severity").notNull().default("medium"),
    /**
     * WHAT THE CUSTOMER IS ASKING FOR — a replacement, a credit note, a visit.
     *
     * A code from `COMPLAINT_ACTIONS`, and it is what ROUTES the complaint:
     * `assigned_to` below has defaulted to "Operations" on every complaint ever
     * raised, which is not a routing decision but the absence of one. The desk
     * is derived from this rather than asked as a second question the
     * telecaller has no way to answer.
     *
     * Null on every complaint raised before it was asked. Nothing backfills
     * one: guessing what a customer wanted from a category is a decision
     * dressed up as a migration.
     */
    requiredAction: text("required_action"),
    assignedTo: text("assigned_to").notNull().default("Operations"),
    status: complaintStatusEnum("status").notNull().default("open"),
    relatedBillId: text("related_bill_id"),
    relatedOrderId: text("related_order_id"),
    resolutionNotes: text("resolution_notes"),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    resolvedById: text("resolved_by_id").references(() => users.id),
    customerInformed: boolean("customer_informed").notNull().default(false),
    slaDueAt: timestamp("sla_due_at", { withTimezone: true }).notNull(),
    slaEscalatedAt: timestamp("sla_escalated_at", { withTimezone: true }),

    /* ---- credit-note request, raised with the complaint ---- */

    requestCn: boolean("request_cn").notNull().default(false),
    /** The bill the credit note relates to. Required when requestCn is true. */
    billId: text("bill_id").references(() => bills.id),
    goodsDescription: text("goods_description"),
    /** Paise, and only ever set when requestCn is true. */
    cnAmount: bigint("cn_amount", { mode: "number" }),
    cnStatus: creditNoteStatusEnum("cn_status"),
    /** The external system's CN number, once it has issued one. */
    cnReference: text("cn_reference"),
    /** Whoever actually reported it — not always the customer's main number. */
    mobileNumber: text("mobile_number"),
    /**
     * The salesman a complaint was raised FOR, where somebody in the office
     * wrote it down on his behalf — the ERP's "Name of salesman". Null means
     * whoever logged it raised it.
     */
    salesmanName: text("salesman_name"),
    /** That salesman, by account: who the complaint was raised FOR. The name above is only the label typed on the day. */
    salesmanId: text("salesman_id").references(() => users.id, { onDelete: "set null" }),
    /** The date printed on the credit note, where it differs from the day it was recorded. */
    cnDate: date("cn_date"),

    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    createdById: text("created_by_id"),
    updatedById: text("updated_by_id"),
  },
  (t) => [
    index("complaints_customer_idx").on(t.customerId),
    index("complaints_status_idx").on(t.status),
    index("complaints_sla_idx").on(t.slaDueAt),
  ],
);

/** Photos of damaged or short goods, attached when the complaint is raised. */
export const complaintImages = pgTable("complaint_images", {
  id: text("id").primaryKey(),
  complaintId: text("complaint_id")
    .notNull()
    .references(() => complaints.id, { onDelete: "cascade" }),
  url: text("url").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * §4 — one attachment record for every file in MahekOne, whatever it hangs
 * off. Complaint photos, payment proofs and anything a later app needs share
 * this table rather than growing a column each: the rules about size, type,
 * access and retention are the same wherever a file is attached, and three
 * implementations would be three places for them to drift.
 */
export const attachments = pgTable(
  "attachments",
  {
    id: text("id").primaryKey(),
    /** Null until the form saves and binds it. */
    parentType: attachmentParentEnum("parent_type"),
    parentId: text("parent_id"),
    /** As the customer's phone named it, for the person who reads it later. */
    filename: text("filename").notNull(),
    /** Where the bytes live. Never a public URL — see the serving route. */
    storedRef: text("stored_ref").notNull(),
    /** Sniffed from the bytes, never taken from the extension. */
    contentType: text("content_type").notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    thumbnailRef: text("thumbnail_ref"),
    /**
     * SHA-256 of the bytes, taken on upload.
     *
     * Requirement 47 leans on it: the same FILE claimed twice is the commonest
     * duplicate there is — a retried submission, one photograph attached to
     * two days, one bill sent by two people. It is an exact hash and NOT a
     * perceptual one, so it does not catch a bill photographed a second time;
     * that would need an image decoder in the container, and the registry
     * quota is already what breaks deploys here. Every screen that reports a
     * match says which kind it found.
     *
     * Null on anything uploaded before this existed. Those take part in no
     * duplicate check, which is the honest answer — reading every byte back
     * out of the store to hash history would cost more than it could find.
     */
    contentHash: text("content_hash"),
    status: attachmentStatusEnum("status").notNull().default("uploading"),
    uploadedById: text("uploaded_by_id")
      .notNull()
      .references(() => users.id),
    uploadedAt: timestamp("uploaded_at", { withTimezone: true }).notNull().defaultNow(),
    removedAt: timestamp("removed_at", { withTimezone: true }),
    /**
     * WHERE A REMOVED FILE WAS, so the Admin Console's recycle bin can put it
     * back. Removing detaches (parent_* go null, the rule above); these keep
     * the answer until the hold runs out. Null on every row removed before
     * the column existed, and on files the sweeps removed rather than a person.
     */
    removedParentType: attachmentParentEnum("removed_parent_type"),
    removedParentId: text("removed_parent_id"),
    /** When the bytes were deleted from storage. A file with a value here cannot come back. */
    purgedAt: timestamp("purged_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("attachments_parent_idx").on(t.parentType, t.parentId),
    // The orphan sweep reads exactly this: unbound rows older than the window.
    index("attachments_orphan_idx").on(t.parentId, t.uploadedAt),
  ],
);

/**
 * Full status-change history: from, to, who, when, note. This supersedes the
 * earlier free-text complaint_events log — every line here is attributable and
 * carries the transition, which a plain note could not.
 */
export const complaintStatusHistory = pgTable(
  "complaint_status_history",
  {
    id: text("id").primaryKey(),
    complaintId: text("complaint_id")
      .notNull()
      .references(() => complaints.id, { onDelete: "cascade" }),
    fromStatus: complaintStatusEnum("from_status"),
    toStatus: complaintStatusEnum("to_status").notNull(),
    changedById: text("changed_by_id").references(() => users.id),
    note: text("note"),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("complaint_history_idx").on(t.complaintId)],
);

/* ------------------------------------------------------------- §3.10 whatsapp */

export const waTemplates = pgTable("wa_templates", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  category: templateCategoryEnum("category").notNull(),
  /** Which escalation stage this payment reminder belongs to, if any. */
  escalationStage: integer("escalation_stage"),
  body: text("body").notNull(),
  appliesTo: destKindEnum("applies_to").notNull().default("personal"),
  active: boolean("active").notNull().default(true),
  usageCount: integer("usage_count").notNull().default(0),
  /**
   * The Meta-approved template in Wati this one is sent as. Null means it is
   * never sent through the API — WhatsApp refuses a business-initiated message
   * that is not an approved template, so an unlinked template can only ever go
   * out the manual way. Set from HQ, beside the switch.
   */
  watiTemplateName: text("wati_template_name"),
  /**
   * The rule set in `lib/wati-templates.ts` that fills this template's
   * variables — and refuses it, with reasons, when any of them would be
   * untrue. Null for the older free-text templates, which keep the merge
   * fields in `whatsapp-service.ts`.
   */
  watiSpec: text("wati_spec"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  createdById: text("created_by_id"),
  updatedById: text("updated_by_id"),
});

export const waRuns = pgTable("wa_runs", {
  id: text("id").primaryKey(),
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  templateId: text("template_id").references(() => waTemplates.id),
  mode: sendModeEnum("mode").notNull().default("manual"),
  /** The filter used to select recipients, kept so a run can be explained. */
  filterKey: text("filter_key").notNull(),
  totalCount: integer("total_count").notNull().default(0),
  sentCount: integer("sent_count").notNull().default(0),
  skippedCount: integer("skipped_count").notNull().default(0),
  status: runStatusEnum("status").notNull().default("active"),
  startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
  completedAt: timestamp("completed_at", { withTimezone: true }),
  createdById: text("created_by_id"),
});

export const waMessages = pgTable(
  "wa_messages",
  {
    id: text("id").primaryKey(),
    customerId: text("customer_id")
      .notNull()
      .references(() => customers.id, { onDelete: "cascade" }),
    templateId: text("template_id").references(() => waTemplates.id),
    templateName: text("template_name"),
    userId: text("user_id")
      .notNull()
      .references(() => users.id),
    mode: sendModeEnum("mode").notNull().default("manual"),
    destKind: destKindEnum("dest_kind").notNull().default("personal"),
    /** The actual number or group name the message went to. */
    resolvedDestination: text("resolved_destination").notNull(),
    /** Exactly as copied or sent, after merge. */
    body: text("body").notNull(),
    edited: boolean("edited").notNull().default(false),
    status: messageStatusEnum("status").notNull().default("prepared"),
    runId: text("run_id").references(() => waRuns.id, { onDelete: "set null" }),

    /* separate timestamps — the state machine is the product here */
    preparedAt: timestamp("prepared_at", { withTimezone: true }).notNull().defaultNow(),
    copiedAt: timestamp("copied_at", { withTimezone: true }),
    confirmedSentAt: timestamp("confirmed_sent_at", { withTimezone: true }),
    sentAt: timestamp("sent_at", { withTimezone: true }),
    deliveredAt: timestamp("delivered_at", { withTimezone: true }),
    readAt: timestamp("read_at", { withTimezone: true }),
    failureReason: text("failure_reason"),
    /** WhatsApp's own id for a message the API sent (wamid…), for tracing one in Wati. Our id travels to Wati as its local_message_id, which is what the webhooks are matched on. */
    providerRef: text("provider_ref"),
    /** The founder-configured rule that sent this, when a rule did. Null for a message a person sent. */
    triggerId: text("trigger_id"),
    /**
     * The customer's message this one answers, when it is a free-text reply
     * typed in the Replies tab. Declared without a reference here because
     * `wa_replies` is defined further down; the migration carries the key.
     */
    inReplyToId: text("in_reply_to_id"),

    /** When the tick safety net last asked Wati about this message; it asks once. */
    receiptCheckedAt: timestamp("receipt_checked_at", { withTimezone: true }),
    idempotencyKey: text("idempotency_key"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    createdById: text("created_by_id"),
    updatedById: text("updated_by_id"),
  },
  (t) => [
    index("wa_messages_customer_idx").on(t.customerId),
    index("wa_messages_status_idx").on(t.status),
    /** The record's message branch, paged by the same keyset cursor. */
    index("wa_messages_customer_prepared_idx").on(
      t.customerId,
      t.preparedAt.desc(),
      t.id.desc(),
    ),
    index("wa_messages_run_idx").on(t.runId),
    index("wa_messages_provider_ref_idx").on(t.providerRef),
    uniqueIndex("wa_messages_idempotency_key").on(t.idempotencyKey),
  ],
);

/**
 * WhatsApp's id for a template message we sent, and which of our messages it is.
 *
 * Wati's status events for a TEMPLATE carry WhatsApp's id (`wamid…`) and none
 * of ours, although the send passes ours as `local_message_id` — so on
 * production every delivered and read tick for a reminder, an order
 * confirmation or a logistics update was dropped as "no message". The first
 * event for a send is matched to it by number and time (`linkedLocalId`) and
 * recorded here; every later tick for it is then exact. `local_message_id` is
 * a `wa_messages` or `erp_transport_messages` id, hence no foreign key.
 */
export const watiMessageLinks = pgTable(
  "wati_message_links",
  {
    whatsappMessageId: text("whatsapp_message_id").primaryKey(),
    localMessageId: text("local_message_id").notNull(),
    linkedAt: timestamp("linked_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("wati_message_links_local_key").on(t.localMessageId)],
);

export const waReplies = pgTable(
  "wa_replies",
  {
    id: text("id").primaryKey(),
    /**
     * Null when the number matches no customer. A reply from a number the book
     * does not know is still a reply somebody sent us, and dropping it because
     * nobody could file it is how a customer's message goes unanswered.
     */
    customerId: text("customer_id").references(() => customers.id, { onDelete: "cascade" }),
    message: text("message").notNull(),
    actioned: boolean("actioned").notNull().default(false),
    receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
    /** The sender's WhatsApp number as Wati reports it — country code, no +. */
    waId: text("wa_id"),
    senderName: text("sender_name"),
    /** WhatsApp's id for the incoming message. Unique, so a webhook Wati retries lands once. */
    providerMessageId: text("provider_message_id"),
    /**
     * Who marked it handled, and when. Null on a reply actioned before these
     * existed — handled by somebody nobody recorded, never a guess.
     */
    actionedAt: timestamp("actioned_at", { withTimezone: true }),
    actionedById: text("actioned_by_id").references(() => users.id, { onDelete: "set null" }),
    /**
     * What we said back, from the Replies tab, as a WhatsApp session message
     * from the business number. One answer per incoming message; `answerStatus`
     * is `sent` or `failed`, and a failed one keeps its words and its reason.
     */
    /**
     * What they sent when it was not words: `image`, `document`, `video`,
     * `audio` or `sticker`, and Wati's path to the file (`data/images/….jpg`).
     * Null for a text message. The bytes stay with Wati and are read through
     * `/api/whatsapp/media/<id>`, behind the same gate as the conversation.
     */
    mediaType: text("media_type"),
    mediaPath: text("media_path"),
    answerBody: text("answer_body"),
    answeredAt: timestamp("answered_at", { withTimezone: true }),
    answeredById: text("answered_by_id").references(() => users.id, { onDelete: "set null" }),
    answerStatus: text("answer_status"),
    answerFailure: text("answer_failure"),
  },
  (t) => [
    uniqueIndex("wa_replies_provider_message_id_key").on(t.providerMessageId),
    index("wa_replies_customer_received_idx").on(t.customerId, t.receivedAt.desc()),
  ],
);

/**
 * ONE-TIME SIGN-IN CODES, sent on WhatsApp to the work number on the account.
 *
 * Only a hash of the code is stored (`sha256("<id>:<code>")`, salted by the
 * row's own id), so a database dump holds nothing anybody can type. A code
 * works once, for one purpose, until it expires or runs out of attempts —
 * all three limits are `auth.otp.*` settings. Rows are never reused: asking
 * again writes a new one, which is what makes the resend cooldown and the
 * per-window cap countable.
 */
export const authOtps = pgTable(
  "auth_otps",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** `login` (web or handset), `password_change`, `password_reset`. */
    purpose: text("purpose").notNull(),
    channel: otpChannelEnum("channel").notNull().default("whatsapp"),
    /** The number it went to, as WhatsApp wants it (91XXXXXXXXXX). */
    destination: text("destination").notNull(),
    codeHash: text("code_hash").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    attempts: integer("attempts").notNull().default(0),
    consumedAt: timestamp("consumed_at", { withTimezone: true }),
    /** Null until Wati accepted it; a code that never left is never valid. */
    sentAt: timestamp("sent_at", { withTimezone: true }),
    failureReason: text("failure_reason"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),

    /* ---- THE HISTORY: what the Admin Console's OTP screen reads ----
     *
     * Every one of these is null on rows written before `0221`, and the screen
     * says "not recorded" rather than guessing. None is read by sending or
     * checking a code — they describe a request, they do not decide one. */

    /** `minimoth` or `wati` — which service carried it. */
    provider: text("provider"),
    /** Where it was asked for: `web` sign-in or reset, `handset`, `settings` (password change). */
    surface: text("surface"),
    /** Exactly what was typed at the screen — an email, a work number, a personal mobile. */
    requestedWith: text("requested_with"),
    requestIp: text("request_ip"),
    userAgent: text("user_agent"),
    /** MiniMoth's own otp id, or Wati's local message id — what their dashboards search by. */
    providerRef: text("provider_ref"),
    /** The provider's answer to the send, as it came back. Never holds the digits. */
    providerResponse: jsonb("provider_response"),
    /**
     * Set when the request was turned down BEFORE anything was sent — the
     * cooldown, the window cap, no HRMS mobile. Such a row is history and
     * nothing else: it never counts towards a limit and can never verify.
     */
    refusedReason: text("refused_reason"),
    lastAttemptAt: timestamp("last_attempt_at", { withTimezone: true }),
    /** `ok`, `wrong`, `expired`, `too_many`, `unavailable`, or the provider's own code. */
    lastAttemptResult: text("last_attempt_result"),
  },
  (t) => [
    index("auth_otps_user_purpose_idx").on(t.userId, t.purpose, t.createdAt.desc()),
    index("auth_otps_created_idx").on(t.createdAt.desc()),
  ],
);

/**
 * A RULE THAT SENDS ONE TEMPLATE AUTOMATICALLY — configured on the Founder
 * Dashboard. Several rules may point at one template ("multiple logics"): a
 * gentle reminder at 1–15 days and again, differently spaced, later on.
 *
 * `from_day`/`to_day` are measured on the template's own clock — days OVERDUE
 * (oldest bill past its due date) for a payment template, days PAST THE
 * EXPECTED ORDER DATE for an order one (negative = before it). Null `to_day`
 * means no upper end. `status` is off / preview (worked out and logged, never
 * sent) / live. Whether each message is TRUE is not decided here — that is
 * the template's rule set in `lib/wati-templates.ts`, which every automated
 * send still passes through.
 */
export const waTriggers = pgTable("wa_triggers", {
  id: text("id").primaryKey(),
  templateId: text("template_id")
    .notNull()
    .references(() => waTemplates.id, { onDelete: "cascade" }),
  status: text("status").notNull().default("off"),
  fromDay: integer("from_day").notNull(),
  toDay: integer("to_day"),
  repeatEveryDays: integer("repeat_every_days").notNull(),
  maxSends: integer("max_sends"),
  minAmountPaise: bigint("min_amount_paise", { mode: "number" }),
  priority: integer("priority").notNull().default(100),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  updatedById: text("updated_by_id").references(() => users.id),
  updatedByName: text("updated_by_name"),
});

/** When automated WhatsApp may go out at all. One row, id `default`. */
export const waAutomationSettings = pgTable("wa_automation_settings", {
  id: text("id").primaryKey(),
  windowStartHour: integer("window_start_hour").notNull().default(10),
  windowEndHour: integer("window_end_hour").notNull().default(13),
  /** ISO weekdays, 1 = Monday … 7 = Sunday. */
  weekdays: integer("weekdays").array().notNull(),
  dailyCap: integer("daily_cap").notNull().default(300),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  updatedById: text("updated_by_id").references(() => users.id),
  updatedByName: text("updated_by_name"),
});

/** One automation pass, and what each rule did — or would have done. */
export const waAutomationRuns = pgTable(
  "wa_automation_runs",
  {
    id: text("id").primaryKey(),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    /** True when nothing was sent — a preview, or live rules held back. */
    dry: boolean("dry").notNull(),
    trigger: text("trigger").notNull(),
    note: text("note"),
    summary: jsonb("summary").notNull(),
  },
  (t) => [index("wa_automation_runs_started_idx").on(t.startedAt.desc())],
);

/**
 * THE FOUNDER'S SWITCH for sending WhatsApp through the API. One row per
 * decision and never an update: the switch's state is the newest row, and the
 * rows beneath it are the record of who turned it on or off, when, and why.
 *
 * Deliberately NOT an `app_settings` key. Settings are edited on the Settings
 * screen by anybody holding `config.write`, and this is the one decision about
 * messaging that Mahek said belongs to the founder alone. No row at all means
 * OFF — a deployment that has never been switched on sends nothing.
 */
export const whatsappServiceEvents = pgTable(
  "whatsapp_service_events",
  {
    id: text("id").primaryKey(),
    active: boolean("active").notNull(),
    note: text("note"),
    changedById: text("changed_by_id").references(() => users.id),
    /** Stored beside the id so the history still reads after somebody leaves. */
    changedByName: text("changed_by_name").notNull(),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("whatsapp_service_events_at_idx").on(t.at.desc())],
);

/**
 * Every time a customer was put on WhatsApp DND or taken off it, with the
 * remark. Append-only: the customer row carries only the current answer, and
 * "who stopped messages to this shop, and why" is asked months later.
 */
export const whatsappDndEvents = pgTable(
  "whatsapp_dnd_events",
  {
    id: text("id").primaryKey(),
    customerId: text("customer_id")
      .notNull()
      .references(() => customers.id, { onDelete: "cascade" }),
    dnd: boolean("dnd").notNull(),
    reason: text("reason").notNull(),
    changedById: text("changed_by_id").references(() => users.id),
    /** Stored beside the id so the history still reads after somebody leaves. */
    changedByName: text("changed_by_name").notNull(),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("whatsapp_dnd_events_customer_idx").on(t.customerId, t.at.desc())],
);

/* -------------------------------------------------------- §3.11 monthly target */

export const monthlyTargets = pgTable(
  "monthly_targets",
  {
    id: text("id").primaryKey(),
    customerId: text("customer_id")
      .notNull()
      .references(() => customers.id, { onDelete: "cascade" }),
    year: integer("year").notNull(),
    month: integer("month").notNull(),
    targetAmount: bigint("target_amount", { mode: "number" }).notNull(),
    /** The interface badges auto-applied defaults distinctly. */
    isDefault: boolean("is_default").notNull().default(true),
    /**
     * Copied forward from last month's MANUAL target rather than typed this
     * month, or recomputed from trailing sales. `seedMonthlyTargets` sets it
     * true on the row it carries forward, and `setTarget` clears it the
     * moment a manager actually saves a real change — the same pattern as
     * `sales_targets.carried_forward`. A carried target is never a default:
     * it is still somebody's decision, just not one made for this month.
     */
    carriedForward: boolean("carried_forward").notNull().default(false),
    /**
     * HOW MANY SALES BILLS the month should carry, beside the rupees. Null
     * means nobody asked for a number of bills — not a target of zero. A
     * customer billed four times a month for about a lakh is asked for five:
     * the count is what a telecaller or a salesman can actually move on a
     * call, and the rupees follow it. Measured off the bills ledger by
     * `bill_date`, the same count the Top customers report prints.
     */
    billTarget: integer("bill_target"),
    setById: text("set_by_id").references(() => users.id),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    createdById: text("created_by_id"),
    updatedById: text("updated_by_id"),
  },
  (t) => [
    uniqueIndex("monthly_targets_key").on(t.customerId, t.year, t.month),
    index("monthly_targets_period_idx").on(t.year, t.month),
  ],
);

/* --------------------------------------------------------- §3.12 help article */

export const helpArticles = pgTable("help_articles", {
  id: text("id").primaryKey(),
  title: text("title").notNull(),
  body: text("body").notNull(),
  category: text("category").notNull(),
  type: helpTypeEnum("type").notNull().default("sop"),
  /** Which roles may see it. */
  roles: jsonb("roles").notNull().$type<string[]>(),
  scriptBody: text("script_body"),
  active: boolean("active").notNull().default(true),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  createdById: text("created_by_id"),
  updatedById: text("updated_by_id"),
});

/**
 * Superseded by `feedback`, which is where anything the team sends in now
 * lands. Nothing has ever written to this table and no screen reads it; it is
 * left in place rather than dropped so a migration is a decision somebody
 * takes deliberately. Do not start writing to it — two tables meaning "what
 * somebody reported" is one table too many.
 */
export const bugReports = pgTable("bug_reports", {
  id: text("id").primaryKey(),
  userId: text("user_id").references(() => users.id),
  description: text("description").notNull(),
  screen: text("screen"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

/* -------------------------------------------------- §3.13 inactive watch item */

export const inactiveWatchItems = pgTable(
  "inactive_watch_items",
  {
    customerId: text("customer_id")
      .primaryKey()
      .references(() => customers.id, { onDelete: "cascade" }),
    flaggedAt: timestamp("flagged_at", { withTimezone: true }).notNull().defaultNow(),
    cyclesElapsed: text("cycles_elapsed").notNull(),
    daysSinceLastOrder: integer("days_since_last_order").notNull(),
    valueAtRisk: bigint("value_at_risk", { mode: "number" }).notNull().default(0),
    outcome: watchOutcomeEnum("outcome"),
    outcomeAt: timestamp("outcome_at", { withTimezone: true }),
    outcomeById: text("outcome_by_id").references(() => users.id),
    outcomeReason: text("outcome_reason"),
    dismissedUntil: date("dismissed_until"),
  },
  (t) => [index("watch_flagged_idx").on(t.flaggedAt)],
);

/* ------------------------------------------------------------ §3.14 audit log */

export const auditLog = pgTable(
  "audit_log",
  {
    id: text("id").primaryKey(),
    actorId: text("actor_id").references(() => users.id),
    action: text("action").notNull(),
    entityType: text("entity_type").notNull(),
    entityId: text("entity_id"),
    /**
     * WHICH ROLE ALLOWED IT.
     *
     * With one role per person, "was he allowed to do this" was answerable
     * from the person. With four it is not: the log says Vikram approved an
     * order, and nobody can later tell whether he did it as the accounts clerk
     * — ordinary — or because a manager hat carried it, which it does not and
     * must not. `requireCapability` knows which role granted the capability,
     * so it is written down beside the action.
     *
     * Null means NOT RECORDED, never "no role": every row that predates this,
     * and anything written outside a capability check.
     */
    actorRole: roleEnum("actor_role"),
    /**
     * THE OTHER HALF OF WHICH HAT, and it became necessary the day roles
     * stopped being job titles.
     *
     * `actor_role` alone answered the question while a role named the job:
     * "accounts" said the clerk did it, "manager" said seniority carried it.
     * `associate` says neither — the app is what distinguishes the person at
     * the ledger desk from the person on the phones, and without it this
     * column stops telling apart the two things it was added to tell apart.
     *
     * Null means not recorded, never "no app": every row that predates this,
     * and anything authorised by the account's own role rather than a grant.
     */
    actorApp: appIdEnum("actor_app"),
    beforeState: jsonb("before_state"),
    afterState: jsonb("after_state"),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("audit_entity_idx").on(t.entityType, t.entityId),
    index("audit_actor_idx").on(t.actorId),
    index("audit_at_idx").on(t.at),
    /*
     * Both of these were added by drizzle/0133 and never mirrored here, which
     * is how a rebuild or a fresh mahekone_test quietly loses the only thing
     * keeping the Accounts audit screen and the queue's skip lookup off a full
     * scan. The skip one is partial because 23 rows of 11,877 are skips.
     */
    index("audit_log_action_at_idx").on(t.action, t.at.desc()),
    index("audit_log_queue_skip_idx")
      .on(t.entityId, t.at.desc())
      .where(sql`action = 'queue.skip'`),
  ],
);

/* ------------------------------------------------------------------ workspace */

export const notifications = pgTable(
  "notifications",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    body: text("body").notNull(),
    kind: text("kind").notNull().default("info"),
    href: text("href"),
    /**
     * Where the same notification goes on the HANDSET — an MBOS route, which
     * is a different set of screens from `href`. It used to travel on the push
     * alone, so the bell list on the phone was handed the web route and a tap
     * on `/crm/performance` landed on the router's "Unmatched Route" page.
     * Null means "no particular screen", and the phone opens nothing.
     */
    mbosHref: text("mbos_href"),
    read: boolean("read").notNull().default(false),
    /** "Remind me later" on the ERP pop-up: it comes back once this has passed. Null: nobody asked. */
    remindAt: timestamp("remind_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("notifications_user_idx").on(t.userId, t.read),
    // The live bell's read: one person's newest, every few seconds.
    index("notifications_user_created_idx").on(t.userId, t.createdAt.desc()),
  ],
);

/**
 * Who is told about what, as the Admin Console decided it — one row per kind
 * of notification somebody has changed. A kind with no row tells whom the
 * catalogue in `lib/notification-events` says, which is whom it told before
 * the console could change it.
 */
export const notificationRules = pgTable("notification_rules", {
  /** The catalogue's event key. */
  eventKey: text("event_key").primaryKey(),
  /** Slot key → told. A slot not named keeps the catalogue's default. */
  slots: jsonb("slots").$type<Record<string, boolean>>().notNull().default({}),
  /** People added on top of the slots: `ExtraAudience[]`. */
  extras: jsonb("extras").$type<unknown[]>().notNull().default([]),
  updatedById: text("updated_by_id").references(() => users.id, { onDelete: "set null" }),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/* ------------------------------------------------- founder inbox marks */

/**
 * The human half of the Founder Command Centre's "Needs you" inbox. Items
 * themselves are derived from live rules and never stored; a hand-off and a
 * snooze are decisions somebody made, and a rebuild must not forget them.
 * One row per viewer per item — see drizzle/0172.
 */
export const founderInboxMarks = pgTable(
  "founder_inbox_marks",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    itemKey: text("item_key").notNull(),
    /** `handed` or `snoozed`. */
    kind: text("kind").notNull(),
    toUserId: text("to_user_id").references(() => users.id, { onDelete: "set null" }),
    note: text("note"),
    untilDate: date("until_date"),
    why: text("why"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("founder_inbox_marks_user_item_key").on(t.userId, t.itemKey)],
);

/* ------------------------------------------------------------------ feedback */

/**
 * What the person is telling us, in their own words. Four kinds and no more:
 * a list long enough to need reading is a list somebody picks the first item
 * from, and the difference between "suggestion" and "feature request" is
 * already finer than most people mid-shift will care about.
 */
export const feedbackKindEnum = pgEnum("feedback_kind", [
  "bug",
  "suggestion",
  "feature",
  "question",
]);

/**
 * Where it got to. `new` until somebody has read it — which is the only
 * status a submitter ever sees change without being told, so it is worth
 * moving off it promptly.
 */
export const feedbackStatusEnum = pgEnum("feedback_status", [
  "new",
  "in_progress",
  "done",
  "declined",
]);

/**
 * One report from somebody using MahekOne.
 *
 * Not a customer interaction, so it does not belong on the timeline; not
 * configuration, so it does not belong in `app_settings`. It is the team
 * talking to whoever builds this, and it is stored rather than sent, because
 * a message in somebody's WhatsApp is a message nobody can triage.
 *
 * Where they were standing is CAPTURED, never typed: "it broke" plus the
 * screen it broke on is a bug report, and "it broke" on its own is not. The
 * same reason `userAgent` is here — a fault that only happens on one browser
 * costs an afternoon to find and one column to explain.
 *
 * Nothing here is ever hard-deleted. A report somebody declined is a decision
 * that was made, and the person who wrote it is entitled to see it stand.
 */
export const feedback = pgTable(
  "feedback",
  {
    id: text("id").primaryKey(),
    /** Who wrote it. Never anonymous — the reply goes back to a person. */
    userId: text("user_id")
      .notNull()
      .references(() => users.id),
    kind: feedbackKindEnum("kind").notNull(),
    title: text("title").notNull(),
    body: text("body").notNull(),
    /** The path they were on, e.g. `/crm/queue`. Captured by the form. */
    path: text("path"),
    /** Which app that path belongs to, derived from it on the way in. */
    app: text("app"),
    userAgent: text("user_agent"),
    status: feedbackStatusEnum("status").notNull().default("new"),
    /**
     * The number people say out loud — "FB-1042". The id is for joins; this is
     * what goes in a notification, a GitHub issue and a conversation in the
     * corridor. A sequence, so it is never reused.
     */
    number: serial("number").notNull(),
    /**
     * How much it is getting in the way, in the reporter's own judgement:
     * `blocking` (cannot work), `slows`, `minor`. Null for anything that is not
     * a fault, and for reports sent before it was asked.
     */
    impact: text("impact"),
    /** Who on the team is holding it. Null is nobody — said in words on the list. */
    assigneeId: text("assignee_id").references(() => users.id),
    /**
     * "Same problem as" another report. Set by the reporter pressing "add mine
     * to it", or by triage merging. The report keeps its own words and files;
     * its status and conversation are read off the one it points at, and
     * every reply there is told to its reporter too. One level only — the
     * actions never point at a report that is itself a duplicate.
     */
    duplicateOfId: text("duplicate_of_id").references((): AnyPgColumn => feedback.id),
    /**
     * The reporter's answer once triage said Done: `fixed` or
     * `still_happening`. Null while nobody has asked or they have not said.
     * "Done" is triage's word; this is the only proof the fix reached them.
     */
    verdict: text("verdict"),
    verdictAt: timestamp("verdict_at", { withTimezone: true }),
    /**
     * Who last said something on the thread from the triage side, and when.
     * The reply itself is a row in `feedback_messages` — this pair is what the
     * list needs to say "answered by X" without reading every message.
     */
    handledById: text("handled_by_id").references(() => users.id),
    handledAt: timestamp("handled_at", { withTimezone: true }),
    /**
     * When the person who wrote it last opened the thread. Anything said after
     * this is a reply they have not seen, which is what the dot on the Feedback
     * button counts. Null until they open it once.
     */
    submitterReadAt: timestamp("submitter_read_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("feedback_status_idx").on(t.status, t.createdAt),
    index("feedback_user_idx").on(t.userId, t.createdAt),
    uniqueIndex("feedback_number_key").on(t.number),
    index("feedback_duplicate_idx").on(t.duplicateOfId),
    check(
      "feedback_impact_check",
      sql`${t.impact} is null or ${t.impact} in ('blocking', 'slows', 'minor')`,
    ),
    check(
      "feedback_verdict_check",
      sql`${t.verdict} is null or ${t.verdict} in ('fixed', 'still_happening')`,
    ),
    check(
      "feedback_not_own_duplicate",
      sql`${t.duplicateOfId} is null or ${t.duplicateOfId} <> ${t.id}`,
    ),
  ],
);

/**
 * One line of the conversation about a report — from either side.
 *
 * This replaces `feedback.admin_note`, which was a single overwritable cell:
 * a second answer erased the first, the person who wrote the report could not
 * say anything back, and "what did we tell them" had no answer beyond the
 * latest edit. A report is a conversation between two people who work here,
 * and a conversation is rows.
 *
 * A status change is a line of it too. Being told "not doing" is the message
 * that matters most, and a thread that showed the reply but not the decision
 * would make somebody read both screens to learn what happened. So `statusTo`
 * carries the transition where there was one — a reply, a status change, or
 * one of each in a single line — and the check constraint refuses a row that
 * says neither, because an empty message is a notification nobody can read.
 *
 * Nothing here is edited or deleted. The submitter sees what was said to them,
 * and it stands.
 */
export const feedbackMessages = pgTable(
  "feedback_messages",
  {
    id: text("id").primaryKey(),
    feedbackId: text("feedback_id")
      .notNull()
      .references(() => feedback.id, { onDelete: "cascade" }),
    /** Whoever wrote this line. Compare with `feedback.userId` for which side. */
    authorId: text("author_id")
      .notNull()
      .references(() => users.id),
    body: text("body"),
    /** Set where this line also moved the report along. */
    statusTo: feedbackStatusEnum("status_to"),
    /**
     * A team note: read by whoever triages, never by the reporter, and never
     * notified to them. Kept in the same thread so the reasoning sits beside
     * the reply it led to.
     */
    internal: boolean("internal").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("feedback_messages_idx").on(t.feedbackId, t.createdAt),
    check(
      "feedback_messages_say_something",
      sql`${t.body} is not null or ${t.statusTo} is not null`,
    ),
  ],
);

/**
 * Fixing a report. One row per ROOT report, written as it moves from "what
 * does this need" to "the fix is live".
 *
 * `need` is the answer to the first question, and it decides what the console
 * offers: only `code_change` reaches GitHub; every other need is something the
 * team does itself, and `diagnosis.steps` says how. The AI proposes it
 * (`diagnosed_*`); a triager may overrule it (`need_decided_by_id`), and the
 * AI never writes over a person's answer.
 *
 * The issue, the pull request and the deploy are read back from GitHub by the
 * hourly check: a merged PR whose commit is in the build now serving closes
 * the report and tells everybody who reported it.
 */
export const feedbackFixes = pgTable(
  "feedback_fixes",
  {
    feedbackId: text("feedback_id")
      .primaryKey()
      .references(() => feedback.id, { onDelete: "cascade" }),
    need: text("need"),
    /** `{ summary, steps[], where, confidence }` — see `lib/feedback-fix.ts`. */
    diagnosis: jsonb("diagnosis"),
    diagnosisModel: text("diagnosis_model"),
    diagnosedAt: timestamp("diagnosed_at", { withTimezone: true }),
    diagnosedById: text("diagnosed_by_id").references(() => users.id),
    /** A person chose `need`, so the AI does not answer it again. */
    needDecidedById: text("need_decided_by_id").references(() => users.id),
    issueNumber: integer("issue_number"),
    issueUrl: text("issue_url"),
    issueCreatedAt: timestamp("issue_created_at", { withTimezone: true }),
    issueCreatedById: text("issue_created_by_id").references(() => users.id),
    aiFixRequestedAt: timestamp("ai_fix_requested_at", { withTimezone: true }),
    aiFixRequestedById: text("ai_fix_requested_by_id").references(() => users.id),
    prNumber: integer("pr_number"),
    prUrl: text("pr_url"),
    prState: text("pr_state"),
    prMergedSha: text("pr_merged_sha"),
    prMergedAt: timestamp("pr_merged_at", { withTimezone: true }),
    deployedBuild: text("deployed_build"),
    deployedAt: timestamp("deployed_at", { withTimezone: true }),
    checkedAt: timestamp("checked_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("feedback_fixes_issue_key").on(t.issueNumber).where(sql`${t.issueNumber} is not null`),
    index("feedback_fixes_waiting_idx")
      .on(t.issueNumber)
      .where(sql`${t.issueNumber} is not null and ${t.deployedAt} is null`),
    check(
      "feedback_fixes_need_check",
      sql`${t.need} is null or ${t.need} in ('code_change','data_fix','setting','access','how_to','not_a_fault')`,
    ),
    check(
      "feedback_fixes_pr_state_check",
      sql`${t.prState} is null or ${t.prState} in ('open','merged','closed')`,
    ),
  ],
);

export const eodReports = pgTable(
  "eod_reports",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    day: date("day").notNull(),
    body: text("body").notNull(),
    metrics: jsonb("metrics").notNull(),
    /** True when the day boundary generated it because nobody finalised. */
    autoGenerated: boolean("auto_generated").notNull().default(false),
    finalisedAt: timestamp("finalised_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("eod_user_day_key").on(t.userId, t.day)],
);

/** Every scheduled task run: start, end and records affected. */
export const jobRuns = pgTable(
  "job_runs",
  {
    id: text("id").primaryKey(),
    job: text("job").notNull(),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    recordsAffected: integer("records_affected").notNull().default(0),
    ok: boolean("ok").notNull().default(true),
    detail: text("detail"),
    triggeredById: text("triggered_by_id").references(() => users.id),
  },
  (t) => [index("job_runs_job_idx").on(t.job, t.startedAt)],
);

/**
 * Who was in the calling queue when the day opened.
 *
 * The queue itself is derived on every read and never stored — that is what
 * keeps it honest. But a derived list cannot tell you what was on it
 * YESTERDAY, so "carried over" would be unanswerable without a record of the
 * list as it stood. This table is that record and nothing more: it is never
 * read to build a queue, only to compare one against the day before.
 */
/**
 * THE DAY'S CALL LIST, settled once and read all day.
 *
 * It began as a record of who was in each queue when the day opened, so the
 * screen could say how many rows had carried over. It is now the list itself:
 * the first read of a business day builds it and writes it here, and every
 * read after that works from these rows.
 *
 * What that buys is a day a telecaller can plan: the list does not reshuffle
 * under them because a colleague logged a call, and "twelve of forty worked"
 * is a real figure rather than a fraction of a moving denominator.
 *
 * What is FROZEN is the composition — who is on it, why, and in what order.
 * What stays live is whether each row still needs doing: a customer who orders
 * at eleven drops off at eleven, and a promise falling due today is added the
 * moment it does. A frozen list that went on asking for an order somebody had
 * already placed would be worse than no list at all.
 *
 * One row per user per customer: an account reaches its sales manager AND its
 * back office manager, so the same customer legitimately appears on two lists.
 */
export const queueSnapshots = pgTable(
  "queue_snapshots",
  {
    day: date("day").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    customerId: text("customer_id")
      .notNull()
      .references(() => customers.id, { onDelete: "cascade" }),
    /** The winning reason's weight, as it was when the day was settled. */
    score: integer("score").notNull().default(0),
    /** Every reason, in the order the screen shows them. */
    reasons: jsonb("reasons")
      .$type<Array<{ kind: string; label: string; weight: number }>>()
      .notNull()
      .default([]),
    /** Position in the settled list, so the order survives a reload. */
    rank: integer("rank").notNull().default(0),
    /** When the list was built — the answer to "settled at what time". */
    generatedAt: timestamp("generated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.day, t.userId, t.customerId] }),
    index("queue_snapshots_day_idx").on(t.day),
    index("queue_snapshots_user_day_idx").on(t.userId, t.day),
  ],
);

/* ------------------------------------------------- imported sheet: orders
 *
 * The order history lives in a Google Sheet that somebody else maintains, and
 * it arrives with the defects any long-lived spreadsheet has: product names
 * that are brand families rather than SKUs, a salesman column carrying people
 * and sales channels and one city, columns that are entirely empty, and the
 * occasional row whose Final Amount does not follow from its own Amount.
 *
 * So the landing is deliberately dumb. Every column arrives as the sheet gave
 * it and NOTHING is rejected: a row that cannot be understood is still a row
 * we hold, and the reason it could not be understood is recorded beside it.
 * Interpretation is a separate, re-runnable pass over rows already stored,
 * which is what makes fixing the sheet tomorrow a re-parse rather than a
 * re-fetch — and what stops a bad row from costing us the other 19,999.
 * ------------------------------------------------------------------------- */

export const sheetSyncStatusEnum = pgEnum("sheet_sync_status", [
  "running",
  "ok",
  "failed",
]);

/**
 * How much of the sheet a sync looked at.
 *
 * Google offers no "changed since" for a spreadsheet, so there is no such
 * thing as a cheap correct read — only a cheap read and a correct one, and the
 * schedule runs both:
 *
 *  - `append` reads only past the highest row seen before. At 30,000 rows of
 *    order history that is a few hundred cells instead of two million, so it
 *    can run every few minutes. It cannot see an edit to an existing row.
 *  - `reconcile` reads the whole tab and compares hashes. It catches edits,
 *    corrections and deletions, and runs nightly.
 *  - `reparse` touches Google not at all: it re-reads the stored `raw` and
 *    parses it again. That is the one to run after fixing a parsing rule, and
 *    it is why the raw column exists.
 */
export const sheetSyncModeEnum = pgEnum("sheet_sync_mode", [
  "append",
  "reconcile",
  "reparse",
]);

/**
 * Whether the row is still in the sheet.
 *
 * A row that disappears is marked, never deleted. Somebody sorting a
 * spreadsheet badly, or a filter left on during an export, should not silently
 * erase order history we have already shown people.
 */
export const sheetRowStatusEnum = pgEnum("sheet_row_status", [
  "present",
  "withdrawn",
]);

/**
 * One row per sync. Kept as history rather than overwritten: when a figure on
 * a screen looks wrong, the first question is which pull it came from.
 */
/**
 * Where the sheet and the app disagree, and nothing was overwritten.
 *
 * The team works in the spreadsheet and the CRM projects what they type, so
 * for almost every column the sheet is simply right and should win. There is
 * one exception, and it is expensive: an order the sheet calls `dispatched`
 * that accounts have APPROVED or DECLINED in the app. The projection used to
 * reset it on the next pass, silently — and because the approval columns are
 * not part of that overwrite, the row was left saying "declined by Deepa at
 * 3pm, reason: over credit limit" while its status read `dispatched`.
 *
 * That is not a cosmetic disagreement. Approved status drives EOD value,
 * targets, the buying cycle, the product history and outstanding, so a reset
 * moves real figures on five screens with nobody's name against it.
 *
 * So the decision stands and the disagreement is written down here instead.
 * A row in this table means: the sheet says one thing, a person decided
 * another, and a human has to choose. Nothing is lost either way, which is
 * the only property that matters — the alternative was losing one of them and
 * not saying which.
 */
/**
 * Every change of account manager, and why.
 *
 * `audit_log` records it too and would technically hold the answer, but it is
 * one undifferentiated stream across the whole platform: finding "who has this
 * account belonged to, and why did it move" means grepping JSON blobs by
 * entity id. This is the question people will actually ask — when a
 * salesperson leaves, somebody wants the list of accounts that moved and the
 * reason against each — so it gets a table with the reason as a COLUMN, which
 * is the difference between a log and a history you can group by.
 *
 * One row per customer per role per change. Both roles can be changed in a
 * single action and that writes two rows, because they are two facts: the
 * salesperson leaving says nothing about who does the paperwork.
 *
 * Nothing here is ever updated or deleted. A reassignment that turns out to be
 * wrong is corrected by another reassignment, which is another row.
 */
/**
 * Who bills the shop we deliver to.
 *
 * `customers.thirdParty` says an account is served through a distributor. This
 * says WHICH — one row per shop per distributor, at least one for every marked
 * account, and it is what makes the mark an arrangement somebody can act on
 * rather than an assertion with nothing behind it.
 *
 * A LIST, not a column on the customer. A shop on the boundary between two
 * territories is served by two distributors, and storing one of them would
 * make the other unrecordable — wrong for exactly the accounts that most need
 * this recorded. `isPrimary` is who serves it usually, and the partial unique
 * index is what keeps there being at most one: a rule enforced in a service is
 * a rule the next writer does not know about.
 *
 * The distributor is always an account WE BILL — `kind = 'customer'` and not
 * itself marked. That is checked in the action rather than expressed here,
 * because it is a fact about two rows and Postgres cannot state it without a
 * trigger; the picker only offers direct customers and the action refuses
 * anything else, which is the same shape as every other capability here.
 *
 * Set by a person, like the mark it hangs off. No import writes it and nothing
 * derives it — `orders.deliveryCustomerId` is the EVIDENCE this decision is
 * usually made from, and evidence is not the decision.
 */
export const customerDistributors = pgTable(
  "customer_distributors",
  {
    id: text("id").primaryKey(),
    /** The third-party customer — the shop the goods go to. */
    customerId: text("customer_id")
      .notNull()
      .references(() => customers.id, { onDelete: "cascade" }),
    /** The direct customer who buys from us and bills the shop. */
    distributorCustomerId: text("distributor_customer_id")
      .notNull()
      .references(() => customers.id, { onDelete: "cascade" }),
    /** Who serves it usually. At most one per shop, and possibly none. */
    isPrimary: boolean("is_primary").notNull().default(false),
    /** The arrangement in somebody's own words — a route, a rate, a caveat. */
    note: text("note"),
    /**
     * §23 — which of the distributor's own people covers this shop.
     *
     * Optional, and it stays optional: a distributor with one counter and no
     * sales team is ordinary, and refusing the arrangement for want of a name
     * would make the commonest case the hardest to record.
     */
    distributorSalesmanId: text("distributor_salesman_id").references(
      () => distributorSalesmen.id,
      { onDelete: "set null" },
    ),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    createdById: text("created_by_id").references(() => users.id),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    updatedById: text("updated_by_id").references(() => users.id),
  },
  (t) => [
    // Naming the same distributor twice is a double-click, not a second
    // arrangement, and two identical rows would be counted as two.
    uniqueIndex("customer_distributors_pair_key").on(t.customerId, t.distributorCustomerId),
    uniqueIndex("customer_distributors_primary_key")
      .on(t.customerId)
      .where(sql`${t.isPrimary}`),
    index("customer_distributors_distributor_idx").on(t.distributorCustomerId),
  ],
);

/** Every move of a lead into and out of the trash — who, when, why. */
export const leadTrashEvents = pgTable(
  "lead_trash_events",
  {
    id: text("id").primaryKey(),
    customerId: text("customer_id")
      .notNull()
      .references(() => customers.id, { onDelete: "cascade" }),
    action: text("action").notNull(),
    reason: text("reason"),
    actorId: text("actor_id").references(() => users.id, { onDelete: "set null" }),
    actorName: text("actor_name"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("lead_trash_events_customer_idx").on(t.customerId, t.createdAt.desc())],
);

export const customerAmChanges = pgTable(
  "customer_am_changes",
  {
    id: text("id").primaryKey(),
    customerId: text("customer_id")
      .notNull()
      .references(() => customers.id, { onDelete: "cascade" }),
    /** `sales` or `back_office` — which of the two managers moved. */
    role: amRoleEnum("role").notNull(),
    /**
     * Who it was, as an id AND as a name. The id is null where the sheet only
     * ever named somebody without an account, and the name is what makes the
     * history readable years later when the account is gone — a history of
     * user ids nobody can resolve is not a history.
     */
    fromUserId: text("from_user_id").references(() => users.id),
    fromName: text("from_name"),
    toUserId: text("to_user_id").references(() => users.id),
    toName: text("to_name"),
    /** One of `people.amChangeReasons`, so the list is a manager's to change. */
    reasonCode: text("reason_code").notNull(),
    /** Free text beside the code. Required when the code is `other`. */
    note: text("note"),
    changedById: text("changed_by_id").references(() => users.id),
    changedAt: timestamp("changed_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("customer_am_changes_customer_idx").on(t.customerId, t.changedAt),
    // "Everything that moved when Suresh left" — the reason this is a table.
    index("customer_am_changes_from_idx").on(t.fromUserId, t.changedAt),
    index("customer_am_changes_reason_idx").on(t.reasonCode, t.changedAt),
  ],
);

export const syncConflicts = pgTable(
  "sync_conflicts",
  {
    id: text("id").primaryKey(),
    /** Which sync produced it, so it can be traced to a pull. */
    syncId: text("sync_id"),
    /** `orders` today. Named because the next one will not be. */
    entityType: text("entity_type").notNull(),
    entityId: text("entity_id").notNull(),
    /** The column that disagreed. */
    field: text("field").notNull(),
    /** What the sheet wanted to write. */
    sheetValue: text("sheet_value"),
    /** What the app holds, and what was KEPT. */
    appValue: text("app_value"),
    /** Who made the app-side decision, where that is known. */
    decidedById: text("decided_by_id"),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    detectedAt: timestamp("detected_at", { withTimezone: true }).notNull().defaultNow(),
    /** Cleared when somebody has looked, never deleted. */
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    resolvedById: text("resolved_by_id"),
    /** Which way they went, in their own words. */
    resolution: text("resolution"),
  },
  (t) => [
    /*
     * One OPEN conflict per field per record. A sheet nobody has corrected
     * re-reports the same disagreement on every pass — every thirty minutes,
     * forever — and a list that grows by forty-eight rows a day is a list
     * nobody reads. Re-detecting an unresolved one is a no-op; once it is
     * resolved, a fresh disagreement opens a new row.
     */
    uniqueIndex("sync_conflicts_open_key")
      .on(t.entityType, t.entityId, t.field)
      .where(sql`${t.resolvedAt} is null`),
    index("sync_conflicts_open_idx").on(t.resolvedAt, t.detectedAt),
  ],
);

export const sheetSyncRuns = pgTable(
  "sheet_sync_runs",
  {
    id: text("id").primaryKey(),
    /** Which sheet+tab. One row per source, so a second import gets its own. */
    source: text("source").notNull(),
    spreadsheetId: text("spreadsheet_id").notNull(),
    tabTitle: text("tab_title").notNull(),
    mode: sheetSyncModeEnum("mode").notNull().default("reconcile"),
    status: sheetSyncStatusEnum("status").notNull().default("running"),
    rowsRead: integer("rows_read").notNull().default(0),
    rowsCreated: integer("rows_created").notNull().default(0),
    rowsUpdated: integer("rows_updated").notNull().default(0),
    /**
     * Rows whose hash was unchanged, so nothing was written for them. At 30k
     * rows this is nearly all of them, and it is the number that shows the
     * sync is doing work proportional to what changed rather than to size.
     */
    rowsUnchanged: integer("rows_unchanged").notNull().default(0),
    rowsWithdrawn: integer("rows_withdrawn").notNull().default(0),
    rowsWithIssues: integer("rows_with_issues").notNull().default(0),
    /**
     * The highest sheet row this source has ever seen, carried forward so the
     * next `append` run knows where to start reading.
     */
    highestRow: integer("highest_row").notNull().default(1),
    /**
     * Where a chunked run got to. A sync that dies at row 24,000 of 30,000
     * resumes from here instead of starting the whole read again.
     */
    cursorRow: integer("cursor_row"),
    /** Populated on failure. A sync that died halfway says so on the screen. */
    error: text("error"),
    /**
     * Whether this batch is allowed to feed the CRM's derived state — buying
     * cycles, outstanding, lastOrderDate, targets.
     *
     * It starts FALSE and that is the point. Those values are caches the whole
     * application trusts, and data imported from a sheet nobody has corrected
     * yet must be visible without being believed. Turning it on is a decision
     * somebody makes about a specific batch, after looking at the exceptions.
     */
    feedsCrm: boolean("feeds_crm").notNull().default(false),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    triggeredById: text("triggered_by_id").references(() => users.id),
  },
  (t) => [index("sheet_sync_runs_source_idx").on(t.source, t.startedAt)],
);

export const sheetMatchStatusEnum = pgEnum("sheet_match_status", [
  /** Not looked at yet. */
  "pending",
  /** Exactly one candidate. */
  "matched",
  /** More than one candidate — held for a person, never auto-picked. */
  "ambiguous",
  /** No candidate at all. */
  "unmatched",
]);

/**
 * The raw landing table for the Order Details tab. One row per SHEET row,
 * which is one order LINE — the sheet repeats the order-level columns across
 * every line of an order, so 99 rows are 47 orders.
 *
 * `raw` holds all 55 columns whatever they are called; the typed columns below
 * are a best-effort reading of them and every one is nullable. A null here
 * means "could not be read", never "zero" — and `issues` says why.
 */
export const sheetOrderRows = pgTable(
  "sheet_order_rows",
  {
    id: text("id").primaryKey(),
    syncId: text("sync_id")
      .notNull()
      .references(() => sheetSyncRuns.id, { onDelete: "cascade" }),
    /** 1-based row in the sheet, header included — what you scroll to. */
    rowNumber: integer("row_number").notNull(),

    /**
     * The sheet's own per-line identifier (its "Order ID", e.g. ODID-89BBFA6B).
     * Unique, and the key the import is idempotent on: re-running after the
     * sheet is corrected updates the row in place instead of duplicating it.
     */
    lineKey: text("line_key").notNull(),
    /** The sheet's "Order Number" — shared by every line of one order. */
    orderNumber: text("order_number"),

    /**
     * Every column, exactly as the sheet gave it, keyed by header text.
     *
     * Never selected by a list query. It is the biggest thing on the row and a
     * table of 30,000 of them would drag hundreds of megabytes through the
     * pool to render a screen — the same reason attachment bytes live in their
     * own table rather than as a column on `attachments`.
     */
    raw: jsonb("raw").$type<Record<string, string>>().notNull(),

    /**
     * SHA-256 of the raw row. The whole of incremental sync rests on this: a
     * reconcile read hashes each row and writes only the ones that differ, so
     * a nightly pass over 30,000 unchanged rows performs 30,000 comparisons
     * and zero writes.
     */
    rowHash: text("row_hash").notNull(),

    /** Whether the row is still in the sheet. Disappearance is a status. */
    status: sheetRowStatusEnum("status").notNull().default("present"),
    /** Which sync last saw this row present — what marks the rest withdrawn. */
    lastSeenSyncId: text("last_seen_sync_id"),

    /* ---- order-level, best effort. Consistent across an order's lines. ---- */
    orderDate: date("order_date"),
    dispatchDate: date("dispatch_date"),
    billingPartyName: text("billing_party_name"),
    area: text("area"),
    transportName: text("transport_name"),
    paymentType: text("payment_type"),
    paymentStatus: text("payment_status"),
    paymentReceivedDate: date("payment_received_date"),
    segmentCounterType: text("segment_counter_type"),
    /** Free text. Holds people, sales channels and at least one city. */
    salesMan: text("sales_man"),
    creditDays: integer("credit_days"),
    orderFulfillDays: integer("order_fulfill_days"),
    /** Basis points: 18% is 1800. Percentages are never floats here. */
    gstBp: integer("gst_bp"),

    /* ---------------------------- line-level ---------------------------- */
    description: text("description"),
    /** The sheet's "Type" — Can or Drums. */
    packType: text("pack_type"),
    cans: integer("cans"),
    /** Millilitres, so litres survive as integers: 12.50 L is 12500. */
    volumeMl: bigint("volume_ml", { mode: "number" }),
    /** Paise, and per CAN — the sheet's Rate is not per litre. */
    ratePaise: bigint("rate_paise", { mode: "number" }),
    amountPaise: bigint("amount_paise", { mode: "number" }),
    finalAmountPaise: bigint("final_amount_paise", { mode: "number" }),
    /** Basis points. The sheet's Discount is a PERCENTAGE, not an amount. */
    discountBp: integer("discount_bp"),
    /** Line-level: one order's lines can carry different bill numbers. */
    tallyBillNo: text("tally_bill_no"),

    /* ------------------------------ matching ------------------------------
     * Resolved ids stay null until something resolves unambiguously. Nothing
     * here guesses: "MELODY" names five brand lines in the catalogue and
     * picking one would silently attribute an order to the wrong product.
     */
    matchedCustomerId: text("matched_customer_id").references(() => customers.id, {
      onDelete: "set null",
    }),
    customerMatchStatus: sheetMatchStatusEnum("customer_match_status")
      .notNull()
      .default("pending"),
    matchedProductId: text("matched_product_id").references(() => products.id, {
      onDelete: "set null",
    }),
    productMatchStatus: sheetMatchStatusEnum("product_match_status")
      .notNull()
      .default("pending"),
    /** Why a match was refused: the candidates it could not choose between. */
    matchNote: text("match_note"),

    /**
     * Everything that could not be read, one entry per column. A row with
     * issues still imports — this is a note for whoever fixes the sheet, not
     * a rejection.
     */
    issues: jsonb("issues").$type<SheetRowIssue[]>().notNull().default([]),

    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("sheet_order_rows_line_key").on(t.lineKey),
    index("sheet_order_rows_sync_idx").on(t.syncId),
    index("sheet_order_rows_order_idx").on(t.orderNumber),
    index("sheet_order_rows_party_idx").on(t.billingPartyName),
    index("sheet_order_rows_customer_idx").on(t.matchedCustomerId),
    /**
     * The admin table's default order, and its keyset pagination key. Date
     * alone is not unique — three hundred orders share one day — so the id
     * rides along to make the cursor stable.
     */
    index("sheet_order_rows_date_idx").on(t.orderDate, t.id),
    index("sheet_order_rows_row_number_idx").on(t.rowNumber),
    /** Drives the exceptions screen without scanning the whole table. */
    index("sheet_order_rows_product_match_idx").on(t.productMatchStatus),
  ],
);

export type SheetRowIssue = {
  /** The sheet column header the problem is in. */
  column: string;
  /** What the cell actually held, so the screen can show it without a re-read. */
  value: string;
  problem: string;
  /**
   * How much of somebody's attention this deserves. Optional, because the
   * order sheet's issues predate it and are all `unreadable` in effect.
   *
   * The distinction earns its place on the employee sheet, where two thirds of
   * the rows carry a date that could be read two ways. A note saying "we took
   * 5/1/2021 as the 5th of January" is worth surfacing, and it is not the same
   * kind of thing as a leaving date before a joining date. Counting them
   * together would put 66 of 71 people under "needs attention", which is the
   * same as putting nobody there.
   */
  kind?: "unreadable" | "ambiguous" | "contradiction";
};

/* ------------------------------------------------------------------- §HRMS
 * The employee master.
 *
 * Imported from the Employee Details tab of the same workbook the order sheet
 * comes from, and read-only here for the same reason: the spreadsheet is where
 * HR maintains it, so a screen that let you edit a value would create two
 * answers to one question and the spreadsheet would win at the next sync.
 * ------------------------------------------------------------------------ */

export const employmentStatusEnum = pgEnum("employment_status", [
  "active",
  "inactive",
  /** The cell held something that is neither. Never guessed into one. */
  "unknown",
]);

export const employees = pgTable(
  "employees",
  {
    id: text("id").primaryKey(),
    /** Which import last wrote this row. */
    syncId: text("sync_id").references(() => sheetSyncRuns.id, { onDelete: "set null" }),
    /** 1-based row in the sheet — what somebody scrolls to when a cell is wrong. */
    rowNumber: integer("row_number").notNull(),

    /**
     * The sheet's own `employee_id`, e.g. EMP-1692. Unique, and the key the
     * import is idempotent on: a re-run updates the person in place, and a
     * row that moves up the sheet when somebody deletes a line above it is
     * still the same employee rather than a new one.
     */
    employeeCode: text("employee_code").notNull(),

    name: text("name").notNull(),
    gender: text("gender"),
    officeName: text("office_name"),
    /** The sheet's `report_to`. A position, not a person — it is not a link. */
    reportsTo: text("reports_to"),
    /** The sheet's `department` column, whose header reads "Position Type". */
    department: text("department"),
    position: text("position"),
    areaAllocated: text("area_allocated"),

    status: employmentStatusEnum("status").notNull().default("unknown"),
    /** What the cell literally said. "ACTIVE" and "Active" are one status and
     *  two spellings, and the second is worth keeping for whoever tidies it. */
    statusRaw: text("status_raw"),

    dateOfJoining: date("date_of_joining"),
    dateOfBirth: date("date_of_birth"),
    dateOfLeaving: date("date_of_leaving"),
    marriageAnniversary: date("marriage_anniversary"),
    child1Birthday: date("child1_birthday"),
    child2Birthday: date("child2_birthday"),

    email: text("email"),
    personalMobile: text("personal_mobile"),
    alternateMobile: text("alternate_mobile"),
    companyMobile: text("company_mobile"),
    emergencyContact: text("emergency_contact"),
    address: text("address"),
    permanentAddress: text("permanent_address"),
    /**
     * Who receives the employee's dues if they die in service (Dec 2026, PRD).
     * Not a sheet column: the employee fills it in on HRMS (Edit my details)
     * and HR may correct it, so the sheet sync never writes or clears it.
     */
    nomineeName: text("nominee_name"),
    nomineeRelation: text("nominee_relation"),
    nomineeMobile: text("nominee_mobile"),

    /** Paise, like every other amount in MahekOne. The sheet holds rupees. */
    netSalaryPaise: bigint("net_salary_paise", { mode: "number" }),
    conveyancePaise: bigint("conveyance_paise", { mode: "number" }),
    otherSalaryPaise: bigint("other_salary_paise", { mode: "number" }),

    /** Days a month, credited on the 1st by HRMS. Decimal: 1.5 is ordinary. */
    monthlyPaidLeave: numeric("monthly_paid_leave", { precision: 5, scale: 2, mode: "number" }),
    yearlyMaximumLeave: integer("yearly_maximum_leave"),

    pfEsicApplicable: boolean("pf_esic_applicable"),
    uanNo: text("uan_no"),
    esicNo: text("esic_no"),

    /* --------------------------------------------------------------------
     * Identity and banking.
     *
     * The bank account and the Aadhaar number are the two things on this sheet
     * that are worth stealing, so the row carries only what a person needs to
     * RECOGNISE the account — the bank, the IFSC, the last four digits. The
     * full numbers stay in `raw`, which no screen and no list query reads.
     * Putting the whole account number in a column is how it ends up in a
     * CSV export somebody mails themselves.
     * ------------------------------------------------------------------ */
    bankName: text("bank_name"),
    ifscCode: text("ifsc_code"),
    accountNumberLast4: text("account_number_last4"),
    aadhaarLast4: text("aadhaar_last4"),
    panNumber: text("pan_number"),

    /** The sheet's own path into its images folder. Not a URL we can serve. */
    photoPath: text("photo_path"),

    /* --------------------------------------------------------------------
     * HRMS AUTHORSHIP. The table began as a mirror of the Employee Details
     * tab; HRMS now signs people up and edits them. `source` says who created
     * the row, and `hrmsDecidedAt` is the mark of a person having changed it
     * in HRMS — the sync keeps its hands off a row carrying it, the same
     * discipline `customers.amDecidedAt` keeps for the sales seats.
     * ------------------------------------------------------------------ */
    source: text("source").notNull().default("sheet"),
    hrmsDecidedAt: timestamp("hrms_decided_at", { withTimezone: true }),
    /** The profile photo and the ID card, as attachments. */
    photoAttachmentId: text("photo_attachment_id"),
    idCardAttachmentId: text("id_card_attachment_id"),
    /**
     * The full numbers, for HRMS-authored rows only. Read by payroll (bank
     * details on a payslip) and by holders of the Aadhaar power; every other
     * screen shows the last four digits. The sheet's rows keep theirs in `raw`.
     */
    accountNumber: text("account_number"),
    aadhaarNumber: text("aadhaar_number"),
    /** Monthly sales targets (sales staff only). */
    targetVisits: integer("target_visits"),
    targetKm: integer("target_km"),
    targetLitres: integer("target_litres"),
    targetHours: integer("target_hours"),
    targetAmountPaise: bigint("target_amount_paise", { mode: "number" }),

    /**
     * Every column exactly as the sheet gave it, keyed by header — minus the
     * `passwoard` column, which is redacted on the way in. That column holds
     * plaintext credentials to a different system; MahekOne has no use for it
     * and storing it would make this table a password dump.
     */
    raw: jsonb("raw").$type<Record<string, string>>().notNull(),
    /** SHA-256 of the row as the sheet gave it. Unchanged rows cost no writes. */
    rowHash: text("row_hash").notNull(),

    /** Whether the person is still a row in the sheet. Disappearance is a
     *  status, not a delete — an employee removed from the sheet is somebody
     *  whose record still has to be findable. */
    sheetStatus: sheetRowStatusEnum("sheet_status").notNull().default("present"),
    lastSeenSyncId: text("last_seen_sync_id"),

    /** Cells that could not be read, or dates that could be read two ways.
     *  A row with issues still imports — this is a note for whoever maintains
     *  the sheet, never a rejection. */
    issues: jsonb("issues").$type<SheetRowIssue[]>().notNull().default([]),

    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("employees_code_key").on(t.employeeCode),
    index("employees_name_idx").on(t.name),
    index("employees_status_idx").on(t.status),
    index("employees_department_idx").on(t.department),
    index("employees_office_idx").on(t.officeName),
    index("employees_row_number_idx").on(t.rowNumber),
  ],
);

/**
 * WHO REPORTS TO WHOM. A person, pointing at a person.
 *
 * ITS OWN TABLE, and that is the point rather than an implementation detail.
 * `employees` is a MIRROR of the workbook's Employee Details tab — HR maintains
 * that sheet, the sync rewrites the row on every change, and nothing on an HRMS
 * screen may be edited because the next pass would silently undo it. This is
 * the first piece of employee data MahekOne owns rather than reflects, so it
 * lives outside the mirrored row where the sync cannot reach it. Putting it in
 * a column would work today — `upsertColumns()` is an allow-list of 44 names —
 * and would break the first time somebody added the 45th without noticing.
 *
 * IT COULD NOT COME FROM THE SHEET. `employees.reports_to` is already there and
 * looks like the answer until you read it: 60 of 71 rows carry one of four
 * POSITION titles — "HR and Sales Head", "Production Head", "Bhiwandi Head",
 * "Sales State Head" — and not one matches an employee's name. It says what
 * kind of person somebody answers to, never which one, so no tree can be built
 * from it and nothing above those four heads exists at all.
 *
 * One row per employee, so `employee_id` is unique: a person has one manager
 * here. Dotted lines, matrix reporting and dated history are all real things
 * and none of them are this — they would each need their own shape, and
 * inventing that shape before anybody has asked for it would be guessing.
 */
export const employeeReporting = pgTable(
  "employee_reporting",
  {
    id: text("id").primaryKey(),
    /** The person who reports. Cascade: their record going takes the link. */
    employeeId: text("employee_id")
      .notNull()
      .references(() => employees.id, { onDelete: "cascade" }),
    /**
     * The person they report to.
     *
     * Also cascade, deliberately. A manager whose employee record is deleted
     * leaves their reports MANAGERLESS rather than pointing at nothing — the
     * tree then shows them as unassigned, which is true and visible, instead of
     * a dangling id that every query has to remember to guard.
     */
    managerId: text("manager_id")
      .notNull()
      .references(() => employees.id, { onDelete: "cascade" }),
    /** Who decided this, and when. HR will be asked "who moved me". */
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    createdById: text("created_by_id").references(() => users.id),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    updatedById: text("updated_by_id").references(() => users.id),
  },
  (t) => [
    // One manager per person. The upsert keys on this.
    uniqueIndex("employee_reporting_employee_key").on(t.employeeId),
    // Drawing the tree asks "who reports to this person" once per node.
    index("employee_reporting_manager_idx").on(t.managerId),
  ],
);

/**
 * Every spelling a person has carried, pointing at the employee they are —
 * see `lib/engines/person-directory.ts`. A rename writes the old name here so
 * a sheet still using it resolves to the same person rather than to nobody.
 */
export const personNameAliases = pgTable(
  "person_name_aliases",
  {
    id: text("id").primaryKey(),
    /** `personKey(name)`: trimmed, whitespace collapsed, uppercase. */
    nameKey: text("name_key").notNull(),
    name: text("name").notNull(),
    employeeId: text("employee_id")
      .notNull()
      .references(() => employees.id, { onDelete: "cascade" }),
    /** What wrote it: "rename", "sheet-rename", "account-rename". */
    source: text("source").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    createdById: text("created_by_id").references(() => users.id, { onDelete: "set null" }),
  },
  (t) => [
    uniqueIndex("person_name_aliases_key_employee").on(t.nameKey, t.employeeId),
    index("person_name_aliases_employee_idx").on(t.employeeId),
  ],
);

/**
 * The Payment Status tab: one row per ORDER, not per line and not per bill.
 *
 * It is a separate table rather than columns on `sheet_order_rows` because the
 * grain differs — 23,619 order lines against 10,510 payment rows — and because
 * the two tabs are maintained by different people and arrive at different
 * times. Folding them together would make a payment update rewrite order rows
 * that did not change.
 *
 * The key is Order Number. The Tally bill number cannot be one: 113 of them
 * repeat across 539 rows, some hold placeholders like "1" against a zero
 * amount, and `bills.bill_no` is unique.
 */
export const sheetPaymentRows = pgTable(
  "sheet_payment_rows",
  {
    id: text("id").primaryKey(),
    syncId: text("sync_id")
      .notNull()
      .references(() => sheetSyncRuns.id, { onDelete: "cascade" }),
    rowNumber: integer("row_number").notNull(),
    /** The idempotency key. Unique across the tab, and 1:1 with an order. */
    orderNumber: text("order_number").notNull(),

    raw: jsonb("raw").$type<Record<string, string>>().notNull(),
    rowHash: text("row_hash").notNull(),
    status: sheetRowStatusEnum("status").notNull().default("present"),
    lastSeenSyncId: text("last_seen_sync_id"),

    billingPartyName: text("billing_party_name"),
    tallyBillNo: text("tally_bill_no"),
    dispatchDate: date("dispatch_date"),
    /** Paise. The sheet writes whole rupees here. */
    billAmountPaise: bigint("bill_amount_paise", { mode: "number" }),
    /**
     * Filled on 13% of rows. Null is not a gap to fill in: a bill with no due
     * date of its own resolves one from the order's term, then the customer's,
     * then the configured default — which is the existing rule, and better
     * than inventing a date here.
     */
    dueDate: date("due_date"),
    /** "Received", "Pending", or absent — and absent is its own answer. */
    paymentStatus: text("payment_status"),
    paymentReceivedDate: date("payment_received_date"),
    messageDate: date("message_date"),
    nextMessageDate: date("next_message_date"),
    backOffice: text("back_office"),

    issues: jsonb("issues").$type<SheetRowIssue[]>().notNull().default([]),

    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("sheet_payment_rows_order_key").on(t.orderNumber),
    index("sheet_payment_rows_sync_idx").on(t.syncId),
    index("sheet_payment_rows_party_idx").on(t.billingPartyName),
    index("sheet_payment_rows_status_idx").on(t.paymentStatus),
  ],
);

/* -------------------------------------------------- imported sheet: parties
 *
 * The customer master, from the Sales Party tab of the Master workbook. One
 * row per party, keyed on the name — which is the same name the order sheet
 * calls Billing Party Name, and matches 555 of the 557 customers the orders
 * created.
 *
 * This is where the CRM finally gets a phone number. Everything imported from
 * the order sheet arrived unreachable: an order records what somebody bought,
 * never how to ring them.
 *
 * 1,191 parties against 557 who have ordered, so roughly half of this list has
 * never bought anything. Those are prospects, and the schema already has a
 * word for them — but landing a row and deciding it is a lead worth calling
 * are two different acts, so this table holds all of them and the projection
 * chooses.
 * ------------------------------------------------------------------------- */

export const sheetPartyRows = pgTable(
  "sheet_party_rows",
  {
    id: text("id").primaryKey(),
    syncId: text("sync_id")
      .notNull()
      .references(() => sheetSyncRuns.id, { onDelete: "cascade" }),
    rowNumber: integer("row_number").notNull(),

    /** The key, and the join to customers.name. Unique across the tab. */
    partyName: text("party_name").notNull(),
    /** Folded for whitespace and case — what the join actually compares. */
    partyKey: text("party_key").notNull(),

    raw: jsonb("raw").$type<Record<string, string>>().notNull(),
    rowHash: text("row_hash").notNull(),
    status: sheetRowStatusEnum("status").notNull().default("present"),
    lastSeenSyncId: text("last_seen_sync_id"),

    /* ---- where they are ---- */
    area: text("area"),
    location: text("location"),
    state: text("state"),

    /* ---- how to reach them. The reason this tab matters. ---- */
    /** Ten digits, normalised. Null when the sheet's value is not a mobile. */
    mobileNo: text("mobile_no"),
    whatsappNo: text("whatsapp_no"),
    email: text("email"),

    /* ---- who works them ----
     *
     * Names, not ids. These are people in the Employee Details tab rather than
     * MahekOne accounts, and most have never signed in — so the name is stored
     * as written and the projection links to a user only where one genuinely
     * matches. An unlinked name is still worth having: it says who owns the
     * account even when the system has no login for them.
     */
    salesPersonName: text("sales_person_name"),
    backOfficeName: text("back_office_name"),

    /* ---- commercial ---- */
    creditDays: integer("credit_days"),
    gstNumber: text("gst_number"),
    grade: text("grade"),
    /** Paise. The sheet writes whole rupees. */
    monthlyTargetPaise: bigint("monthly_target_paise", { mode: "number" }),
    tagPricelist: text("tag_pricelist"),
    segment: text("segment"),
    counterType: text("counter_type"),
    standingInstructions: text("standing_instructions"),
    callingInstructions: text("calling_instructions"),

    /* ---- dispatch defaults ---- */
    transportDetail: text("transport_detail"),
    paymentType: text("payment_type"),
    deliveryType: text("delivery_type"),
    weightType: text("weight_type"),

    /** "Active" / "Deactive" as the sheet spells it. */
    partyStatus: text("party_status"),
    companyName: text("company_name"),
    allocateEmail: text("allocate_email"),
    sinceDate: date("since_date"),

    issues: jsonb("issues").$type<SheetRowIssue[]>().notNull().default([]),

    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("sheet_party_rows_key").on(t.partyKey),
    index("sheet_party_rows_sync_idx").on(t.syncId),
    index("sheet_party_rows_name_idx").on(t.partyName),
    index("sheet_party_rows_status_idx").on(t.partyStatus),
  ],
);

/* ---------------------------------------------- imported sheet: taken orders
 *
 * The Taken Order tab, which is where an order lands FIRST — typed as the
 * customer gives it, before it is dispatched, billed, or written to the Order
 * Details tab this database already imports.
 *
 * One row per SHEET row, which is one order LINE: the tab repeats the
 * order-level columns down every line, so 106 rows are 47 orders.
 *
 * It is imported for one reason, and the reason is a column: while any line of
 * an order is still open, the customer has already ordered and the Call Log
 * must stop chasing them for another. `open` is that judgement, made once in
 * `lib/taken-order-parse.ts`, and `recomputeOrderSystemHolds()` is what turns
 * it into `customers.activeInOrderSystem`. Nothing reads the two status
 * columns directly.
 * ------------------------------------------------------------------------- */

export const sheetTakenOrderRows = pgTable(
  "sheet_taken_order_rows",
  {
    id: text("id").primaryKey(),
    syncId: text("sync_id")
      .notNull()
      .references(() => sheetSyncRuns.id, { onDelete: "cascade" }),
    /** 1-based row in the sheet, header included — what you scroll to. */
    rowNumber: integer("row_number").notNull(),

    /**
     * The tab's own per-line identifier, e.g. ODID-09108D. Unique, and the key
     * the import is idempotent on: a re-read after a correction updates the
     * row in place rather than landing a second copy of it.
     */
    lineKey: text("line_key").notNull(),
    /** The tab's "Order number" — shared by every line of one order. */
    orderNumber: text("order_number"),

    /** Every column as the sheet gave it. Never selected by a list query. */
    raw: jsonb("raw").$type<Record<string, string>>().notNull(),
    rowHash: text("row_hash").notNull(),

    /** Whether the row is still in the sheet. Disappearance is a status. */
    status: sheetRowStatusEnum("status").notNull().default("present"),
    lastSeenSyncId: text("last_seen_sync_id"),

    /* ---- order-level. Repeated across an order's lines. ---- */
    orderDate: date("order_date"),
    location: text("location"),
    billingPartyName: text("billing_party_name"),
    deliveryPartyName: text("delivery_party_name"),
    /** Free text, and a concatenation: "Discount 4% - Door Delivery - To Pay". */
    standingInstructions: text("standing_instructions"),
    area: text("area"),
    transporterName: text("transporter_name"),
    /** Who typed the row. A name from the sheet, not a MahekOne account. */
    userName: text("user_name"),
    /** When it was typed, read as a wall clock in Asia/Kolkata. */
    takenAt: timestamp("taken_at", { withTimezone: true }),
    transportationCostPaise: bigint("transportation_cost_paise", { mode: "number" }),
    remark: text("remark"),
    /** The sheet's own "Party Status" — "Pending" on a handful of rows. */
    partyStatus: text("party_status"),

    /* ---------------------------- line-level ---------------------------- */
    description: text("description"),
    cans: integer("cans"),
    boxes: integer("boxes"),
    /** Paise, and per CAN — this tab's Rate is not a line total. */
    ratePaise: bigint("rate_paise", { mode: "number" }),
    /** Basis points. The sheet's Discount is a PERCENTAGE: "4.00%" is 400. */
    discountBp: integer("discount_bp"),
    tallyBillNo: text("tally_bill_no"),
    /** Grams, so a half-kilo survives. The sheet writes kilograms. */
    weightGrams: bigint("weight_grams", { mode: "number" }),

    /* ------------------------------ the rule ------------------------------
     * The two cells the whole import exists for, kept exactly as the sheet
     * spells them — "Ready", "Hold From Office", "Done", "Not Done" — because
     * a status is worth showing to a person in their own words, and because
     * the vocabulary is not fully known and an unrecognised value must survive
     * the round trip rather than being folded into something we do recognise.
     */
    officeStatus: text("office_status"),
    entryStatus: text("entry_status"),
    /**
     * Derived from those two, and the only one anything downstream reads.
     * TRUE means the order is still owed to the customer, so they are held
     * back from order-chasing calls. Indexed with the party name because
     * "which customers have an open line" is the one question asked of this
     * table on every sync.
     */
    open: boolean("open").notNull().default(true),

    /* ------------------------------ matching ------------------------------ */
    matchedCustomerId: text("matched_customer_id").references(() => customers.id, {
      onDelete: "set null",
    }),
    customerMatchStatus: sheetMatchStatusEnum("customer_match_status")
      .notNull()
      .default("pending"),

    issues: jsonb("issues").$type<SheetRowIssue[]>().notNull().default([]),

    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("sheet_taken_order_rows_line_key").on(t.lineKey),
    index("sheet_taken_order_rows_sync_idx").on(t.syncId),
    index("sheet_taken_order_rows_order_idx").on(t.orderNumber),
    /** The hold query: open rows, by party. */
    index("sheet_taken_order_rows_open_idx").on(t.open, t.billingPartyName),
    index("sheet_taken_order_rows_customer_idx").on(t.matchedCustomerId),
    index("sheet_taken_order_rows_date_idx").on(t.orderDate, t.id),
  ],
);

/**
 * The raw landing table for the Activity tab of a defunct prior system
 * ("Mahek EMP 2.0") — a field salesman's visit/call log from before MBOS
 * existed. One row per sheet row, keyed on the sheet's own Activity ID.
 *
 * It started as a one-time backfill and is a live mirror now that the
 * service account can reach the sheet, but nothing here feeds the buying
 * cycle, the queue, `calls` or `mbos_visits` regardless — those engines and
 * that table are owned by the CRM and the live MBOS sync protocol
 * respectively, and neither has a shape (verified GPS, NOT NULL
 * customer/salesman ids) this free-text history can honestly claim. What
 * DOES read a matched row is
 * `timeline_events` — see `lib/field-activity-projection-service.ts` — which
 * is how this reaches a salesman's phone and a customer's shared history
 * without pretending to be either a live visit or a telecaller call.
 */
export const sheetFieldActivityRows = pgTable(
  "sheet_field_activity_rows",
  {
    id: text("id").primaryKey(),
    syncId: text("sync_id")
      .notNull()
      .references(() => sheetSyncRuns.id, { onDelete: "cascade" }),
    /** 1-based row in the sheet, header included. */
    rowNumber: integer("row_number").notNull(),

    /** The sheet's own "Activity ID", e.g. 85E8E144. The idempotency key. */
    activityId: text("activity_id").notNull(),

    /** Every column as the sheet gave it. Never selected by a list query. */
    raw: jsonb("raw").$type<Record<string, string>>().notNull(),
    rowHash: text("row_hash").notNull(),

    status: sheetRowStatusEnum("status").notNull().default("present"),
    lastSeenSyncId: text("last_seen_sync_id"),

    /* ------------------------------ matching ------------------------------
     * Free text on both sides — the sheet named neither a MahekOne account
     * nor a customer id. Nothing here guesses: a name with more than one
     * close candidate is `ambiguous`, not silently resolved to whichever
     * sorts first.
     */
    employeeName: text("employee_name"),
    matchedSalesmanId: text("matched_salesman_id").references(() => users.id, {
      onDelete: "set null",
    }),
    salesmanMatchStatus: sheetMatchStatusEnum("salesman_match_status")
      .notNull()
      .default("pending"),

    customerName: text("customer_name"),
    matchedCustomerId: text("matched_customer_id").references(() => customers.id, {
      onDelete: "set null",
    }),
    customerMatchStatus: sheetMatchStatusEnum("customer_match_status")
      .notNull()
      .default("pending"),
    /** The candidates a match could not choose between, for manual review. */
    matchNote: text("match_note"),

    /*
     * ------------------------------ the visit ------------------------------
     * `visitDate` is nullable like every other best-effort column here — a
     * row with an unreadable date still imports, with an issue naming why,
     * rather than being dropped and losing the other eleven columns with it.
     * Every real row in the data this ships against parses cleanly; this is
     * defence for whatever the live sheet turns out to hold later.
     */
    visitDate: date("visit_date"),
    /** The sheet's "Time Given" — minutes spent at the shop, not a clock time. */
    durationMinutes: integer("duration_minutes"),
    meetingNote: text("meeting_note"),
    issueNote: text("issue_note"),
    /** The sheet's "Remainder Date". Used on 7 of 32,928 rows — kept, not built on. */
    reminderDate: date("reminder_date"),

    /**
     * The sheet's "Mood" column conflates two things: a real mood (Normal,
     * Happy, Angry) and a "Stage 0..7" label from the old app's own customer
     * pipeline, which has no relationship to this app's customer model.
     * `moodRaw` keeps the cell verbatim; `mood` and `stageLabel` are a
     * best-effort split of it, both nullable, neither guessed.
     */
    moodRaw: text("mood_raw"),
    mood: text("mood"),
    stageLabel: text("stage_label"),

    /** "Visit" or "Call". */
    meetingType: text("meeting_type"),
    /** "Follow up", "New Lead", "Payment Collection", … — kept as the sheet spells it. */
    meetingPurpose: text("meeting_purpose"),
    /** Free-text address. No lat/lng in this data — never plotted on the Live map. */
    location: text("location"),

    /**
     * Whether this row has produced its `timeline_events` entry. Belt and
     * braces alongside that table's own natural-key `onConflictDoNothing`: a
     * re-run of the projection should not have to re-derive its own counts
     * from a DB-level no-op.
     */
    timelineEventWritten: boolean("timeline_event_written").notNull().default(false),

    issues: jsonb("issues").$type<SheetRowIssue[]>().notNull().default([]),

    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("sheet_field_activity_rows_activity_id").on(t.activityId),
    index("sheet_field_activity_rows_sync_idx").on(t.syncId),
    index("sheet_field_activity_rows_salesman_idx").on(t.matchedSalesmanId),
    index("sheet_field_activity_rows_customer_idx").on(t.matchedCustomerId),
    index("sheet_field_activity_rows_date_idx").on(t.visitDate, t.id),
    /** Drives the exceptions review: unresolved customer names, cheaply. */
    index("sheet_field_activity_rows_customer_match_idx").on(t.customerMatchStatus),
    /** The projection's own worklist: matched rows not yet written. */
    index("sheet_field_activity_rows_unprojected_idx").on(
      t.customerMatchStatus,
      t.timelineEventWritten,
    ),
  ],
);

/**
 * WHICH ACCOUNT AN OLD-APP SHOP NAME IS, as a person decided it.
 *
 * The old field app (EMP 2.0) named a shop in free text and nothing else, so
 * a sheet row reaches a customer only by its name. The importer links a name
 * on its own only where exactly one account on the book carries that name,
 * spelled the same; everything else is a question for a person. This is the
 * answer, keyed on the FOLDED name (`foldShopName`) because the old app was
 * keyed on the name too — one decision covers every row typed under it, and
 * no sync or re-match overrides it.
 *
 * `customer_id` null is a real answer: "this shop is not on MahekOne".
 */
export const fieldActivityCustomerDecisions = pgTable("field_activity_customer_decisions", {
  nameKey: text("name_key").primaryKey(),
  /** The name as somebody saw it when deciding, for reading back. */
  shownName: text("shown_name").notNull(),
  customerId: text("customer_id").references(() => customers.id, { onDelete: "cascade" }),
  decidedById: text("decided_by_id").references(() => users.id, { onDelete: "set null" }),
  decidedAt: timestamp("decided_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * One row per pin from a third-party field-tracking app the salesmen used to
 * drop a shop's location before MBOS existed — a one-time CSV export, not a
 * live sheet, so this carries none of `sheet_sync_runs`' watermark machinery.
 * There is no ID column in the source, so `rowHash` (the whole raw row) is
 * the only natural key: re-importing an unchanged export is a no-op, and a
 * pin that moved on a later export lands as a second row rather than an
 * update, which is accepted rather than solved.
 *
 * No phone number anywhere in the source, so a row here can never become a
 * `customers` row (`phone` is `NOT NULL`) or an `mbos_leads` row (`mobile` is
 * mandatory in the form the handset sync enforces). What it CAN do is confirm
 * a shop MahekOne already knows about — `customers.gps_lat`/`gps_lng` exist
 * and are normally filled "by standing in it" on an MBOS visit, but the
 * handset app is not built yet, so almost nothing has ever set them. Where
 * `customerMatchStatus` is `matched`, this is exactly that fact, from a
 * different app.
 *
 * `gpsAppliedAt` is separate from the match: matching only decides WHICH
 * customer, and is safe to redo on every import; applying WRITES onto that
 * customer's row and must happen at most once, and must never overwrite a
 * real MBOS fix — the write itself is guarded by `gps_lat is null`, and this
 * column is what tells a re-run it already happened.
 */
export const fieldCustomerPins = pgTable(
  "field_customer_pins",
  {
    id: text("id").primaryKey(),
    rowHash: text("row_hash").notNull(),

    /** Every column as the export gave it. Never selected by a list query. */
    raw: jsonb("raw").$type<Record<string, string>>().notNull(),

    name: text("name").notNull(),
    printAs: text("print_as"),
    locationText: text("location_text"),
    /** Salesman-drawn beat/region name, free text, not normalised here. */
    territory: text("territory"),
    /**
     * The source app's "Industry" cell, kept verbatim — it conflates a real
     * trade category with a lead-pipeline/payment-rating label ("Interested
     * Customer", "Class A (Fast Payment High Sales)"). Split only at render
     * time, in `lib/field-customer-pin-labels.ts` — a stored enum is not a
     * label.
     */
    industryLabel: text("industry_label"),
    /** Geocoded from the coordinate by the source app, not typed by anybody. */
    address: text("address"),

    lat: doublePrecision("lat"),
    lng: doublePrecision("lng"),

    sourceAddedByName: text("source_added_by_name"),
    sourceAddedAt: timestamp("source_added_at", { withTimezone: true }),
    sourceUpdatedByName: text("source_updated_by_name"),
    sourceUpdatedAt: timestamp("source_updated_at", { withTimezone: true }),

    /* ------------------------------ matching ------------------------------
     * Free text on both sides, same discipline as `sheet_field_activity_rows`:
     * more than one close candidate is `ambiguous`, never auto-picked.
     */
    addedByUserId: text("added_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    addedByMatchStatus: sheetMatchStatusEnum("added_by_match_status")
      .notNull()
      .default("pending"),

    matchedCustomerId: text("matched_customer_id").references(() => customers.id, {
      onDelete: "set null",
    }),
    customerMatchStatus: sheetMatchStatusEnum("customer_match_status")
      .notNull()
      .default("pending"),
    /** The candidates a match could not choose between, for manual review. */
    matchNote: text("match_note"),

    /** Null until the apply step has written this pin onto its customer. */
    gpsAppliedAt: timestamp("gps_applied_at", { withTimezone: true }),

    issues: jsonb("issues").$type<SheetRowIssue[]>().notNull().default([]),

    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("field_customer_pins_row_hash_idx").on(t.rowHash),
    index("field_customer_pins_customer_idx").on(t.matchedCustomerId),
    /** Drives the exceptions review: unresolved shop names, cheaply. */
    index("field_customer_pins_customer_match_idx").on(t.customerMatchStatus),
    index("field_customer_pins_added_by_idx").on(t.addedByUserId),
    /** The apply step's own worklist: matched pins not yet written. */
    index("field_customer_pins_unapplied_idx").on(t.customerMatchStatus, t.gpsAppliedAt),
  ],
);

/**
 * The shop master of the same defunct prior system ("Mahek EMP 2.0") — its
 * `Customer Details` tab, and the ONLY place a phone number for these shops
 * exists. The Activity tab (`sheetFieldActivityRows`) has twelve columns and
 * not one of them is a contact detail; the GPS pin export beside it
 * (`fieldCustomerPins`) carries `CustomerPhone1..3` in its raw snapshot and
 * has exactly one of 6,525 filled in. Between the three, this is the tab that
 * makes a shop reachable rather than merely locatable.
 *
 * Staging, like every other sheet landing table here, and for the reason the
 * order sheet learned the hard way: the projection reads this and never writes
 * to it, so what the spreadsheet actually said stays derivable however badly
 * the published side is later mangled.
 *
 * The natural key is the normalised name — the tab has no id column. That is
 * weaker than `sheetFieldActivityRows`' own Activity ID and it is why
 * duplicate names are COUNTED and reported rather than resolved by keeping
 * whichever row was read last.
 */
export const sheetCustomerMasterRows = pgTable(
  "sheet_customer_master_rows",
  {
    id: text("id").primaryKey(),
    syncId: text("sync_id")
      .notNull()
      .references(() => sheetSyncRuns.id, { onDelete: "cascade" }),
    /** 1-based row in the sheet, header included. */
    rowNumber: integer("row_number").notNull(),

    /** Every column as the sheet gave it. Never selected by a list query. */
    raw: jsonb("raw").$type<Record<string, string>>().notNull(),
    rowHash: text("row_hash").notNull(),

    status: sheetRowStatusEnum("status").notNull().default("present"),
    lastSeenSyncId: text("last_seen_sync_id"),

    customerName: text("customer_name").notNull(),
    /** `partyNameKey` of the name — the natural key, and the join to everything. */
    nameKey: text("name_key").notNull(),

    /*
     * The cell as written, and the ten digits read out of it, kept apart.
     * 5,121 of 5,292 rows hold a real Indian mobile; the rest hold something
     * a person has to look at, and throwing away the original string would
     * make "what did the sheet actually say" unanswerable.
     */
    mobileRaw: text("mobile_raw"),
    mobile: text("mobile"),
    altMobile: text("alt_mobile"),

    address: text("address"),
    /** The sheet's "Location" — a town, not a street. `customers.city` reads it. */
    locationText: text("location_text"),
    state: text("state"),

    rating: text("rating"),
    segmentation: text("segmentation"),
    specialInstructions: text("special_instructions"),

    /*
     * The three seats, as NAMES. None of these are resolved to `users` here:
     * the same lesson `customers.salesPersonName` records — most of the people
     * the sheet names have never had a login, and linking only the few that
     * match drops the rest on the floor and makes every screen fall back to
     * whoever ran the import.
     */
    salesPersonName: text("sales_person_name"),
    tagEmployeeName: text("tag_employee_name"),
    backOfficeName: text("back_office_name"),

    /** The old app's own Active/Deactive, verbatim — its casing is inconsistent. */
    sheetStatus: text("sheet_status"),
    deactivationRequest: text("deactivation_request"),
    deactivationRemark: text("deactivation_remark"),

    matchedCustomerId: text("matched_customer_id").references(() => customers.id, {
      onDelete: "set null",
    }),
    customerMatchStatus: sheetMatchStatusEnum("customer_match_status")
      .notNull()
      .default("pending"),
    matchNote: text("match_note"),

    /**
     * What the projection concluded, and the evidence it concluded it from.
     *
     * Kept beside the verdict deliberately. "Why is this shop a lead and that
     * one a customer" is asked months later by somebody looking at one row,
     * and re-running the rule from memory answers a question about today
     * rather than about this row. `resolvedKind` is `lead` or `customer`;
     * `resolvedStatus` is `active` or `deactivated`.
     */
    resolvedKind: text("resolved_kind"),
    resolvedStatus: text("resolved_status"),
    evidence: jsonb("evidence").$type<string[]>().notNull().default([]),

    /**
     * Set once this row has produced or updated its customer. Separate from
     * the match for the reason `fieldCustomerPins.gpsAppliedAt` is separate:
     * matching only decides WHICH customer and is safe to redo on every pass;
     * projecting WRITES onto a row and must happen deliberately.
     */
    projectedCustomerId: text("projected_customer_id").references(() => customers.id, {
      onDelete: "set null",
    }),
    projectedAt: timestamp("projected_at", { withTimezone: true }),

    issues: jsonb("issues").$type<SheetRowIssue[]>().notNull().default([]),

    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("sheet_customer_master_rows_name_key_idx").on(t.nameKey),
    index("sheet_customer_master_rows_sync_idx").on(t.syncId),
    index("sheet_customer_master_rows_mobile_idx").on(t.mobile),
    /** The projection's own worklist: rows that have not yet produced a customer. */
    index("sheet_customer_master_rows_unprojected_idx").on(t.status, t.projectedAt),
  ],
);

/* ═══════════════════════════════════════════════════════ MBOS — field sales
 *
 * The Mahek Business Operating System's field app: a salesman's handset,
 * offline first, syncing into this database. It is another MahekOne app on the
 * same schema — it does not own a customer master, a product catalogue or a
 * ledger, and it must never grow one.
 *
 * Two things are true of every table below and of nothing else here.
 *
 * 1. **The id is the CLIENT's.** A record is created on a handset with no
 *    signal, gets `mbos_<entity>_<uuid>` there, and that id is the primary key
 *    on both sides — the server does not mint a replacement (PROTOCOL.md §1).
 *    It is what lets an offline visit own an offline order that owns an
 *    offline payment, with all three referencing each other before any of them
 *    has ever reached a server.
 * 2. **Two clocks, and they disagree.** `clientCreatedAt` is when the handset
 *    says it happened and `serverCreatedAt` is when we heard about it. A
 *    handset's clock is wrong and its owner can set it, so ordering, conflict
 *    resolution and anything anybody is paid on read the server's (§7).
 *    Keeping only one of the two would either lose the field truth or trust it.
 *
 * `deviceId` rides on every row because "which handset wrote this" is the
 * first question asked of a record that looks wrong.
 * ═══════════════════════════════════════════════════════════════════════════ */

/**
 * The universal MBOS columns, §2.1. A function rather than a constant so each
 * table gets its own column instances — Drizzle mutates them with the table
 * they belong to, and a shared object would bind every table to the first.
 */
function mbosColumns() {
  return {
    /** Minted on the DEVICE. See the note above; never regenerated here. */
    id: text("id").primaryKey(),
    /** What the handset's clock said. Believed for display, never for order. */
    clientCreatedAt: timestamp("client_created_at", { withTimezone: true }),
    serverCreatedAt: timestamp("server_created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    createdById: text("created_by_id"),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    updatedById: text("updated_by_id"),
    /** Which install wrote it. One per handset, from SecureStore. */
    deviceId: text("device_id"),
  };
}

/* ------------------------------------------------------- the shared stream */

/** Which app wrote the event. Deliberately not a role — apps write, people act. */
export const timelineSourceAppEnum = pgEnum("timeline_source_app", ["crm", "mbos", "hrms"]);

/**
 * One chronological stream per customer, written by BOTH apps (brief §1.1).
 *
 * Not prefixed `mbos_`, because it is not MBOS's. A telecaller's call, a
 * salesman's visit, an order, a payment and a complaint are one story about
 * one customer, and the reason this table exists is that the story was
 * previously only assemblable by querying six tables in the right order and
 * knowing all six existed.
 *
 * It is a PROJECTION and it is read-only: entries are written by the module
 * that owns the underlying record, never edited here, and `sourceRecordId`
 * always leads back to the row that is the actual truth. Nothing may be
 * derived from this table that is not already derivable from its sources — a
 * timeline that starts being believed becomes a second ledger.
 */
export const timelineEvents = pgTable(
  "timeline_events",
  {
    id: text("id").primaryKey(),
    customerId: text("customer_id")
      .notNull()
      .references(() => customers.id, { onDelete: "cascade" }),
    /** `visit`, `call`, `order`, `payment`, `complaint`, `sample`, `whatsapp`… */
    eventType: text("event_type").notNull(),
    sourceApp: timelineSourceAppEnum("source_app").notNull(),
    /** The id of the row this describes, in whichever table owns it. */
    sourceRecordId: text("source_record_id"),
    /** When it HAPPENED, not when it was projected. */
    occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull(),
    actorUserId: text("actor_user_id").references(() => users.id),
    /** One line a human reads. Never parsed by anything. */
    summary: text("summary").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    /** The only query this table has: one customer, newest first. */
    index("timeline_events_customer_idx").on(t.customerId, t.occurredAt.desc()),
    index("timeline_events_source_idx").on(t.eventType, t.sourceRecordId),
    /*
     * The natural key: one projection per source row per kind of event.
     *
     * A projection has to be safe to re-run — the backfill of five years of
     * calls is going to be run twice by somebody, and a stream that grew a
     * second copy of every call would be read as the telecaller having rung
     * twice. `source_record_id` null is left alone, because Postgres treats
     * nulls as distinct in a unique index and an event with no source row is
     * not a projection of anything.
     */
    uniqueIndex("timeline_events_natural_key").on(
      t.sourceApp,
      t.eventType,
      t.sourceRecordId,
    ),
  ],
);

/* --------------------------------------------------------------- devices */

/**
 * §2.2 — device binding. One install, bound to one employee.
 *
 * A shared handset is how one salesman's visits get attributed to another, and
 * a lost handset with a live session is a customer book somebody else is
 * carrying. Binding is recorded rather than assumed: `active` false is a
 * device that has been released, and the row stays because "whose phone wrote
 * this record in March" outlives the phone.
 */
/**
 * Whether a push actually arrived — the half of Expo's API nothing used.
 *
 * `send` returns a TICKET per message, and a ticket means "accepted for
 * delivery", not "delivered". The verdict comes later from `getReceipts`,
 * and that is the only place `DeviceNotRegistered` is ever reported: a token
 * that will never work again. Without reading it the token stays on the
 * device row for ever, every send to it is discarded by Expo, and the office
 * sees nothing but success.
 *
 * A WORKLIST, not a log. Written when a message is accepted, DELETED when its
 * receipt says it arrived, and kept with the reason when it did not. So this
 * table holds "pushes not yet confirmed, plus recent failures" — small by
 * construction, and exactly the list somebody wants when they ask why a push
 * never came.
 */
export const mbosPushReceipts = pgTable(
  "mbos_push_receipts",
  {
    id: text("id").primaryKey(),
    /** Expo's ticket id. Null where the send was refused outright — a failure
     *  that never gets a receipt and must not sit waiting for one. */
    ticketId: text("ticket_id"),
    deviceId: text("device_id").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** The notification row it rode on. Nullable: the row is the record and
     *  the push is a courtesy on top of it, never the other way round. */
    notificationId: text("notification_id"),
    /** The token AS IT WAS at send time — invalidation has to know which
     *  string to clear, and the device row may have rotated since. */
    pushToken: text("push_token").notNull(),
    /** `accepted` · `delivered` · `failed`. Text rather than an enum because
     *  Expo's own error vocabulary is theirs to extend, and this codebase has
     *  already been bitten by not being able to use a new enum value in the
     *  migration that adds it. */
    status: text("status").notNull().default("accepted"),
    errorCode: text("error_code"),
    errorDetail: text("error_detail"),
    sentAt: timestamp("sent_at", { withTimezone: true }).notNull().defaultNow(),
    checkedAt: timestamp("checked_at", { withTimezone: true }),
  },
  (t) => [
    index("mbos_push_receipts_pending_idx").on(t.status, t.sentAt),
    index("mbos_push_receipts_user_idx").on(t.userId, t.sentAt),
  ],
);

/**
 * Switches, sentences and banners the office changes on salesmen's phones
 * without a release — `lib/engines/mbos-remote.ts`. Keys are fenced to
 * `feature.`/`menu.`/`text.`/`banner.` by a CHECK, so nothing here can shadow a
 * configuration key, and none can name location or tracking (`0346_mbos_remote`).
 */
export const mbosRemoteItems = pgTable("mbos_remote_items", {
  key: text("key").primaryKey(),
  kind: text("kind").notNull(),
  value: jsonb("value").notNull(),
  audience: jsonb("audience").notNull().default({}),
  enabled: boolean("enabled").notNull().default(true),
  note: text("note").notNull().default(""),
  version: integer("version").notNull().default(1),
  updatedById: text("updated_by_id").references(() => users.id, { onDelete: "set null" }),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const mbosDevices = pgTable(
  "mbos_devices",
  {
    ...mbosColumns(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** The install's own id. Unique — one row per handset, whoever holds it. */
    deviceId: text("device_id").notNull(),
    /** What the handset says it is, for a human reading the list. */
    model: text("model"),
    platform: text("platform"),
    appVersion: text("app_version"),
    /** Any authenticated MBOS request from this device — the handset's heartbeat. */
    lastRequestAt: timestamp("last_request_at", { withTimezone: true }),
    /** The last request that carried `x-mbos-app-version`. Null: this build never says. */
    appVersionReportedAt: timestamp("app_version_reported_at", { withTimezone: true }),
    /** When `appVersion` last moved to a new value — an upgrade landing. */
    appVersionChangedAt: timestamp("app_version_changed_at", { withTimezone: true }),
    /**
     * What the phone last said about the update on offer — the version, how
     * many times he said "Remind me later", what the sheet is waiting on.
     * Sent on every request as `x-mbos-update-state`; read by App releases.
     */
    updateState: jsonb("update_state"),
    updateStateAt: timestamp("update_state_at", { withTimezone: true }),
    boundAt: timestamp("bound_at", { withTimezone: true }).notNull().defaultNow(),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }),
    active: boolean("active").notNull().default(true),
    /** Why it was released, where somebody said. */
    releasedAt: timestamp("released_at", { withTimezone: true }),
    releaseReason: text("release_reason"),
    /**
     * Expo's own push token for this install — not APNs/FCM directly.
     * Requested on the handset after notification permission is granted, and
     * re-sent whenever Expo rotates it, which is why this is set from its own
     * endpoint rather than only at sign-in: the token is not known yet at
     * login time, and can change without a new sign-in.
     */
    pushToken: text("push_token"),
    /**
     * PHONE MINUS SERVER, in milliseconds, as of `clockSkewAt` — from the
     * `x-mbos-clock` header every request carries. A phone whose clock is
     * wrong stamps every fix, punch and visit wrong by the same amount, and the
     * home-time engine corrects by it rather than believing the stamps. NULL is
     * a build too old to send the header.
     */
    clockSkewMs: integer("clock_skew_ms"),
    clockSkewAt: timestamp("clock_skew_at", { withTimezone: true }),
    /*
     * WHAT THE PHONE SAYS ABOUT ITSELF, which is what IMEI used to be wanted
     * for. IMEI and serial are unreadable to an ordinary app since Android 10
     * (READ_PRIVILEGED_PHONE_STATE is for system, carrier and device-owner
     * apps); these are not. `androidId` is stable for this app on this phone
     * until a factory reset. `integrity*` is Google Play Integrity's verdict,
     * verified on the server. See docs/agents/home-time-and-field-integrity.md.
     */
    androidId: text("android_id"),
    manufacturer: text("manufacturer"),
    osVersion: text("os_version"),
    apiLevel: integer("api_level"),
    isEmulator: boolean("is_emulator"),
    devOptionsOn: boolean("dev_options_on"),
    mockAppSeenAt: timestamp("mock_app_seen_at", { withTimezone: true }),
    activityPermission: text("activity_permission"),
    geofenceState: text("geofence_state"),
    integrityVerdict: text("integrity_verdict"),
    integrityDetail: jsonb("integrity_detail").$type<Record<string, unknown>>(),
    integrityAt: timestamp("integrity_at", { withTimezone: true }),
    deviceFactsAt: timestamp("device_facts_at", { withTimezone: true }),
    /**
     * Whether this handset actually got the OS's background location
     * permission — reported by the app itself right after it asks, in
     * `trail.ts`'s `start()`. Null means never reported: an app build from
     * before this existed, or a day that has not opened tracking yet.
     *
     * The difference this answers is not cosmetic. Granted, the OS wakes the
     * app to take a fix with the screen locked. Refused, tracking falls back
     * to a plain JS timer that only ticks while the app is the one on
     * screen — so the trail goes dead the moment the phone locks, for
     * however long the drive to the next shop takes. That is the real gap a
     * manager sees on the Live map, and no sampling interval or map styling
     * closes it: only the salesman turning "Allow all the time" on in his
     * phone's own settings does.
     */
    backgroundLocationGranted: boolean("background_location_granted"),
    /**
     * THE SAME QUESTION, ANSWERED IN THREE WAYS RATHER THAN TWO.
     *
     * `background_location_granted` above is a boolean, and a boolean cannot
     * tell "Allow only while using the app" from "refused outright" — both
     * arrive as `false`, and they send a manager to two different
     * conversations. The first is a salesman who said yes to the wrong dialog
     * and needs walking to one settings screen; the second is somebody who
     * has turned location off for MahekOne entirely.
     *
     * `always` | `while_using` | `denied` | `undetermined` — the OS's own four
     * answers, read from `getForegroundPermissionsAsync` and
     * `getBackgroundPermissionsAsync` together. The old boolean is KEPT and
     * still written: an APK cannot be recalled, so handsets in the field go on
     * reporting only the boolean for as long as they are out there, and the
     * screen has to keep reading it.
     *
     * Null means this build does not report it, which is not the same as
     * `undetermined` — that is the OS saying nobody has been asked yet.
     */
    locationPermission: text("location_permission"),
    /**
     * Whether LOCATION ITSELF is switched on, which is not a permission.
     *
     * A salesman can have granted MahekOne everything and still have the
     * phone's location toggle off — commonly to save battery — and the
     * symptom on the Live map is identical to a refused permission while the
     * fix is completely different. `hasServicesEnabledAsync` is the OS
     * answering about the device rather than about us.
     */
    locationServicesEnabled: boolean("location_services_enabled"),
    /**
     * What the handset was connected by when it last spoke — wifi, cellular,
     * or none at that moment.
     *
     * IT CAN NEVER SAY "THE INTERNET IS OFF". A phone with no connection
     * cannot report that it has no connection, and a column that appeared to
     * answer that question would be believed. Silence is what says it, and
     * silence is measured server-side from `last_seen_at`. This answers the
     * different and still useful question of what he was on when he could
     * reach us — a day spent entirely on cellular in a market lane explains a
     * sparse trail that wifi would not.
     */
    connectionType: text("connection_type"),
    /** 0–100 at `device_state_at`. Never live — see that column. */
    batteryPercent: integer("battery_percent"),
    /** On charge at the same moment: 20% climbing is not 20% falling. */
    batteryCharging: boolean("battery_charging"),
    /**
     * WHETHER THE PHONE'S OWN BATTERY MANAGER WILL LET MBOS KEEP RUNNING.
     *
     * `exempt` or `optimised`, and null for never reported. Every other column
     * on this row answers "was the app allowed to" — the permission, the
     * services toggle, the background grant — and this is the only one that
     * answers "and did the phone let it", which on the handsets this field
     * force actually carries is the question that decides the day.
     *
     * Three live handsets report `tracker_stalled_at` with
     * `location_permission = 'always'`, location services on and the background
     * permission genuinely held. A vivo V2333 on the current build stalled two
     * minutes after check-in with every one of those reading correct. Funtouch
     * kills the foreground service the trail runs in and tells the app nothing,
     * and until this column existed the office could see that a phone had
     * stopped and never why — so a manager rang a salesman and asked him to
     * read out his own settings screen, which is exactly the loop
     * `location_permission` was added to close one layer up.
     *
     * NULL IS NOT "fine". It is iOS, an APK built before the native module, or
     * a ROM that would not answer. The handset omits the field entirely in all
     * three rather than sending a third word, so a report that cannot check
     * leaves a real earlier answer standing instead of erasing it.
     */
    batteryExemption: text("battery_exemption"),
    /** What the phone has answered about notifications. Null: this build cannot say. */
    notificationPermission: text("notification_permission"),
    /**
     * WHEN THE THREE READINGS ABOVE WERE TAKEN, and the reason they are
     * useless without it.
     *
     * There is no such thing as a live battery reading here. The handset
     * speaks when it syncs, so every figure is "at last contact" — minutes
     * old during an open day, and hours or days old outside one. Rendered
     * bare, "8%" reads as now and would have somebody ringing a salesman
     * whose phone charged overnight.
     *
     * It is the same discipline `mbos_activity_locations` keeps for a fix's
     * age and the On-your-way screen keeps for a distance: the reading is
     * evidence, its age is part of it, and the screen prints both or neither.
     */
    deviceStateAt: timestamp("device_state_at", { withTimezone: true }),

    /**
     * WHETHER A CALL WOULD REACH HIM, and what the phone was connected to, as of
     * `device_state_at`. The day's history of the same readings is
     * `mbos_phone_readings`; these are the latest, for the header and the team
     * list. Null: a build too old to say.
     */
    ringerMode: text("ringer_mode"),
    dnd: boolean("dnd"),
    network: text("network"),
    cellGen: text("cell_gen"),
    signalLevel: integer("signal_level"),
    carrier: text("carrier"),

    /**
     * WHETHER THE BACKGROUND MACHINERY IS ACTUALLY RUNNING.
     *
     * Two things keep a handset reporting with the app shut: the location
     * task's own inline flush, and a WorkManager wake-up every fifteen
     * minutes. Both register inside a `try`/`catch` that swallows the
     * failure, and nothing recorded whether either had ever RUN — so a phone
     * where registration threw on first launch was indistinguishable from one
     * syncing perfectly, on the handset and in the office. "It is switched on
     * and nothing reaches the database" could not be answered, because there
     * was never anything to look at.
     */
    backgroundSyncRegistered: boolean("background_sync_registered"),
    /**
     * Stamped from a DURATION the handset sends, not an instant it claims.
     *
     * `deviceStateAt` above is the server's clock on principle — a phone's
     * clock is its owner's to set. That cannot be followed literally here,
     * because when the background task last ran is a fact only the handset
     * holds. Seconds-ago is the way out: it survives a clock wrong by hours
     * and is exposed only to drift across the interval itself.
     */
    backgroundSyncLastRunAt: timestamp("background_sync_last_run_at", { withTimezone: true }),
    /**
     * When the watchdog last caught the tracker accepted and silent.
     *
     * The OS says yes to `startLocationUpdatesAsync` and then delivers
     * nothing, with `backgroundLocationGranted` still reading true. The
     * handset has read that silence for a while and kept the verdict to
     * itself, quietly dropping to the foreground floor — so a manager saw a
     * trail with a hole in it and not that the phone had been killed.
     */
    trackerStalledAt: timestamp("tracker_stalled_at", { withTimezone: true }),
    /**
     * HOW MANY FIXES THE PHONE IS STILL HOLDING.
     *
     * Every position waits in a local queue until the server confirms it, which
     * is why nothing is ever lost to a bad connection — and it means a handset
     * can be perfectly healthy, answering every heartbeat, and sitting on
     * fourteen thousand unsent rows with no screen able to say so. This is the
     * number managers actually want: not "is he tracking" but "is his day going
     * to reach me". A backlog draining is fine; one growing for six hours is a
     * support call.
     *
     * Null means this build does not say, NEVER zero. A phone holding nothing
     * and a phone that cannot tell us are different facts, and drawing the
     * second as "clear" is the reassuring answer on the row that has earned it
     * least. `queuedPositionsAt` is when the count was true, on our clock —
     * a depth with no age reads as "now", which on a handset that last spoke at
     * breakfast would have somebody chasing a queue that has long since
     * drained. A check constraint refuses the count without it.
     */
    queuedPositions: integer("queued_positions"),
    queuedPositionsAt: timestamp("queued_positions_at", { withTimezone: true }),

    /**
     * MBOS'S OWN RECORDER, and the four facts that finally answer "why did
     * this phone go quiet".
     *
     * The trail used to run on `expo-location`'s background task, and in
     * production it stopped: fifty-one silences and 523 minutes lost inside
     * one working day, single gaps of 999 and 498 minutes, on handsets
     * reporting `location_permission = 'always'` with background granted and
     * services on. The cause is one line in that library —
     * `LocationTaskConsumer.maybeStartForegroundService` returns early when no
     * Activity has been foregrounded, so a task restored into a headless
     * process runs with no foreground service and Android 10+ throttles it to
     * a few fixes an hour. The office could see the hole and never what made
     * it.
     *
     * `location_service_running` is whether our own foreground service is up
     * as the handset last knew. `location_service_last_fix_at` is the only
     * evidence it means anything — a service can hold its notification and
     * have a provider that has quietly stopped delivering, which is the second
     * failure and looks identical from every other column.
     *
     * NULL ON ALL FOUR IS A BUILD THAT PREDATES THE SERVICE, which is every
     * handset in the field until somebody installs the next APK, and is never
     * read as "not running". An APK cannot be recalled.
     */
    locationServiceRunning: boolean("location_service_running"),
    /**
     * Stamped from a DURATION the handset sends, like the two marks above it
     * and for the same reason: when the service last took a fix is a fact only
     * the phone holds, and seconds-ago survives a clock that is wrong by hours
     * where an absolute instant would not.
     */
    locationServiceLastFixAt: timestamp("location_service_last_fix_at", {
      withTimezone: true,
    }),
    /**
     * WHEN A BATCH OF THEM WAS LAST ACCEPTED, and it is the only reading on
     * this row taken at OUR end rather than reported by the phone.
     *
     * The recorder can say whether it BELIEVES it is sending — a cadence is
     * set, it holds a credential, the server has not refused that credential,
     * the day is open and the service is up. Every one of those can be true of
     * an uploader that is wedged: a post timing out for ever against a captive
     * proxy, a body the far end keeps refusing for a reason that is not auth.
     * Nothing about that handset looks wrong from any other column, and the
     * app — reading the same belief — leaves the queue to it, so
     * `location_service_buffered` climbs towards its cap with nothing anywhere
     * saying why. This mark is written where the server actually said yes,
     * which is what makes it the one thing that separates the two.
     *
     * Stamped from a DURATION, like the marks around it and for the same
     * reason. NULL is a recorder that has never had a batch taken, which is
     * every handset on a deployment that posts from the app rather than from
     * the service — `mbos.location.serviceUploadEverySeconds` at zero — and is
     * never read as a fault.
     */
    locationServiceLastUploadAt: timestamp("location_service_last_upload_at", {
      withTimezone: true,
    }),
    /**
     * Fixes the recorder is still holding, not yet in the upload queue.
     *
     * It writes to its own store because it runs with the app shut; the app
     * moves them across the next time it is alive. A figure here that is not
     * draining is a phone whose JavaScript has not run for hours — which is a
     * different fault from a phone with no signal, and until this column the
     * two were the same silence.
     */
    locationServiceBuffered: integer("location_service_buffered"),
    /**
     * HOW MANY TIMES TODAY THE RECORDER HAD TO BE STARTED, and it is the
     * single most useful number on this row.
     *
     * One start is the check-in. Twenty is a battery manager killing the
     * tracker twenty times, which no API reports and which every other column
     * can only describe the effects of. Counted on the handset's own local
     * calendar day and rolled over at its midnight — overnight is when a phone
     * is charged and when an OEM's own bookkeeping resets, so yesterday's
     * twenty say nothing about this morning.
     */
    locationServiceStartsToday: integer("location_service_starts_today"),
    /**
     * WHEN THE PLATFORM ITSELF REFUSED TO START IT — a completely different
     * support call from a battery manager killing a running service.
     *
     * Android 12 forbids starting a foreground service from the background
     * outside a short list of exempt moments. A phone that has not been given
     * the battery exemption is refused there BY DESIGN: nothing is being
     * killed, and the fix is one tap on the handset's own Sync screen rather
     * than a trip through an OEM settings tree. `location_service_refusal`
     * carries the platform's own word for it, so a refusal nobody has seen
     * before arrives as itself rather than as a category somebody guessed.
     */
    locationServiceRefusedAt: timestamp("location_service_refused_at", {
      withTimezone: true,
    }),
    locationServiceRefusal: text("location_service_refusal"),

    /**
     * THE OUTBOX ON THE PHONE — records he saved that have not reached us.
     *
     * The office could see only what ARRIVED; an order stuck in a pocket was
     * invisible until it landed. The handset now says how many records it is
     * still holding, how old the oldest is (sent as seconds-ago and stamped
     * here on our clock), and how many of them it has stopped trying on its
     * own. Null means this build does not say, never zero. `outbox_at` is when
     * the count was true; a check constraint refuses the count without it.
     */
    outboxUnsent: integer("outbox_unsent"),
    outboxOldestAt: timestamp("outbox_oldest_at", { withTimezone: true }),
    outboxStuck: integer("outbox_stuck"),
    outboxAt: timestamp("outbox_at", { withTimezone: true }),
    /** The last silent push sent to wake this phone's outbox — the throttle. */
    outboxWokenAt: timestamp("outbox_woken_at", { withTimezone: true }),
    /** The last time the salesman and his manager were told it is still holding work. */
    outboxAlertedAt: timestamp("outbox_alerted_at", { withTimezone: true }),
    /** The last batch the native courier delivered with the app closed. */
    outboxCourierAt: timestamp("outbox_courier_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("mbos_devices_device_key").on(t.deviceId),
    index("mbos_devices_user_idx").on(t.userId, t.active),
    check(
      "mbos_devices_queue_depth_dated",
      sql`${t.queuedPositions} is null or ${t.queuedPositionsAt} is not null`,
    ),
    check(
      "mbos_devices_outbox_dated",
      sql`${t.outboxUnsent} is null or ${t.outboxAt} is not null`,
    ),
  ],
);

/**
 * WHAT WENT WRONG ON A HANDSET, sent up by the handset itself.
 *
 * MBOS recorded no error anywhere. A screen that crashed drew its message on
 * the phone and kept it there; a fatal error outside a render, or one in a
 * background task, left no trace at all. The only report path was a salesman
 * photographing his screen for his manager — which is to say most were never
 * reported, and the ones that were arrived without a build, a screen or a
 * stack. The handset keeps a short list of what it caught and sends it on the
 * next sync; this is where it lands.
 *
 * Append-only, and deliberately not an `mbos*` synced record: nothing goes
 * back down to a phone, and a row is never edited. `client_id` is minted on
 * the handset, so a list sent twice — the request timed out after the insert —
 * is stored once.
 */
export const mbosClientErrors = pgTable(
  "mbos_client_errors",
  {
    id: text("id").primaryKey(),
    clientId: text("client_id").notNull(),
    userId: text("user_id").references(() => users.id, { onDelete: "set null" }),
    deviceId: text("device_id").notNull(),
    appVersion: text("app_version"),
    /** `render` (caught by the error boundary), `fatal` or `error` (the global handler). */
    kind: text("kind").notNull(),
    message: text("message").notNull(),
    stack: text("stack"),
    /** The screen on top when it happened, as the phone's router named it. */
    screen: text("screen"),
    /** The phone's clock. Believed for display only, like every client time. */
    occurredAt: timestamp("occurred_at", { withTimezone: true }),
    receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("mbos_client_errors_client_key").on(t.deviceId, t.clientId),
    index("mbos_client_errors_received_idx").on(t.receivedAt),
  ],
);

/* --------------------------------------------------------- journey planner */

export const mbosJourneyPlanStatusEnum = pgEnum("mbos_journey_plan_status", [
  "draft",
  "active",
  "completed",
  "abandoned",
]);

/**
 * How far a day has got in being AGREED, which is a different axis from how
 * far it has got in being walked.
 *
 * The design's model: the manager proposes a city, the salesman refuses it
 * with a reason or agrees, and once agreed he picks the shops himself —
 * because he is the one who knows whether that market is shut on a Wednesday.
 * Only then is the day planned.
 */
export const mbosPlanDayStateEnum = pgEnum("mbos_plan_day_state", [
  "proposed",
  "refused",
  "agreed",
  "planned",
]);

export const mbosJourneyStopStatusEnum = pgEnum("mbos_journey_stop_status", [
  "planned",
  "visited",
  "skipped",
]);

/** §2.6 — a day's route: which shops, in which order, on which beat. */
export const mbosJourneyPlans = pgTable(
  "mbos_journey_plans",
  {
    ...mbosColumns(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** The day it is FOR. A business date in Asia/Kolkata, never a timestamp. */
    planDate: date("plan_date").notNull(),
    beat: text("beat"),
    area: text("area"),
    status: mbosJourneyPlanStatusEnum("status").notNull().default("draft"),
    /** Set when the salesman actually started walking it. */
    startedAt: timestamp("started_at", { withTimezone: true }),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    /** True once auto-optimise reordered the stops. */
    optimised: boolean("optimised").notNull().default(false),
    estimatedTravelMinutes: integer("estimated_travel_minutes"),
    notes: text("notes"),

    /* ---- the negotiation ----
     *
     * A plan is agreed rather than issued. `dayState` defaults to `planned` so
     * every row that existed before this kept exactly the meaning it had.
     */
    dayState: mbosPlanDayStateEnum("day_state").notNull().default("planned"),
    /** What the manager proposes. A beat is the salesman's own division of it. */
    city: text("city"),
    proposedById: text("proposed_by_id").references(() => users.id),
    proposedAt: timestamp("proposed_at", { withTimezone: true }),
    /** Why he will not walk it. Required by the action that writes a refusal. */
    refusalReason: text("refusal_reason"),
    /**
     * WHO STARTED THIS DAY.
     *
     * This table was built for one direction — the office proposes a city
     * and the salesman answers — and a day he starts himself reaches the
     * same states through a different door. Without a mark saying which,
     * "he went where he was asked" and "he chose it himself" read
     * identically on every screen afterwards, and only one of those is a
     * fact about the office's planning.
     *
     * False by default, which is load-bearing: every row that existed when
     * this arrived was proposed by the office, so it moved nothing. The
     * same reasoning `dayState` shipped with.
     *
     * It does NOT weaken the negotiation. A self-planned day is born
     * `agreed` — there is nobody to agree with — and the manager is told,
     * so the office still sees the whole calendar.
     */
    selfPlanned: boolean("self_planned").notNull().default(false),
    /** What he wants instead. Optional — "not this" is a legitimate answer. */
    counterCity: text("counter_city"),
    /**
     * EVERY CITY the office named for the day, in the order chosen, where it
     * named more than one. `city` stays the PRIMARY city and is always the first
     * of these: the handset hard-filters its shop list by `city` alone, so it
     * must never become a joined string. NULL means "just `city`" — every row
     * that predates this, and every day with a single city.
     */
    cities: text("cities").array(),
    respondedAt: timestamp("responded_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("mbos_journey_plans_user_day_key").on(t.userId, t.planDate),
    index("mbos_journey_plans_date_idx").on(t.planDate),
    index("mbos_journey_plans_state_idx").on(t.dayState, t.planDate),
  ],
);

/** One shop on a plan. `sequence` is the order to walk them in. */
export const mbosJourneyStops = pgTable(
  "mbos_journey_stops",
  {
    ...mbosColumns(),
    planId: text("plan_id")
      .notNull()
      .references(() => mbosJourneyPlans.id, { onDelete: "cascade" }),
    customerId: text("customer_id")
      .notNull()
      .references(() => customers.id, { onDelete: "cascade" }),
    sequence: integer("sequence").notNull(),
    plannedAt: timestamp("planned_at", { withTimezone: true }),
    actualVisitAt: timestamp("actual_visit_at", { withTimezone: true }),
    status: mbosJourneyStopStatusEnum("status").notNull().default("planned"),
    /** Mandatory in the interface when a stop is skipped — the plan is a promise. */
    skipReason: text("skip_reason"),
  },
  (t) => [
    index("mbos_journey_stops_plan_idx").on(t.planId, t.sequence),
    index("mbos_journey_stops_customer_idx").on(t.customerId),
  ],
);

/* --------------------------------------------------------------- samples */

/** §2.11 — where a sample got to. `pending` is an answer, not a gap. */
export const mbosSampleOutcomeEnum = pgEnum("mbos_sample_outcome", [
  "pending",
  "approved",
  "rejected",
  /**
   * §15 — the third answer, and the one the two-value version could not give.
   *
   * "The customer wants to try it again on a different substrate" is neither an
   * approval nor a rejection, and recording it as `pending` loses the fact that
   * a trial actually happened and produced an opinion.
   */
  "more_testing",
]);

/**
 * §15 — where a sample has got to, which is a different question to what the
 * customer thought of it.
 *
 * `trialOutcome` is the verdict and stays null-ish until there is one; this is
 * the journey, and every step of it is a date somebody can be chased about. A
 * sample that was approved three weeks ago and never dispatched is stock nobody
 * gave away and an opportunity nobody took, and with one column it looked
 * identical to a sample under evaluation.
 */
export const mbosSampleStateEnum = pgEnum("mbos_sample_state", [
  "requested",
  "approved",
  "rejected",
  "dispatched",
  "received",
  "trial_done",
  "reviewed",
  "cancelled",
]);

/**
 * A sample handed to a customer, tracked to the order it did or did not
 * become. The point of the table is the last column: a sample nobody followed
 * up is stock given away.
 */
export const mbosSamples = pgTable(
  "mbos_samples",
  {
    ...mbosColumns(),
    customerId: text("customer_id")
      .notNull()
      .references(() => customers.id, { onDelete: "cascade" }),
    salesmanId: text("salesman_id")
      .notNull()
      .references(() => users.id),
    productId: text("product_id").references(() => products.id),
    /** CANS, like every other quantity in MahekOne. See `products`. */
    quantityCans: integer("quantity_cans"),
    requestedDate: date("requested_date"),
    /**
     * WE SENT IT — our own claim, and the first of three.
     *
     * Equal to `deliveredAt` where the salesman handed it over standing in the
     * shop. Two days apart where it went on a lorry, and the gap between them
     * is the only thing that says whether the transport is the problem. One
     * column could not tell a sample in transit from one nobody had picked up.
     */
    dispatchedAt: timestamp("dispatched_at", { withTimezone: true }),
    courierName: text("courier_name"),
    trackingNumber: text("tracking_number"),
    deliveredAt: timestamp("delivered_at", { withTimezone: true }),
    /**
     * THEY CONFIRMED IT — the customer's word, and the third of three.
     *
     * The same discipline `payment_receipts` keeps for money: what we did, what
     * the carrier says and what the other party confirms are three assertions
     * by three parties, and no two are the same fact. §J turns entirely on this
     * one — "sample received Yes/No; if No the follow-up remains pending" — and
     * a single delivery date could never answer it.
     *
     * Null means the follow-up is still open, which is a real answer. It is
     * never defaulted from `deliveredAt`: a default would quietly assert
     * something nobody has asked the customer.
     */
    receivedAt: timestamp("received_at", { withTimezone: true }),
    receivedReportedById: text("received_reported_by_id").references(() => users.id),
    /** Proof of handover — an `attachments` id, never a URL. */
    deliveryPhotoId: text("delivery_photo_id").references(() => attachments.id),
    /**
     * §K — the trial itself, which is what the sample was for.
     *
     * Two dates because the gap between them IS the review window: a trial
     * started and never finished is the commonest way a sample goes quiet, and
     * it is invisible where the only column is an outcome.
     */
    trialStartedAt: timestamp("trial_started_at", { withTimezone: true }),
    trialCompletedAt: timestamp("trial_completed_at", { withTimezone: true }),
    trialOutcome: mbosSampleOutcomeEnum("trial_outcome").notNull().default("pending"),
    /** How the shop found it, in their own words rather than a score. */
    satisfaction: text("satisfaction"),
    /** What else they asked for while we had their attention. */
    additionalRequirement: text("additional_requirement"),
    /**
     * Mandatory on a rejection, enforced in the handler rather than by a check
     * constraint: the column is null on every sample nobody has decided yet,
     * and a constraint would have to encode the outcome as well as the reason.
     */
    rejectionReason: text("rejection_reason"),
    followUpDate: date("follow_up_date"),
    feedbackNotes: text("feedback_notes"),

    /* ---- §15 the lifecycle ----
     *
     * `state` is derived from nothing and set by the person doing the step, so
     * every one of these dates has a name against it in the timeline. The
     * approval itself is an `mbos_approvals` row of type `sample` — this column
     * is the subject's own position, and the two are kept in step by
     * `advanceSample` rather than by anybody writing both.
     */
    state: mbosSampleStateEnum("state").notNull().default("requested"),
    /** §10 — a code from `leads.sampleReasons`. Why the customer wants one. */
    reasonCode: text("reason_code"),
    /** What it is going to be used on. Decides whether the trial means anything. */
    application: text("application"),
    /** The lead this sample belongs to, where it was raised from the funnel. */
    leadStageAtRequest: mbosLeadStageEnum("lead_stage_at_request"),
    approvedAt: timestamp("approved_at", { withTimezone: true }),
    approvedById: text("approved_by_id").references(() => users.id),
    /*
     * `dispatchedAt`, `courierName`, `trackingNumber`, `receivedAt` and
     * `trialCompletedAt` are declared ONCE, above, and the lifecycle reads
     * those. Two teams built §15 at the same time and this block carried a
     * second set of the same five under different names — `courier_docket` for
     * the tracking number, `received_confirmed_at` for the received date, and
     * three exact duplicates. A duplicate key in an object literal is not an
     * error in TypeScript's eyes at the point it matters here: the later
     * declaration simply wins, so half the product wrote one column and half
     * read the other, and a sample dispatched on one screen read as never sent
     * on the next. One column per fact.
     */
    dispatchedById: text("dispatched_by_id").references(() => users.id),
    /** What was promised. `deliveredAt` above is what happened. */
    expectedDeliveryDate: date("expected_delivery_date"),
    /*
     * STEP 1 OF SAMPLE / TRIAL asks two things about the SENDING, and neither is
     * an event. `planned_send_date` is the day somebody INTENDS it to go; it is
     * not `dispatched_at` (it went) and not `expected_delivery_date` (the courier
     * promised it would arrive), and writing it moves the sample nowhere.
     * `sending_mode` is `courier` or `hand_delivery`. Both null on every sample
     * raised before the question existed, and nothing backfills them: a date and
     * a mode invented for an old sample would be an answer nobody gave.
     */
    plannedSendDate: date("planned_send_date"),
    sendingMode: text("sending_mode"),
    reviewedAt: timestamp("reviewed_at", { withTimezone: true }),
    reviewedById: text("reviewed_by_id").references(() => users.id),
    /**
     * §16 — how many times the review has been chased.
     *
     * The ladder is day 2, then 4, then 6, and it does not stop until there is
     * an answer. Stored so the nightly pass knows which rung it is on without
     * counting tasks, and so a screen can say "asked three times" — which is
     * the number that tells a manager to pick the phone up themselves.
     */
    reviewChaseCount: integer("review_chase_count").notNull().default(0),
    lastReviewChaseAt: timestamp("last_review_chase_at", { withTimezone: true }),
    cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
    cancelReason: text("cancel_reason"),
    /**
     * WHICH of the eight, beside the remarks.
     *
     * The point of the list is that it separates three different problems that
     * one free-text column could not tell apart: a product we could not source
     * is a SUPPLY problem, a customer who stopped answering is a CUSTOMER
     * problem, and a price objection is a SALES problem. Management reading
     * "cancelled: 14" needs to know which of the three it is looking at.
     */
    cancelReasonCode: text("cancel_reason_code"),
    /** Set when the trial became a sale. The conversion report is this column. */
    convertedOrderId: text("converted_order_id").references(() => orders.id, {
      onDelete: "set null",
    }),
  },
  (t) => [
    index("mbos_samples_customer_idx").on(t.customerId),
    index("mbos_samples_follow_up_idx").on(t.trialOutcome, t.followUpDate),
  ],
);

/* ---------------------------------------------------------------- visits */

/**
 * §2.4 — what a visit produced. `visited` is the honest answer for a call that
 * produced nothing, and it is kept distinct from `not_available` and `closed`,
 * which are facts about the shop rather than about the sale.
 */
export const mbosVisitOutcomeEnum = pgEnum("mbos_visit_outcome", [
  "visited",
  "order",
  "payment",
  "complaint",
  "sample",
  "not_available",
  "closed",
]);

/**
 * WHAT A SALESMAN SAID ABOUT THE SHOP'S OWN PIN, and what was done about it.
 *
 * Raised only by somebody who was refused a check-in and passed it anyway: he
 * is standing in the shop and the book disagrees, and one of the two is wrong.
 * It is a REQUEST rather than a write, and that is the load-bearing part — the
 * handset can already move a pin through `customer_update`, so letting the
 * override do it directly would mean one override moved the pin to wherever he
 * stood and the radius never refused him again. A manager decides, on the
 * visit's own row, from the check-in fix that is already stored there.
 *
 * Null is the ordinary case: nobody asked.
 */
export const mbosPinCorrectionEnum = pgEnum("mbos_pin_correction", [
  "requested",
  "accepted",
  "rejected",
]);

/**
 * §2.4 — one visit to one shop.
 *
 * Append-only in the protocol's sense: a visit created on two handsets is two
 * visits, never a conflict (PROTOCOL.md §7). Nothing here is edited after the
 * salesman leaves the shop.
 *
 * `verified` and `locationMismatch` are the honest part. A check-in 400 metres
 * from the shop's own pin is not proof of anything — the pin may be wrong, the
 * fix may be poor, the shop may have moved — so the visit is RECORDED with the
 * mismatch beside it and a reason, rather than refused at the door or accepted
 * silently. Refusing it loses the visit; accepting it silently makes every
 * visit worth the same, which is worse.
 */
export const mbosVisits = pgTable(
  "mbos_visits",
  {
    ...mbosColumns(),
    customerId: text("customer_id")
      .notNull()
      .references(() => customers.id, { onDelete: "cascade" }),
    salesmanId: text("salesman_id")
      .notNull()
      .references(() => users.id),

    /* ---- where and when, both ends ---- */
    checkInLat: doublePrecision("check_in_lat"),
    checkInLng: doublePrecision("check_in_lng"),
    checkInAccuracyM: integer("check_in_accuracy_m"),
    checkInAt: timestamp("check_in_at", { withTimezone: true }),
    checkOutLat: doublePrecision("check_out_lat"),
    checkOutLng: doublePrecision("check_out_lng"),
    checkOutAccuracyM: integer("check_out_accuracy_m"),
    checkOutAt: timestamp("check_out_at", { withTimezone: true }),
    /**
     * Derived from the two timestamps and stored, because a visit synced
     * without its check-out — the salesman walked out of signal — still has a
     * duration the handset measured. Null means the visit never closed.
     */
    durationSeconds: integer("duration_seconds"),

    /* ---- what was captured. All three are `attachments` ids. ---- */
    shopPhotoId: text("shop_photo_id").references(() => attachments.id),
    custPhotoId: text("cust_photo_id").references(() => attachments.id),
    voiceNoteId: text("voice_note_id").references(() => attachments.id),
    /**
     * The voice note as text. `transcriptIsAi` says a machine wrote it, and it
     * is a separate column rather than a convention in the text because a
     * report that reaches a manager has to say whose words it is — the brief's
     * rule that AI-generated content affecting a customer record is tagged.
     */
    transcript: text("transcript"),
    transcriptIsAi: boolean("transcript_is_ai").notNull().default(false),

    outcome: mbosVisitOutcomeEnum("outcome").notNull().default("visited"),
    notes: text("notes"),

    /* ---- what the visit produced, in the tables that own those things ---- */
    linkedOrderId: text("linked_order_id").references(() => orders.id, {
      onDelete: "set null",
    }),
    linkedPaymentId: text("linked_payment_id").references(() => paymentReceipts.id, {
      onDelete: "set null",
    }),
    linkedComplaintId: text("linked_complaint_id").references(() => complaints.id, {
      onDelete: "set null",
    }),
    linkedSampleId: text("linked_sample_id").references(() => mbosSamples.id, {
      onDelete: "set null",
    }),
    nextFollowUpDate: date("next_follow_up_date"),

    /* ---- against the plan ---- */
    journeyPlanStopId: text("journey_plan_stop_id").references(() => mbosJourneyStops.id, {
      onDelete: "set null",
    }),
    wasPlanned: boolean("was_planned").notNull().default(false),
    /** Why an unplanned shop was visited. Asked for, not inferred. */
    deviationReason: text("deviation_reason"),

    /* ---- verification ---- */
    locationMismatch: boolean("location_mismatch").notNull().default(false),
    verified: boolean("verified").notNull().default(false),
    /** The sentence a manager reads: poor fix, no customer pin, too far. */
    unverifiedReason: text("unverified_reason"),
    /**
     * Metres between the check-in fix and the shop's own pin, whatever the
     * outcome. `handleVisit` already computes this to decide `verified` and
     * `locationMismatch`, and used to discard the number once it had folded
     * it into `unverifiedReason`'s sentence — so a manager screen could only
     * ever show that distance as PROSE, and only for the visits that failed
     * verification. Null wherever there was nothing to check against (no
     * fix, poor accuracy, no shop pin) — see `unverifiedReason` for why.
     */
    distanceFromShopM: integer("distance_from_shop_m"),
    /** A manager overriding a mismatch — the visit still happened. */
    acceptedAt: timestamp("accepted_at", { withTimezone: true }),
    acceptedById: text("accepted_by_id"),

    /* ---- the check-in gate, and the way past it ---- */
    /**
     * HIS OWN WORDS, given before a refused check-in was allowed through.
     *
     * Its own column rather than folded into `unverifiedReason`, for the same
     * reason `deviationReason` and `distanceFromShopM` have theirs: the server
     * composes a sentence out of this and a manager screen would otherwise be
     * able to show what the salesman actually wrote only as prose, and only
     * ever inside somebody else's sentence.
     *
     * Null means the check-in was never refused — which is every visit logged
     * before the radius became a gate, and most of them after.
     */
    checkInOverrideReason: text("check_in_override_reason"),
    /**
     * "The pin is wrong, move it to where I stood." Null means nobody asked.
     *
     * There is deliberately no second pair of coordinates here: what he is
     * proposing IS `checkInLat`/`checkInLng` on this very row, and a stored
     * copy of two numbers already in the record is a copy that can disagree
     * with it.
     */
    pinCorrection: mbosPinCorrectionEnum("pin_correction"),
    pinCorrectionDecidedAt: timestamp("pin_correction_decided_at", {
      withTimezone: true,
    }),
    pinCorrectionDecidedById: text("pin_correction_decided_by_id"),
  },
  (t) => [
    index("mbos_visits_customer_idx").on(t.customerId, t.checkInAt.desc()),
    index("mbos_visits_salesman_idx").on(t.salesmanId, t.checkInAt.desc()),
    index("mbos_visits_unverified_idx").on(t.verified, t.checkInAt),
  ],
);

/* ----------------------------------------------------------------- leads */

/*
 * `mbos_leads` USED TO BE HERE and it is gone.
 *
 * It was the second table for one noun — the CRM had `kind = 'lead'` with no
 * ladder, the handset had a ladder in a table of its own — and the ONE LEAD
 * consolidation moved every column of it onto `customers` as `lead_*`. What it
 * left behind was the table itself, referenced by nothing but the seed's
 * truncate list, under a doc comment still describing the two-table world it
 * had just stopped being. A dead table with living prose above it is worse than
 * either, because the prose is what the next person reads.
 *
 * The funnel's own tables are below. They hang off `customers`, like the
 * columns do.
 */

/**
 * §5, §10, §25, §26 — every move up, down or out of the ladder, one row each.
 *
 * This is the audit AND the timeline's source, and it is the only place a
 * reason code is stored. A stage on the customer row answers "where is it now";
 * nothing but this answers "how did it get here", which is the question asked
 * of a lead that has been sitting at Prospect for two months.
 *
 * It is append-only. A transition recorded wrongly is corrected by a further
 * transition, never by an edit — the same rule `calls.next_step_*` follows, and
 * for the same reason: this records what somebody decided on a day, and a
 * rewrite destroys the question rather than answering it.
 */
export const leadStageTransitions = pgTable(
  "lead_stage_transitions",
  {
    id: text("id").primaryKey(),
    customerId: text("customer_id")
      .notNull()
      .references(() => customers.id, { onDelete: "cascade" }),
    /** Null on the first row: a lead created at Suspect came from nowhere. */
    fromStage: mbosLeadStageEnum("from_stage"),
    toStage: mbosLeadStageEnum("to_stage").notNull(),
    salesType: leadSalesTypeEnum("sales_type"),
    kind: leadTransitionKindEnum("kind").notNull().default("passed"),
    /**
     * A code from the matching list in `lib/config/registry.ts` — never the
     * label. The lists are editable, and a stored label stops resolving the day
     * somebody rewords one.
     */
    reasonCode: text("reason_code"),
    /** What the person typed beside the code, where they typed anything. */
    note: text("note"),
    /**
     * §28 — what was still missing when a manager moved it anyway.
     *
     * Only ever set on an `overridden` row. It is the list of condition ids the
     * gate was refusing on, kept because "who let this through and what were
     * they ignoring" is the whole point of allowing an override at all.
     */
    overriddenConditions: jsonb("overridden_conditions").$type<string[]>().notNull().default([]),
    /**
     * THE RUNGS A SALES MANAGER SKIPPED, on a `skipped` move and null on every
     * other. Kept apart from `overridden_conditions` on purpose: that column
     * says which gate CONDITIONS were passed while shut, and the override
     * reports count it; this says which RUNGS were not climbed, and nothing
     * was passed while shut.
     */
    skippedStages: jsonb("skipped_stages").$type<string[]>(),
    actorId: text("actor_id").references(() => users.id),
    /** Which hat allowed it. Null means not recorded, never "no role". */
    actorRole: text("actor_role"),
    /** And which app it was worn in — see `audit_log.actor_app`. */
    actorApp: text("actor_app"),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    /* The record page reads this newest-first, and a tiebreaker is not
       optional: several transitions of one lead share a second. */
    index("lead_stage_transitions_customer_idx").on(t.customerId, t.at, t.id),
    index("lead_stage_transitions_stage_idx").on(t.toStage, t.at),
  ],
);

/**
 * A REQUEST TO MAKE A LOST LEAD PERMANENTLY DEAD, and what became of it.
 *
 * One row per ask, kept for ever: a rejected request stays in the history and
 * the employee may ask again, so the table is a log and never a flag on the
 * lead. The approver is RESOLVED AND STORED at submission from the Org Chart
 * (`users.employee_id` → `employee_reporting.manager_id` → that employee's
 * linked user) and is the only person who may decide it; nobody is ever
 * substituted if they are away, and a request that cannot be routed is not
 * written at all.
 *
 * The rules are also held by the database (migration 0189) because the actions
 * are not the only writers: one pending request per lead (partial unique
 * index), no self-approval, only the stored approver may decide, and only a
 * Lost lead may be asked about.
 */
export const leadDeadRequests = pgTable(
  "lead_dead_requests",
  {
    id: text("id").primaryKey(),
    customerId: text("customer_id")
      .notNull()
      .references(() => customers.id),
    requestedById: text("requested_by_id")
      .notNull()
      .references(() => users.id),
    requestedAt: timestamp("requested_at", { withTimezone: true }).notNull().defaultNow(),
    /** A code from `leads.deadReasons`. */
    reasonCode: text("reason_code").notNull(),
    note: text("note"),
    /** Resolved from the Org Chart at submission and never re-routed. */
    approverId: text("approver_id")
      .notNull()
      .references(() => users.id),
    requesterEmployeeId: text("requester_employee_id"),
    approverEmployeeId: text("approver_employee_id"),
    /** `pending` · `approved` · `rejected` · `withdrawn` (by the person who asked, before a decision). */
    state: text("state").notNull().default("pending"),
    /** Whoever closed it: the approver for approved / rejected, the requester for withdrawn. */
    decidedById: text("decided_by_id").references(() => users.id),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    /** Mandatory on a rejection. */
    decisionNote: text("decision_note"),
    /** The Lost reason and the rung it was lost from, as they stood when asked. */
    lostReasonAtRequest: text("lost_reason_at_request"),
    lostFromStageAtRequest: text("lost_from_stage_at_request"),
  },
  (t) => [
    uniqueIndex("lead_dead_requests_one_pending_key")
      .on(t.customerId)
      .where(sql`state = 'pending'`),
    index("lead_dead_requests_approver_idx").on(t.approverId, t.state, t.requestedAt),
    index("lead_dead_requests_customer_idx").on(t.customerId, t.requestedAt),
  ],
);


/**
 * §23 — the distributor's own salesman. Rahul, in the spec's example.
 *
 * Deliberately NOT a `users` row. He works for the distributor, he has no
 * MahekOne login, he will never sign in, and giving him one would put him in
 * every person picker in the product. He is a fact about how a shop is served,
 * which is the same kind of fact `sales_person_name` already is.
 */
export const distributorSalesmen = pgTable(
  "distributor_salesmen",
  {
    id: text("id").primaryKey(),
    /** The distributor he works for — an account we invoice. */
    distributorCustomerId: text("distributor_customer_id")
      .notNull()
      .references(() => customers.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    mobile: text("mobile"),
    territory: text("territory"),
    /** Left rather than deleted: which shops he served is still history. */
    active: boolean("active").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    createdById: text("created_by_id").references(() => users.id),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    updatedById: text("updated_by_id").references(() => users.id),
  },
  (t) => [
    index("distributor_salesmen_distributor_idx").on(t.distributorCustomerId, t.active),
  ],
);

/**
 * §11 — the thirty conditions a distributor answers that a shop does not.
 *
 * Its own table rather than more `lead_*` columns, because not one of these is
 * true of a shop and thirty always-null columns on 5,292 customers is a table
 * nobody can read. One row per candidate, created when the lead picks the
 * distributor ladder.
 *
 * The five groups are the spec's own: legal, distribution capability,
 * commercial capability, territory and commitment. `lib/engines/lead-gates.ts`
 * is what decides which of them a stage needs — this table only holds answers.
 */
export const distributorProfiles = pgTable(
  "distributor_profiles",
  {
    id: text("id").primaryKey(),
    customerId: text("customer_id")
      .notNull()
      .references(() => customers.id, { onDelete: "cascade" }),

    /* business and legal */
    gstVerified: boolean("gst_verified").notNull().default(false),
    panNumber: text("pan_number"),
    panVerified: boolean("pan_verified").notNull().default(false),
    businessAddressVerified: boolean("business_address_verified").notNull().default(false),
    businessType: text("business_type"),
    yearsInBusiness: integer("years_in_business"),
    decisionMaker: text("decision_maker"),

    /* distribution capability
     *
     * `hasDealerNetwork` and `hasWarehouse` are NULLABLE, unlike the four
     * verification flags above them, and the difference is the whole point: a
     * verification is a task somebody completes, so `false` honestly means "not
     * done yet" and the gate is right to hold out for `true`. These two are
     * FACTS about the distributor, and "no, they have no godown" is a complete
     * answer that a gate demanding `true` can never accept — a candidate
     * without one could never be appointed, and the only way through the form
     * was to lie on it. Null is unanswered; either boolean is an answer.
     */
    hasDealerNetwork: boolean("has_dealer_network"),
    activeDealerCount: integer("active_dealer_count"),
    territoryCovered: text("territory_covered"),
    citiesCovered: text("cities_covered"),
    salesTeamSize: integer("sales_team_size"),
    deliveryCapability: text("delivery_capability"),
    hasWarehouse: boolean("has_warehouse"),
    /** Litres. The unit every capacity in MahekOne is measured in. */
    storageCapacityLitres: doublePrecision("storage_capacity_litres"),

    /* commercial capability */
    productPortfolio: text("product_portfolio"),
    competitorBrands: text("competitor_brands"),
    /** Paise, like every other money column here. */
    monthlyPotentialPaise: bigint("monthly_potential_paise", { mode: "number" }),
    initialOrderPotentialPaise: bigint("initial_order_potential_paise", { mode: "number" }),
    investmentCapacityPaise: bigint("investment_capacity_paise", { mode: "number" }),
    expectedMonthlyPurchasePaise: bigint("expected_monthly_purchase_paise", { mode: "number" }),
    creditDaysRequired: integer("credit_days_required"),
    creditLimitRequiredPaise: bigint("credit_limit_required_paise", { mode: "number" }),

    /* territory */
    proposedTerritory: text("proposed_territory"),
    existingDistributorChecked: boolean("existing_distributor_checked").notNull().default(false),
    territoryConflict: boolean("territory_conflict"),
    territoryConflictNote: text("territory_conflict_note"),
    exclusivityRequested: boolean("exclusivity_requested"),

    /* commitment */
    initialStockCommitmentPaise: bigint("initial_stock_commitment_paise", { mode: "number" }),
    monthlyPurchaseCommitmentPaise: bigint("monthly_purchase_commitment_paise", { mode: "number" }),
    dealerDevelopmentCommitment: text("dealer_development_commitment"),
    expectedStartDate: date("expected_start_date"),

    /* ---- §12 the commercial terms, which are what force the second step ----
     *
     * Any of these three set to something out of the ordinary routes the
     * approval to management rather than stopping at the sales manager. The
     * routing decision itself is in `lib/engines/lead-gates.ts`; these are the
     * numbers it reads.
     */
    specialDiscountPercent: doublePrecision("special_discount_percent"),
    agreedCreditLimitPaise: bigint("agreed_credit_limit_paise", { mode: "number" }),
    exclusivityGranted: boolean("exclusivity_granted"),
    commercialTermsNote: text("commercial_terms_note"),
    commercialTermsAgreedAt: timestamp("commercial_terms_agreed_at", { withTimezone: true }),

    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    createdById: text("created_by_id").references(() => users.id),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    updatedById: text("updated_by_id").references(() => users.id),
  },
  (t) => [
    /* One profile per candidate. A second is a double-submit, not a second
       application, and two would let two screens disagree about one answer. */
    uniqueIndex("distributor_profiles_customer_key").on(t.customerId),
  ],
);

/**
 * §16 — what the customer actually said about the sample.
 *
 * Seven answers rather than one free-text box, because the whole point of the
 * trial is the comparison, and "good" written in a notes field cannot be read
 * back as "better drying than the competitor, price is the problem". The
 * seventh is still free text, for what the six do not cover.
 *
 * One row per sample. Recorded once by whoever took the review call — a second
 * opinion is a second sample.
 */
export const sampleFeedback = pgTable(
  "sample_feedback",
  {
    id: text("id").primaryKey(),
    sampleId: text("sample_id")
      .notNull()
      .references(() => mbosSamples.id, { onDelete: "cascade" }),
    customerId: text("customer_id")
      .notNull()
      .references(() => customers.id, { onDelete: "cascade" }),
    quality: text("quality"),
    performance: text("performance"),
    application: text("application"),
    drying: text("drying"),
    competitorComparison: text("competitor_comparison"),
    priceFeedback: text("price_feedback"),
    otherComments: text("other_comments"),
    recordedById: text("recorded_by_id").references(() => users.id),
    recordedAt: timestamp("recorded_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("sample_feedback_sample_key").on(t.sampleId),
    index("sample_feedback_customer_idx").on(t.customerId),
  ],
);

/* -------------------------------------------------------------- expenses */

/** §2.9 — what the money went on. Caps are configured per category. */
export const mbosExpenseCategoryEnum = pgEnum("mbos_expense_category", [
  "travel",
  "food",
  "lodging",
  "other",
]);

/**
 * A bundle of expense lines submitted together. The claim is what a manager
 * approves; the lines are what it is made of.
 *
 * There is no `status` column, and that is deliberate — see `mbosApprovals`.
 */
export const mbosExpenseClaims = pgTable(
  "mbos_expense_claims",
  {
    ...mbosColumns(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    periodFrom: date("period_from"),
    periodTo: date("period_to"),
    submittedAt: timestamp("submitted_at", { withTimezone: true }),
    /** Derived cache: the sum of its lines, in paise. Rebuilt, never typed. */
    totalPaise: bigint("total_paise", { mode: "number" }).notNull().default(0),
    note: text("note"),
  },
  (t) => [index("mbos_expense_claims_user_idx").on(t.userId, t.submittedAt)],
);

/** §2.9 — one expense. Unclaimed lines roll into the next claim cycle. */
export const mbosExpenses = pgTable(
  "mbos_expenses",
  {
    ...mbosColumns(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    expenseDate: date("expense_date").notNull(),
    category: mbosExpenseCategoryEnum("category").notNull(),
    amountPaise: bigint("amount_paise", { mode: "number" }).notNull(),
    /** An `attachments` id. Mandatory above `mbos.expenses.billPhotoThresholdPaise`. */
    billPhotoId: text("bill_photo_id").references(() => attachments.id),
    remarks: text("remarks"),
    /** Null until it is bundled into a claim. */
    claimId: text("claim_id").references(() => mbosExpenseClaims.id, {
      onDelete: "set null",
    }),
    /** Set where the expense belongs to an outstation tour. */
    tourId: text("tour_id"),

    /* ------------------------------------------------------------------
     * The policy module.
     *
     * `amountPaise` above is CLAIMED — what the salesman asked for — and it
     * always was, so it is not renamed. Renaming it would have touched six
     * readers for no gain, and the one thing worse than a badly named column
     * is a badly named column that six queries disagree about.
     *
     * `eligiblePaise` is what the policy allows. It is written at submission
     * as a rendering convenience and it is NOT the truth: the truth is
     * re-derived from the stamped policy version, which cannot change, so the
     * two can only ever agree. There is a test saying so.
     * ------------------------------------------------------------------ */

    /** travel | food | lodging | local_transport | other. */
    kind: text("kind"),
    /** `travel_leg` | `expense_day` | `manual` — what produced this line. */
    sourceType: text("source_type"),
    sourceId: text("source_id"),
    expenseDayId: text("expense_day_id"),

    eligiblePaise: bigint("eligible_paise", { mode: "number" }),
    /** Claimed less eligible, never negative. Requirements 35 and 41. */
    excessPaise: bigint("excess_paise", { mode: "number" }),

    /** The resolution this was worked out under. Stamped, never looked up. */
    policyId: text("policy_id"),
    resolvedGrade: text("resolved_grade"),
    resolvedCityClass: text("resolved_city_class"),

    /** Requirement 43 — why he is asking for something outside policy. */
    exceptionReason: text("exception_reason"),

    /* ---- what requirement 47 matches a duplicate on ---- */
    vendorName: text("vendor_name"),
    billNumber: text("bill_number"),
    billDate: date("bill_date"),
    /** A perceptual hash of the bill image, taken on upload. */
    billHash: text("bill_hash"),

    /**
     * Requirement 50 — a locked day is corrected by SUPERSEDING a line, never
     * by editing one. What was submitted stays exactly as it was submitted;
     * the correction is a new row saying what it should have been, and both
     * are readable. Editing in place destroys the only record of what the
     * original claim said.
     */
    supersededById: text("superseded_by_id"),
    supersedesId: text("supersedes_id"),
  },
  (t) => [
    index("mbos_expenses_user_idx").on(t.userId, t.expenseDate),
    index("mbos_expenses_claim_idx").on(t.claimId),
    index("mbos_expenses_day_idx").on(t.expenseDayId),
    index("mbos_expenses_dup_idx").on(t.userId, t.billNumber),
  ],
);

/**
 * A REIMBURSEMENT HANDED OVER — the money that settles what the expense
 * ledger says a salesman is owed.
 *
 * It is paid against a MONTH'S balance, never against one expense: which month
 * (or months) is recorded in `mbosExpensePayoutMonths`, and money for one month
 * never reduces another. Which lines of that month it covered is worked out
 * oldest first by `lib/engines/expense-ledger.ts` on every read, so the
 * per-line "paid" is a reading of these tables and never a second copy.
 *
 * A wrong entry is VOIDED with a reason, never deleted or edited: "we paid
 * ₹4,000 and then took it back" is a fact about his money that the statement
 * must go on showing.
 */
export const mbosExpensePayouts = pgTable(
  "mbos_expense_payouts",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    paidOn: date("paid_on").notNull(),
    amountPaise: bigint("amount_paise", { mode: "number" }).notNull(),
    /** Bank transfer, UPI, cash, with salary … — free text, offered as chips. */
    mode: text("mode"),
    /** UTR, cheque number, payroll month — what finds it in a statement. */
    reference: text("reference"),
    note: text("note"),
    recordedById: text("recorded_by_id").references(() => users.id),
    recordedAt: timestamp("recorded_at", { withTimezone: true }).notNull().defaultNow(),
    voidedAt: timestamp("voided_at", { withTimezone: true }),
    voidedById: text("voided_by_id").references(() => users.id),
    voidReason: text("void_reason"),
  },
  (t) => [index("mbos_expense_payouts_user_idx").on(t.userId, t.paidOn)],
);

/**
 * WHICH MONTH'S EXPENSES a reimbursement settles, and how much of it.
 *
 * The rows of one payout add up to exactly its amount — a deferred constraint
 * trigger (0388) refuses a commit where they do not, so a payment can never be
 * saved without its month. `month` is the first day of the month.
 */
export const mbosExpensePayoutMonths = pgTable(
  "mbos_expense_payout_months",
  {
    payoutId: text("payout_id")
      .notNull()
      .references(() => mbosExpensePayouts.id, { onDelete: "cascade" }),
    month: date("month").notNull(),
    amountPaise: bigint("amount_paise", { mode: "number" }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.payoutId, t.month] })],
);

/* ------------------------------------------------- the expense POLICY */

/**
 * A policy VERSION.
 *
 * The caps this replaces lived in `app_settings` as one current value per
 * category, and that is the storage requirement 6 makes impossible: raising
 * ₹/km from 3.50 to 4.00 there would silently restate every expense ever
 * claimed, because there would be nowhere for the old number to still be.
 *
 * **A published version is IMMUTABLE.** A change is a new version with a new
 * effective-from date; the old one gets an effective-to. That is what makes
 * "old expenses are calculated on the policy applicable on that expense date"
 * a property of the storage rather than a rule somebody has to remember — an
 * old claim re-read through `policyOn()` can only ever get the answer it got
 * the first time, because there is nothing that could have changed.
 *
 * Two published versions may not cover one date. That is an exclusion
 * constraint on the daterange in `0086`, not a check in a service: it is the
 * one invalid state this table can express, and a screen refusing it is a
 * screen somebody eventually bypasses. Drizzle cannot render an exclusion
 * constraint, which is why it lives only in the SQL — the same arrangement the
 * trigram indexes in `0008` and `0013` already have.
 *
 * `sourceAttachmentId` is the PDF, Excel or Word file HR actually issued.
 * Nothing parses it: it is the source of record, so that the rules typed
 * beside it can always be checked against the document they came from.
 */
export const expensePolicyStatusEnum = pgEnum("expense_policy_status", [
  "draft",
  "published",
  "superseded",
  "archived",
]);

export const expensePolicies = pgTable(
  "expense_policies",
  {
    id: text("id").primaryKey(),
    versionNo: integer("version_no").notNull(),
    title: text("title").notNull(),
    status: expensePolicyStatusEnum("status").notNull().default("draft"),
    effectiveFrom: date("effective_from").notNull(),
    /** Null is an open end — the version currently in force. */
    effectiveTo: date("effective_to"),
    /** The document as issued. Never parsed; always readable. */
    sourceAttachmentId: text("source_attachment_id").references(() => attachments.id),
    notes: text("notes"),
    /** A decision, stamped — the same kind of mark as `orders.approved_at`. */
    publishedAt: timestamp("published_at", { withTimezone: true }),
    publishedById: text("published_by_id").references(() => users.id),
    supersededByPolicyId: text("superseded_by_policy_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    createdById: text("created_by_id").references(() => users.id),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    updatedById: text("updated_by_id").references(() => users.id),
  },
  (t) => [
    uniqueIndex("expense_policies_version_key").on(t.versionNo),
    index("expense_policies_effective_idx").on(t.status, t.effectiveFrom),
  ],
);

/**
 * One rule of one policy.
 *
 * `kind` is the closed vocabulary in `lib/engines/expense-policy.ts` and
 * `valueJson` is that kind's own payload, validated per kind on the way in.
 * A general expression language was the alternative and it is a second
 * programming language inside MahekOne: unreviewable, untestable, and one
 * stray character from paying a whole team nothing.
 *
 * **`grade` and `cityClass` are on the RULE, not on an assignment table**, and
 * requirements 7 and 8 are answered here. A real expense policy is one
 * document with a table of hotel limits inside it, not twelve documents — and
 * twelve policies would be twelve places to edit the day the fuel rate moves,
 * eleven of which somebody forgets. Null means "any", the most specific match
 * wins, and a grade outranks a city because grade is a fact about the person
 * while city is a fact about one trip.
 */
export const expensePolicyRules = pgTable(
  "expense_policy_rules",
  {
    id: text("id").primaryKey(),
    policyId: text("policy_id")
      .notNull()
      .references(() => expensePolicies.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    /** `travel_mode:own_bike`, `category:lodging`, `meal:breakfast`, `*`. */
    scopeKey: text("scope_key").notNull().default(""),
    grade: text("grade"),
    cityClass: text("city_class"),
    valueJson: jsonb("value_json").$type<Record<string, unknown>>().notNull(),
    sequence: integer("sequence").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("expense_policy_rules_policy_idx").on(t.policyId, t.kind),
    /* One answer per question. Two rules of one kind at one specificity is an
       ambiguous policy — the engine breaks the tie deterministically because
       it also runs on a handset over whatever came down the wire, but there is
       no reason to let one be STORED. */
    uniqueIndex("expense_policy_rules_key").on(
      t.policyId,
      t.kind,
      t.scopeKey,
      t.grade,
      t.cityClass,
      t.sequence,
    ),
  ],
);

/**
 * A NAMED expense policy — the standard one, or one a salesman is put on
 * instead.
 *
 * `rules` is the engine's own `PolicyRule[]`, saved whole by the editor and
 * read whole by the engine: one list, so what the screen shows and what a day
 * is priced with are the same JSON. Validated on the way in by
 * `checkRules` in `lib/expense-policy-sets.ts`, the same per-kind checks the
 * old builder ran. `revision` moves on every save and is what the editor's
 * "somebody else saved this" check compares.
 *
 * The id doubles as an archived anchor row in `expense_policies`, because
 * `mbos_expense_days.policy_id` references that table (see `ensurePolicyRow`).
 * Exactly one row is `is_standard` (a partial unique index in 0241), and the
 * name is unique case-insensitively (a functional index, so only in SQL).
 */
export const expensePolicySets = pgTable("expense_policy_sets", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  description: text("description"),
  isStandard: boolean("is_standard").notNull().default(false),
  active: boolean("active").notNull().default(true),
  rules: jsonb("rules").$type<unknown[]>().notNull().default([]),
  revision: integer("revision").notNull().default(1),
  clonedFromId: text("cloned_from_id"),
  /** The policy's own written lines, beside the rules. A list of strings. */
  guidelines: jsonb("guidelines").$type<unknown[]>().notNull().default([]),
  /** Which edition of the shipped figures an untouched standard row holds. */
  defaultsVersion: integer("defaults_version").notNull().default(1),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  createdById: text("created_by_id").references(() => users.id),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  updatedById: text("updated_by_id").references(() => users.id),
});

/** Every saved state of a policy — read back on its History tab, restorable. */
export const expensePolicySetRevisions = pgTable(
  "expense_policy_set_revisions",
  {
    id: text("id").primaryKey(),
    setId: text("set_id")
      .notNull()
      .references(() => expensePolicySets.id, { onDelete: "cascade" }),
    revision: integer("revision").notNull(),
    name: text("name").notNull(),
    description: text("description"),
    rules: jsonb("rules").$type<unknown[]>().notNull(),
    guidelines: jsonb("guidelines").$type<unknown[]>().notNull().default([]),
    note: text("note"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    createdById: text("created_by_id").references(() => users.id),
  },
  (t) => [uniqueIndex("expense_policy_set_revisions_key").on(t.setId, t.revision)],
);

/**
 * Who is NOT on the standard policy. No row means standard — so adding a
 * policy moves nobody until somebody is deliberately put on it, and deleting
 * one returns its people to standard by the cascade.
 */
export const expensePolicyAssignments = pgTable(
  "expense_policy_assignments",
  {
    userId: text("user_id")
      .primaryKey()
      .references(() => users.id, { onDelete: "cascade" }),
    setId: text("set_id")
      .notNull()
      .references(() => expensePolicySets.id, { onDelete: "cascade" }),
    assignedAt: timestamp("assigned_at", { withTimezone: true }).notNull().defaultNow(),
    assignedById: text("assigned_by_id").references(() => users.id),
  },
  (t) => [index("expense_policy_assignments_set_idx").on(t.setId)],
);

/**
 * Where a salesman lives, for the expense policy's "away from his hometown".
 * One row per town: a salesman may have SEVERAL hometowns (he lives in one
 * and his family in another, or two towns run into each other), and a day in
 * any of them is a day at home. No row means not set, and the day keeps what
 * the handset recorded.
 */
export const expenseHometowns = pgTable(
  "expense_hometowns",
  {
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  /** The town's name — what the pay rule compares the visited shops' towns against. */
  city: text("city").notNull(),
  /** The city node it was picked as. Null on a town typed before the picker. */
  placeId: text("place_id").references(() => places.id, { onDelete: "set null" }),
  /** The state it was picked under, for drawing the path. */
  state: text("state"),
  setAt: timestamp("set_at", { withTimezone: true }).notNull().defaultNow(),
  setById: text("set_by_id").references(() => users.id),
  },
  (t) => [primaryKey({ columns: [t.userId, t.city] })],
);

/**
 * The grades a policy may name.
 *
 * HRMS holds `employees.position` — free text, typed by HR on the workbook —
 * and `employees.department`, which is the sheet's "Position Type" and reads
 * Sales / Office Staff / Other / Owner. Neither is a grade, and keying
 * reimbursement rates on free text would give four spellings of "ASM" four
 * different hotel limits, silently.
 *
 * So a grade is a row, the mapping from what HR typed is a second row, and
 * exactly one grade is the RESIDUAL — enforced by a partial unique index, the
 * same way the product mix categories are. A person whose position maps to
 * nothing falls to the residual AND is listed as unmapped on the console
 * screen: somebody being paid on a rule nobody chose for them is exactly the
 * row that must not be silent.
 */
export const expenseGrades = pgTable(
  "expense_grades",
  {
    id: text("id").primaryKey(),
    key: text("key").notNull(),
    label: text("label").notNull(),
    sortOrder: integer("sort_order").notNull().default(0),
    isResidual: boolean("is_residual").notNull().default(false),
    active: boolean("active").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("expense_grades_key").on(t.key)],
);

/** What HR typed, normalised, and the grade it means. */
export const expenseGradeMap = pgTable(
  "expense_grade_map",
  {
    id: text("id").primaryKey(),
    /** `employees.position`, lower-cased and squeezed. Stored as matched on. */
    positionNormalised: text("position_normalised").notNull(),
    /** As HR actually wrote it, for a screen to show. */
    positionRaw: text("position_raw"),
    gradeId: text("grade_id")
      .notNull()
      .references(() => expenseGrades.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedById: text("updated_by_id").references(() => users.id),
  },
  (t) => [uniqueIndex("expense_grade_map_position_key").on(t.positionNormalised)],
);

/**
 * Which class of city somebody was in.
 *
 * A rule set with four hundred city names in it is a rule set nobody
 * maintains, and the day a new town is added the salesman there gets no
 * allowance with nothing on any screen saying why. Four classes, and the
 * city → class list is a thing an admin edits.
 *
 * The class is a property of the DESTINATION rather than of the employee's
 * posting: the rules it feeds are a hotel limit and a food allowance, and both
 * are about what things cost where somebody is standing. On a local day the
 * destination is the home city, so one rule resolves both and there is no
 * branch to get wrong.
 */
export const expenseCityClasses = pgTable(
  "expense_city_classes",
  {
    id: text("id").primaryKey(),
    /** Lower-cased and squeezed, matched on. `customers.city` is the source. */
    cityNormalised: text("city_normalised").notNull(),
    cityRaw: text("city_raw"),
    /** `metro` | `tier1` | `tier2` | `other`. Text, so a fifth costs nothing. */
    cityClass: text("city_class").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedById: text("updated_by_id").references(() => users.id),
  },
  (t) => [
    uniqueIndex("expense_city_classes_city_key").on(t.cityNormalised),
    index("expense_city_classes_class_idx").on(t.cityClass),
  ],
);


/* ------------------------------------------------- travel and the day */

/**
 * How somebody got there.
 *
 * A ROW rather than a `pgEnum`, and requirement 3 is why: an admin adds and
 * changes things here without a developer, and "Auto/Local Transport" is
 * plainly the start of a list rather than the end of one. Postgres refuses to
 * USE an enum value in the transaction that adds it and drizzle-kit applies
 * every pending migration in one, so an enum would guarantee a two-deploy
 * dance every time the client names a new mode.
 *
 * `reimbursementKind` is what the policy engine branches on, and it is stored
 * here rather than inferred from the mode's name: `own_bike` is per-kilometre
 * because somebody said so, not because of what it is called.
 */
export const mbosTravelModes = pgTable(
  "mbos_travel_modes",
  {
    id: text("id").primaryKey(),
    key: text("key").notNull(),
    label: text("label").notNull(),
    sortOrder: integer("sort_order").notNull().default(0),
    /** `per_km` | `actuals` | `zero` — which family of policy rule prices it. */
    reimbursementKind: text("reimbursement_kind").notNull(),
    /** Own vehicle: the salesman is asked for a start and end reading. */
    requiresOdometer: boolean("requires_odometer").notNull().default(false),
    /** A ticket: the salesman is asked what it cost and for the ticket. */
    requiresTicket: boolean("requires_ticket").notNull().default(false),
    /**
     * `day` | `leg` | `both` — WHERE this mode is offered.
     *
     * The vehicle is a fact about the SESSION: he punches in on his bike and
     * punches out on it, and asking again at every shop got the same answer
     * eleven times and twenty-two meter photographs for one ride he never got
     * off. Only `public_transport` leaves a question open, because the bus,
     * the auto and the taxi genuinely change leg to leg — it is the day-level
     * umbrella and its children are the `leg` rows.
     *
     * `walking` is the only `both`: it is a way to spend a day and a way to
     * reach the next shop on a day spent on buses.
     */
    scope: text("scope").notNull().default("leg"),
    active: boolean("active").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("mbos_travel_modes_key").on(t.key)],
);

/**
 * One day of one salesman, as far as expenses are concerned.
 *
 * It exists because food cannot be entered — requirement 26 says the meals are
 * worked out from when he left and when he got back, so something has to hold
 * those two times. Everything else it carries follows from being the only row
 * that is per-person-per-day: it is what the daily summary totals, what the
 * EOD submission submits, and what the lock locks.
 *
 * **The policy resolution is STAMPED here, not looked up later.** A person
 * promoted from Executive to ASM would otherwise retroactively change what
 * last year's claims were worth, because the grade is an input to the rules.
 * The eligible arithmetic is still DERIVED — a published policy cannot change,
 * so re-deriving is stable — but the question it is derived from is frozen.
 */
export const mbosExpenseDays = pgTable(
  "mbos_expense_days",
  {
    ...mbosColumns(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    day: date("day").notNull(),

    /* ---- when he was away. Requirement 26 is entirely these two. ---- */
    departedAt: timestamp("departed_at", { withTimezone: true }),
    returnedAt: timestamp("returned_at", { withTimezone: true }),
    /** Requirement 28's condition: the late start is a start FROM HOME. */
    departedFromHometown: boolean("departed_from_hometown").notNull().default(true),

    /* ---- where he went ---- */
    destinationCity: text("destination_city"),
    /** Resolved from `expense_city_classes` and stamped. See the note above. */
    destinationCityClass: text("destination_city_class"),
    /** Requirement 29's window is measured against this. */
    arrivedAtDestinationAt: timestamp("arrived_at_destination_at", { withTimezone: true }),
    /**
     * The first fix inside the destination, where the day's trail covered it.
     * Kept BESIDE the entered time rather than replacing it: the entered time
     * is what the allowance is computed from, because refusing somebody ₹250
     * for a flat battery on an overnight bus is the wrong failure. This is the
     * cross-examination.
     */
    arrivalObservedAt: timestamp("arrival_observed_at", { withTimezone: true }),

    overnight: boolean("overnight").notNull().default(false),
    stayedInHotel: boolean("stayed_in_hotel").notNull().default(false),
    tourId: text("tour_id").references(() => mbosTours.id, { onDelete: "set null" }),

    /* ---- the odometer chain, so a gap in it is visible ---- */
    openingOdometerKm: doublePrecision("opening_odometer_km"),
    closingOdometerKm: doublePrecision("closing_odometer_km"),
    /**
     * Requirement 20's random draw, made in the OFFICE and sent down. A check
     * the handset rolls for itself is a check it can decline to fail.
     */
    odometerPhotoDemanded: boolean("odometer_photo_demanded").notNull().default(false),

    /* ---- the policy this day was worked out under. §1.4 of the plan. ---- */
    policyId: text("policy_id").references(() => expensePolicies.id),
    resolvedGrade: text("resolved_grade"),
    resolvedCityClass: text("resolved_city_class"),

    /* ---- §J, the daily close ---- */
    submittedAt: timestamp("submitted_at", { withTimezone: true }),
    /** What the totals were at submission. A record, never rebuilt. */
    submittedClaimedPaise: bigint("submitted_claimed_paise", { mode: "number" }),
    submittedEligiblePaise: bigint("submitted_eligible_paise", { mode: "number" }),
    lockedAt: timestamp("locked_at", { withTimezone: true }),
    /** Requirement 50 — a correction is authorised, and it says why. */
    reopenedAt: timestamp("reopened_at", { withTimezone: true }),
    reopenedById: text("reopened_by_id").references(() => users.id),
    reopenReason: text("reopen_reason"),
    note: text("note"),
  },
  (t) => [
    uniqueIndex("mbos_expense_days_user_day_key").on(t.userId, t.day),
    index("mbos_expense_days_day_idx").on(t.day),
    index("mbos_expense_days_submitted_idx").on(t.submittedAt),
  ],
);

/**
 * One movement, and the thing requirement 25's ledger is a list of.
 *
 * Deliberately NOT an `mbos_expenses` row with a category of travel. A leg has
 * a from, a to, a mode, three candidate distances, an odometer pair, a photo,
 * a purpose and a customer, and forcing that into a row holding a category and
 * an amount throws all of it away — along with every requirement from 16 to 23
 * and the whole of §K's sales-per-kilometre.
 *
 * **All three distances are kept.** Requirement 19 asks the system to compare
 * GPS against the odometer, which is impossible if only the winner is stored,
 * and requirement 48 asks for abnormal distance against GPS *and* the odometer
 * *and* the person's own history. `chosenMetres` is what the money was paid
 * on; the other two are the evidence that it was right.
 *
 * Metres and integers, for the same reason money is paise: a float of
 * kilometres accumulates error across a day of legs where nobody can see it.
 */
export const mbosTravelLegs = pgTable(
  "mbos_travel_legs",
  {
    ...mbosColumns(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    expenseDayId: text("expense_day_id").references(() => mbosExpenseDays.id, {
      onDelete: "cascade",
    }),
    modeKey: text("mode_key").notNull(),

    /* ---- requirement 21 ---- */
    fromLabel: text("from_label"),
    toLabel: text("to_label"),
    fromLat: doublePrecision("from_lat"),
    fromLng: doublePrecision("from_lng"),
    toLat: doublePrecision("to_lat"),
    toLng: doublePrecision("to_lng"),
    startedAt: timestamp("started_at", { withTimezone: true }),
    endedAt: timestamp("ended_at", { withTimezone: true }),

    /* ---- requirements 22, 23, 55 and 56 ---- */
    purpose: text("purpose"),
    customerId: text("customer_id").references(() => customers.id, { onDelete: "set null" }),
    visitId: text("visit_id").references(() => mbosVisits.id, { onDelete: "set null" }),
    orderId: text("order_id").references(() => orders.id, { onDelete: "set null" }),

    /* ---- the three distances, requirements 16 to 19 ---- */
    gpsMetres: integer("gps_metres"),
    /** `trail` | `straight_line_factored`. Null where nothing measured it. */
    gpsMethod: text("gps_method"),
    gpsFixCount: integer("gps_fix_count"),
    gpsCoveragePct: integer("gps_coverage_pct"),
    /** Only where there is no GPS figure: what was asked and could not answer. */
    gpsReason: text("gps_reason"),
    manualMetres: integer("manual_metres"),
    manualReason: text("manual_reason"),
    odometerStartKm: doublePrecision("odometer_start_km"),
    odometerEndKm: doublePrecision("odometer_end_km"),
    odometerMetres: integer("odometer_metres"),
    /** The meter as he SET OFF. See `odometerEndPhotoId` below. */
    odometerPhotoId: text("odometer_photo_id").references(() => attachments.id),
    /**
     * The meter as he SET OFF, and as he ARRIVED. Two photographs, because one
     * cannot show two readings taken half an hour apart.
     *
     * `odometerPhotoId` is the older column and keeps exactly the meaning it
     * had — a leg logged after the fact on `/travel` types both readings at
     * once and photographs the meter as it stands, which is a picture of the
     * START of the next leg as much as the end of this one. What changes is
     * that a leg opened from "Start visit" can now hold the pair, and the
     * departure reading is the one that matters: by the time anybody thinks to
     * check it, the meter has moved.
     */
    odometerEndPhotoId: text("odometer_end_photo_id").references(() => attachments.id),

    /** What the policy said to pay on, and where it came from. Derived. */
    chosenMetres: integer("chosen_metres"),
    chosenSource: text("chosen_source"),
    /** GPS against the odometer, in basis points. Requirement 19's number. */
    varianceBps: integer("variance_bps"),

    /* ---- a ticket, requirements 11 to 13 ---- */
    ticketAmountPaise: bigint("ticket_amount_paise", { mode: "number" }),
    ticketPhotoId: text("ticket_photo_id").references(() => attachments.id),
    /** A PNR or ticket number. What requirement 47 matches a duplicate on. */
    ticketReference: text("ticket_reference"),

    note: text("note"),
    /**
     * `day_log` | `visit` | `session` — and it decides what may be DEMANDED.
     *
     * A SESSION leg runs from a punch-in to the matching punch-out and carries
     * the two meter readings the day is priced on. It is a leg rather than a
     * pair of columns on the attendance row so the policy engine prices it
     * with everything else: one table, one per-km rule, one figure for the
     * day. It is the strictest of the three — the app is present at both ends,
     * so both readings and both photographs are required.
     *
     * A day-log leg is typed on `/travel` from memory once the journey is
     * over, so the photograph is optional and always will be: refusing to
     * record a journey that already happened only means nobody finds out.
     * A visit leg is opened as he sets off and closed as he arrives, so the
     * app is present at both ends and can insist on the meter being
     * photographed with the reading typed against it — which is the only
     * reason asking at the moment of travelling is worth the two taps.
     */
    origin: text("origin").notNull().default("day_log"),
    /**
     * Movement, recorded, and NOT a second claim for the same kilometres.
     *
     * On an own-vehicle session the money comes from the session leg's own
     * meter pair — one at the punch-in, one at the punch-out. The visits still
     * open legs, because the arrival gate, the navigation and the record of
     * where he actually went all hang off one, and pricing those as well would
     * pay per-km twice over a single ride: once on the meter and once on the
     * GPS trail.
     *
     * The reason is stored ON the row rather than re-derived, because a leg
     * excluded from a claim by a rule nobody can read off the record is how an
     * expense argument becomes unanswerable six weeks later.
     */
    claimExcluded: boolean("claim_excluded").notNull().default(false),
    claimExcludedReason: text("claim_excluded_reason"),
  },
  (t) => [
    index("mbos_travel_legs_user_idx").on(t.userId, t.startedAt.desc()),
    index("mbos_travel_legs_day_idx").on(t.expenseDayId),
    index("mbos_travel_legs_customer_idx").on(t.customerId),
    index("mbos_travel_legs_visit_idx").on(t.visitId),
  ],
);

/**
 * Something on a day worth a person looking at.
 *
 * A table rather than a column on the expense, because the owner's exception
 * dashboard is a list of these (requirement 69), each is resolved on its own
 * (requirement 43), and one day can raise six for different reasons. A flags
 * bitmask would answer "is anything wrong" and nothing else.
 *
 * **An exception routes a claim; it never refuses one.** The money is already
 * spent, and refusing to record it has not saved it — it has only made sure
 * nobody finds out. `severity` decides who decides, and nothing more.
 */
export const mbosExpenseExceptions = pgTable(
  "mbos_expense_exceptions",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    expenseDayId: text("expense_day_id").references(() => mbosExpenseDays.id, {
      onDelete: "cascade",
    }),
    expenseId: text("expense_id").references(() => mbosExpenses.id, { onDelete: "cascade" }),
    travelLegId: text("travel_leg_id").references(() => mbosTravelLegs.id, {
      onDelete: "cascade",
    }),
    kind: text("kind").notNull(),
    /** `info` | `warn` | `block_route`. */
    severity: text("severity").notNull().default("warn"),
    /** The sentence somebody reads, with the numbers already in it. */
    message: text("message").notNull(),
    /** The numbers behind it, so a screen can show the working. */
    detail: jsonb("detail").$type<Record<string, unknown>>().notNull().default({}),
    /** Requirement 43 — what the salesman said when he asked for it anyway. */
    salesmanReason: text("salesman_reason"),
    raisedAt: timestamp("raised_at", { withTimezone: true }).notNull().defaultNow(),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    resolvedById: text("resolved_by_id").references(() => users.id),
    /** `accepted` | `rejected` | `corrected`. */
    resolution: text("resolution"),
    resolutionNote: text("resolution_note"),
  },
  (t) => [
    index("mbos_expense_exceptions_open_idx").on(t.resolvedAt, t.severity),
    index("mbos_expense_exceptions_day_idx").on(t.expenseDayId),
    index("mbos_expense_exceptions_user_idx").on(t.userId, t.raisedAt.desc()),
  ],
);


/* ------------------------------------------------------------ attendance */

/** §2.10 — the day's verdict. Derived from the hours, and overridable by leave. */
export const mbosAttendanceStatusEnum = pgEnum("mbos_attendance_status", [
  "present",
  "half_day",
  "absent",
  "on_leave",
  "holiday",
]);

/**
 * §2.10 — the real attendance system.
 *
 * This is NOT the `attendance` table above, and the two must never be
 * confused. That one is a sign-in log with an unfortunate name: it says
 * somebody opened MahekOne, from home, on a phone, at 2am, and its
 * `signedOutAt` fills in only for the few who press Sign out — so no hours can
 * be derived from a pair of them, and AGENTS.md forbids any screen presenting
 * it as a record of who was at work.
 *
 * Attendance is a check-in system with its own screens and its own rules, and
 * this is it: a deliberate act, with a location, a selfie and a geofence
 * behind it. When the old table is finally renamed to what it is, nothing here
 * changes.
 *
 * `withinGeofence` is recorded rather than enforced. A salesman starting the
 * day at a customer's factory forty kilometres out is doing his job, and a
 * check-in refused at the door is a day's work with no record of it — so the
 * distance is stored, the flag is set, and a manager decides.
 */
export const mbosAttendanceDays = pgTable(
  "mbos_attendance_days",
  {
    ...mbosColumns(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** The business day in Asia/Kolkata. One row per person per day. */
    day: date("day").notNull(),

    checkInAt: timestamp("check_in_at", { withTimezone: true }),
    checkInLat: doublePrecision("check_in_lat"),
    checkInLng: doublePrecision("check_in_lng"),
    checkInAccuracyM: integer("check_in_accuracy_m"),
    /** An `attachments` id — the selfie the check-in captured. */
    checkInSelfieId: text("check_in_selfie_id").references(() => attachments.id),
    checkInAddress: text("check_in_address"),

    checkOutAt: timestamp("check_out_at", { withTimezone: true }),
    checkOutLat: doublePrecision("check_out_lat"),
    checkOutLng: doublePrecision("check_out_lng"),
    checkOutAccuracyM: integer("check_out_accuracy_m"),
    /** An `attachments` id — the selfie the check-OUT captured. */
    checkOutSelfieId: text("check_out_selfie_id").references(() => attachments.id),
    checkOutAddress: text("check_out_address"),

    /**
     * THE DAY'S SESSIONS, and the two marks above are only its ends.
     *
     * `[{ inAt, outAt, inSelfieId, outSelfieId }]`, oldest first, at most one
     * open — the handset's own shape, stored as it arrives. The handset has
     * modelled a day this way since its v2 migration ("a salesman breaks for
     * lunch, or goes home and comes out again for an evening call") and the
     * server had nowhere to put it: a three-session day arrived here as one
     * pair, so 9-to-1 plus 2-to-6 read as nine hours on the record that feeds
     * a payslip, and the office could not see the break at all.
     *
     * It is also the only place N selfies can live. Every check-in and every
     * check-out is photographed, so a day with two breaks carries six — and
     * `checkInSelfieId`/`checkOutSelfieId` beside it are the first and the
     * last of them, mirrors for the screens exactly as the two timestamps are.
     *
     * Stored rather than derived, and NOT a cache: it is what the handset
     * reported, and rebuilding it from the two marks is precisely the loss it
     * exists to stop. `workedSeconds` below is the cache.
     */
    sessions: jsonb("sessions")
      .$type<
        {
          inAt: number;
          outAt: number | null;
          inSelfieId?: string | null;
          outSelfieId?: string | null;
          /** Closed for him, not by him: once by `markMissedCheckouts`, now by the phone at home. */
          autoClosed?: boolean;
          /** Why it was closed for him: `home` (`closeDayAtHome`). */
          closedBy?: "home";
        }[]
      >()
      .notNull()
      .default([]),
    /** True where the day closed itself because nobody checked out. */
    autoCheckedOut: boolean("auto_checked_out").notNull().default(false),
    /** Server-sent punch-out reminders this day has had — see drizzle/0200. */
    punchOutReminders: smallint("punch_out_reminders").notNull().default(0),

    /** Derived cache: seconds between the two marks. Rebuilt, never typed. */
    workedSeconds: integer("worked_seconds"),
    /** Derived from the hours and the half-day threshold, or set by leave. */
    status: mbosAttendanceStatusEnum("status").notNull().default("absent"),

    withinGeofence: boolean("within_geofence"),
    /** Metres from the designated start location, where one is defined. */
    geofenceDistanceM: integer("geofence_distance_m"),

    /** A correction the employee asked for. The decision lives in `mbos_approvals`. */
    regularisationRequested: boolean("regularisation_requested").notNull().default(false),
    regularisationReason: text("regularisation_reason"),

    /**
     * WHETHER THE PHONE COULD SHOW IT WOULD RECORD THE DAY, as it stood when
     * the day opened.
     *
     * The handset refuses to open a day that will not be tracked — a salesman
     * on a vivo checked in at 04:16 and posted not one position, with every
     * permission reading correct and the OEM battery manager quietly killing
     * the service the OS had started. A gate that stops a man working is a
     * support call, and this is how the office answers it.
     *
     * True is a clean start. False is a day that opened anyway: on the claim
     * below, or because a manager has `mbos.location.startOfDayGate` at
     * `warn`. NULL is a build too old to say, which every handset in the field
     * is until it is updated — never read it as an answer.
     */
    setupReady: boolean("setup_ready"),
    /**
     * HE SAID HE HAD DONE THE STEPS NOTHING CAN CHECK — a CLAIM, and no screen
     * may render it as a proof.
     *
     * No Android API reports whether an OEM battery manager will kill a
     * foreground service, so the only evidence available is the man saying he
     * went into the autostart and battery screens and allowed it, followed by
     * a trail either appearing or not. The office holds both halves, and the
     * pairing is the point: a day opened on a claim that then produced no
     * trail is a phone whose owner has pressed the button and is still not
     * being recorded. See `handset-health.ts`.
     */
    setupAcknowledgedAt: timestamp("setup_acknowledged_at", { withTimezone: true }),
    /** What he was still being asked for at the moment he claimed it. */
    setupUnverified: jsonb("setup_unverified").$type<string[]>(),

    /*
     * HOME TIME — what the trail says about the time spent at home while
     * punched in. Every column here is a DERIVED CACHE written by
     * `recomputeHomeTime` from the trail and the approved home pin, except the
     * `homeRestored*` trio (a manager's decision) and `locationDowngraded*`
     * (recorded by the positions route as it happens). The rule is
     * `lib/engines/home-time.ts`; the whole story is
     * docs/agents/home-time-and-field-integrity.md.
     */
    /** The approved pin this day was measured against. */
    homePinId: text("home_pin_id"),
    /** `measured` | `no_pin` | `no_trail` | `leave_or_holiday` | `not_started`. */
    homeMeasured: text("home_measured"),
    /** First proof he left home after punching in. */
    homeLeftAt: timestamp("home_left_at", { withTimezone: true }),
    /** When he got home for the last time, if he did before the day ended. */
    homeBackAt: timestamp("home_back_at", { withTimezone: true }),
    /**
     * An OPEN day the trail shows ended at home: he has been home for at least
     * `mbos.attendance.homeAutoPunchOutMinutes`. The verdict reads the open
     * session as closed here. Never written onto `sessions` — those are the
     * handset's.
     */
    homeClosedAt: timestamp("home_closed_at", { withTimezone: true }),
    homeStartSeconds: integer("home_start_seconds"),
    homeEndSeconds: integer("home_end_seconds"),
    /** What is taken off the hours: each stretch less the grace, summed. */
    homeDeductSeconds: integer("home_deduct_seconds"),
    /** Punched-in time the trail cannot account for (gaps past the limit). */
    homeGapSeconds: integer("home_gap_seconds"),
    furthestFromHomeM: integer("furthest_from_home_m"),
    beyondNearHomeSeconds: integer("beyond_near_home_seconds"),
    /** `went_out` | `stayed_near` | `exempt_beat` | `exempt_person`, or null when not measured. */
    nearHome: text("near_home"),
    nearHomeVisits: integer("near_home_visits"),
    /** The phone's clock error the day was corrected by, phone minus server. */
    clockSkewMs: integer("clock_skew_ms"),
    homeComputedAt: timestamp("home_computed_at", { withTimezone: true }),
    /** A manager counted the home time back. The reason is required. */
    homeRestoredAt: timestamp("home_restored_at", { withTimezone: true }),
    homeRestoredById: text("home_restored_by_id").references(() => users.id),
    homeRestoreReason: text("home_restore_reason"),
    /** The first moment this day the phone reported location weaker than "always". */
    locationDowngradedAt: timestamp("location_downgraded_at", { withTimezone: true }),
    /** What it was downgraded to: `while_using`, `denied`, `undetermined` or `services_off`. */
    locationDowngradedTo: text("location_downgraded_to"),
    /** Derived: the first reading of the day the phone marked as fake, and how many were. */
    mockLocationAt: timestamp("mock_location_at", { withTimezone: true }),
    mockFixes: integer("mock_fixes"),
    /** Derived from Activity Recognition: punched-in time spent still, and in a vehicle. */
    stillSeconds: integer("still_seconds"),
    vehicleSeconds: integer("vehicle_seconds"),
    /** Derived: geofence crossings of the home circle the OS reported that day. */
    homeEvents: integer("home_events"),

    /*
     * HOW A DAY ON AN OUTSTATION TOUR ENDED, as he said at punch-out.
     * `night_halt` (he sleeps in `nightHaltCity`), `overnight` (travelling,
     * the day stays open) or `home` (back home — the tour is over). Null on a
     * day that was not on a tour. See docs/agents/app-ids-and-journeys.md.
     */
    dayEnd: text("day_end"),
    nightHaltCity: text("night_halt_city"),
    tourId: text("tour_id").references(() => mbosTours.id, { onDelete: "set null" }),
  },
  (t) => [
    uniqueIndex("mbos_attendance_days_user_day_key").on(t.userId, t.day),
    index("mbos_attendance_days_day_idx").on(t.day),
  ],
);

/* ----------------------------------------------------------- home pins */

/**
 * WHERE A SALESMAN LIVES, and every proposal to move it.
 *
 * A working day runs from leaving home to getting back to it, so home has to
 * be a fact somebody stood behind. A pin is PROPOSED — by the salesman from
 * the handset, standing at home, or by a manager — and only an APPROVED one is
 * measured against. Moving it is a new proposal, approved again, because a pin
 * moved onto the road outside would turn a morning at home into field time.
 * Nobody approves their own. At most one approved and one pending per person
 * (partial unique indexes in `0383_home_time`).
 */
export const mbosHomePins = pgTable(
  "mbos_home_pins",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    lat: doublePrecision("lat").notNull(),
    lng: doublePrecision("lng").notNull(),
    accuracyM: integer("accuracy_m"),
    landmark: text("landmark"),
    /** `handset` | `manager` | `punch_in_spot`. */
    source: text("source").notNull(),
    /** `pending` | `approved` | `refused` | `replaced` | `withdrawn`. */
    status: text("status").notNull().default("pending"),
    proposedAt: timestamp("proposed_at", { withTimezone: true }).notNull().defaultNow(),
    proposedById: text("proposed_by_id").references(() => users.id),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    decidedById: text("decided_by_id").references(() => users.id),
    decisionNote: text("decision_note"),
    clientCreatedAt: timestamp("client_created_at", { withTimezone: true }),
    deviceId: text("device_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("mbos_home_pins_user_idx").on(t.userId, t.proposedAt)],
);

/** When the office last changed something a person's phone holds. `*` is everybody. */
export const mbosSyncMarks = pgTable("mbos_sync_marks", {
  userId: text("user_id").primaryKey(),
  changedAt: timestamp("changed_at", { withTimezone: true }).notNull().defaultNow(),
  reason: text("reason"),
  nudgedAt: timestamp("nudged_at", { withTimezone: true }),
});

/**
 * THE OS's OWN WORD that he crossed the home circle — Android's Geofencing
 * API, delivered even with the app killed. Evidence beside the trail.
 */
export const mbosHomeEvents = pgTable(
  "mbos_home_events",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    deviceId: text("device_id"),
    pinId: text("pin_id"),
    /** `enter` | `exit` | `dwell`. */
    kind: text("kind").notNull(),
    at: timestamp("at", { withTimezone: true }).notNull(),
    lat: doublePrecision("lat"),
    lng: doublePrecision("lng"),
    accuracyM: integer("accuracy_m"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("mbos_home_events_user_at_idx").on(t.userId, t.at)],
);

/* ------------------------------------------------- the evidence of a day */

/** A selfie at a mark, or a meter at one end of a leg. */
export const mbosEvidenceKindEnum = pgEnum("mbos_evidence_kind", [
  "attendance_selfie",
  "odometer",
]);

export const mbosEvidenceVerdictEnum = pgEnum("mbos_evidence_verdict", [
  "accepted",
  "declined",
]);

/**
 * WHAT A MANAGER MADE OF THE PHOTOGRAPHS A DAY PRODUCED.
 *
 * Every check-in and every check-out is photographed and every leg opened from
 * "Start visit" photographs the meter at both ends with the reading typed
 * against it. All of that has reached the office since those modules shipped
 * and none of it could ever be ANSWERED: the attendance screen drew the
 * selfies, the travel ledger drew a "Photo" pill, and neither had anywhere to
 * put the one thing a person looking at a photograph produces. So a photograph
 * nobody had accepted and a photograph nobody had opened were the same row —
 * on the two records a payslip and a mileage claim are read against.
 *
 * **ONE TABLE FOR TWO KINDS, because it is one act.** A face and a meter are
 * different evidence and the question put to both is the same one: is this
 * what it says it is. Two tables would be two actions, two screens and two
 * answers to "has this day been checked".
 *
 * **THE KEY IS THE MARK, NOT THE ROW.** A day carries six selfies and a leg
 * carries two meters, so keying on the row id alone would collapse them onto
 * one verdict and the first written would win — the same failure
 * `timeline_events` avoids by putting the stage in the source id, spelled the
 * same way here: `att:<dayId>:<session>:in|out` and `leg:<legId>:start|end`.
 *
 * **`reportedKm` IS WRITTEN ONCE AND NEVER AGAIN.** Correcting a reading
 * overwrites what the salesman typed on the leg itself — which is the point,
 * since the leg is what the distance is worked out from — and this column is
 * the only place his original figure survives. Restating it on a second
 * correction would quietly present the office's own first answer as his.
 *
 * **It is NOT a decision about money.** `mbos_approvals` decides the claim and
 * remains the only thing that does. This says whether the evidence under it
 * stood up, which is the question somebody answers BEFORE deciding and which
 * was on no screen in the product.
 */
export const mbosEvidenceReviews = pgTable(
  "mbos_evidence_reviews",
  {
    id: text("id").primaryKey(),
    /** The salesman the evidence belongs to — never the manager deciding. */
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** The business day in Asia/Kolkata, so one screen is one query. */
    day: date("day").notNull(),
    kind: mbosEvidenceKindEnum("kind").notNull(),
    /** The natural key. See the note above; unique across the table. */
    sourceRef: text("source_ref").notNull(),
    /** `mbos_attendance_days` | `mbos_travel_legs`. */
    sourceType: text("source_type").notNull(),
    sourceId: text("source_id").notNull(),
    verdict: mbosEvidenceVerdictEnum("verdict").notNull(),
    /** Required on a decline, by a check constraint and not only by a form. */
    remark: text("remark"),
    /** Odometer only: what the salesman typed, kept for ever. */
    reportedKm: doublePrecision("reported_km"),
    /** Odometer only: what the manager read off the photograph. */
    correctedKm: doublePrecision("corrected_km"),
    decidedById: text("decided_by_id").references(() => users.id),
    decidedAt: timestamp("decided_at", { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("mbos_evidence_reviews_ref_key").on(t.sourceRef),
    index("mbos_evidence_reviews_day_idx").on(t.userId, t.day),
  ],
);

/* ----------------------------------------------------------------- leave */

export const mbosLeaveTypeEnum = pgEnum("mbos_leave_type", [
  "casual",
  "sick",
  "earned",
  "loss_of_pay",
]);

/**
 * §2.11 — a leave request. Whether it was granted is `mbos_approvals`; what is
 * here is what was asked for, and a withdrawal, which is not an approval
 * decision and so has its own two columns.
 */
export const mbosLeaveRequests = pgTable(
  "mbos_leave_requests",
  {
    ...mbosColumns(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    leaveType: mbosLeaveTypeEnum("leave_type").notNull(),
    fromDate: date("from_date").notNull(),
    toDate: date("to_date").notNull(),
    /** A single day taken as a half. Whole days otherwise. */
    halfDay: boolean("half_day").notNull().default(false),
    /**
     * WORKING days spanned, both ends counted — Sundays and `mbos_holidays`
     * excluded. Computed in `handleLeave` from `engines/leave.ts`, never taken
     * from the payload: it is what a balance is debited by, and a number the
     * handset can set is a number somebody can set.
     *
     * This is days ABSENT, not days spent: a half day is one day here with
     * `halfDay` true, and costs half. Whole, because the column is an integer
     * and half of one day is a fact about the day rather than a different
     * quantity of them.
     */
    days: integer("days").notNull().default(0),
    reason: text("reason"),
    cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
    cancelReason: text("cancel_reason"),
  },
  (t) => [
    index("mbos_leave_requests_user_idx").on(t.userId, t.fromDate),
    index("mbos_leave_requests_window_idx").on(t.fromDate, t.toDate),
  ],
);

/**
 * §2.11 — what ONE PERSON is entitled to, where it differs from everybody
 * else's.
 *
 * A row here is an override and nothing else. The ordinary entitlement is
 * `mbos.leave.annualEntitlementDays` in the configuration registry, so a person
 * with no row gets the company's answer — which is the whole reason this table
 * stopped being the source of it. Nothing ever wrote an entitlement: the only
 * code that created a row was the approval path, at zero days, so somebody had
 * a row for a kind of leave only AFTER taking some and it read "-2 of 0 left".
 * The handset builds its list of leave kinds from these, so before anybody had
 * taken any leave the form could offer nothing but loss of pay.
 *
 * **`usedDays` is dead and must not be revived.** It was incremented on
 * approval and decremented by nothing, so a reversed decision left it
 * permanently wrong with no way to rebuild it. What has been spent is derived
 * from the approved requests, in `leaveBalances` — the same shape as
 * outstanding and the buying cycle. The column is left in place rather than
 * dropped because doing so is a migration for no behaviour; it is read by
 * nothing and written by nothing.
 */
export const mbosLeaveBalances = pgTable(
  "mbos_leave_balances",
  {
    ...mbosColumns(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    year: integer("year").notNull(),
    leaveType: mbosLeaveTypeEnum("leave_type").notNull(),
    entitledDays: integer("entitled_days").notNull().default(0),
    usedDays: integer("used_days").notNull().default(0),
  },
  (t) => [
    uniqueIndex("mbos_leave_balances_key").on(t.userId, t.year, t.leaveType),
  ],
);

/* ----------------------------------------------------------------- tours */

/** §2.11 — a multi-day outstation tour, distinct from a daily journey plan. */
/**
 * Which regions a sales manager covers.
 *
 * **No rows means national.** That is the load-bearing part: it is what let
 * this ship without changing the meaning of a single existing grant, and it is
 * the same rule `app_module_access` uses for modules — a permission model that
 * silently narrows what people already hold is one nobody can deploy.
 *
 * `region` is text matching `customers.territory_region`, not a foreign key: a
 * region is whatever the customer master says it is, and a second list would
 * offer the console regions the book does not use.
 */
/**
 * A PERSON'S GEOGRAPHY — which is two people's question, not one.
 *
 * It held the regions a MANAGER oversees, and `managerScope` still reads it for
 * exactly that. A salesman needs the same fact about himself: which cities he
 * works, so his book, his map and his day's picking are bounded to where he
 * actually goes. One table, because it is one idea — two would be two places
 * for "Vidarbha" to be spelled differently.
 *
 * A SALESMAN'S TERRITORY IS A FILTER, NOT A PERMISSION, and the distinction is
 * the important thing in this file. It NARROWS a book he already had:
 * `ASSIGNED_TO_SQL` and the two seats beside it remain the whole of who may see
 * what. Nobody gains sight of another salesman's customer by being allocated a
 * city, and no row here can widen anything.
 *
 * That is worth saying out loud because the two look alike from a distance, and
 * a reader who mistakes this for the security boundary might remove a real
 * check believing it redundant.
 *
 * NO TERRITORY MEANS NO NARROWING. Allocating cities to eight people and
 * forgetting the ninth must not empty her book — that is the failure this
 * codebase already has on record, where reading one seat instead of two gave
 * Seema Roy "queue cleared" on a day she had 195 accounts to work.
 */
export const mbosUserTerritories = pgTable(
  "mbos_user_territories",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /**
     * Which geography this names, because a state and a city are not
     * interchangeable and the column each matches against is different.
     * `region` is the default so every row that existed kept its meaning.
     */
    kind: text("kind").notNull().default("region"),
    /** The value itself — kept as `region` for the column somebody may query. */
    region: text("region").notNull(),
    /**
     * WHAT THIS PLACE SITS INSIDE — a city's state, a beat's city.
     *
     * A territory is a hierarchy and a bare city row cannot express one:
     * "Pune" is a different allocation depending on which state somebody had
     * in mind, and there is an Aurangabad in Maharashtra and another in Bihar.
     *
     * Empty means NOT STATED, which is what every row written before this
     * column means and what the clause goes on reading as "this place wherever
     * it is". Empty rather than null so the key below collapses duplicates —
     * Postgres treats two NULLs as distinct and would let the same place be
     * allocated to one person twice.
     */
    parent: text("parent").notNull().default(""),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    createdById: text("created_by_id"),
  },
  (t) => [
    uniqueIndex("mbos_user_territories_key").on(t.userId, t.kind, t.region, t.parent),
    index("mbos_user_territories_user_idx").on(t.userId, t.kind),
  ],
);

/* ---------------------------------------------------------------------------
 * THE OFFICIAL GEOGRAPHY MASTER — state, district, taluka, and the urban local
 * bodies inside them — and who is allocated which. ADDITIVE: nothing here is
 * read by `territoryClause`, `places` or any shop match, and `mbos_user_territories`
 * is untouched. These tables hold an EMPTY master until a reviewed snapshot is
 * loaded, and the app says so rather than inventing one.
 *
 * `geo_sources` records where every row came from, whether that source is the
 * official LGD or a copy of it, and whether its reuse licence has been verified.
 * A snapshot whose `licence_status` is not `verified` may be loaded for review
 * and is not to be treated as an official dataset.
 *
 * A ULB IS NOT A TALUKA'S CHILD. One urban local body can cover villages in
 * several sub-districts, and one sub-district can hold several ULBs, so the link
 * is `geo_ulb_subdistricts` (many-to-many) and never a parent column.
 * `geo_ulb_districts` holds every district the source puts a ULB in; a ULB there with
 * no row in `geo_ulb_subdistricts` is one the source ties to a district only, and one the source
 * cannot place at all is in `geo_unresolved_records` — nothing is dropped.
 * ------------------------------------------------------------------------- */

export const geoSources = pgTable("geo_sources", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  /** `official` | `community_mirror` | `derived` — never inferred from the name. */
  sourceClass: text("source_class").notNull(),
  url: text("url"),
  /** The date the source says its data is as of. */
  observedOn: date("observed_on"),
  retrievedOn: date("retrieved_on"),
  checksum: text("checksum"),
  /** `unverified` | `verified` | `blocked`. A reuse licence is a decision, not a default. */
  licenceStatus: text("licence_status").notNull().default("unverified"),
  licenceNote: text("licence_note"),
  approvedById: text("approved_by_id"),
  approvedAt: timestamp("approved_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const geoUnits = pgTable(
  "geo_units",
  {
    id: text("id").primaryKey(),
    /** `state` | `district` | `subdistrict`. Text and not an enum, for the reason `places.kind` is. */
    level: text("level").notNull(),
    /** The source's own code, as text — leading zeros and all. */
    lgdCode: text("lgd_code").notNull(),
    version: integer("version"),
    name: text("name").notNull(),
    nameKey: text("name_key").notNull(),
    parentId: text("parent_id").references((): AnyPgColumn => geoUnits.id, { onDelete: "restrict" }),
    census2011Code: text("census_2011_code"),
    /** `State` | `UT`, on a state row only. */
    stateOrUt: text("state_or_ut"),
    sourceId: text("source_id")
      .notNull()
      .references(() => geoSources.id, { onDelete: "restrict" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("geo_units_level_code_key").on(t.level, t.lgdCode),
    index("geo_units_parent_idx").on(t.parentId),
    check("geo_units_level_check", sql`${t.level} in ('state', 'district', 'subdistrict')`),
    check("geo_units_parent_check", sql`(${t.level} = 'state') = (${t.parentId} is null)`),
  ],
);

export const geoLocalBodies = pgTable(
  "geo_local_bodies",
  {
    id: text("id").primaryKey(),
    lgdCode: text("lgd_code").notNull(),
    version: integer("version"),
    /** As the source spells it, trailing dots and all. */
    name: text("name").notNull(),
    nameKey: text("name_key").notNull(),
    nameLocal: text("name_local"),
    /** The source's type code, kept as text and NOT decoded — no legend has been verified. */
    typeCode: text("type_code"),
    /** The type AS THE SOURCE NAMES IT ("Town Panchayat", "Cantonment Board"). A code is not a reliable label across states. */
    typeName: text("type_name"),
    stateUnitId: text("state_unit_id")
      .notNull()
      .references(() => geoUnits.id, { onDelete: "restrict" }),
    census2011Code: text("census_2011_code"),
    sourceId: text("source_id")
      .notNull()
      .references(() => geoSources.id, { onDelete: "restrict" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("geo_local_bodies_code_key").on(t.lgdCode),
    index("geo_local_bodies_state_idx").on(t.stateUnitId),
  ],
);

export const geoUlbSubdistricts = pgTable(
  "geo_ulb_subdistricts",
  {
    ulbId: text("ulb_id")
      .notNull()
      .references(() => geoLocalBodies.id, { onDelete: "cascade" }),
    subdistrictId: text("subdistrict_id")
      .notNull()
      .references(() => geoUnits.id, { onDelete: "restrict" }),
    districtId: text("district_id")
      .notNull()
      .references(() => geoUnits.id, { onDelete: "restrict" }),
    /** How many village rows the source ties this ULB to in this sub-district. */
    villageRows: integer("village_rows").notNull().default(0),
    sourceId: text("source_id")
      .notNull()
      .references(() => geoSources.id, { onDelete: "restrict" }),
  },
  (t) => [
    primaryKey({ columns: [t.ulbId, t.subdistrictId] }),
    index("geo_ulb_subdistricts_sub_idx").on(t.subdistrictId),
  ],
);

export const geoUlbDistricts = pgTable(
  "geo_ulb_districts",
  {
    ulbId: text("ulb_id")
      .notNull()
      .references(() => geoLocalBodies.id, { onDelete: "cascade" }),
    districtId: text("district_id")
      .notNull()
      .references(() => geoUnits.id, { onDelete: "restrict" }),
    sourceId: text("source_id")
      .notNull()
      .references(() => geoSources.id, { onDelete: "restrict" }),
  },
  (t) => [
    primaryKey({ columns: [t.ulbId, t.districtId] }),
    index("geo_ulb_districts_district_idx").on(t.districtId),
  ],
);

/**
 * A flag the source file carried for a local body — kept as written, never resolved
 * here. `unresolved` (no district anywhere), `several_districts` (one row per district
 * the source lists it under) and `cantonment_not_in_first_master`.
 */
export const geoReviewFlags = pgTable(
  "geo_review_flags",
  {
    id: text("id").primaryKey(),
    sourceId: text("source_id")
      .notNull()
      .references(() => geoSources.id, { onDelete: "restrict" }),
    ulbId: text("ulb_id")
      .notNull()
      .references(() => geoLocalBodies.id, { onDelete: "cascade" }),
    districtId: text("district_id").references(() => geoUnits.id, { onDelete: "restrict" }),
    flag: text("flag").notNull(),
    note: text("note"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("geo_review_flags_ulb_idx").on(t.ulbId),
    index("geo_review_flags_source_idx").on(t.sourceId, t.flag),
    check("geo_review_flags_flag_check", sql`${t.flag} in ('unresolved', 'several_districts', 'cantonment_not_in_first_master')`),
  ],
);

/** What the source could not place — kept and shown, never dropped. */
export const geoUnresolvedRecords = pgTable(
  "geo_unresolved_records",
  {
    id: text("id").primaryKey(),
    sourceId: text("source_id")
      .notNull()
      .references(() => geoSources.id, { onDelete: "restrict" }),
    /** `no_coverage` (a ULB with no coverage row) | `orphan_coverage` (a coverage code with no ULB). */
    kind: text("kind").notNull(),
    lgdCode: text("lgd_code").notNull(),
    name: text("name"),
    stateName: text("state_name"),
    note: text("note"),
  },
  (t) => [
    index("geo_unresolved_source_idx").on(t.sourceId, t.kind),
    check("geo_unresolved_kind_check", sql`${t.kind} in ('no_coverage', 'orphan_coverage')`),
  ],
);

/**
 * WHO WORKS WHERE, in the official geography. A SEPARATE table from
 * `mbos_user_territories` on purpose: that one's `kind` is read by the holiday
 * audience, the lead service, the place-tree service and the handset, and a new
 * value in it would be a value each of them has never heard of.
 *
 * A row names exactly one thing: a unit (state, district or sub-district) or a
 * ULB. The partial unique indexes are what make "the same ULB through two
 * talukas" ONE allocation.
 */
export const mbosUserGeoTerritories = pgTable(
  "mbos_user_geo_territories",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** `state` | `district` | `subdistrict` | `ulb` */
    level: text("level").notNull(),
    unitId: text("unit_id").references(() => geoUnits.id, { onDelete: "restrict" }),
    ulbId: text("ulb_id").references(() => geoLocalBodies.id, { onDelete: "restrict" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    createdById: text("created_by_id"),
  },
  (t) => [
    uniqueIndex("mbos_user_geo_territories_unit_key").on(t.userId, t.unitId).where(sql`${t.unitId} is not null`),
    uniqueIndex("mbos_user_geo_territories_ulb_key").on(t.userId, t.ulbId).where(sql`${t.ulbId} is not null`),
    index("mbos_user_geo_territories_user_idx").on(t.userId),
    check("mbos_user_geo_territories_level_check", sql`${t.level} in ('state', 'district', 'subdistrict', 'ulb')`),
    check(
      "mbos_user_geo_territories_one_target_check",
      sql`(${t.level} = 'ulb' and ${t.ulbId} is not null and ${t.unitId} is null) or (${t.level} <> 'ulb' and ${t.unitId} is not null and ${t.ulbId} is null)`,
    ),
  ],
);

export const mbosHolidays = pgTable(
  "mbos_holidays",
  {
    id: text("id").primaryKey(),
    onDate: date("on_date").notNull(),
    name: text("name").notNull(),
    /**
     * The free-text "where" this table used to carry. Kept, read by nothing
     * that decides who is off: a row from before levels existed shows it as
     * "typed as …" so somebody can choose properly. New rows leave it null.
     */
    scope: text("scope"),
    /**
     * WHO IT IS FOR — company · state · district · city · area · people
     * (`HOLIDAY_LEVELS` in `lib/engines/holiday-audience.ts`). Text, not an
     * enum, for the reason `places.kind` gives. `company` is the default so
     * every row that existed went on meaning what the server read it as.
     */
    level: text("level").notNull().default("company"),
    /** National · Festival · Regional · Weekly off · Special. A label only. */
    category: text("category").notNull().default("Festival"),
    /** The `places` ids it covers, for the four place levels. */
    placeIds: jsonb("place_ids").$type<string[]>().notNull().default([]),
    /**
     * "Odisha", "Cuttack, Puri", "3 named people" — written on every save and
     * every rebuild, and what the handset is sent as `scope`. Null is
     * company-wide.
     */
    audienceLabel: text("audience_label"),
    note: text("note"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    createdById: text("created_by_id"),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    updatedById: text("updated_by_id"),
  },
  (t) => [index("mbos_holidays_date_idx").on(t.onDate)],
);

/**
 * A holiday given to, or taken from, ONE person — the allocate and deallocate
 * on the Holidays screen. A decision, so it is a row somebody wrote and never
 * a cache. `exclude` wins over everything (see `holiday-audience.ts`).
 */
export const mbosHolidayAssignments = pgTable(
  "mbos_holiday_assignments",
  {
    id: text("id").primaryKey(),
    holidayId: text("holiday_id")
      .notNull()
      .references(() => mbosHolidays.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** include · exclude */
    mode: text("mode").notNull(),
    reason: text("reason"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    createdById: text("created_by_id"),
  },
  (t) => [
    uniqueIndex("mbos_holiday_assignments_key").on(t.holidayId, t.userId),
    index("mbos_holiday_assignments_user_idx").on(t.userId),
  ],
);

/**
 * WHO A NON-COMPANY HOLIDAY REACHES, resolved. A CACHE, rebuilt by
 * `rebuildHolidayMembers` after every holiday, assignment or territory write
 * and hourly — so the attendance verdict, leave and the handset can ask "is
 * this his day off" with a join instead of re-deriving place matching in SQL.
 * Company-wide holidays are not listed here: they reach everybody not
 * excluded, which `holidayAppliesSql` says directly.
 */
export const mbosHolidayMembers = pgTable(
  "mbos_holiday_members",
  {
    holidayId: text("holiday_id")
      .notNull()
      .references(() => mbosHolidays.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** "Odisha", "Named" — why, joined with " · ". */
    reason: text("reason").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.holidayId, t.userId] }),
    index("mbos_holiday_members_user_idx").on(t.userId),
  ],
);

export const mbosTours = pgTable(
  "mbos_tours",
  {
    ...mbosColumns(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    startDate: date("start_date").notNull(),
    endDate: date("end_date").notNull(),
    /** The cities as typed, in order. A list, because a tour is a route. */
    cities: jsonb("cities").$type<string[]>().notNull().default([]),
    purpose: text("purpose"),
    /**
     * Paise. The ADVANCE ASKED (or, on an office-proposed tour, offered). The
     * advance APPROVED is the approval row's `approved_amount_paise`.
     */
    estimatedCostPaise: bigint("estimated_cost_paise", { mode: "number" }),
    notes: text("notes"),
    /** `{ date, city }[]` — the town he sleeps in the night of `date`. */
    nights: jsonb("nights").$type<{ date: string; city: string }[]>().notNull().default([]),
    /** The handset's travel mode id for the trip; null = not said. */
    travelMode: text("travel_mode"),
    /** Set when the OFFICE proposed the tour rather than the salesman asking. */
    proposedById: text("proposed_by_id").references(() => users.id),
    /** The last day actually on tour, when he came home before `end_date`. */
    endedOn: date("ended_on"),
  },
  (t) => [index("mbos_tours_user_idx").on(t.userId, t.startDate)],
);

/**
 * WHAT A SALESMAN SAID ABOUT WHERE HE WORKS.
 *
 * The office allocates his cities and areas in `mbos_user_territories`; this
 * is his answer, from the handset. `accept` takes the allocation as it stands
 * and `change` asks for different cities — decided on the Approvals queue as
 * type `territory`, never by the handset itself.
 *
 * `signature` is the allocation he was looking at, so an acceptance stops
 * counting the moment the allocation changes rather than vouching for cities
 * he never saw. `currentPlaces` keeps it in words for a reader who comes to
 * the request after it has moved on.
 */
export const mbosTerritoryRequests = pgTable(
  "mbos_territory_requests",
  {
    ...mbosColumns(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** `accept` | `change` — text with a check constraint, never an enum. */
    kind: text("kind").notNull(),
    currentPlaces: jsonb("current_places").$type<string[]>().notNull().default([]),
    requestedPlaces: jsonb("requested_places").$type<string[]>().notNull().default([]),
    reason: text("reason"),
    signature: text("signature").notNull(),
  },
  (t) => [index("mbos_territory_requests_user_idx").on(t.userId, t.serverCreatedAt)],
);

/* ----------------------------------------------------------------- tasks */

export const mbosTaskPriorityEnum = pgEnum("mbos_task_priority", [
  "low",
  "medium",
  "high",
]);

export const mbosTaskStatusEnum = pgEnum("mbos_task_status", [
  "open",
  "in_progress",
  "done",
  "cancelled",
]);

/**
 * One ASSIGNMENT from the Sales Dashboard — the thing a manager sets once and
 * the field answers many times.
 *
 * A manager who asks twenty salesmen for a photo of each of their shops writes
 * one of these and gets one `mbos_tasks` row per (salesman, shop) pair, each
 * pointing back here. The FORM lives here and nowhere else: what was asked is
 * one fact, and a copy on each task would be two hundred copies to disagree.
 * The results screen reads the tasks through this row, so "what did everybody
 * say" is one query rather than a search for tasks that happen to share a
 * title.
 *
 * The form is a `TaskField[]` (`lib/task-form.ts`) and is never edited after
 * it is assigned — answers are keyed by field id, and changing a question
 * under an answer already given would make the answer mean something nobody
 * said. `audience` is what the manager picked, kept so the header can say it
 * back; it is not re-run.
 */
export const mbosTaskCampaigns = pgTable(
  "mbos_task_campaigns",
  {
    id: text("id").primaryKey(),
    title: text("title").notNull(),
    description: text("description"),
    form: jsonb("form").notNull().default([]),
    audience: jsonb("audience"),
    audienceSentence: text("audience_sentence"),
    priority: mbosTaskPriorityEnum("priority").notNull().default("medium"),
    dueDate: date("due_date"),
    taskCount: integer("task_count").notNull().default(0),
    createdById: text("created_by_id").references(() => users.id),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    /** Set when the manager withdrew what was still open. */
    closedAt: timestamp("closed_at", { withTimezone: true }),
    /** The plain-words description the AI drafted the form from, if it did. */
    aiBrief: text("ai_brief"),
    /** The last AI reading of the answers, and when it was taken. */
    aiSummary: text("ai_summary"),
    aiSummaryAt: timestamp("ai_summary_at", { withTimezone: true }),
    /** Shops left out because their record already had everything asked. */
    skippedComplete: integer("skipped_complete").notNull().default(0),
  },
  (t) => [index("mbos_task_campaigns_created_idx").on(t.createdAt)],
);

/**
 * §2.11 — an action item with somebody's name and a date on it.
 *
 * `sourceType`/`sourceId` are how the system assigns itself work: a rejected
 * order raises a task against that customer (PROTOCOL.md §6), because the
 * salesman stood in the shop and said the order was placed, and a notification
 * can be missed where a task on the list cannot.
 */
export const mbosTasks = pgTable(
  "mbos_tasks",
  {
    ...mbosColumns(),
    title: text("title").notNull(),
    description: text("description"),
    assignedToUserId: text("assigned_to_user_id")
      .notNull()
      .references(() => users.id),
    assignedByUserId: text("assigned_by_user_id").references(() => users.id),
    priority: mbosTaskPriorityEnum("priority").notNull().default("medium"),
    dueDate: date("due_date"),
    customerId: text("customer_id").references(() => customers.id, {
      onDelete: "cascade",
    }),
    status: mbosTaskStatusEnum("status").notNull().default("open"),
    completionNote: text("completion_note"),
    /** An `attachments` id — proof, where the manager flagged it mandatory. */
    completionPhotoId: text("completion_photo_id").references(() => attachments.id),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    snoozedTo: date("snoozed_to"),
    snoozeReason: text("snooze_reason"),
    /** Set when an overdue task was escalated to a manager. Written once. */
    escalatedAt: timestamp("escalated_at", { withTimezone: true }),
    /** Where the system raised it itself: `rejected_order`, `sample`, `visit`. */
    sourceType: text("source_type"),
    sourceId: text("source_id"),
    /** The assignment this task is one row of. Null for a task the salesman
        raised himself or the app raised on its own. */
    campaignId: text("campaign_id").references(() => mbosTaskCampaigns.id, {
      onDelete: "set null",
    }),
    /** The answers to the assignment's form, keyed by field id — see
        `lib/task-form.ts`. Cleaned on arrival; never typed by the office. */
    responses: jsonb("responses"),
    respondedAt: timestamp("responded_at", { withTimezone: true }),
    /** What became of each linked answer on the record, keyed like `responses`:
        `saved`, `same`, `kept` (fill mode, record already had one) or a reason. */
    linkResults: jsonb("link_results"),
    /** `answer` — the salesman submitted it; `record` — the record already said
        everything it asked, so it completed itself. */
    completedVia: text("completed_via"),
  },
  (t) => [
    index("mbos_tasks_campaign_idx").on(t.campaignId),
    index("mbos_tasks_assignee_idx").on(t.assignedToUserId, t.status, t.dueDate),
    index("mbos_tasks_customer_idx").on(t.customerId),
    index("mbos_tasks_overdue_idx").on(t.status, t.dueDate),
  ],
);

/* ------------------------------------------------------ lead validation */

/**
 * §E — the call that checks the salesman's report against the shop itself.
 *
 * An EVENT, not a fact about the account, which is why it is a table and not a
 * set of columns on `customers`. A lead is routinely validated twice — the
 * first call reached a receptionist, the second reached the proprietor — and
 * columns on the customer would keep only the second and destroy the first.
 * The first is usually the one that matters, because it is the one that says
 * the salesman's report and the shop's own account of it did not agree.
 *
 * The `confirmed*` columns are deliberately NOT written over the lead's own.
 * What the salesman was told and what the office was told are two readings of
 * the same shop, and the difference between them is the only thing this call
 * produces that nothing else could.
 */
/**
 * §5.2 and §11.7 — a correction is a first-class, attributed record.
 *
 * The verification call already stores what the OFFICE was told, beside what
 * the salesman reported, in `mbos_lead_validations` — and that rule stands:
 * nothing here writes over a `customers` column, because the two readings
 * disagreeing is the single most useful thing the call produces. What that
 * table could not say is WHICH FIELD a manager corrected, what it had said
 * before, and why.
 *
 * It has four fixed `confirmed_*` columns and twelve question columns, so a
 * correction to one of the four lands in its column with the original
 * recoverable only by reading the lead — and a correction to any of the other
 * eight findings was being folded into one free-text note, where "he said
 * Asian Paints, not Berger, because I asked the proprietor directly" becomes a
 * sentence nobody can count. "How many leads had their competitor corrected
 * last quarter, and by whom" is the question this exists to answer, and
 * `notes ilike '%competitor%'` is not an answer to it.
 *
 * One row per FIELD per call, which is what makes the before/after pair
 * countable and what lets §5.2's "every corrected field is individually
 * appended to the timeline" be true rather than approximated by one summary
 * line. Append-only, like `lead_stage_transitions` beside it: a correction
 * recorded wrongly is answered by a further call, never by an edit, because
 * the row records what somebody believed on a day and a rewrite destroys the
 * question rather than answering it.
 */
export const leadVerificationCorrections = pgTable(
  "lead_verification_corrections",
  {
    id: text("id").primaryKey(),
    customerId: text("customer_id")
      .notNull()
      .references(() => customers.id, { onDelete: "cascade" }),
    /**
     * The call this check was made on, and NULL where it was made in the shop.
     *
     * A lead is routinely validated twice and the first call is usually the
     * one that matters, so a correction made ON a call that could not name it
     * would be undatable against the reading it corrected. That is still true
     * and is why the column exists.
     *
     * What changed is that §9's Confirm / Correct / Unable-to-verify row is
     * reused verbatim on the salesman's own second visit, where nobody rang
     * anybody — so demanding a call made the second door impossible. Null IS
     * the answer to which door: a second column saying the same thing is a
     * column that can contradict this one.
     */
    validationId: text("validation_id").references(() => mbosLeadValidations.id, {
      onDelete: "cascade",
    }),
    /**
     * WHICH finding. One of `VERIFICATION_FINDINGS` — a code and never a
     * label, for the reason every coded list here is: a stored label stops
     * resolving the moment somebody rewords it, and this one is meant to be
     * counted.
     */
    field: text("field").notNull(),
    /**
     * WHICH of the three answers, and all three are kept.
     *
     * The table held only corrections, because on a validation call a figure
     * the shop agreed with was not worth a row. On a second visit it is: a
     * confirmation is the evidence that somebody asked again and got the same
     * answer, which is the whole of what that visit buys, and `unverified` —
     * we asked and could not establish it — is a third fact that is neither.
     * Folding it into either of the other two destroys the only reason to
     * record it at all.
     */
    verdict: fieldCheckVerdictEnum("verdict").notNull(),
    /**
     * What the salesman had reported, captured at the moment of correcting.
     *
     * A COPY, deliberately, and the one place this table duplicates something
     * readable elsewhere. The lead's own column is live — a later visit
     * legitimately overwrites it, which is the one overwrite the rules allow —
     * so resolving "what did this correct" by reading the lead would answer
     * with whatever the field says today and quietly mislabel the correction.
     * Null where the salesman had recorded nothing and the manager is the
     * first to answer.
     */
    original: text("original"),
    /**
     * What he was told instead. Never written onto the lead.
     *
     * Null under the other two verdicts, which assert no new value at all —
     * that is the whole difference between them and a correction. A CHECK
     * constraint keeps it NOT NULL where the verdict IS `corrected`, so the
     * guarantee that mattered is exactly where it was.
     */
    corrected: text("corrected"),
    /**
     * Why the two differ. Required by the action and by a CHECK constraint,
     * not merely by the form — a correction with no reason is one person's
     * word against another's with nothing to settle it, which is the argument
     * this table exists to prevent rather than to record.
     *
     * Offered and not demanded under `unverified`, where "we asked and could
     * not establish it" is frequently the whole of what anybody knows.
     */
    reason: text("reason"),
    changedById: text("changed_by_id").references(() => users.id),
    /** Readable after the account is gone. Same reasoning as `customer_am_changes`. */
    changedByName: text("changed_by_name"),
    changedAt: timestamp("changed_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    /* The record's own Verification Summary card: this lead, newest first. */
    index("lead_verification_corrections_customer_idx").on(t.customerId, t.changedAt.desc()),
    /* "Which fields get corrected most, and on whose leads" — the question. */
    index("lead_verification_corrections_field_idx").on(t.field, t.changedAt.desc()),
    index("lead_verification_corrections_validation_idx").on(t.validationId),
    /* "What did the field itself check, and what came back" — the question the
       second door exists to answer, which no other index here serves. */
    index("lead_verification_corrections_verdict_idx").on(t.verdict, t.changedAt.desc()),
    /* A CORRECTION still has to carry both. See the two columns above: the
       NOT NULLs were relaxed for the two verdicts that genuinely assert no new
       value, and this is where the guarantee they used to give is kept. */
    check(
      "lead_verification_corrections_corrected_says_why",
      sql`${t.verdict} <> 'corrected' or (${t.corrected} is not null and ${t.reason} is not null)`,
    ),
  ],
);

export const mbosLeadValidations = pgTable(
  "mbos_lead_validations",
  {
    ...mbosColumns(),
    customerId: text("customer_id")
      .notNull()
      .references(() => customers.id, { onDelete: "cascade" }),
    /**
     * Not necessarily the Lead Manager. §E says "Lead Manager/Telecaller", and
     * on a nine-person team it is whoever is free.
     */
    calledByUserId: text("called_by_user_id")
      .notNull()
      .references(() => users.id),
    calledAt: timestamp("called_at", { withTimezone: true }).notNull().defaultNow(),
    /** A call nobody answered is still a call that was made. */
    reached: boolean("reached").notNull().default(true),

    /* §E's four questions. All nullable — a shop with plenty to say about
     * dispatch and nothing about quality is the ordinary case, and a form
     * demanding all four collects four sentences of filler. */
    productFeedback: text("product_feedback"),
    qualityFeedback: text("quality_feedback"),
    dispatchFeedback: text("dispatch_feedback"),
    salesmanFeedback: text("salesman_feedback"),

    /* What the SHOP says, as against what the salesman reported. */
    confirmedRequirement: text("confirmed_requirement"),
    confirmedMonthlyVolumeLitres: doublePrecision("confirmed_monthly_volume_litres"),
    confirmedCompetitor: text("confirmed_competitor"),
    confirmedPotentialPaise: bigint("confirmed_potential_paise", { mode: "number" }),

    /* ---- §8's twelve questions, the seven §E had no box for ----
     *
     * The Sales Manager's verification call asks twelve things, and seven of
     * them are not §E's four. They are COLUMNS rather than lines inside
     * `notes`, which is where they started: "how many of last month's leads
     * said price was the problem" is the question §8 exists to answer, and
     * `notes ilike '%price%'` is not an answer to it. A jsonb blob of answers
     * — this branch's first attempt at the same table — has the identical
     * problem one level along.
     *
     * The first three are the reason the call is a MANAGER's. Whether the
     * salesman actually went, whether he explained Mahek and whether any of it
     * landed are questions about the salesman rather than about the sale, and
     * a check somebody performs on their own work is not a check. Stored as
     * text rather than boolean because "he came but only for five minutes" is
     * the answer that matters and a tick cannot hold it.
     */
    salesmanVisited: text("salesman_visited"),
    mahekExplained: text("mahek_explained"),
    productUnderstood: text("product_understood"),
    /** What they are using today — the incumbent, in their own words. */
    currentProduct: text("current_product"),
    /** Whether the monthly figure could grow, as a sentence not a number. */
    growthPotential: text("growth_potential"),
    priceConcern: text("price_concern"),
    /** The last question, and the one that decides whether to send a sample. */
    genuineInterest: text("genuine_interest"),

    /* ---- §5.2's sections C and D, which had nowhere to land at all ----
     *
     * `0157`. Of the PRD's five objections this row carried three — price,
     * quality and dispatch — so a shop perfectly happy with the price and stuck
     * on the credit terms said so into `salesman_feedback`, a free-text
     * impression, where it is a sentence and not something anybody can count.
     * "How many did we lose on credit this quarter" is exactly the question §8
     * exists to produce and `ilike '%credit%'` is not an answer to it.
     *
     * Section D was missing outright, which is the worse of the two: the one
     * call that authorises a sample could not record whether the SHOP said it
     * was ready for a trial. §5.4 turns on that answer, and the call it is
     * meant to inform was handing it on in prose or not at all.
     *
     * TEXT AND NOT BOOLEAN, like the three objections above them and for the
     * schema's own stated reason: a tick cannot hold "ready once the season
     * turns", and that clause is the whole of what the next call needs. It is
     * also what keeps the distinction this table's other columns keep — NULL is
     * nobody asked, and a filled box is asked. `false` would have collapsed
     * "they have no credit problem" into "we never got to it", which are
     * different facts about a call and read as the same lead.
     */
    creditConcern: text("credit_concern"),
    /** What holds them to whoever supplies them now — a rebate, a relationship,
     *  stock on the shelf. Distinct from `confirmed_competitor`, which is WHOSE
     *  product it is: knowing the incumbent's name says nothing about how hard
     *  they are to displace. */
    competitorConcern: text("competitor_concern"),
    /** §5.4 reads this one. A sample goes out on the customer's own word. */
    readyForTrial: text("ready_for_trial"),
    readyForCommercial: text("ready_for_commercial"),
    readyForOrder: text("ready_for_order"),

    /**
     * `pending` is a call that was made and left undecided, which is a real
     * state rather than a missing value — the caller reached somebody, wrote
     * down what they said, and the judgement is somebody else's.
     */
    verdict: text("verdict").notNull().default("pending"),
    verdictReason: text("verdict_reason"),
    notes: text("notes"),
  },
  (t) => [
    index("mbos_lead_validations_customer_idx").on(t.customerId, t.calledAt.desc()),
    index("mbos_lead_validations_caller_idx").on(t.calledByUserId, t.calledAt.desc()),
  ],
);

/* ---------------------------------------------------- competitor records */

/**
 * §2.11 — what the competition is doing in this shop, as the shopkeeper says
 * it. Captured on a visit, which is why it links to one.
 */
export const mbosCompetitorRecords = pgTable(
  "mbos_competitor_records",
  {
    ...mbosColumns(),
    customerId: text("customer_id")
      .notNull()
      .references(() => customers.id, { onDelete: "cascade" }),
    visitId: text("visit_id").references(() => mbosVisits.id, { onDelete: "set null" }),
    competitorName: text("competitor_name").notNull(),
    productName: text("product_name"),
    /** Paise. Their rate as quoted to this customer, not a list price. */
    pricePaise: bigint("price_paise", { mode: "number" }),
    /**
     * What the salesman was told about that rate, beside the rate itself.
     *
     * A figure alone is half the answer — "₹180, but only on a full drum" and
     * "₹180 if he pays the same day" are two different competitive positions
     * wearing one number, and the sentence is the half somebody would act on.
     * The handset has had a box for this since its competitor form shipped and
     * DISPLAYS what is typed in it, so the salesman read his own note back on
     * his own phone and the office never saw one: there was no column here and
     * the sync schema declared no field, and a zod object strips what it does
     * not declare — no refusal, no rejection row, nothing at either end saying
     * a sentence had been thrown away.
     */
    rateNote: text("rate_note"),
    /**
     * Their credit terms in the shopkeeper's own words, and the reason this is
     * TEXT rather than the integer beside it.
     *
     * `lead_credit_days_wanted` is an integer because that number is one we
     * have to act on: it is what a prospect is asking US to grant, and "can we
     * carry this account for 60 days" is a question only a figure answers.
     * This is hearsay about somebody else's arrangement, collected standing in
     * a paint shop, and the answer that matters most is the one no integer can
     * hold — "90 on paper, 120 in practice". Forced into a number that
     * sentence becomes 90, which is precisely the half the shopkeeper was
     * warning us about. It is the reasoning `lead_requirement` already lives
     * under: a salesman resolving what he heard into a tidy value at capture
     * is him guessing on the customer's behalf.
     *
     * `credit_days` stays for a countable answer somebody at a desk may one
     * day type, and NOTHING derives it from these words. Reading "60" out of
     * "90 on paper, 120 in practice" is that same guess arriving by the back
     * door, with nobody's name against it.
     */
    creditTerms: text("credit_terms"),
    creditDays: integer("credit_days"),
    deliveryNote: text("delivery_note"),
    strengths: text("strengths"),
    weaknesses: text("weaknesses"),
    recordedOn: date("recorded_on"),
  },
  (t) => [index("mbos_competitor_records_customer_idx").on(t.customerId, t.recordedOn)],
);

/* -------------------------------------------------------- internal notes */

/**
 * §2.11 — a note about a customer that the customer must never see, and that a
 * Field Sales Executive is never sent either.
 *
 * The visibility is enforced by the bootstrap payload, not only by a screen:
 * a note that could leak is not on the device to leak (PROTOCOL.md §9).
 * `visibleToRoles` is the list of MahekOne roles allowed to read it.
 */
export const mbosInternalNotes = pgTable(
  "mbos_internal_notes",
  {
    ...mbosColumns(),
    customerId: text("customer_id")
      .notNull()
      .references(() => customers.id, { onDelete: "cascade" }),
    authorId: text("author_id")
      .notNull()
      .references(() => users.id),
    body: text("body").notNull(),
    visibleToRoles: jsonb("visible_to_roles").$type<string[]>().notNull().default([]),
    /** Removal is a status. A note somebody wrote is a fact about the account. */
    removedAt: timestamp("removed_at", { withTimezone: true }),
    removedById: text("removed_by_id"),
  },
  (t) => [index("mbos_internal_notes_customer_idx").on(t.customerId)],
);

/* ------------------------------------------------------------- documents */

export const mbosDocumentCategoryEnum = pgEnum("mbos_document_category", [
  "price_list",
  "catalogue",
  "agreement",
  "kyc",
  "policy",
  "marketing",
  /**
   * §14 — the two the communication buttons need and the library did not have.
   *
   * A manager pressing "Send company profile" has to get the current company
   * profile, and `marketing` held brochures, videos and profiles together with
   * nothing to tell them apart. The button is only as good as the category
   * behind it.
   */
  "company_profile",
  "product_video",
]);

/** §2.11 — the document library. The bytes are an `attachments` row. */
export const mbosDocuments = pgTable(
  "mbos_documents",
  {
    ...mbosColumns(),
    title: text("title").notNull(),
    category: mbosDocumentCategoryEnum("category").notNull(),
    attachmentId: text("attachment_id").references(() => attachments.id),
    /** Set where the document belongs to one customer — a KYC file, an agreement. */
    customerId: text("customer_id").references(() => customers.id, {
      onDelete: "cascade",
    }),
    visibleToRoles: jsonb("visible_to_roles").$type<string[]>().notNull().default([]),
    /**
     * The people it is tagged to, as USER ids — what a handset signs in as.
     * Empty means everybody in the field. Narrows `visibleToRoles`, never
     * widens it. Tagging somebody off writes them a tombstone, because a pull
     * says what exists and only a tombstone says what stopped (drizzle/0232).
     */
    visibleToUserIds: jsonb("visible_to_user_ids").$type<string[]>().notNull().default([]),
    active: boolean("active").notNull().default(true),
    /**
     * ONE LIBRARY FOR THE COMPANY. HRMS kept its own documents table beside
     * this one — two places for the leave policy to live, and the field team
     * reading one while the office updated the other. HR's documents are rows
     * here now (drizzle/0203), and these five columns are what HR's needed
     * that the field library did not have.
     *
     * `audience` is who in HRMS a document is for: "All employees", "Field
     * staff" or an office's name. Null means it was published to the field
     * team only, from the Sales Dashboard, and HRMS does not list it.
     */
    audience: text("audience"),
    /** Named people, from Mahek EMP 2.0's tagging; read, never written now. */
    audienceEmployeeIds: jsonb("audience_employee_ids").$type<string[]>().notNull().default([]),
    /** PDF & audio · Image · Video · Link — how HRMS opens it. */
    media: text("media"),
    /** A Link document's address. A link has no attachment, so it never reaches a handset. */
    linkUrl: text("link_url"),
    description: text("description"),
  },
  (t) => [
    index("mbos_documents_category_idx").on(t.category, t.active),
    index("mbos_documents_customer_idx").on(t.customerId),
  ],
);

/* --------------------------------------------------------------- courses */

/** §2.11 — the knowledge centre: a training module and who has finished it. */
export const mbosCourses = pgTable(
  "mbos_courses",
  {
    ...mbosColumns(),
    title: text("title").notNull(),
    category: text("category"),
    durationMinutes: integer("duration_minutes"),
    /** The material itself, where it is a file we hold. */
    attachmentId: text("attachment_id").references(() => attachments.id),
    /** Percentage a quiz must reach to count as passed. */
    passMarkPercent: integer("pass_mark_percent"),
    mandatory: boolean("mandatory").notNull().default(false),
    /** Only meaningful where `mandatory` — the deadline it must be done by. */
    dueDate: date("due_date"),
    active: boolean("active").notNull().default(true),
  },
  (t) => [index("mbos_courses_active_idx").on(t.active, t.mandatory)],
);

export const mbosCourseProgress = pgTable(
  "mbos_course_progress",
  {
    ...mbosColumns(),
    courseId: text("course_id")
      .notNull()
      .references(() => mbosCourses.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    startedAt: timestamp("started_at", { withTimezone: true }),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    quizScorePercent: integer("quiz_score_percent"),
    passed: boolean("passed").notNull().default(false),
    /** The certificate's own reference, once one has been issued. */
    certificateRef: text("certificate_ref"),
  },
  (t) => [
    uniqueIndex("mbos_course_progress_key").on(t.courseId, t.userId),
    index("mbos_course_progress_user_idx").on(t.userId),
  ],
);

/* ------------------------------------------------------------- approvals */

/**
 * §5 — the six things somebody has to say yes to. One vocabulary, because the
 * approval hierarchy is one hierarchy and a second list of kinds would drift
 * from it.
 */
export const mbosApprovalTypeEnum = pgEnum("mbos_approval_type", [
  "order",
  "expense_claim",
  "leave",
  "tour",
  "sample",
  "attendance_regularisation",
  /**
   * §12 — appointing a distributor, which a salesman may never do alone.
   *
   * It uses the same two-step chain every other approval here already has:
   * `stepIndex` 0 is the sales manager's review, 1 is management. Special
   * discount, credit limit and territory exclusivity are what force the second
   * step, and `routeReason` says which.
   */
  "distributor_appointment",
  /**
   * A salesman asking to work different cities from the ones allocated to
   * him. The subject is an `mbos_territory_requests` row of kind `change`;
   * approving says yes, and the allocation itself is still changed by a
   * person on the Territory screen.
   */
  "territory",
]);

export const mbosApprovalStateEnum = pgEnum("mbos_approval_state", [
  "pending",
  "approved",
  "rejected",
  /** An expense claim approved for less than it asked for. */
  "partially_approved",
]);

/**
 * §5 — ONE table for every approval in MBOS.
 *
 * Six kinds of thing get approved and the questions asked of them are
 * identical: who asked, what for, who decided, when, what did they say, and
 * how much did they allow. Six status columns on six tables would be six
 * places for "pending" to mean something slightly different, and the sixth
 * would be forgotten when the escalation rule changed.
 *
 * **The subject's state is DERIVED from this table and never set beside it.**
 * That is why `mbos_expense_claims`, `mbos_leave_requests` and `mbos_tours`
 * carry no status column: a claim is approved because there is an approved row
 * here naming it, not because somebody wrote `approved` on the claim as well.
 * Two copies of one decision is how a screen ends up showing a rejection
 * beside a payment.
 *
 * `approvedAmountPaise` is what makes `partially_approved` mean anything: a
 * claim for ₹4,200 allowed at ₹3,000 is a decision with a number in it, and
 * without the number the state is a shrug.
 */
export const mbosApprovals = pgTable(
  "mbos_approvals",
  {
    ...mbosColumns(),
    type: mbosApprovalTypeEnum("type").notNull(),
    requestedByUserId: text("requested_by_user_id")
      .notNull()
      .references(() => users.id),
    /** The table the subject lives in: `mbos_expense_claims`, `orders`, … */
    subjectType: text("subject_type").notNull(),
    subjectId: text("subject_id").notNull(),
    reason: text("reason"),
    requestedAt: timestamp("requested_at", { withTimezone: true }).notNull().defaultNow(),
    approverUserId: text("approver_user_id").references(() => users.id),
    state: mbosApprovalStateEnum("state").notNull().default("pending"),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    /** Mandatory on a rejection — somebody has to be told something. */
    decisionNote: text("decision_note"),
    approvedAmountPaise: bigint("approved_amount_paise", { mode: "number" }),
    /**
     * Which step of the chain this row is. Requirement 44.
     *
     * 0 is the ordinary decider; 1 is the escalation. The subject's state is
     * the state of its HIGHEST step, which keeps the rule above true — the
     * state is still derived from this table and never written beside it —
     * while letting a claim need two answers rather than one.
     *
     * The owner is escalated TO, never substituted for. Skipping the manager
     * removes the person who actually knows whether that salesman was in Pune
     * on Tuesday, and requirement 45 is about keeping ROUTINE work off senior
     * desks rather than moving exceptional work up one.
     */
    stepIndex: integer("step_index").notNull().default(0),
    /** Why this step exists: `normal`, `over_cap`, `high_value`, ... */
    routeReason: text("route_reason"),
    /*
     * SENT BACK FOR CORRECTION, and the row is still `pending`.
     *
     * A reviewer who cannot answer yet has a third thing to say, and until
     * these columns existed there was nowhere to say it: the only two moves
     * were approve and reject, so a manager looking at an application missing
     * the warehouse answer either refused it — which ends the application and
     * makes somebody ring the candidate — or approved it and hoped. In
     * practice he did neither and the row sat in the queue while he told the
     * salesman over the phone, which is the version of this that leaves no
     * record at all.
     *
     * IT IS NOT A FOURTH `state`, and the reasoning belongs beside the columns
     * rather than only in the migration. Nobody has decided: the request is
     * outstanding, which is exactly what `pending` means, and every reader of
     * `state` goes on being right by doing nothing. The one that would have
     * broken is the "is anything still outstanding" count inside
     * `decideDistributorAppointment` — a sent-back step read as decided stops
     * holding the appointment back, and management could then appoint a
     * distributor whose own sales manager had asked for the application to be
     * redone. The other half is mechanical: a value added to an existing enum
     * may not be USED in the transaction that adds it, and drizzle-kit runs
     * every pending migration in one, so that failure appears only on a
     * database built from scratch.
     *
     * The marks are CLEARED when the step is next acted on. Left standing,
     * last month's note about a missing warehouse answer sits on a row
     * somebody has since corrected, sending the next reader to fix something
     * that is already fixed.
     */
    sentBackAt: timestamp("sent_back_at", { withTimezone: true }),
    sentBackById: text("sent_back_by_id").references(() => users.id),
    /**
     * Mandatory in the action, nullable in the column. A send-back with no note
     * is "do it again" with no idea what was wrong, which is the failure the
     * whole feature exists to prevent — so `sendBackForCorrection` refuses one.
     * The column stays nullable because every row written before this existed
     * carries none, and a backfilled sentence is a sentence nobody said.
     */
    sentBackNote: text("sent_back_note"),
  },
  (t) => [
    /** The approver's queue, and the only hot query on this table. */
    index("mbos_approvals_pending_idx").on(t.state, t.requestedAt),
    index("mbos_approvals_subject_idx").on(t.subjectType, t.subjectId),
    index("mbos_approvals_requester_idx").on(t.requestedByUserId, t.state),
  ],
);

/* ------------------------------------------------------- the sync ledger */

/**
 * The idempotency ledger — PROTOCOL.md §4. This table is what makes a retry
 * safe, and a retry is most of them: a handset on 2G in a market sends a
 * payment, never sees the response, and sends it again.
 *
 * The key is `<entityId>:<op>:<payloadHash>`. A replayed key returns the
 * result stored here and writes NOTHING — which is why `resultJson` holds the
 * whole original response rather than a status: the second caller has to
 * receive exactly what the first one did, including the server number the
 * record was given.
 */
export const mbosSyncReceipts = pgTable(
  "mbos_sync_receipts",
  {
    id: text("id").primaryKey(),
    idempotencyKey: text("idempotency_key").notNull(),
    deviceId: text("device_id"),
    userId: text("user_id").references(() => users.id),
    entityType: text("entity_type").notNull(),
    entityId: text("entity_id").notNull(),
    /** The response as it was sent the first time. Replayed verbatim. */
    resultJson: jsonb("result_json").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("mbos_sync_receipts_key").on(t.idempotencyKey),
    index("mbos_sync_receipts_entity_idx").on(t.entityType, t.entityId),
  ],
);

/**
 * WHAT THE OFFICE WOULD HAVE REFUSED, KEPT RATHER THAN BOUNCED.
 *
 * A refusal used to go back to the phone and stop there: the order, the lead,
 * the visit sat in a salesman's outbox that nobody in the office could see,
 * and everything queued behind it sat with it. Now a record a rule would
 * refuse is accepted off the phone and parked here, with the rule's own
 * reason, for the back office to correct and apply, or to discard. A record
 * that depends on a held one is held behind it (`heldBehind`) and applied
 * after it. `lib/services/mbos-held-service.ts` owns it.
 */
export const mbosHeldItems = pgTable(
  "mbos_held_items",
  {
    id: text("id").primaryKey(),
    /** The handset's key for this write — one held row per write, ever. */
    idempotencyKey: text("idempotency_key").notNull(),
    deviceId: text("device_id"),
    userId: text("user_id")
      .notNull()
      .references(() => users.id),
    entityType: text("entity_type").notNull(),
    /** The handset's id for the record — the id it lands under when applied. */
    entityId: text("entity_id").notNull(),
    op: text("op").notNull(),
    /** The whole SyncItem as the phone sent it, so applying replays it exactly. */
    item: jsonb("item").notNull(),
    /** The shop it is about, where it names one — for the list and its filter. */
    customerId: text("customer_id"),
    /** The rule's code (`credit_blocked`, `validation`, …) and its sentence. */
    code: text("code").notNull(),
    message: text("message").notNull(),
    /** The held record this one waits on, where that is why it is here. */
    heldBehind: text("held_behind"),
    /** `held` · `applied` · `discarded`. */
    status: text("status").notNull().default("held"),
    heldAt: timestamp("held_at", { withTimezone: true }).notNull().defaultNow(),
    /** The last time the phone sent it again, or somebody tried to apply it. */
    lastTriedAt: timestamp("last_tried_at", { withTimezone: true }).notNull().defaultNow(),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    resolvedById: text("resolved_by_id").references(() => users.id),
    resolutionNote: text("resolution_note"),
  },
  (t) => [
    uniqueIndex("mbos_held_items_key").on(t.idempotencyKey),
    index("mbos_held_items_status_idx").on(t.status, t.heldAt),
    index("mbos_held_items_entity_idx").on(t.entityId),
  ],
);

/**
 * A HANDSET RECORD THE SERVER COULD NOT SAVE, counted until it is held.
 *
 * A record whose handler throws is answered `retry` — a database that
 * hiccuped has refused nothing — and a `retry` is never stored as a receipt.
 * So a record that throws EVERY time was resent for ever from a phone, with
 * nothing on our side remembering it had happened before. This remembers:
 * one row per write, counting the server's failures in a row. At
 * `mbos.sync.holdAfterServerErrors` the record is held for the office like a
 * refusal, so the phone lets it go and the error is somebody's to fix. A
 * record waiting on a parent that never arrives is held the same way after
 * `mbos.sync.holdMissingParentHours`. Deleted when the record lands or is held.
 */
export const mbosSyncFailures = pgTable("mbos_sync_failures", {
  idempotencyKey: text("idempotency_key").primaryKey(),
  userId: text("user_id")
    .notNull()
    .references(() => users.id),
  deviceId: text("device_id"),
  entityType: text("entity_type").notNull(),
  entityId: text("entity_id").notNull(),
  /** `server_error` or `dependency_missing` — the kind of retry being counted. */
  kind: text("kind").notNull(),
  failures: integer("failures").notNull().default(1),
  firstFailedAt: timestamp("first_failed_at", { withTimezone: true }).notNull().defaultNow(),
  lastFailedAt: timestamp("last_failed_at", { withTimezone: true }).notNull().defaultNow(),
  lastMessage: text("last_message").notNull(),
});

/**
 * §2.11 — the conflict log. A mutable record edited on two devices.
 *
 * Append-only entities cannot conflict: a visit, an order or a payment created
 * twice is two records (PROTOCOL.md §7). Only edits to the same mutable row —
 * customer details, task state, lead stage — can, and they resolve by
 * server-received time, never by device time, because a handset's clock is
 * wrong and its owner can set it.
 *
 * Both versions are kept. The losing edit is a thing somebody typed, and
 * discarding it silently is how a manager finds out months later that the
 * correction they made never took.
 */
export const mbosConflicts = pgTable(
  "mbos_conflicts",
  {
    ...mbosColumns(),
    /** The record that conflicted, in whichever table owns it. */
    recordId: text("record_id").notNull(),
    entityType: text("entity_type").notNull(),
    /** What the handset held, whole. Kept even when it lost. */
    localVersion: jsonb("local_version"),
    serverVersion: jsonb("server_version"),
    /** `server_wins`, `client_wins`, `manual` — which way it went, and why. */
    resolution: text("resolution"),
    flaggedForReview: boolean("flagged_for_review").notNull().default(false),
    reviewedByUserId: text("reviewed_by_user_id").references(() => users.id),
    reviewedAt: timestamp("reviewed_at", { withTimezone: true }),
  },
  (t) => [
    index("mbos_conflicts_record_idx").on(t.entityType, t.recordId),
    index("mbos_conflicts_review_idx").on(t.flaggedForReview, t.serverCreatedAt),
  ],
);

/* ------------------------------------------------------ prices and schemes */

/**
 * Brief §11 decision 1 — the customer price list, keyed on the PRICE TAG
 * rather than on the customer.
 *
 * The Sales Party tab already carries a `tagPricelist` per party and prices
 * vary by what the account is, not by which account it is: every dealer on the
 * "DEALER" tag gets the dealer rate. Keying on the customer would mean 1,191
 * rows per product and a new one every time a party is added.
 *
 * A row here does NOT on its own make an order valuable. `products.priceSource`
 * is still `unset` and `canValueOrders()` still decides — the check exists
 * because a half-populated price list is worse than none, and switching the
 * source to `pricelist` has to be somebody's deliberate act.
 */
export const mbosPriceList = pgTable(
  "mbos_price_list",
  {
    ...mbosColumns(),
    /** Matches `sheet_party_rows.tagPricelist` — "DEALER", "DISTRIBUTOR", … */
    customerPriceTag: text("customer_price_tag").notNull(),
    productId: text("product_id")
      .notNull()
      .references(() => products.id, { onDelete: "cascade" }),
    /** Paise, per CAN — the unit an order line is counted in. */
    ratePaise: bigint("rate_paise", { mode: "number" }).notNull(),
    validFrom: date("valid_from"),
    /** Null means open-ended. A superseded rate is dated out, never deleted. */
    validTo: date("valid_to"),
  },
  (t) => [
    index("mbos_price_list_lookup_idx").on(t.customerPriceTag, t.productId, t.validFrom),
    index("mbos_price_list_product_idx").on(t.productId),
  ],
);

/**
 * Brief §4.7 — promotional schemes.
 *
 * Eligibility and benefit are DATA, not code. "Buy 10 cans of X, get 1 free"
 * and "5% off above ₹50,000 for distributors in Nagpur" are the same shape of
 * thing, and expressing them as a rule engine's input is what lets a manager
 * add one in October without a deploy — the same reason quick notes and
 * thresholds are configuration. A scheme hardcoded in the order form is a
 * scheme that outlives the festival it was written for.
 */
export const mbosSchemes = pgTable(
  "mbos_schemes",
  {
    ...mbosColumns(),
    name: text("name").notNull(),
    description: text("description"),
    active: boolean("active").notNull().default(true),
    /** Who and what it applies to: products, tags, areas, minimum quantities. */
    eligibility: jsonb("eligibility").notNull().default({}),
    /** What they get: free quantity, a discount, a slab. */
    benefit: jsonb("benefit").notNull().default({}),
    validFrom: date("valid_from"),
    validTo: date("valid_to"),
  },
  (t) => [index("mbos_schemes_active_idx").on(t.active, t.validFrom)],
);

/* ------------------------------------------------------------- tombstones */

/**
 * What went away.
 *
 * A pull tells a handset what exists; nothing tells it what stopped existing.
 * A stop the office removed from tomorrow's route, a document withdrawn, a
 * customer reassigned out of somebody's book — all of them simply stay on the
 * phone for ever, because a deleted row has no `updated_at` for a delta to
 * notice. The salesman walks to a shop that is not his any more and nothing
 * anywhere looks wrong.
 *
 * A delete leaves no row to sync, so it leaves this instead.
 *
 * `userId` narrows it: a deletion is only worth sending to the handset that
 * holds the thing. Null means everybody — a product withdrawn from the
 * catalogue is gone for the whole team.
 */
export const mbosDeletions = pgTable(
  "mbos_deletions",
  {
    id: text("id").primaryKey(),
    /** The handset's OWN table name, because a pull row is a local row. */
    entity: text("entity").notNull(),
    entityId: text("entity_id").notNull(),
    userId: text("user_id"),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
    reason: text("reason"),
  },
  (t) => [
    index("mbos_deletions_at_idx").on(t.at),
    index("mbos_deletions_user_idx").on(t.userId, t.at),
  ],
);

/* -------------------------------------------------------------- positions */

/**
 * Where somebody actually went.
 *
 * MBOS stored a coordinate on the check-in and one on each visit and nothing
 * else, so "the live map" could only ever be a handful of fixes a day — a map
 * drawn from them looks like tracking without being it, which is worse than a
 * screen that says it has nothing.
 *
 * This is the stream. The handset posts a position while it is checked in and
 * stops when the day is closed, which is the same rule the salesman was told
 * when he agreed to it: tracking runs while you are working and not otherwise.
 *
 * It is deliberately thin. No address, no speed, no battery — a position is a
 * lat, a lng, how sure the phone was, and when. Anything more is another thing
 * to justify holding about somebody's day.
 */
export const mbosPositions = pgTable(
  "mbos_positions",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** The handset's clock. A track is a shape, and a shape needs its own order. */
    at: timestamp("at", { withTimezone: true }).notNull(),
    lat: doublePrecision("lat").notNull(),
    lng: doublePrecision("lng").notNull(),
    accuracyM: integer("accuracy_m"),
    deviceId: text("device_id"),
    /** The phone marked this reading as coming from a fake-location app. Null: a build too old to say. */
    mocked: boolean("mocked"),
    /** What Activity Recognition said he was doing: `still`, `walking`, `in_vehicle`… Null: not known. */
    activity: text("activity"),
    /**
     * The phone's own speed for this fix, metres a second — Android's
     * `Location.getSpeed()`, Doppler from the satellites, which is far steadier
     * than distance over time between two fixes a few metres wrong each. A
     * property of the READING, like accuracy, and so never part of the id. Null:
     * the fix carried none, or a build too old to send it — the speeding rule
     * then measures between fixes instead (`lib/engines/trip-motion.ts`).
     */
    speedMps: doublePrecision("speed_mps"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("mbos_positions_user_at_idx").on(t.userId, t.at),
    /*
     * A position IS its reading, so the same reading is one row.
     *
     * The primary key is an id the handset mints, and it used to mint a fresh
     * UUID for a fix it had already stored — Android redelivers a batch of
     * deferred locations whenever the background task does not complete, so
     * `onConflictDoNothing` had nothing to conflict ON. Production reached
     * 33,000 rows for 4,000 real fixes, one of them ninety-three times across
     * ninety-two separate uploads.
     *
     * The handset derives the id from the reading now; this is the guard that
     * does not depend on which build is in somebody's pocket, and an old APK
     * cannot reintroduce the damage while it waits to be updated.
     */
    uniqueIndex("mbos_positions_fix_key").on(t.userId, t.at, t.lat, t.lng),
  ],
);

/**
 * WHAT THE PHONE ITSELF WAS DOING, minute by minute, while he was working.
 *
 * Battery, whether it was charging, the network and how strong it was, the
 * carrier, and whether calls could reach him — ring, vibrate, silent or Do Not
 * Disturb. `mbos_devices` holds only the LATEST of these, which answers "what
 * now" and nothing about the day: it cannot say the battery died at four, that
 * the trail has a hole because there was no signal from two till three, or that
 * the phone sat on silent through the hour a manager kept ringing.
 *
 * A SIBLING OF THE TRAIL, NEVER A FIELD INSIDE A FIX. A position's id is its own
 * reading (`at|lat|lng`) and folding a changing value into the row is how a
 * redelivered batch stops deduplicating — see `docs/agents/location-tracking.md`.
 * The phone samples these on a clock of its own (`mbos.location.phoneReadingEverySeconds`)
 * and KEEPS sampling with no signal, so the readings from a dead zone arrive late
 * and are still the truth about it; `received_at` beside `at` is what says so.
 *
 * ONLY INSIDE A WORKING DAY, and the positions route is the one place that writes
 * them, after the same session check the trail passes. A phone's battery after
 * check-out is somebody's evening.
 *
 * One row per person per instant: the unique key is what makes a redelivered
 * batch harmless, and an old build's battery-only report is folded to one row a
 * minute on the same key.
 */
export const mbosPhoneReadings = pgTable(
  "mbos_phone_readings",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    deviceId: text("device_id"),
    /** When the PHONE read it — its clock, like a fix's. */
    at: timestamp("at", { withTimezone: true }).notNull(),
    /** When it reached the office. Far apart from `at` means it was read with no signal. */
    receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
    batteryPercent: integer("battery_percent"),
    batteryCharging: boolean("battery_charging"),
    /** `wifi`, `cellular` or `none`. */
    network: text("network"),
    /** `2G`…`5G`, from the cell the phone was on. */
    cellGen: text("cell_gen"),
    /** 0–4, Android's own bars. */
    signalLevel: integer("signal_level"),
    carrier: text("carrier"),
    /** `normal`, `vibrate` or `silent`. */
    ringer: text("ringer"),
    /** Do Not Disturb on — calls are held whatever the ringer says. */
    dnd: boolean("dnd"),
    /** True where the office made this row from an old build's battery report rather than the phone sampling it. */
    fromDeviceState: boolean("from_device_state").notNull().default(false),
  },
  (t) => [
    index("mbos_phone_readings_user_at_idx").on(t.userId, t.at),
    uniqueIndex("mbos_phone_readings_user_at_key").on(t.userId, t.at),
  ],
);

/* ----------------------------------------------------- activity locations */

/**
 * Where each thing was done.
 *
 * Four tables carried a coordinate — visits, leads, attendance and the trail —
 * and the other twenty-three did not, so an order taken at a shop, a payment
 * collected at a counter and a complaint raised in a godown were all recorded
 * with no idea where they happened.
 *
 * **One table rather than a lat/lng pair on each.** "Where was this done" is
 * one question with one answer shape, and answering it in twelve places is
 * answering it in eleven and forgetting the twelfth. It also means the
 * thirteenth kind of activity costs nothing to cover, and retention has one
 * place to reach.
 *
 * **A row can say there was NO fix.** Coordinates null with a `reason` is the
 * record that we asked and could not get one — indoors in a concrete godown,
 * or permission refused. No row at all means nothing was asked. Those are
 * different facts, and a screen that could not tell them apart would say "no
 * location" for both.
 *
 * **Age is part of the reading, exactly as accuracy is.** Almost every fix
 * here is one the day's trail had already taken, which is what makes this cost
 * no battery and add no delay to a save — and it is also why a reader has to
 * be told how old it was. Four minutes is evidence; four hours is not.
 */
export const mbosActivityLocations = pgTable(
  "mbos_activity_locations",
  {
    id: text("id").primaryKey(),
    /** The handset's own entity type — `order`, `payment`, `sample`, … */
    entityType: text("entity_type").notNull(),
    entityId: text("entity_id").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    lat: doublePrecision("lat"),
    lng: doublePrecision("lng"),
    /** Part of the reading, never a filter. A 500 m fix is not a doorway. */
    accuracyM: integer("accuracy_m"),
    /** When the FIX was taken, by the handset's clock. */
    capturedAt: timestamp("captured_at", { withTimezone: true }),
    /** How old that fix was when the activity was recorded. */
    ageSeconds: integer("age_seconds"),
    /** `fresh` — taken for this act. `trail` — one the day's tracking had. */
    source: text("source"),
    /** Only where there are no coordinates: denied, unavailable, off. */
    reason: text("reason"),
    deviceId: text("device_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    /* One location per activity, so a retried sync writes the same row rather
       than a second one — idempotent without having to ask. */
    uniqueIndex("mbos_activity_locations_entity_key").on(t.entityType, t.entityId),
    index("mbos_activity_locations_user_idx").on(t.userId, t.capturedAt),
  ],
);

/* ------------------------------------------- §3.30 salesman targets & score */

/*
 * A person is measured on six things, and this is where the six are asked for
 * and where the answers are kept.
 *
 * The table next door, `monthly_targets`, is a target per CUSTOMER: what one
 * account is expected to buy. These are targets per PERSON. They are not two
 * spellings of one idea and neither is derived from the other — a customer
 * target is a forecast about an account, and a person target is what somebody
 * is appraised against, including on things no customer target mentions:
 * litres, product mix, new names, collected money and visits made.
 */

/**
 * `draft` is a target being worked out; `published` is one the person can see.
 *
 * The split exists because a manager builds thirty of these in an afternoon,
 * and a salesman watching his number change four times before lunch stops
 * believing any of them. Nothing reaches a handset until it is published.
 */
export const salesTargetStatusEnum = pgEnum("sales_target_status", [
  "draft",
  "published",
]);

export const salesTargets = pgTable(
  "sales_targets",
  {
    id: text("id").primaryKey(),
    /**
     * WHO carries it.
     *
     * A `users` row rather than an employee, because a target has to be
     * readable by the person it is set for, and reading it means signing in.
     * It is deliberately not restricted to field salesmen: an account with no
     * salesman is worked by the back office, so a telecaller carries the
     * targets of every such customer and has to be able to hold one.
     */
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** `YYYY-MM`, the same key `monthKey()` produces. */
    period: text("period").notNull(),

    /* ---- the six asks. Null means not asked, which is NOT the same as zero.
       An unset component is dropped from the score and its weight shared out;
       a zero would be a target nobody can fail, scored at infinity. ---- */
    revenueTargetPaise: bigint("revenue_target_paise", { mode: "number" }),
    /**
     * Millilitres, like the catalogue, and litres only on the way to a screen.
     * A drum is 210 litres and a can is 0.5, so litres cannot be an integer
     * and a float target is a target that fails an equality check.
     */
    volumeTargetMl: bigint("volume_target_ml", { mode: "number" }),
    newCustomerTarget: integer("new_customer_target"),
    /**
     * Basis points of what was ALREADY overdue at the start of the month, not
     * a rupee figure — collection is measured against debt that already
     * existed, never against money that only became due during the month.
     * `collection_target_paise` is the retired column: a target set before
     * this shipped is not reinterpreted, it simply stops scoring anything,
     * the same way any other unset component does.
     */
    collectionTargetBp: integer("collection_target_bp"),
    /**
     * A COUNT OF TASKS, and the reason it is retired is the same one that
     * retired `collection_target_paise` two lines up.
     *
     * "Ten tasks marked done" means nothing without knowing how many were
     * asked for. A salesman given twelve tasks and one given a hundred were
     * held to the same ten — the first can barely fail it and the second
     * cannot pass it — and neither figure says anything about whether the
     * person did what was asked. A target somebody can meet by being given
     * fewer tasks is not a target.
     *
     * Left in place and simply stops scoring, exactly as the retired
     * collection column does: a target set before this shipped is not
     * reinterpreted as a percentage, because 10 was never a percentage and
     * pretending otherwise would mark somebody at 10% of their tasks.
     */
    activityTarget: integer("activity_target"),
    /**
     * Basis points of THE TASKS THEY WERE ASKED TO DO — the ones falling due
     * inside the month — rather than a count of them.
     *
     * The same shape as `collection_target_bp` beside it, and for the same
     * reason: the thing being measured has a base that differs from person to
     * person and month to month, so the only figure that means the same thing
     * everywhere is a share of it.
     *
     * Where nobody was given any tasks the implied target is zero, which
     * `achievementBp` already reads as "not asked" and drops from the score.
     * A salesman with no tasks has nothing to be measured on here, which is
     * not the same as failing.
     */
    activityTargetBp: integer("activity_target_bp"),


    status: salesTargetStatusEnum("status").notNull().default("draft"),
    publishedAt: timestamp("published_at", { withTimezone: true }),
    publishedById: text("published_by_id").references(() => users.id),
    notes: text("notes"),
    /**
     * Copied forward from last month's PUBLISHED target rather than typed by
     * anybody this month. `copyForwardSalesTargets` sets it true on the row it
     * creates, and any real save — a manager changing even one figure — clears
     * it, because a target somebody has now looked at and decided on is no
     * longer a carry-over of the old decision. It is what lets the screen say
     * "still last month's number" rather than presenting a continued target as
     * a fresh one somebody chose this month.
     */
    carriedForward: boolean("carried_forward").notNull().default(false),

    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    createdById: text("created_by_id"),
    updatedById: text("updated_by_id"),
  },
  (t) => [
    uniqueIndex("sales_targets_key").on(t.userId, t.period),
    index("sales_targets_period_idx").on(t.period, t.status),
  ],
);

/**
 * The mix bands, one row per category per target.
 *
 * Three numbers rather than one, because §5 of the brief is explicit that not
 * every salesman can be held to exactly 30% Universal — a territory selling
 * into furniture and one selling into automotive are different books. Minimum
 * is what is not acceptable below, target is the ask, stretch is exceptional.
 */
export const salesTargetCategories = pgTable(
  "sales_target_categories",
  {
    id: text("id").primaryKey(),
    targetId: text("target_id")
      .notNull()
      .references(() => salesTargets.id, { onDelete: "cascade" }),
    categoryId: text("category_id").references(() => productCategories.id),
    /**
     * WHAT THIS BAND IS ABOUT, when it is a formulation rather than a category.
     *
     * Exactly one of `category_id` and `formulation_id` is set, which the check
     * below enforces. New bands are set on formulations — Universal / PU / Nano
     * is too broad to aim a salesman at, and nineteen liquids is a list
     * somebody can pick three from.
     *
     * `category_id` is NOT dropped and the rows already set against it are not
     * rewritten: a band somebody typed is a decision, and reinterpreting
     * "Universal 40%" as a formulation would be inventing which liquid they
     * meant. They go on scoring exactly as before until somebody replaces them,
     * which is the same treatment `activity_target` and
     * `collection_target_paise` get one table up.
     */
    formulationId: text("formulation_id").references(() => productFormulations.id),
    /** Basis points of total value. 3000 is 30%. */
    minimumBp: integer("minimum_bp").notNull().default(0),
    targetBp: integer("target_bp").notNull().default(0),
    stretchBp: integer("stretch_bp").notNull().default(0),
  },
  (t) => [
    uniqueIndex("sales_target_categories_key").on(t.targetId, t.categoryId),
    uniqueIndex("sales_target_categories_formulation_key").on(t.targetId, t.formulationId),
    /* One subject per band. Neither set is a row that scores nothing; both set
       is a row that would score twice. */
    check(
      "sales_target_categories_one_subject",
      sql`(category_id is null) <> (formulation_id is null)`,
    ),
    /* A band that does not increase would score a larger share lower than a
       smaller one — invisible until somebody is marked down for selling more
       of exactly what they were asked to sell. */
    check(
      "sales_target_categories_band_order",
      sql`minimum_bp <= target_bp and target_bp <= stretch_bp`,
    ),
  ],
);

/**
 * Every change to a published target, and why.
 *
 * §20 of the brief, and the reason it is a table rather than a line in
 * `audit_log`: the question somebody asks in March is "which targets moved for
 * the price revision", and an audit log can only answer that by grep. The
 * reason is a code from `performance.revisionReasons`, so it can be counted.
 *
 * A DRAFT is not revised, it is edited — nothing has been promised to anybody
 * yet, and logging every keystroke of target-setting would bury the four
 * changes that actually matter.
 */
export const salesTargetRevisions = pgTable(
  "sales_target_revisions",
  {
    id: text("id").primaryKey(),
    targetId: text("target_id")
      .notNull()
      .references(() => salesTargets.id, { onDelete: "cascade" }),
    /** `revenue`, `volume`, `mix:universal`, … — what moved. */
    field: text("field").notNull(),
    /** Rendered, not raw: "₹13,00,000" reads back in a year, "130000000" does not. */
    oldValue: text("old_value"),
    newValue: text("new_value"),
    reason: text("reason").notNull(),
    reasonNote: text("reason_note"),
    changedById: text("changed_by_id").references(() => users.id),
    /**
     * Stored ON the row beside the id, like `customer_am_changes` — a history
     * has to stay readable after the person leaves and their account goes.
     */
    changedByName: text("changed_by_name"),
    changedAt: timestamp("changed_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("sales_target_revisions_target_idx").on(t.targetId, t.changedAt)],
);

/**
 * The score, as a CACHE.
 *
 * Same rule as every other derived value here: never hand-edited, rebuilt by
 * `recomputeSalesPerformance()` in `lib/recompute.ts`. It exists because the
 * manager dashboard asks this question for thirty people at once and the
 * handset asks it on a 2G connection — computing six components and a mix over
 * a month of order lines on every read would make both unusable.
 *
 * It is NOT the same kind of column as `calls.next_step_*`, which record what
 * somebody was told on a day and must never be rebuilt. This is a reading of
 * the present, and a rebuild is a correction rather than a destruction.
 */
export const salesPerformance = pgTable(
  "sales_performance",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    period: text("period").notNull(),
    targetId: text("target_id").references(() => salesTargets.id, {
      onDelete: "set null",
    }),

    revenueTargetPaise: bigint("revenue_target_paise", { mode: "number" }),
    revenueActualPaise: bigint("revenue_actual_paise", { mode: "number" }).notNull().default(0),
    revenueAchievementBp: integer("revenue_achievement_bp"),

    volumeTargetMl: bigint("volume_target_ml", { mode: "number" }),
    volumeActualMl: bigint("volume_actual_ml", { mode: "number" }).notNull().default(0),
    volumeAchievementBp: integer("volume_achievement_bp"),

    mixAchievementBp: integer("mix_achievement_bp"),

    newCustomerTarget: integer("new_customer_target"),
    newCustomerActual: integer("new_customer_actual").notNull().default(0),
    newCustomerAchievementBp: integer("new_customer_achievement_bp"),

    collectionTargetPaise: bigint("collection_target_paise", { mode: "number" }),
    collectionActualPaise: bigint("collection_actual_paise", { mode: "number" }).notNull().default(0),
    collectionAchievementBp: integer("collection_achievement_bp"),
    /*
     * WHAT THAT MONEY WAS A SHARE OF — the book's overdue balance at the start
     * of the month.
     *
     * The target above is already the implied rupee figure, so scoring needs
     * nothing more. This is for READING: collection is not "money collected",
     * it is old debt worked down, and ₹2.4L says nothing until somebody knows
     * whether ₹3L was overdue or ₹80L. The web computes it live from
     * `PersonActuals`; the handset reads this row and nothing else, which is
     * why it has to travel.
     *
     * NULL means no base was recorded, which is not zero — zero is the claim
     * that nothing was overdue, and every row written before this column
     * existed would have been making it.
     */
    collectionBasePaise: bigint("collection_base_paise", { mode: "number" }),

    activityTarget: integer("activity_target"),
    activityActual: integer("activity_actual").notNull().default(0),
    activityAchievementBp: integer("activity_achievement_bp"),
    /** How many tasks were ASKED of them. The same role, one component along. */
    activityAssigned: integer("activity_assigned"),

    /** Out of 100, in basis points. 9140 is 91.40. */
    totalScoreBp: integer("total_score_bp").notNull().default(0),
    rating: text("rating"),
    /** Components nobody set a target for, whose weight was shared out. */
    untargeted: jsonb("untargeted").$type<string[]>(),

    /**
     * How much of the revenue could NOT be resolved to a catalogue SKU.
     *
     * Order lines carry a product NAME, and four of the sheet's names match
     * nothing. Those lines are real money and count towards revenue in full;
     * what they cannot do is contribute litres or a mix category. Carrying the
     * figure means the screen can say "the mix is computed over 94% of the
     * value" instead of presenting a share that is quietly wrong.
     */
    unmatchedRevenuePaise: bigint("unmatched_revenue_paise", { mode: "number" })
      .notNull()
      .default(0),

    computedAt: timestamp("computed_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("sales_performance_key").on(t.userId, t.period),
    index("sales_performance_period_idx").on(t.period),
  ],
);

export const salesPerformanceCategories = pgTable(
  "sales_performance_categories",
  {
    id: text("id").primaryKey(),
    performanceId: text("performance_id")
      .notNull()
      .references(() => salesPerformance.id, { onDelete: "cascade" }),
    categoryId: text("category_id").references(() => productCategories.id),
    /** The formulation this reading is about, where the band was set on one. */
    formulationId: text("formulation_id").references(() => productFormulations.id),
    targetBp: integer("target_bp").notNull().default(0),
    minimumBp: integer("minimum_bp").notNull().default(0),
    stretchBp: integer("stretch_bp").notNull().default(0),
    actualPaise: bigint("actual_paise", { mode: "number" }).notNull().default(0),
    /** Shown beside the share, never scored — see the unmatched note above. */
    actualMl: bigint("actual_ml", { mode: "number" }).notNull().default(0),
    actualBp: integer("actual_bp").notNull().default(0),
    /** `below-minimum` | `below-target` | `on-target` | `stretch` */
    status: text("status").notNull(),
    scoreBp: integer("score_bp").notNull().default(0),
  },
  (t) => [
    uniqueIndex("sales_performance_categories_key").on(t.performanceId, t.categoryId),
    uniqueIndex("sales_performance_categories_formulation_key").on(
      t.performanceId,
      t.formulationId,
    ),
  ],
);

/* ------------------------------------------- §3.31 customer health history */

/**
 * Where each customer stood at the end of a month.
 *
 * The one thing the owner dashboard cannot derive. Every other figure on it is
 * a read of the present or a sum over a window, but "how many customers came
 * BACK" is a comparison between two readings, and the earlier reading is gone
 * the moment it stops being true. A book with 145 at risk in both months looks
 * stable and may be 145 different people, half recovered and half newly
 * slipping — the counts cannot tell those apart and this can.
 *
 * WRITTEN NIGHTLY, over the CURRENT month's row. That is what makes a closed
 * month correct for free: it stops being overwritten on the last night of the
 * month, so the row is the band as it stood at month end, and no separate
 * month-end job has to fire on the right day to be right.
 *
 * It is a snapshot rather than a cache: a cache is rebuilt when the answer
 * changes, and rebuilding this would destroy the very thing it is for. Nothing
 * recomputes a past month, and nothing may learn to — the same rule the
 * `calls.next_step_*` columns follow. It also cannot be backfilled: before the
 * first night this ran there is no reading to compare against, and the screen
 * says so rather than showing a movement of zero.
 */
/**
 * What the field cost in a month, frozen at the end of it.
 *
 * Requirement 72's trend. A SNAPSHOT rather than a cache, and the distinction
 * is the whole reason the table exists: a trend derived live from the ledger
 * restates history every time somebody corrects an old claim or a manager
 * approves a day from three months ago — so the shape of the last twelve
 * months would change under the owner's eye without anything having happened.
 * `customer_health_snapshots` next door made the same argument first.
 *
 * The nightly pass rewrites the CURRENT month's row and never a past one,
 * which is what makes a closed month correct for free: it stops being
 * overwritten on the last night of the month, so no job has to fire on exactly
 * the right day.
 *
 * **It cannot be backfilled**, and the screen says "we cannot say yet" rather
 * than drawing a flat line — a month before this table existed has no honest
 * value, and drawing a zero for it would show the owner a cost reduction that
 * never happened.
 */
export const expenseMonthSnapshots = pgTable(
  "expense_month_snapshots",
  {
    id: text("id").primaryKey(),
    /** `YYYY-MM`, the same key everything else in this schema uses. */
    period: text("period").notNull(),
    /** Null is the company total; a user id is that person's row. */
    userId: text("user_id").references(() => users.id, { onDelete: "cascade" }),

    /* Approved money only, the same rule cost follows everywhere else. */
    travelPaise: bigint("travel_paise", { mode: "number" }).notNull().default(0),
    foodPaise: bigint("food_paise", { mode: "number" }).notNull().default(0),
    lodgingPaise: bigint("lodging_paise", { mode: "number" }).notNull().default(0),
    localTransportPaise: bigint("local_transport_paise", { mode: "number" }).notNull().default(0),
    otherPaise: bigint("other_paise", { mode: "number" }).notNull().default(0),
    /** Claimed and not yet decided. Kept apart so a slow month is not read as a cheap one. */
    awaitingPaise: bigint("awaiting_paise", { mode: "number" }).notNull().default(0),

    /* What it bought, so the trend is a ratio rather than a cost in a vacuum. */
    revenuePaise: bigint("revenue_paise", { mode: "number" }).notNull().default(0),
    metres: bigint("metres", { mode: "number" }).notNull().default(0),
    visitCount: integer("visit_count").notNull().default(0),
    newCustomerCount: integer("new_customer_count").notNull().default(0),
    salesmanCount: integer("salesman_count").notNull().default(0),

    computedAt: timestamp("computed_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    /* One row per period per person, and one for the company.
       The real index is `NULLS NOT DISTINCT` and lives in `0089` — Drizzle
       cannot render that, the same way it cannot render the trigram indexes in
       `0008` and `0013`. It matters: the company-wide row carries a null user,
       and without it two of those are both storable, which doubles the whole
       trend on the second nightly run of any month. */
    uniqueIndex("expense_month_snapshots_key").on(t.period, t.userId),
    index("expense_month_snapshots_period_idx").on(t.period),
  ],
);

export const customerHealthSnapshots = pgTable(
  "customer_health_snapshots",
  {
    id: text("id").primaryKey(),
    customerId: text("customer_id")
      .notNull()
      .references(() => customers.id, { onDelete: "cascade" }),
    /** `YYYY-MM`, the same key everything else in this schema uses. */
    period: text("period").notNull(),
    /** `active` | `at-risk` | `dormant` | `lost` — see `engines/inactivity.ts`. */
    band: text("band").notNull(),
    /**
     * The cycle the band was measured against, kept ON the row.
     *
     * A customer's cycle moves as they order, so a snapshot that stored only
     * the band could never be explained afterwards — "why was this account
     * dormant in March" has no answer once the cycle it was judged against has
     * changed underneath it.
     */
    cycleDays: integer("cycle_days"),
    /** Hundredths of a cycle: 250 is 2.5 cycles elapsed. Integers, like money. */
    cyclesElapsedBp: integer("cycles_elapsed_bp"),
    daysOverdue: integer("days_overdue"),
    lastOrderDate: date("last_order_date"),
    computedAt: timestamp("computed_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("customer_health_snapshots_key").on(t.customerId, t.period),
    index("customer_health_snapshots_period_idx").on(t.period, t.band),
  ],
);

/* --------------------------------------------------------- top customers */

/**
 * The Top customers report, as it was generated on the 1st of a month.
 *
 * One row per (month, span): on 1 October at 10:00 IST the 3-month report
 * covers July to September, the 6-month April to September and the 1-year
 * October to September — whole calendar months, ending with the last one
 * that has finished. It is GENERATED rather than read live because it is a
 * report somebody works from for a month: a sheet reconcile editing an old
 * order must not move a figure that was read out in a review last week.
 *
 * A SNAPSHOT, NOT A CACHE, like `customer_health_snapshots`: nothing rebuilds
 * a past month. Who may SEE a row is still decided at read time, from the
 * seats as they stand today — the report freezes the figures, not the book.
 */
export const topCustomerReports = pgTable(
  "top_customer_reports",
  {
    id: text("id").primaryKey(),
    /** `YYYY-MM` — the month the report was generated in, not one it covers. */
    month: text("month").notNull(),
    /** 3, 6 or 12. */
    spanMonths: integer("span_months").notNull(),
    /** First and last month covered, `YYYY-MM`, inclusive. */
    fromMonth: text("from_month").notNull(),
    toMonth: text("to_month").notNull(),
    /** Every approved order in the window, the denominator of "contribution". */
    totalPaise: bigint("total_paise", { mode: "number" }).notNull(),
    generatedAt: timestamp("generated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("top_customer_reports_key").on(t.month, t.spanMonths)],
);

/**
 * Every customer who bought anything in a report's window — not only the
 * top sixty — so the list can be ranked by sales or by order count, and its
 * length changed in settings, without regenerating anything.
 */
export const topCustomerReportRows = pgTable(
  "top_customer_report_rows",
  {
    id: text("id").primaryKey(),
    reportId: text("report_id")
      .notNull()
      .references(() => topCustomerReports.id, { onDelete: "cascade" }),
    customerId: text("customer_id")
      .notNull()
      .references(() => customers.id, { onDelete: "cascade" }),
    orders: integer("orders").notNull(),
    valuePaise: bigint("value_paise", { mode: "number" }).notNull(),
    /** Sales bills dated in the window — from the bills ledger, not the orders. */
    bills: integer("bills").notNull().default(0),
    /** One entry per month of the window, in order, zeros included. */
    months: jsonb("months")
      .$type<{ month: string; valuePaise: number; orders: number; bills?: number }[]>()
      .notNull(),
  },
  (t) => [
    uniqueIndex("top_customer_report_rows_key").on(t.reportId, t.customerId),
    index("top_customer_report_rows_value_idx").on(t.reportId, t.valuePaise),
  ],
);

/**
 * Customers somebody has said need attention to grow into top customers —
 * the Focus customers tab of Monthly targets.
 *
 * ONE ROW PER CUSTOMER, shared rather than a list per person: a shop worked by
 * a salesperson and a back office telecaller is one account, and two private
 * lists would let each assume the other was on it. Who sees an entry is the
 * customer's own scope, decided when it is read. Removing one deletes the row;
 * the audit log is where "who took it off, and when" is kept.
 */
export const focusCustomers = pgTable(
  "focus_customers",
  {
    id: text("id").primaryKey(),
    customerId: text("customer_id")
      .notNull()
      .references(() => customers.id, { onDelete: "cascade" }),
    addedById: text("added_by_id").references(() => users.id, { onDelete: "set null" }),
    /** Why it needs attention, in the words of whoever added it. Optional. */
    note: text("note"),
    addedAt: timestamp("added_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("focus_customers_customer_key").on(t.customerId)],
);

/**
 * THE PEOPLE AT A CUSTOMER, AND THEIR NUMBERS.
 *
 * A shop is not one phone. The owner decides, somebody else places the orders,
 * the accountant answers for the money and the godown man for the delivery —
 * and the CRM held one `phone`, one `alt_phone` and one `whatsapp_phone`, so a
 * payment reminder went to whichever number happened to be typed first.
 *
 * Three DESIGNATIONS, each held by at most one row per customer (partial
 * unique indexes, not a rule in a service the next writer will not know):
 *
 *   - `is_primary` — who we ring. Mirrors onto `customers.phone` and
 *     `contact_person`, which forty readers already use.
 *   - `for_whatsapp` — where WhatsApp goes by default. Mirrors onto
 *     `customers.whatsapp_phone`.
 *   - `for_payment_reminders` — where a reminder about money goes. Mirrors
 *     onto `customers.payment_whatsapp_phone`; unset falls back to WhatsApp.
 *
 * The mirrors are written in ONE place, `syncContactMirrors`, inside the same
 * transaction as every contact write, so the columns and this table cannot
 * disagree. A writer that still sets the columns directly (the sheet filling a
 * blank, the handset's customer edit) is folded back in by
 * `reconcileContacts`, which adds the number it finds rather than losing it.
 *
 * `role` is a code from `CONTACT_ROLES` in `lib/customer-contacts.ts`, never a
 * label, so a reworded role keeps resolving.
 */
export const customerContacts = pgTable(
  "customer_contacts",
  {
    id: text("id").primaryKey(),
    customerId: text("customer_id")
      .notNull()
      .references(() => customers.id, { onDelete: "cascade" }),
    name: text("name"),
    role: text("role").notNull().default("other"),
    /** Stored as typed digits: ten for a mobile, more for a landline. */
    phone: text("phone").notNull(),
    email: text("email"),
    note: text("note"),
    /**
     * The birthday, as a day and a month and never a year — nobody at a
     * counter is asked their age. Both or neither (a check constraint), and
     * null is "nobody asked", which is every contact that existed before.
     */
    birthDay: smallint("birth_day"),
    birthMonth: smallint("birth_month"),
    isPrimary: boolean("is_primary").notNull().default(false),
    forWhatsapp: boolean("for_whatsapp").notNull().default(false),
    forPaymentReminders: boolean("for_payment_reminders").notNull().default(false),
    sortOrder: integer("sort_order").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    createdById: text("created_by_id").references(() => users.id, { onDelete: "set null" }),
    updatedById: text("updated_by_id").references(() => users.id, { onDelete: "set null" }),
  },
  (t) => [
    index("customer_contacts_customer_idx").on(t.customerId),
    uniqueIndex("customer_contacts_one_primary").on(t.customerId).where(sql`${t.isPrimary}`),
    uniqueIndex("customer_contacts_one_whatsapp").on(t.customerId).where(sql`${t.forWhatsapp}`),
    uniqueIndex("customer_contacts_one_payment").on(t.customerId).where(sql`${t.forPaymentReminders}`),
    check(
      "customer_contacts_birthday_check",
      sql`(${t.birthDay} is null and ${t.birthMonth} is null) or (${t.birthDay} is not null and ${t.birthMonth} is not null and ${t.birthMonth} between 1 and 12 and ${t.birthDay} between 1 and 31)`,
    ),
  ],
);

/* ------------------------------------------------------- §3.32 website enquiry */

/**
 * A visitor's enquiry — from the website today, from Instagram, WhatsApp or
 * IndiaMART tomorrow. `source` says where it came from; `workspace` says
 * which app owns it, kept as the platform's own app-identity enum rather
 * than a second one, so this table can never drift from what `app_access`
 * already means by an app. It is `enquiries` for everything this table holds
 * today — Sales, Accounts and HR read the same app, filtered by assignment
 * and stage rather than by three different workspace values.
 *
 * It is its own identity, not a customer or a lead: what it carries here —
 * the raw submission, the stage somebody is working it through, who has it —
 * has no home on `customers`, and folding it in would repeat the mistake
 * `mbos_leads` made before it was abandoned (see `customerId` below). Once a
 * person is identified behind it, this points at a real `customers` row
 * (`kind = 'lead'` for somebody new) rather than copying their details a
 * second time.
 */
export const enquiryStageEnum = pgEnum("enquiry_stage", [
  "new",
  "contacted",
  "follow_up",
  "qualified",
  "converted",
  "closed",
  /* Not an enquiry at all — junk, a bot, a sales pitch. A stage rather than a
     delete: the website retransmits, and a deleted row would let the same
     submission arrive again as new (0361). */
  "spam",
]);

export const enquiryPriorityEnum = pgEnum("enquiry_priority", [
  "low",
  "normal",
  "high",
  "urgent",
]);

export const enquiries = pgTable(
  "enquiries",
  {
    id: text("id").primaryKey(),
    /**
     * Which app owns the row. NOT defaulted, and the migration that creates
     * this table does not default it either — a value added to an enum may
     * not be USED in the transaction that adds it, and drizzle-kit applies
     * every pending migration in one, so `default 'enquiries'` here would
     * fail on any database that has not already been through 0134. The two
     * have to agree: a default declared here and absent there is drift that
     * type-checks clean and fails at the database, on `mahekone_test` and on
     * prod, both of which are built from the migrations. Every writer names
     * it — there is exactly one, and it names `ENQUIRY_WORKSPACE`.
     */
    workspace: appIdEnum("workspace").notNull(),
    /**
     * Null until a person is identified behind it. Set once, to an existing
     * customer or a freshly created `kind = 'lead'` row — never merged,
     * never overwritten, and never required: an enquiry that turns out to be
     * spam or a wrong number is allowed to stay unlinked forever.
     */
    customerId: text("customer_id").references(() => customers.id, { onDelete: "set null" }),
    /** Where it came from — website, Instagram, WhatsApp, IndiaMART. Free text: this list grows without a migration. */
    source: text("source").notNull(),
    /** Which form or page within that source, where it is known. */
    sourceForm: text("source_form"),
    /**
     * The website's own coarse classification of the submission — GENERAL,
     * SALES, DISTRIBUTOR, CAREER, LOGISTICS — a sibling of `sourceForm`
     * rather than part of it: `sourceForm` names which form was filled in,
     * this names what the website's own backend filed it under. Free text
     * like `source`/`sourceForm`, not a Postgres enum: the accepted values
     * are validated once, at the ingestion boundary
     * (`enquiry-ingest-validation.ts`'s `ENQUIRY_SOURCE_CATEGORIES`), and a
     * ninth value there needs no migration here. Optional — an older
     * producer, or any submission that never sent one, leaves it null.
     */
    category: text("category"),
    /** The visitor's own submitted fields, kept exactly as sent regardless of how parsing changes later. */
    rawSubmission: jsonb("raw_submission").$type<Record<string, unknown>>().notNull(),
    /**
     * What a person CORRECTED of the submission — `{ name, phone, email,
     * company, message }`, only the keys somebody changed (0361). Read OVER
     * `rawSubmission` (`effectiveSubmission`), never written into it: the raw
     * stays exactly as the visitor sent it, and the enquiry's activity carries
     * each correction's before and after. Null until somebody corrects one.
     */
    corrections: jsonb("corrections").$type<Record<string, string>>(),
    /**
     * The name/phone/email/company/message VALUES `readSubmissionFields`
     * already reads off `rawSubmission` — joined into one string, at write
     * time, so the search box can match what a visitor actually typed
     * without ever matching a JSON key name. Never re-derived from
     * `rawSubmission` on read: `rawSubmission` itself is kept exactly as
     * sent, so this only needs computing once, the same day the row is
     * written.
     */
    searchText: text("search_text").notNull().default(""),
    stage: enquiryStageEnum("stage").notNull().default("new"),
    priority: enquiryPriorityEnum("priority").notNull().default("normal"),
    /** Null means unassigned. Never a sentinel user, and never automatic on receipt. */
    assignedToId: text("assigned_to_id").references(() => users.id),
    /** When the visitor submitted it — not when this row was written; see createdAt for that. */
    receivedAt: timestamp("received_at", { withTimezone: true }).notNull(),
    /** Whatever id the source system supplies, so a genuine retransmission is a no-op rather than a second row. Same part `orders.externalRef` already plays. */
    externalRef: text("external_ref"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    createdById: text("created_by_id"),
    updatedById: text("updated_by_id"),
  },
  (t) => [
    index("enquiries_workspace_stage_idx").on(t.workspace, t.stage),
    index("enquiries_assigned_idx").on(t.workspace, t.assignedToId),
    index("enquiries_priority_idx").on(t.workspace, t.priority),
    index("enquiries_received_idx").on(t.receivedAt),
    index("enquiries_customer_idx").on(t.customerId),
    /** The Unassigned view, and only that view — an enquiry with an assignee never touches this. */
    index("enquiries_unassigned_idx")
      .on(t.workspace, t.receivedAt)
      .where(sql`assigned_to_id is null`),
    /** A retransmission is only the same enquiry if it also names the same source — an externalRef from a future Instagram/WhatsApp/IndiaMART integration is a different id space and must not collide with the website's. */
    uniqueIndex("enquiries_source_external_ref_key").on(t.source, t.externalRef),
  ],
);

/**
 * The enquiry's own visible business timeline — received, viewed, assigned,
 * contacted, a note, a stage change. Kept apart from `audit_log`: that is
 * the compliance record of which field changed under which authority, this
 * is the story a person reads to understand what happened to the enquiry,
 * the same split `complaint_status_history` already draws for complaints.
 */
export const enquiryActivity = pgTable(
  "enquiry_activity",
  {
    id: text("id").primaryKey(),
    enquiryId: text("enquiry_id")
      .notNull()
      .references(() => enquiries.id, { onDelete: "cascade" }),
    /** e.g. `received`, `assigned`, `stage_changed` — free text, like `timeline_events.eventType`, so a new kind never needs a migration. */
    kind: text("kind").notNull(),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
    /** Null for a system-produced event such as `received`. */
    actorUserId: text("actor_user_id").references(() => users.id),
    note: text("note"),
    /** The small structured detail a kind needs, e.g. `{from, to}` for a stage or assignment change. */
    meta: jsonb("meta").$type<Record<string, unknown>>(),
  },
  (t) => [index("enquiry_activity_enquiry_idx").on(t.enquiryId, t.at.desc())],
);

/**
 * One enquiry may produce more than one order over its life, so a single
 * `linkedOrderId` on `enquiries` would only ever be able to name one — this
 * is a proper join instead. Deleting either side removes only the LINK: an
 * enquiry and an order are each real independently of whether the other
 * still exists.
 */
/**
 * WHAT WAS DELETED, SO IT STAYS DELETED. The website retransmits a submission
 * until it is acknowledged, and `createEnquiryFromWebsite` recognises a resend
 * by its (source, external ref). A deleted enquiry takes that row with it, so
 * the ref is kept here and a resend is answered "already received" instead of
 * arriving again as new. Nothing else about the enquiry is kept.
 */
export const enquiryDeletions = pgTable(
  "enquiry_deletions",
  {
    source: text("source").notNull(),
    externalRef: text("external_ref").notNull(),
    deletedAt: timestamp("deleted_at", { withTimezone: true }).notNull().defaultNow(),
    deletedById: text("deleted_by_id").references(() => users.id),
  },
  (t) => [primaryKey({ name: "enquiry_deletions_pk", columns: [t.source, t.externalRef] })],
);

export const enquiryOrders = pgTable(
  "enquiry_orders",
  {
    id: text("id").primaryKey(),
    enquiryId: text("enquiry_id")
      .notNull()
      .references(() => enquiries.id, { onDelete: "cascade" }),
    orderId: text("order_id")
      .notNull()
      .references(() => orders.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    createdById: text("created_by_id").references(() => users.id),
  },
  (t) => [
    uniqueIndex("enquiry_orders_pair_key").on(t.enquiryId, t.orderId),
    index("enquiry_orders_order_idx").on(t.orderId),
  ],
);

/* --------------------------------------------------------------- relations */

export const usersRelations = relations(users, ({ many, one }) => ({
  customers: many(customers),
  calls: many(calls),
  appAccess: many(appAccess),
  attendance: many(attendance),
  reportsTo: one(users, {
    fields: [users.reportsToId],
    references: [users.id],
    relationName: "reportsTo",
  }),
}));

export const appAccessRelations = relations(appAccess, ({ one }) => ({
  user: one(users, { fields: [appAccess.userId], references: [users.id] }),
}));

export const appModuleAccessRelations = relations(appModuleAccess, ({ one }) => ({
  user: one(users, { fields: [appModuleAccess.userId], references: [users.id] }),
}));

export const attendanceRelations = relations(attendance, ({ one }) => ({
  user: one(users, { fields: [attendance.userId], references: [users.id] }),
}));

export const customersRelations = relations(customers, ({ one, many }) => ({
  owner: one(users, { fields: [customers.ownerId], references: [users.id] }),
  salesAm: one(users, {
    fields: [customers.salesAmId],
    references: [users.id],
    relationName: "salesAm",
  }),
  backOfficeAm: one(users, {
    fields: [customers.backOfficeAmId],
    references: [users.id],
    relationName: "backOfficeAm",
  }),
  bills: many(bills),
  calls: many(calls),
  orders: many(orders),
  reminders: many(reminders),
  complaints: many(complaints),
  messages: many(waMessages),
  enquiries: many(enquiries),
  followUpState: one(followUpStates, {
    fields: [customers.id],
    references: [followUpStates.customerId],
  }),
  watchItem: one(inactiveWatchItems, {
    fields: [customers.id],
    references: [inactiveWatchItems.customerId],
  }),
}));

export const callsRelations = relations(calls, ({ one }) => ({
  customer: one(customers, { fields: [calls.customerId], references: [customers.id] }),
  user: one(users, { fields: [calls.userId], references: [users.id] }),
}));

export const billsRelations = relations(bills, ({ one, many }) => ({
  customer: one(customers, { fields: [bills.customerId], references: [customers.id] }),
  order: one(orders, { fields: [bills.orderId], references: [orders.id] }),
  payments: many(payments),
}));

export const paymentReceiptsRelations = relations(paymentReceipts, ({ one, many }) => ({
  customer: one(customers, {
    fields: [paymentReceipts.customerId],
    references: [customers.id],
  }),
  lines: many(payments),
}));

export const paymentsRelations = relations(payments, ({ one }) => ({
  receipt: one(paymentReceipts, {
    fields: [payments.receiptId],
    references: [paymentReceipts.id],
  }),
  bill: one(bills, { fields: [payments.billId], references: [bills.id] }),
  customer: one(customers, { fields: [payments.customerId], references: [customers.id] }),
}));

export const ordersRelations = relations(orders, ({ one, many }) => ({
  customer: one(customers, { fields: [orders.customerId], references: [customers.id] }),
  user: one(users, { fields: [orders.userId], references: [users.id] }),
  bills: many(bills),
  enquiryLinks: many(enquiryOrders),
}));

export const remindersRelations = relations(reminders, ({ one }) => ({
  customer: one(customers, { fields: [reminders.customerId], references: [customers.id] }),
  assignedUser: one(users, {
    fields: [reminders.assignedUserId],
    references: [users.id],
  }),
  enquiry: one(enquiries, { fields: [reminders.enquiryId], references: [enquiries.id] }),
}));

export const enquiriesRelations = relations(enquiries, ({ one, many }) => ({
  customer: one(customers, { fields: [enquiries.customerId], references: [customers.id] }),
  assignedTo: one(users, { fields: [enquiries.assignedToId], references: [users.id] }),
  activity: many(enquiryActivity),
  reminders: many(reminders),
  orderLinks: many(enquiryOrders),
}));

export const enquiryActivityRelations = relations(enquiryActivity, ({ one }) => ({
  enquiry: one(enquiries, { fields: [enquiryActivity.enquiryId], references: [enquiries.id] }),
  actor: one(users, { fields: [enquiryActivity.actorUserId], references: [users.id] }),
}));

export const enquiryOrdersRelations = relations(enquiryOrders, ({ one }) => ({
  enquiry: one(enquiries, { fields: [enquiryOrders.enquiryId], references: [enquiries.id] }),
  order: one(orders, { fields: [enquiryOrders.orderId], references: [orders.id] }),
}));

export const complaintsRelations = relations(complaints, ({ one, many }) => ({
  customer: one(customers, { fields: [complaints.customerId], references: [customers.id] }),
  loggedBy: one(users, { fields: [complaints.loggedByUserId], references: [users.id] }),
  bill: one(bills, { fields: [complaints.billId], references: [bills.id] }),
  history: many(complaintStatusHistory),
  images: many(complaintImages),
}));

export const complaintImagesRelations = relations(complaintImages, ({ one }) => ({
  complaint: one(complaints, {
    fields: [complaintImages.complaintId],
    references: [complaints.id],
  }),
}));

export const complaintStatusHistoryRelations = relations(
  complaintStatusHistory,
  ({ one }) => ({
    complaint: one(complaints, {
      fields: [complaintStatusHistory.complaintId],
      references: [complaints.id],
    }),
  }),
);

export const waMessagesRelations = relations(waMessages, ({ one }) => ({
  customer: one(customers, { fields: [waMessages.customerId], references: [customers.id] }),
  user: one(users, { fields: [waMessages.userId], references: [users.id] }),
  run: one(waRuns, { fields: [waMessages.runId], references: [waRuns.id] }),
}));

export const waRunsRelations = relations(waRuns, ({ one, many }) => ({
  user: one(users, { fields: [waRuns.userId], references: [users.id] }),
  messages: many(waMessages),
}));

export const feedbackRelations = relations(feedback, ({ one, many }) => ({
  user: one(users, { fields: [feedback.userId], references: [users.id] }),
  handledBy: one(users, { fields: [feedback.handledById], references: [users.id] }),
  messages: many(feedbackMessages),
}));

export const feedbackMessagesRelations = relations(feedbackMessages, ({ one }) => ({
  feedback: one(feedback, {
    fields: [feedbackMessages.feedbackId],
    references: [feedback.id],
  }),
  author: one(users, { fields: [feedbackMessages.authorId], references: [users.id] }),
}));

export const followUpStatesRelations = relations(followUpStates, ({ one }) => ({
  customer: one(customers, {
    fields: [followUpStates.customerId],
    references: [customers.id],
  }),
}));

export const inactiveWatchItemsRelations = relations(inactiveWatchItems, ({ one }) => ({
  customer: one(customers, {
    fields: [inactiveWatchItems.customerId],
    references: [customers.id],
  }),
}));

/* ------------------------------------------------------------------- types */

export type User = typeof users.$inferSelect;
export type AppAccess = typeof appAccess.$inferSelect;
export type AppModuleAccess = typeof appModuleAccess.$inferSelect;
export type Attendance = typeof attendance.$inferSelect;
export type Customer = typeof customers.$inferSelect;
export type Call = typeof calls.$inferSelect;
export type Order = typeof orders.$inferSelect;
export type Bill = typeof bills.$inferSelect;
export type Payment = typeof payments.$inferSelect;
export type FollowUpState = typeof followUpStates.$inferSelect;
export type FollowUpAttempt = typeof followUpAttempts.$inferSelect;
export type Reminder = typeof reminders.$inferSelect;
export type Complaint = typeof complaints.$inferSelect;
export type Product = typeof products.$inferSelect;
export type ProductFormulation = typeof productFormulations.$inferSelect;
export type ProductBrand = typeof productBrands.$inferSelect;
export type FinishedGood = typeof finishedGoods.$inferSelect;
export type ProductAlias = typeof productAliases.$inferSelect;
export type CatalogueException = typeof catalogueExceptions.$inferSelect;
export type InteractionProductLine = typeof interactionProductLines.$inferSelect;
export type QuickNote = typeof quickNotes.$inferSelect;
export type Interaction = typeof calls.$inferSelect;
export type ComplaintImage = typeof complaintImages.$inferSelect;
export type ComplaintStatusHistory = typeof complaintStatusHistory.$inferSelect;
export type MonthlyTarget = typeof monthlyTargets.$inferSelect;
export type WaTemplate = typeof waTemplates.$inferSelect;
export type Attachment = typeof attachments.$inferSelect;
export type WaMessage = typeof waMessages.$inferSelect;
export type WaRun = typeof waRuns.$inferSelect;
export type WaReply = typeof waReplies.$inferSelect;
export type InactiveWatchItem = typeof inactiveWatchItems.$inferSelect;
export type HelpArticle = typeof helpArticles.$inferSelect;
export type Notification = typeof notifications.$inferSelect;
export type Feedback = typeof feedback.$inferSelect;
export type FeedbackMessage = typeof feedbackMessages.$inferSelect;
export type EodReport = typeof eodReports.$inferSelect;
export type AppSetting = typeof appSettings.$inferSelect;
export type JobRun = typeof jobRuns.$inferSelect;
export type AuditEntry = typeof auditLog.$inferSelect;
export type SheetSyncRun = typeof sheetSyncRuns.$inferSelect;
export type SheetOrderRow = typeof sheetOrderRows.$inferSelect;
export type Employee = typeof employees.$inferSelect;
export type SheetPaymentRow = typeof sheetPaymentRows.$inferSelect;
export type SheetPartyRow = typeof sheetPartyRows.$inferSelect;
export type SheetTakenOrderRow = typeof sheetTakenOrderRows.$inferSelect;

/* ------------------------------------------------------------- MBOS types */

export type TimelineEvent = typeof timelineEvents.$inferSelect;
export type MbosDevice = typeof mbosDevices.$inferSelect;
export type MbosJourneyPlan = typeof mbosJourneyPlans.$inferSelect;
export type MbosJourneyStop = typeof mbosJourneyStops.$inferSelect;
export type MbosSample = typeof mbosSamples.$inferSelect;
export type MbosVisit = typeof mbosVisits.$inferSelect;
export type LeadStageTransition = typeof leadStageTransitions.$inferSelect;
export type DistributorProfile = typeof distributorProfiles.$inferSelect;
export type DistributorSalesman = typeof distributorSalesmen.$inferSelect;
export type SampleFeedback = typeof sampleFeedback.$inferSelect;
export type MbosExpense = typeof mbosExpenses.$inferSelect;
export type MbosExpenseClaim = typeof mbosExpenseClaims.$inferSelect;
export type MbosAttendanceDay = typeof mbosAttendanceDays.$inferSelect;
export type MbosEvidenceReview = typeof mbosEvidenceReviews.$inferSelect;
export type MbosLeaveRequest = typeof mbosLeaveRequests.$inferSelect;
export type MbosLeaveBalance = typeof mbosLeaveBalances.$inferSelect;
export type MbosTour = typeof mbosTours.$inferSelect;
export type MbosTask = typeof mbosTasks.$inferSelect;
export type MbosCompetitorRecord = typeof mbosCompetitorRecords.$inferSelect;
export type MbosInternalNote = typeof mbosInternalNotes.$inferSelect;
export type MbosDocument = typeof mbosDocuments.$inferSelect;
export type MbosCourse = typeof mbosCourses.$inferSelect;
export type MbosCourseProgress = typeof mbosCourseProgress.$inferSelect;
export type MbosApproval = typeof mbosApprovals.$inferSelect;
export type MbosSyncReceipt = typeof mbosSyncReceipts.$inferSelect;
export type MbosConflict = typeof mbosConflicts.$inferSelect;
export type MbosPriceListEntry = typeof mbosPriceList.$inferSelect;
export type MbosScheme = typeof mbosSchemes.$inferSelect;

/* ------------------------------------------------------- expense policy */

export type ExpensePolicy = typeof expensePolicies.$inferSelect;
export type ExpensePolicyRule = typeof expensePolicyRules.$inferSelect;
export type ExpenseGrade = typeof expenseGrades.$inferSelect;
export type ExpenseGradeMapping = typeof expenseGradeMap.$inferSelect;
export type ExpenseCityClass = typeof expenseCityClasses.$inferSelect;
export type ExpenseMonthSnapshot = typeof expenseMonthSnapshots.$inferSelect;
export type MbosTravelMode = typeof mbosTravelModes.$inferSelect;
export type MbosExpenseDay = typeof mbosExpenseDays.$inferSelect;
export type MbosTravelLeg = typeof mbosTravelLegs.$inferSelect;
export type MbosExpenseException = typeof mbosExpenseExceptions.$inferSelect;

/**
 * Road distance and driving time between two points, as answered by Ola Maps.
 *
 * A CACHE, and nothing derives from it that cannot be recomputed. Empty it and
 * every screen falls back to the straight-line answer it gave before, which is
 * also exactly what happens when Ola is unreachable — so an outage and an
 * empty cache are the same, already-handled thing.
 *
 * Keyed on the ROUNDED coordinate rather than on a customer, because a leg
 * starts wherever the salesman is — his home, a live fix, a shop — and only
 * some of those are rows in `customers`. Four decimal places is about eleven
 * metres, which is inside the accuracy of the handset fixes themselves, so the
 * rounding cannot lose a distinction the data carries and it stops a re-plan
 * from being a fresh bill.
 *
 * DIRECTED. One-ways and divided carriageways mean A to B is not always B to
 * A, and a cache that folded the two would quietly report the wrong way round.
 */
export const roadLegs = pgTable(
  "road_legs",
  {
    id: text("id").primaryKey(),
    /** `legKey` in `lib/road-legs.ts` — the one place the rounding is decided. */
    fromKey: text("from_key").notNull(),
    toKey: text("to_key").notNull(),
    metres: integer("metres").notNull(),
    seconds: integer("seconds").notNull(),
    fetchedAt: timestamp("fetched_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("road_legs_pair_key").on(t.fromKey, t.toKey)],
);

/**
 * The road Ola guessed across a gap in a trail, cached by its two ends.
 *
 * A CACHE, like `road_legs` above it, and nothing derives from it that cannot
 * be recomputed. Empty it and every gap on the Live map falls back to the
 * straight dashed line it drew before — which is also exactly what an
 * unreachable Ola looks like, so the two are one already-handled thing.
 *
 * WHAT IS STORED IS A GUESS, and every screen that draws it says so. Ola
 * answers the route its engine recommends, not the route anybody took; whether
 * a particular gap is short enough for that guess to be worth drawing is
 * `lib/engines/trail-gap-route.ts`, and it is never drawn as evidence and
 * never added to a distance anybody is measured on.
 *
 * Keyed on the ROUNDED coordinate — `legKey` in `lib/road-legs.ts`, the same
 * four decimal places the road legs beside it use — because a gap's two ends
 * never change once the day is past, and the same two ends recur every
 * morning of the week. DIRECTED for the same reason road distance is.
 */
export const trailGapRoutes = pgTable(
  "trail_gap_routes",
  {
    id: text("id").primaryKey(),
    /** `legKey` in `lib/road-legs.ts` — the one place the rounding is decided. */
    fromKey: text("from_key").notNull(),
    toKey: text("to_key").notNull(),
    /**
     * Ola's own encoded polyline, stored as sent.
     *
     * A tenth of the size of the decoded points, and re-decoding it on read
     * means the decoder is exercised by every cache hit rather than only by a
     * fresh fetch — which is the half that can be wrong silently.
     */
    polyline: text("polyline").notNull(),
    /** Ola's figure for the route, kept for a reader rather than for a decision. */
    metres: integer("metres").notNull().default(0),
    fetchedAt: timestamp("fetched_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("trail_gap_routes_pair_key").on(t.fromKey, t.toKey)],
);


/* ---------------------------------------------------------------------------
 * PRICE LISTS — MahekOne's own, for every app.
 *
 * Mahek issues a price list per region, per freight term and per negotiated
 * account: "MP & CG", "Odisha To Pay", "Odisha Paid", "S M Distributor", and
 * a few dozen more, each a PDF of one grid — products down, pack sizes across,
 * a GST-inclusive price per can in every cell — under a header naming the
 * reference, the effective date, the tax basis and who pays the transport.
 *
 * It is GLOBAL rather than a field-app table. `mbos_price_list` above is
 * keyed on a party-sheet tag and holds zero rows; it stays only until the
 * handset reads from here. A lead converted at a desk, a telecaller pricing
 * an order on the phone and a salesman standing in a shop all ask the same
 * question — what does THIS shop pay for THIS can today — and one answer is
 * the whole point.
 *
 * What the four sample lists established, and the shape follows from it:
 *
 * - The sheet's Rate is ex-GST and the PDF is inclusive. Times 1.18 lands on
 *   the PDF to the rupee across every list, so rates are STORED ex-GST and the
 *   inclusive figure is derived beside them.
 * - "Paid" is "To Pay" plus twelve rupees a litre, on every product. A list
 *   can therefore be DERIVED from a parent by a rule rather than typed, and a
 *   derived list cannot drift from its parent.
 * - Which list applies is a HIERARCHY, narrowest wins: a named customer over a
 *   salesman over a beat over an area over a city over a district over a
 *   state over a customer type over everybody, then the freight term.
 * - A document is parsed into STAGING first and published by a person, exactly
 *   as the catalogue import and the sheet projections work: raw text beside
 *   the normalised value, an unmatched product held rather than guessed.
 * ------------------------------------------------------------------------- */

/** Where a list's prices are measured from. */
export const PRICE_DELIVERY_BASES = ["for_mumbai", "for_godown", "door_delivery", "ex_factory"] as const;
export type PriceDeliveryBasis = (typeof PRICE_DELIVERY_BASES)[number];
/** Who pays the transport. `not_stated` is a list whose header said neither. */
export const PRICE_FREIGHT_TERMS = ["to_pay", "paid", "not_stated"] as const;
export type PriceFreightTerm = (typeof PRICE_FREIGHT_TERMS)[number];
export const PRICE_LIST_STATUSES = ["draft", "published", "superseded", "withdrawn"] as const;
export type PriceListStatus = (typeof PRICE_LIST_STATUSES)[number];
export const PRICE_SCOPE_KINDS = [
  "everybody",
  "state",
  "district",
  "city",
  "area",
  "beat",
  "customer_type",
  "salesman",
  "customer",
] as const;
export type PriceScopeKind = (typeof PRICE_SCOPE_KINDS)[number];
export const PRICE_DOCUMENT_STATUSES = [
  "queued",
  "extracting",
  "classifying",
  "normalising",
  "matching",
  "validating",
  "parsed",
  "needs_review",
  "published",
  "rejected",
  "failed",
] as const;
export type PriceDocumentStatus = (typeof PRICE_DOCUMENT_STATUSES)[number];
export const PRICE_MATCH_STATUSES = ["matched", "alias", "suggested", "held", "skipped", "manual"] as const;
export type PriceMatchStatus = (typeof PRICE_MATCH_STATUSES)[number];
export const PRICE_DISCOUNT_KINDS = ["advance_payment", "quantity", "prompt_payment", "other"] as const;
export type PriceDiscountKind = (typeof PRICE_DISCOUNT_KINDS)[number];

/**
 * How a derived list is computed from its parent. `per_litre_paise` is the
 * freight rule the Odisha pair follows; `percent_bp` is a margin or a revision;
 * `per_can_paise` is a flat container premium such as the tin can's 200.
 */
export type PriceDerivation =
  | { kind: "per_litre_paise"; paise: number }
  | { kind: "percent_bp"; bp: number }
  | { kind: "per_can_paise"; paise: number };

/** What the filename said before anybody read the file. Proposals, never facts. */
export type PriceFilenameHints = {
  region: string | null;
  freightTerm: PriceFreightTerm | null;
  monthIso: string | null;
  customer: string | null;
  tokens: string[];
};

/** Where a parsed cell sits in the source, so a reviewer can open it. */
export type PriceSourceRef = { page: number; row: number; col: number };

export type PriceParsedHeader = {
  refNo: string | null;
  effectiveFrom: string | null;
  taxBasis: "inclusive" | "exclusive" | null;
  gstBp: number | null;
  deliveryBasis: PriceDeliveryBasis | null;
  freightTerm: PriceFreightTerm | null;
  validityDays: number | null;
  signatory: string | null;
  /** The discount sentences the document printed, kept with the header until publish copies them onto the list. */
  discountTerms?: Array<{
    kind: PriceDiscountKind;
    percentBp: number;
    thresholdLitres: number | null;
    thresholdPaise: number | null;
    rawText: string;
  }>;
  /** The terms block as printed, for the list's `termsText`. */
  termsText?: string | null;
  /** The list's own name, where the file says it — a MahekOne PDF carries it in its Title. */
  listName?: string | null;
};

/**
 * The file, and what became of reading it.
 *
 * One row per upload, deduplicated on the bytes: the same PDF sent twice is
 * one document. `parseStatus` walks the pipeline's stages in order so a screen
 * can draw where a file is, and `extractedText` keeps what the reader saw so
 * a changed rule re-parses what is stored without touching the bytes.
 */
export const priceListDocuments = pgTable(
  "price_list_documents",
  {
    id: text("id").primaryKey(),
    attachmentId: text("attachment_id").references(() => attachments.id),
    fileHash: text("file_hash").notNull(),
    filename: text("filename").notNull(),
    /** `pdf_text` | `pdf_scan` | `image` — decided from the bytes, never the name. */
    sourceKind: text("source_kind").notNull().default("pdf_text"),
    byteSize: integer("byte_size"),
    pageCount: integer("page_count"),
    filenameHints: jsonb("filename_hints").$type<PriceFilenameHints>(),
    parseStatus: text("parse_status").notNull().default("queued"),
    stageStartedAt: timestamp("stage_started_at", { withTimezone: true }),
    stageNote: text("stage_note"),
    /** Bumped when the reading rule changes; a lower number is a document worth re-parsing. */
    parserVersion: integer("parser_version"),
    /** Null for the deterministic reader. Named where a model read a scan. */
    modelUsed: text("model_used"),
    /** `grid` | `long` | `unknown`. */
    layout: text("layout"),
    /** 0 to 100. Below `pricing.parseConfidenceFloor` the document waits for a person. */
    confidence: integer("confidence"),
    extractedText: text("extracted_text"),
    header: jsonb("header").$type<PriceParsedHeader>(),
    problems: jsonb("problems").$type<string[]>().notNull().default([]),
    /** The list this document was published as. Text, not a key, because the two tables point at each other. */
    priceListId: text("price_list_id"),
    uploadedById: text("uploaded_by_id").references(() => users.id),
    parsedAt: timestamp("parsed_at", { withTimezone: true }),
    publishedAt: timestamp("published_at", { withTimezone: true }),
    publishedById: text("published_by_id").references(() => users.id),
    rejectedAt: timestamp("rejected_at", { withTimezone: true }),
    rejectedById: text("rejected_by_id").references(() => users.id),
    rejectReason: text("reject_reason"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("price_list_documents_hash_key").on(t.fileHash),
    index("price_list_documents_status_idx").on(t.parseStatus, t.createdAt),
  ],
);

/**
 * The list itself. A new month is a new row pointing at the old one through
 * `supersedesId`; publishing the new one dates the old one out and marks it
 * `superseded`. Nothing here is deleted — an order priced in March has to
 * stay explainable in September.
 */
export const priceLists = pgTable(
  "price_lists",
  {
    id: text("id").primaryKey(),
    /** As printed — "PL0105". Not unique: Mahek's own numbering repeats. */
    refNo: text("ref_no"),
    name: text("name").notNull(),
    version: integer("version").notNull().default(1),
    supersedesId: text("supersedes_id").references((): AnyPgColumn => priceLists.id),
    documentId: text("document_id").references(() => priceListDocuments.id),
    effectiveFrom: date("effective_from").notNull(),
    /** Null means open-ended. Set by the list that supersedes it, or by withdrawal. */
    effectiveTo: date("effective_to"),
    validityDays: integer("validity_days"),
    /** `inclusive` | `exclusive` — what the DOCUMENT printed. Rates are always stored ex-GST. */
    taxBasis: text("tax_basis").notNull().default("inclusive"),
    gstBp: integer("gst_bp").notNull().default(1800),
    deliveryBasis: text("delivery_basis"),
    freightTerm: text("freight_term").notNull().default("not_stated"),
    /** Freight in paise per litre where the header states one; informational beside `derivation`. */
    freightPerLitrePaise: bigint("freight_per_litre_paise", { mode: "number" }),
    parentListId: text("parent_list_id").references((): AnyPgColumn => priceLists.id),
    derivation: jsonb("derivation").$type<PriceDerivation>(),
    /** `per_can` | `per_litre`. Every sample is per can; the second exists for the exception. */
    unitBasis: text("unit_basis").notNull().default("per_can"),
    status: text("status").notNull().default("draft"),
    /**
     * `standard` | `agreed`. An `agreed` list is ONE shop's agreed prices, made
     * by approving a special-price request; it layers over whatever list the
     * shop is otherwise on, and it is the only list a later approval may write
     * a rate into. A shared list is never one.
     */
    kind: text("kind").notNull().default("standard"),
    /**
     * THE BOOK this version belongs to: the id of the lineage's first version.
     * Kept by the `price_lists_book_id` trigger on every insert and on every
     * change of `supersedes_id`, so no write path has to remember it.
     */
    bookId: text("book_id"),
    /**
     * Shops this DRAFT takes from other books when it is published — "move
     * here" answered before publishing. `[{ customerId, fromBookId }]`,
     * applied and cleared by `publishDraftIn`.
     */
    pendingMoves: jsonb("pending_moves").$type<Array<{ customerId: string; fromBookId: string }>>(),
    termsText: text("terms_text"),
    signatory: text("signatory"),
    notes: text("notes"),
    publishedAt: timestamp("published_at", { withTimezone: true }),
    publishedById: text("published_by_id").references(() => users.id),
    withdrawnAt: timestamp("withdrawn_at", { withTimezone: true }),
    withdrawnById: text("withdrawn_by_id").references(() => users.id),
    withdrawReason: text("withdraw_reason"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    createdById: text("created_by_id").references(() => users.id),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    updatedById: text("updated_by_id").references(() => users.id),
  },
  (t) => [
    index("price_lists_status_idx").on(t.status, t.effectiveFrom),
    index("price_lists_supersedes_idx").on(t.supersedesId),
    index("price_lists_parent_idx").on(t.parentListId),
    index("price_lists_book_idx").on(t.bookId, t.version),
  ],
);

/**
 * One row per list per SKU, and per slab where a list has them.
 *
 * `rateExGstPaise` is the stored number; the inclusive figure is derived on
 * write and kept beside it so the screen prints what the PDF printed without
 * rounding twice. The raw texts are what the document said and stay on the
 * row after publishing, because "why is this 643" is asked months later.
 */
export const priceListRates = pgTable(
  "price_list_rates",
  {
    id: text("id").primaryKey(),
    priceListId: text("price_list_id")
      .notNull()
      .references(() => priceLists.id, { onDelete: "cascade" }),
    productId: text("product_id")
      .notNull()
      .references(() => products.id),
    rateExGstPaise: bigint("rate_ex_gst_paise", { mode: "number" }).notNull(),
    rateInclGstPaise: bigint("rate_incl_gst_paise", { mode: "number" }).notNull(),
    /** Slab bounds in cans. Both null is a flat price, which is every sample. */
    minCans: integer("min_cans"),
    maxCans: integer("max_cans"),
    /** False where the document printed a dash: listed, and not for sale on this list. */
    offered: boolean("offered").notNull().default(true),
    rawProductText: text("raw_product_text"),
    rawPackText: text("raw_pack_text"),
    rawPriceText: text("raw_price_text"),
    sourceRef: jsonb("source_ref").$type<PriceSourceRef>(),
    matchStatus: text("match_status").notNull().default("manual"),
    matchConfidence: integer("match_confidence"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    updatedById: text("updated_by_id").references(() => users.id),
  },
  (t) => [
    uniqueIndex("price_list_rates_slab_key").on(t.priceListId, t.productId, sql`coalesce(${t.minCans}, 0)`),
    index("price_list_rates_product_idx").on(t.productId),
  ],
);

/**
 * WHO A LIST APPLIES TO. A list with no scope rows applies to nobody until
 * somebody says otherwise — the opposite default from modules, and on purpose:
 * a price reaching a shop by accident is a price somebody quoted.
 *
 * `scopeValue` is a place KEY for the four geography kinds (`places.key`, the
 * same fold the territory picker uses, so "Mira Road" and "mira road" are one
 * scope), a beat's text, a `customer_type` enum value, a user id or a customer
 * id. `parentKey` says what the place sits under, exactly as
 * `mbos_user_territories.parent` does — an Aurangabad in Maharashtra and one
 * in Bihar are two scopes.
 */
export const priceListScopes = pgTable(
  "price_list_scopes",
  {
    id: text("id").primaryKey(),
    priceListId: text("price_list_id")
      .notNull()
      .references(() => priceLists.id, { onDelete: "cascade" }),
    scopeKind: text("scope_kind").notNull(),
    scopeValue: text("scope_value").notNull().default(""),
    /** As shown to a person — the place name, the salesman, the shop. */
    scopeLabel: text("scope_label"),
    parentKey: text("parent_key").notNull().default(""),
    /** `any` | `to_pay` | `paid` — which customers, by who pays the freight. */
    freightTermMatch: text("freight_term_match").notNull().default("any"),
    /** Higher wins on a tie at the same kind. */
    priority: integer("priority").notNull().default(0),
    validFrom: date("valid_from"),
    validTo: date("valid_to"),
    /**
     * A row that LEAVES SHOPS OUT of its list rather than putting them on.
     * Only a shop, a salesman, a beat, an area, a city or a district can be
     * left out (a check constraint holds it).
     */
    excluded: boolean("excluded").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    createdById: text("created_by_id").references(() => users.id),
  },
  (t) => [
    index("price_list_scopes_list_idx").on(t.priceListId),
    index("price_list_scopes_lookup_idx").on(t.scopeKind, t.scopeValue),
  ],
);

/** The discount sentences a list prints: "3% off for advance payment". */
export const priceListDiscountTerms = pgTable(
  "price_list_discount_terms",
  {
    id: text("id").primaryKey(),
    priceListId: text("price_list_id")
      .notNull()
      .references(() => priceLists.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    percentBp: integer("percent_bp").notNull(),
    thresholdLitres: doublePrecision("threshold_litres"),
    thresholdPaise: bigint("threshold_paise", { mode: "number" }),
    rawText: text("raw_text"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("price_list_discount_terms_list_idx").on(t.priceListId)],
);

/**
 * THE STAGING TABLE — one row per cell the parser read, raw beside
 * normalised, with the SKU it matched or the candidates it could not choose
 * between. Publishing moves these into `price_list_rates`; the rows stay so
 * the review can be reopened.
 */
export const priceListParseRows = pgTable(
  "price_list_parse_rows",
  {
    id: text("id").primaryKey(),
    documentId: text("document_id")
      .notNull()
      .references(() => priceListDocuments.id, { onDelete: "cascade" }),
    page: integer("page").notNull().default(1),
    rowIndex: integer("row_index").notNull(),
    colIndex: integer("col_index").notNull(),
    rawProductText: text("raw_product_text").notNull(),
    rawPackText: text("raw_pack_text"),
    rawPriceText: text("raw_price_text"),
    millilitres: integer("millilitres"),
    cansPerBox: integer("cans_per_box"),
    /** `can` | `tin` | `drum` | `loose` | null. */
    container: text("container"),
    rateInclGstPaise: bigint("rate_incl_gst_paise", { mode: "number" }),
    rateExGstPaise: bigint("rate_ex_gst_paise", { mode: "number" }),
    offered: boolean("offered").notNull().default(true),
    matchedProductId: text("matched_product_id").references(() => products.id, { onDelete: "set null" }),
    matchStatus: text("match_status").notNull().default("held"),
    matchConfidence: integer("match_confidence"),
    candidates: jsonb("candidates").$type<Array<{ productId: string; name: string; score: number }>>().notNull().default([]),
    problem: text("problem"),
    /** A person chose the SKU, or chose to skip the cell. Never overwritten by a re-parse. */
    decidedById: text("decided_by_id").references(() => users.id),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("price_list_parse_rows_document_idx").on(t.documentId, t.rowIndex, t.colIndex),
    index("price_list_parse_rows_status_idx").on(t.documentId, t.matchStatus),
  ],
);

/**
 * A SPECIAL PRICE, asked for and decided.
 *
 * A telecaller or a salesman may not change what a shop pays; they may ask.
 * Approving writes a customer-scoped list of one rate with the customer's
 * resolved list as its parent, so everything else the shop buys stays at the
 * ordinary price — the same "the rest falls through" the scope hierarchy
 * already promises.
 */
export const priceRequests = pgTable(
  "price_requests",
  {
    id: text("id").primaryKey(),
    customerId: text("customer_id")
      .notNull()
      .references(() => customers.id, { onDelete: "cascade" }),
    productId: text("product_id")
      .notNull()
      .references(() => products.id),
    requestedRateExGstPaise: bigint("requested_rate_ex_gst_paise", { mode: "number" }).notNull(),
    currentRateExGstPaise: bigint("current_rate_ex_gst_paise", { mode: "number" }),
    currentListId: text("current_list_id"),
    reason: text("reason").notNull(),
    /** `pending` | `approved` | `refused` | `withdrawn`. */
    status: text("status").notNull().default("pending"),
    requestedById: text("requested_by_id")
      .notNull()
      .references(() => users.id),
    decidedById: text("decided_by_id").references(() => users.id),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    decisionNote: text("decision_note"),
    resultingListId: text("resulting_list_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("price_requests_status_idx").on(t.status, t.createdAt),
    index("price_requests_customer_idx").on(t.customerId),
  ],
);

/* ---------------------------------------------------------------------------
 * PRICE BOOKS — one book per audience, edited in place.
 *
 * A BOOK is a lineage of `price_lists` versions (`price_lists.book_id`). Its
 * published versions are its REVISIONS. A CHANGE is a draft version of the
 * book's newest revision wrapped in a workflow — edit, check, approve, go live
 * on a date — so nothing is ever copied, retired and relinked by hand: the
 * existing version rules (supersede at a date, scopes carried across) do it.
 * ------------------------------------------------------------------------- */

export const PRICE_CHANGE_STATUSES = ["draft", "submitted", "sent_back", "approved", "cancelled"] as const;
export type PriceChangeStatus = (typeof PRICE_CHANGE_STATUSES)[number];
export const PRICE_CHANGE_SOURCES = ["editor", "import", "restore", "instruction"] as const;
export type PriceChangeSource = (typeof PRICE_CHANGE_SOURCES)[number];

/** How a change tells people once it is approved. */
export type PriceChangeNotify = {
  /** WhatsApp the PDF to the book's shops on this day (null: do not). */
  shopsOn?: string | null;
  /** Tell the salesmen and telecallers whose shops are on the book. */
  team?: boolean;
};

/** One flag the maker said is intended, with why. */
export type PriceChangeAck = { note: string; byId: string; at: string };

export const priceChanges = pgTable(
  "price_changes",
  {
    id: text("id").primaryKey(),
    bookId: text("book_id").notNull(),
    baseListId: text("base_list_id").references(() => priceLists.id),
    draftListId: text("draft_list_id")
      .notNull()
      .references(() => priceLists.id),
    status: text("status").notNull().default("draft"),
    title: text("title"),
    reason: text("reason"),
    source: text("source").notNull().default("editor"),
    sourceDocumentId: text("source_document_id"),
    restoredFromListId: text("restored_from_list_id"),
    makerId: text("maker_id")
      .notNull()
      .references(() => users.id),
    goLive: date("go_live"),
    submittedAt: timestamp("submitted_at", { withTimezone: true }),
    approverId: text("approver_id").references(() => users.id),
    approvedAt: timestamp("approved_at", { withTimezone: true }),
    needsSecond: boolean("needs_second").notNull().default(false),
    secondApproverId: text("second_approver_id").references(() => users.id),
    secondApprovedAt: timestamp("second_approved_at", { withTimezone: true }),
    approverNote: text("approver_note"),
    sendBackReason: text("send_back_reason"),
    notify: jsonb("notify").$type<PriceChangeNotify>().notNull().default({}),
    /** The last check's flags, as `engines/price-change.ts` wrote them. */
    checks: jsonb("checks").$type<unknown>(),
    checkedAt: timestamp("checked_at", { withTimezone: true }),
    /** A hash of the draft's rates when it was checked: an edit after it makes the check stale. */
    checkedHash: text("checked_hash"),
    acks: jsonb("acks").$type<Record<string, PriceChangeAck>>().notNull().default({}),
    summary: jsonb("summary").$type<unknown>(),
    cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
    cancelledById: text("cancelled_by_id").references(() => users.id),
    cancelReason: text("cancel_reason"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("price_changes_draft_key").on(t.draftListId),
    index("price_changes_status_idx").on(t.status, t.updatedAt),
  ],
);

export const priceChangeEvents = pgTable(
  "price_change_events",
  {
    id: text("id").primaryKey(),
    changeId: text("change_id")
      .notNull()
      .references(() => priceChanges.id, { onDelete: "cascade" }),
    bookId: text("book_id").notNull(),
    kind: text("kind").notNull(),
    actorId: text("actor_id").references(() => users.id),
    note: text("note"),
    detail: jsonb("detail").$type<unknown>(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("price_change_events_change_idx").on(t.changeId, t.createdAt),
    index("price_change_events_book_idx").on(t.bookId, t.createdAt),
  ],
);

/** Every AI answer about prices, kept with its subject. Advice only — nothing reads it to decide. */
export const priceAiRuns = pgTable(
  "price_ai_runs",
  {
    id: text("id").primaryKey(),
    subjectKind: text("subject_kind").notNull(),
    subjectId: text("subject_id").notNull(),
    feature: text("feature").notNull(),
    provider: text("provider").notNull(),
    model: text("model"),
    ok: boolean("ok").notNull().default(false),
    output: jsonb("output").$type<unknown>(),
    error: text("error"),
    ms: integer("ms"),
    createdById: text("created_by_id").references(() => users.id),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("price_ai_runs_subject_idx").on(t.subjectKind, t.subjectId, t.createdAt)],
);

/**
 * A READING TRIAL: the same photograph read by two providers, and how the
 * answers compared — never the answers themselves. A visiting card is a
 * person's name and number and the lead scan keeps neither photo nor reading,
 * so a trial row holds per-field VERDICTS ("same", "differs", "right",
 * "missed") and timings, which is everything the comparison needs and nothing
 * worth leaking. See `lib/services/read-trial-service.ts`.
 *
 * `subjectId` is the expense line for a bill trial (so a bill is read once),
 * and a random id shared by the two rows of one lead scan.
 */
export const aiReadTrials = pgTable(
  "ai_read_trials",
  {
    id: text("id").primaryKey(),
    /** `lead_scan` | `expense_bill`. */
    feature: text("feature").notNull(),
    /** `openai` | `sarvam`. */
    provider: text("provider").notNull(),
    subjectId: text("subject_id"),
    ok: boolean("ok").notNull().default(false),
    ms: integer("ms"),
    /** Why it failed, in the provider's words, cut short. Never a value read. */
    error: text("error"),
    /** Field name → verdict. */
    fields: jsonb("fields").$type<Record<string, string>>().notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("ai_read_trials_feature_idx").on(t.feature, t.createdAt),
    index("ai_read_trials_subject_idx").on(t.feature, t.subjectId),
  ],
);

/**
 * AN OVERRIDE — one shop × one product × dates. Applied through the shop's
 * agreed-prices list (`kind = 'agreed'`), which layers over its book per
 * product; this row says when it starts and ends, and the sync job publishes
 * a revision of the agreed list on each of those days.
 */
export const priceOverrides = pgTable(
  "price_overrides",
  {
    id: text("id").primaryKey(),
    customerId: text("customer_id")
      .notNull()
      .references(() => customers.id),
    productId: text("product_id")
      .notNull()
      .references(() => products.id),
    rateExGstPaise: bigint("rate_ex_gst_paise", { mode: "number" }).notNull(),
    rateInclGstPaise: bigint("rate_incl_gst_paise", { mode: "number" }).notNull(),
    gstBp: integer("gst_bp").notNull().default(1800),
    validFrom: date("valid_from").notNull(),
    validTo: date("valid_to"),
    minCansPerMonth: integer("min_cans_per_month"),
    requestId: text("request_id"),
    agreedListId: text("agreed_list_id"),
    note: text("note"),
    createdById: text("created_by_id").references(() => users.id),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
    cancelledById: text("cancelled_by_id").references(() => users.id),
    cancelReason: text("cancel_reason"),
    remindedAt: timestamp("reminded_at", { withTimezone: true }),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("price_overrides_customer_idx").on(t.customerId, t.productId, t.validFrom),
    index("price_overrides_dates_idx").on(t.validFrom, t.validTo),
  ],
);

/** What the morning check found over the live books. */
export const priceBookFindings = pgTable(
  "price_book_findings",
  {
    id: text("id").primaryKey(),
    runDay: date("run_day").notNull(),
    bookId: text("book_id"),
    listId: text("list_id"),
    productId: text("product_id"),
    kind: text("kind").notNull(),
    severity: text("severity").notNull().default("medium"),
    message: text("message").notNull(),
    moneyPaise: bigint("money_paise", { mode: "number" }),
    detail: jsonb("detail").$type<unknown>(),
    dismissedAt: timestamp("dismissed_at", { withTimezone: true }),
    dismissedById: text("dismissed_by_id").references(() => users.id),
    dismissNote: text("dismiss_note"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("price_book_findings_day_idx").on(t.runDay, t.severity)],
);

export type PriceChange = typeof priceChanges.$inferSelect;
export type PriceChangeEvent = typeof priceChangeEvents.$inferSelect;
export type PriceOverride = typeof priceOverrides.$inferSelect;
export type PriceBookFinding = typeof priceBookFindings.$inferSelect;

export type PriceListDocument = typeof priceListDocuments.$inferSelect;
export type PriceList = typeof priceLists.$inferSelect;
export type PriceListRate = typeof priceListRates.$inferSelect;
export type PriceListScope = typeof priceListScopes.$inferSelect;
export type PriceListDiscountTerm = typeof priceListDiscountTerms.$inferSelect;
export type PriceListParseRow = typeof priceListParseRows.$inferSelect;
export type PriceRequest = typeof priceRequests.$inferSelect;


/* ===========================================================================
 * ERP — the operations app (purchase → stock → production → dispatch).
 *
 * Scope and every rule below come from docs/erp/02-ERP-FUNCTIONAL-SPEC.md,
 * which is itself a line-by-line rebuild of the client's AppSheet "Mahek Plus".
 * Where the ERP already has a MahekOne record for the same real thing — a
 * customer, a product, an employee, a price list — it extends that record
 * rather than keeping a second copy (PRD §8), so the tables here are only the
 * things MahekOne never held.
 * ======================================================================== */

/**
 * A godown. `reserved` marks the one pseudo-godown, "Item Lost Record", that
 * stock is written off INTO: it is a real location in every ledger so a loss
 * is recorded rather than simply absent, and only the lost-stock power may
 * pick it (spec §10.1).
 */
export const erpGodowns = pgTable(
  "erp_godowns",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    city: text("city"),
    state: text("state"),
    region: text("region"),
    address: text("address"),
    phone: text("phone"),
    gstin: text("gstin"),
    email: text("email"),
    /** `active` | `inactive`. */
    status: text("status").notNull().default("active"),
    remark: text("remark"),
    lat: doublePrecision("lat"),
    lng: doublePrecision("lng"),
    reserved: boolean("reserved").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    createdById: text("created_by_id"),
    updatedById: text("updated_by_id"),
  },
  (t) => [
    uniqueIndex("erp_godowns_name_key").on(t.name),
    check("erp_godowns_status_check", sql`${t.status} in ('active', 'inactive')`),
  ],
);

/** Who is assigned to a godown — the list a working location is chosen from. */
export const erpGodownStaff = pgTable(
  "erp_godown_staff",
  {
    godownId: text("godown_id")
      .notNull()
      .references(() => erpGodowns.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.godownId, t.userId] })],
);

/** A person's ERP preferences. Only the working location today (spec §2.2). */
export const erpUserSettings = pgTable("erp_user_settings", {
  userId: text("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  workingGodownId: text("working_godown_id").references(() => erpGodowns.id, {
    onDelete: "set null",
  }),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * THE ERP'S SPECIAL POWERS, granted to a person rather than to a level.
 *
 * The source ties them to the AppSheet admin role and to three email
 * addresses — the CEO verifies a test, the office sees purchase money. They
 * are facts about particular people, which a hat (app, level) cannot say
 * without making every ERP manager the CEO. An ERP administrator holds every
 * power without a row. See `lib/erp/powers.ts`.
 */
export const erpUserPowers = pgTable(
  "erp_user_powers",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    power: text("power").notNull(),
    grantedById: text("granted_by_id").references(() => users.id),
    grantedAt: timestamp("granted_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.power] })],
);

/**
 * A DESIGNATION IS A NAMED SHAPE OF ERP ACCESS — Quality tester, Godown /
 * dispatch, Order desk — and it is LINKED, not stamped. It holds a level, the
 * screens and the powers that job needs; a person given one holds exactly
 * that, and editing the designation moves everybody who still matches it. A
 * person changed by hand afterwards is CUSTOMISED, which is derived (their
 * access no longer equals the designation's) and never stored, so an edit
 * leaves them alone rather than overwriting the exception somebody made on
 * purpose. See `lib/erp/designations.ts`.
 */
export const erpDesignations = pgTable(
  "erp_designations",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    description: text("description"),
    /** The level on the `erp` grant: `associate` | `manager` | `admin`. */
    level: text("level").notNull().default("associate"),
    /**
     * Every screen, including ones built after today — the "no module rows is
     * the whole app" rule, said once for the designation. Its module rows are
     * then ignored.
     */
    allScreens: boolean("all_screens").notNull().default(false),
    /**
     * The production department this job works in — `mixing`, `refilling`,
     * `packing`, or `head` for all three (`lib/erp/departments.ts`). It
     * decides which categories its holders may raise a purchase requirement
     * for and which requirements they see. Null: not a departmental job, and
     * nothing is narrowed.
     */
    department: text("department"),
    sortOrder: integer("sort_order").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    updatedById: text("updated_by_id").references(() => users.id, { onDelete: "set null" }),
  },
  (t) => [
    uniqueIndex("erp_designations_name_key").on(t.name),
    check("erp_designations_level_check", sql`${t.level} in ('associate', 'manager', 'admin')`),
    check("erp_designations_department_check", sql`${t.department} is null or ${t.department} in ('mixing', 'refilling', 'packing', 'head')`),
  ],
);

/** The screens a designation opens, as `erp.<key>` module keys. Dashboard and settings are always open and never stored. */
export const erpDesignationModules = pgTable(
  "erp_designation_modules",
  {
    designationId: text("designation_id")
      .notNull()
      .references(() => erpDesignations.id, { onDelete: "cascade" }),
    module: text("module").notNull(),
  },
  (t) => [primaryKey({ columns: [t.designationId, t.module] })],
);

/** The ERP powers a designation carries (`lib/erp/powers.ts`). */
export const erpDesignationPowers = pgTable(
  "erp_designation_powers",
  {
    designationId: text("designation_id")
      .notNull()
      .references(() => erpDesignations.id, { onDelete: "cascade" }),
    power: text("power").notNull(),
  },
  (t) => [primaryKey({ columns: [t.designationId, t.power] })],
);

/** Who holds which designation — at most one each, and only while they hold the ERP. */
export const erpUserDesignations = pgTable("erp_user_designations", {
  userId: text("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  /** Restrict: a designation somebody holds cannot be deleted out from under them. */
  designationId: text("designation_id")
    .notNull()
    .references(() => erpDesignations.id, { onDelete: "restrict" }),
  assignedById: text("assigned_by_id").references(() => users.id, { onDelete: "set null" }),
  assignedAt: timestamp("assigned_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * A JOB TEMPLATE — a named shape of access across every app (apps, the level
 * each is held under, screens, powers). Unlike an ERP designation it is a
 * STAMP, not a link: applying it only ever WIDENS somebody's access, and an
 * edit to the template moves nobody. `shape` is `AccessTemplateShape` in
 * `lib/access-templates.ts`. Unique by lower(name), in the migration.
 */
export const accessTemplates = pgTable("access_templates", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  description: text("description"),
  shape: jsonb("shape").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  updatedById: text("updated_by_id").references(() => users.id, { onDelete: "set null" }),
});

/**
 * The editable value lists every ERP form picks from (spec §3): material
 * types, areas, transporters, complaint types and the rest. A list is keyed
 * by `list_key`; a retired value is deactivated, never deleted, because
 * records already carry it.
 */
export const erpRefValues = pgTable(
  "erp_ref_values",
  {
    id: text("id").primaryKey(),
    listKey: text("list_key").notNull(),
    value: text("value").notNull(),
    sortOrder: integer("sort_order").notNull().default(0),
    active: boolean("active").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    createdById: text("created_by_id"),
  },
  (t) => [uniqueIndex("erp_ref_values_list_value_key").on(t.listKey, t.value)],
);

/**
 * The units a quantity may be TYPED in (0310): Kg, Gram, Litre, Drum (200 L),
 * Dozen… Each says what it measures and how many base units one of it is.
 * Figures are still stored in the base unit of their measure — kg, litres,
 * pieces — so the ledgers never add two units together; a quantity box
 * converts as it is typed (`lib/erp/engines/uom.ts`). The three base units are
 * built in. Retired, never deleted: a form left open may still name one.
 */
export const erpUoms = pgTable(
  "erp_uoms",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    measure: text("measure").notNull(),
    perBase: doublePrecision("per_base").notNull(),
    builtIn: boolean("built_in").notNull().default(false),
    active: boolean("active").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    createdById: text("created_by_id"),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("erp_uoms_name_key").on(sql`lower(${t.name})`),
    uniqueIndex("erp_uoms_base_key").on(t.measure).where(sql`${t.builtIn}`),
    check("erp_uoms_measure_check", sql`${t.measure} in ('weight', 'volume', 'count')`),
    check("erp_uoms_per_base_check", sql`${t.perBase} > 0`),
    check("erp_uoms_base_check", sql`not ${t.builtIn} or (${t.perBase} = 1 and ${t.active})`),
  ],
);

/**
 * Everything the business buys: chemicals, cans, drums, boxes, stationery.
 * A chemical carries a density (kg → litre) and the tests every lot must pass;
 * both are required for chemicals and meaningless otherwise (spec §4.1).
 */
/**
 * A group of look-alike cans (0263): "Mahek Yellow", "Plain", "Naked" — one
 * print in several sizes, so the floor can recognise a can by its group's
 * photographs. A name somebody can change, up to three photos of its own
 * (attachments under `erp_material_group`), and its members are the raw
 * materials whose `group_id` names it.
 */
export const erpMaterialGroups = pgTable(
  "erp_material_groups",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    materialType: text("material_type").notNull().default("Can"),
    remark: text("remark"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    createdById: text("created_by_id"),
    updatedById: text("updated_by_id"),
  },
  (t) => [uniqueIndex("erp_material_groups_name_key").on(t.materialType, sql`lower(${t.name})`)],
);

export const erpRawMaterials = pgTable(
  "erp_raw_materials",
  {
    id: text("id").primaryKey(),
    serialNo: integer("serial_no").notNull(),
    name: text("name").notNull(),
    code: text("code"),
    /** `Kg` | `Litre` | `Unit`. */
    unit: text("unit").notNull(),
    materialType: text("material_type").notNull(),
    density: numeric("density", { precision: 8, scale: 3, mode: "number" }),
    testingList: text("testing_list").array().notNull().default(sql`'{}'::text[]`),
    pricePaise: bigint("price_paise", { mode: "number" }),
    /**
     * THE PURCHASE RULE: how a requirement for this item is bought.
     * `direct` — a vendor is chosen and the PO raised (boxes, cans,
     * stationery, the routine chemicals); `quotation` — quotations are
     * collected and compared before a vendor is chosen; `buyer` — the buyer
     * decides, per requirement, which of the two it is. Read when a
     * requirement is raised and COPIED onto it, so changing the rule later
     * never re-routes a requirement already in flight.
     */
    purchaseMethod: text("purchase_method").notNull().default("direct"),
    /** The vendor a direct purchase is offered first. A suggestion, never a lock. */
    preferredSupplierId: text("preferred_supplier_id").references(() => erpSuppliers.id),
    /**
     * How far a physical count may sit from the book before it is a red flag,
     * as a percentage of the book. Null: `erp.stockCheck.tolerancePercent`.
     */
    countTolerancePercent: numeric("count_tolerance_percent", { precision: 6, scale: 2, mode: "number" }),
    remark: text("remark"),
    /**
     * The look-alike group a can belongs to (0263). Filled by "Group by name"
     * only where it is empty, so a can somebody moved stays where they put it.
     */
    groupId: text("group_id").references(() => erpMaterialGroups.id, { onDelete: "set null" }),
    active: boolean("active").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    createdById: text("created_by_id"),
    updatedById: text("updated_by_id"),
  },
  (t) => [
    uniqueIndex("erp_raw_materials_name_key").on(t.name),
    index("erp_raw_materials_group_idx").on(t.groupId),
    check("erp_raw_materials_purchase_method_check", sql`${t.purchaseMethod} in ('direct', 'quotation', 'buyer')`),
    uniqueIndex("erp_raw_materials_serial_key").on(t.serialNo),
    check("erp_raw_materials_unit_check", sql`${t.unit} in ('Kg', 'Litre', 'Unit')`),
  ],
);

/**
 * A supplier ("Purchase Party"). NOT a `customers` row: a supplier in the
 * customer table would land on the Call Log. `party_code` is part of every
 * raw-material lot number bought from them, so it is required to be stable.
 */
export const erpSuppliers = pgTable(
  "erp_suppliers",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    partyCode: text("party_code"),
    area: text("area"),
    location: text("location"),
    state: text("state"),
    creditDays: integer("credit_days"),
    mobile: text("mobile"),
    whatsapp: text("whatsapp"),
    broker: text("broker"),
    grade: text("grade"),
    email: text("email"),
    gstin: text("gstin"),
    /**
     * Who owns the drums this supplier sends: `mahek` (they become our scrap)
     * or `returnable` (they go back to the supplier). Null is unknown. Copied
     * onto each GRN line as it is saved; a drum whose answer is unknown on
     * both waits for the Production Head rather than being guessed.
     */
    drumOwnership: text("drum_ownership"),
    active: boolean("active").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    createdById: text("created_by_id"),
    updatedById: text("updated_by_id"),
  },
  (t) => [uniqueIndex("erp_suppliers_name_key").on(t.name)],
);

/**
 * The packing half of a SKU that the catalogue never held (spec §4.3): which
 * can or drum it is filled into, how many empty boxes a box of it takes, the
 * box type and the box's rate. Cans per box, litres per can and weight are
 * already on `products` and are read from there.
 *
 * A LOOSE SKU is one with cans_per_box = 1 AND empty_boxes_required = 0 — it
 * is sold as cans from finished-goods stock; every other SKU is sold in boxes
 * from packing stock (spec §1.2).
 */
export const erpProductPacking = pgTable("erp_product_packing", {
  productId: text("product_id")
    .primaryKey()
    .references(() => products.id, { onDelete: "cascade" }),
  canUseMaterialId: text("can_use_material_id").references(() => erpRawMaterials.id),
  emptyBoxesRequired: integer("empty_boxes_required").notNull().default(0),
  /** One of the box types in spec §3, or null for a loose can. */
  boxType: text("box_type"),
  boxRatePaise: bigint("box_rate_paise", { mode: "number" }),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  updatedById: text("updated_by_id"),
});

/**
 * The Sales Party fields a MahekOne customer does not carry (spec §4.4).
 *
 * One row per customer, seeded from `sheet_party_rows` by name and edited in
 * the ERP from then on. `pending_activation` is the source's "Pending" party
 * status — a party an admin has not yet verified, whose orders wait for
 * "Approved By Admin". Deactivation is NOT here: it is the customer's own
 * `status = deactivated`, the one value MahekOne never derives, so the CRM and
 * the ERP cannot disagree about whether a customer is closed.
 */
export const erpCustomerProfiles = pgTable("erp_customer_profiles", {
  customerId: text("customer_id")
    .primaryKey()
    .references(() => customers.id, { onDelete: "cascade" }),
  state: text("state"),
  transporter: text("transporter"),
  weightType: text("weight_type"),
  segment: text("segment"),
  counterTypes: text("counter_types").array().notNull().default(sql`'{}'::text[]`),
  grade: text("grade"),
  standingInstructions: text("standing_instructions"),
  allocateEmail: text("allocate_email"),
  pendingActivation: boolean("pending_activation").notNull().default(false),
  activatedAt: timestamp("activated_at", { withTimezone: true }),
  activatedById: text("activated_by_id").references(() => users.id),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  updatedById: text("updated_by_id"),
});

export type ErpGodown = typeof erpGodowns.$inferSelect;
export type ErpRawMaterial = typeof erpRawMaterials.$inferSelect;
export type ErpSupplier = typeof erpSuppliers.$inferSelect;
export type ErpRefValue = typeof erpRefValues.$inferSelect;


/* ---------------------------------------------------------------- ERP phase 2 */

/**
 * The ERP's sequential numbers: PR number, SFG No, FG Num, packing batch
 * serial, order number (spec §1.3). One row per series, allocated under a row
 * lock inside the document's own transaction — the source's "max + 1" read
 * twice at once is how two deliveries end up with one PR number.
 */
export const erpSeries = pgTable("erp_series", {
  key: text("key").primaryKey(),
  last: integer("last").notNull().default(0),
});

/** A godown's need, raised to purchase (spec §5.2, source "Purchase Order"). */
export const erpRequisitions = pgTable(
  "erp_requisitions",
  {
    id: text("id").primaryKey(),
    /**
     * The requirement number every item raised together shares (series
     * `requirement`). One row is one item; null on rows from before a
     * requirement could carry several.
     */
    reqNo: integer("req_no"),
    reqDate: date("req_date").notNull(),
    godownId: text("godown_id")
      .notNull()
      .references(() => erpGodowns.id),
    /** Chemical | Can | Box | Stationary | Finish Good. */
    materialType: text("material_type").notNull(),
    rawMaterialId: text("raw_material_id").references(() => erpRawMaterials.id),
    productId: text("product_id").references(() => products.id),
    unit: text("unit").notNull(),
    requiredQty: numeric("required_qty", { precision: 14, scale: 3, mode: "number" }).notNull(),
    /** Urgent | Medium | For Stock. */
    priority: text("priority").notNull(),
    /**
     * Pending | Order Placed | Booked | Received | Cancelled — WRITTEN BY THE
     * FLOW, never typed: Pending until its PO is approved, Order Placed while
     * the PO is out, Received once the goods are in (or the PO is closed
     * short), Cancelled with a reason. Booked is a value only older rows carry.
     */
    status: text("status").notNull().default("Pending"),
    remarks: text("remarks"),
    /** Who needs it (a reference list: Production, Quality…). */
    department: text("department"),
    /** The date the department needs the goods by. */
    requiredBy: date("required_by"),
    /** The item's purchase rule when this was raised: direct | quotation | buyer. Null on rows from before the rule. */
    purchaseRule: text("purchase_rule"),
    /** How it is being bought: direct | quotation. The rule's answer, or the buyer's; null while the buyer has not decided. */
    method: text("method"),
    methodDecidedById: text("method_decided_by_id").references(() => users.id),
    methodDecidedAt: timestamp("method_decided_at", { withTimezone: true }),
    methodNote: text("method_note"),
    /** The vendor chosen — directly, or by selecting a quotation. */
    supplierId: text("supplier_id").references(() => erpSuppliers.id),
    /** The quotation selected, where the method is quotation. */
    quotationId: text("quotation_id"),
    vendorSelectedById: text("vendor_selected_by_id").references(() => users.id),
    vendorSelectedAt: timestamp("vendor_selected_at", { withTimezone: true }),
    /** Why a quotation that was not the cheapest landed cost was chosen. */
    selectionNote: text("selection_note"),
    cancelReason: text("cancel_reason"),
    /**
     * RETIRED (Nov 2026): whether this requirement waited for a blind count
     * before it was bought. The count was taken out of the purchase flow, so
     * nothing writes or reads it; kept as the record of the rows it was set on.
     */
    stockCheckRequired: boolean("stock_check_required").notNull().default(false),
    /** The urgent-purchase exception: requested | approved | rejected. */
    stockExceptionStatus: text("stock_exception_status"),
    stockExceptionReason: text("stock_exception_reason"),
    stockExceptionRequestedById: text("stock_exception_requested_by_id").references(() => users.id),
    stockExceptionDecidedById: text("stock_exception_decided_by_id").references(() => users.id),
    stockExceptionDecidedAt: timestamp("stock_exception_decided_at", { withTimezone: true }),
    stockExceptionNote: text("stock_exception_note"),
    /** A quantity well above what the count justifies, confirmed by a person, with why. */
    qtyConfirmNote: text("qty_confirm_note"),
    qtyConfirmedById: text("qty_confirmed_by_id").references(() => users.id),
    qtyConfirmedAt: timestamp("qty_confirmed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    createdById: text("created_by_id").references(() => users.id),
    updatedById: text("updated_by_id"),
  },
  (t) => [
    check("erp_requisitions_stock_exception_check", sql`${t.stockExceptionStatus} is null or ${t.stockExceptionStatus} in ('requested', 'approved', 'rejected')`),
    index("erp_requisitions_status_idx").on(t.status, t.reqDate),
    index("erp_requisitions_req_no_idx").on(t.reqNo),
    check("erp_requisitions_priority_check", sql`${t.priority} in ('Urgent', 'Medium', 'For Stock')`),
    check("erp_requisitions_status_check", sql`${t.status} in ('Pending', 'Order Placed', 'Booked', 'Received', 'Cancelled')`),
    check("erp_requisitions_rule_check", sql`${t.purchaseRule} is null or ${t.purchaseRule} in ('direct', 'quotation', 'buyer')`),
    check("erp_requisitions_method_check", sql`${t.method} is null or ${t.method} in ('direct', 'quotation')`),
    check("erp_requisitions_item_check", sql`num_nonnulls(${t.rawMaterialId}, ${t.productId}) = 1`),
  ],
);

/**
 * Goods at the gate against a PR (spec §5.3). Each line is sent ONCE, either
 * to testing or straight to the purchase register — `routed` says which, and
 * it is set in the same transaction as the row it creates, so a line can never
 * be sent twice by two people pressing at once.
 */
export const erpInward = pgTable(
  "erp_inward",
  {
    id: text("id").primaryKey(),
    prNumber: integer("pr_number").notNull(),
    receivedDate: date("received_date").notNull(),
    supplierId: text("supplier_id")
      .notNull()
      .references(() => erpSuppliers.id),
    godownId: text("godown_id")
      .notNull()
      .references(() => erpGodowns.id),
    /** Chemical | Can | Box. */
    materialType: text("material_type").notNull(),
    rawMaterialId: text("raw_material_id")
      .notNull()
      .references(() => erpRawMaterials.id),
    drums: integer("drums"),
    weightWithDrum: numeric("weight_with_drum", { precision: 14, scale: 3, mode: "number" }),
    /** Per drum, as weighed or read at the gate. A kg line's quantity is weight with drum − drums × this. */
    emptyDrumWeight: numeric("empty_drum_weight", { precision: 10, scale: 3, mode: "number" }),
    quantity: numeric("quantity", { precision: 14, scale: 3, mode: "number" }).notNull(),
    unit: text("unit").notNull(),
    remark: text("remark"),
    /** mahek | returnable | null — who owns these drums, copied from the supplier at save and editable on the line. */
    drumOwnership: text("drum_ownership"),
    /** Decided at save from the item's testing list; kept because the list can change later. */
    testingRequired: boolean("testing_required").notNull(),
    /** The PO this delivery was received against. Null only on lines from before POs were compulsory. */
    poId: text("po_id").references(() => erpPurchaseOrders.id),
    poLineId: text("po_line_id").references(() => erpPoLines.id),
    /** null | Testing | Purchase. */
    routed: text("routed"),
    routedAt: timestamp("routed_at", { withTimezone: true }),
    routedById: text("routed_by_id").references(() => users.id),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    createdById: text("created_by_id").references(() => users.id),
    updatedById: text("updated_by_id"),
  },
  (t) => [
    index("erp_inward_pr_idx").on(t.prNumber),
    index("erp_inward_po_line_idx").on(t.poLineId),
    check("erp_inward_routed_check", sql`${t.routed} is null or ${t.routed} in ('Testing', 'Purchase')`),
  ],
);

/**
 * WHAT IT COST TO GET A PR TO THE GATE, beyond the goods — once per PR,
 * because a delivery is one vehicle however many items ride on it. Landing
 * cost is material + transport + other direct inward cost, and each lot's
 * share of the last two is worked out on read, by value, by
 * `shareInwardCost` — never stored, so a rate entered on the register a week
 * later moves the split with nothing to rebuild.
 *
 * `rate_per_km_paise` is the approved rate COPIED at save: changing the
 * setting next month must not reprice a journey already made.
 */
export const erpPrCosts = pgTable(
  "erp_pr_costs",
  {
    prNumber: integer("pr_number").primaryKey(),
    /** supplier | own_vehicle | third_party | none. */
    transportMode: text("transport_mode").notNull(),
    /** What it came to: the bill for supplier/third-party, km × rate for own vehicle, 0 for none. */
    transportCostPaise: bigint("transport_cost_paise", { mode: "number" }).notNull().default(0),
    km: numeric("km", { precision: 10, scale: 1, mode: "number" }),
    ratePerKmPaise: bigint("rate_per_km_paise", { mode: "number" }),
    tempoNumber: text("tempo_number"),
    otherCostPaise: bigint("other_cost_paise", { mode: "number" }).notNull().default(0),
    otherCostNote: text("other_cost_note"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    createdById: text("created_by_id").references(() => users.id),
    updatedById: text("updated_by_id"),
  },
  (t) => [
    check("erp_pr_costs_mode_check", sql`${t.transportMode} in ('supplier', 'own_vehicle', 'third_party', 'none')`),
    check("erp_pr_costs_amounts_check", sql`${t.transportCostPaise} >= 0 and ${t.otherCostPaise} >= 0`),
    check("erp_pr_costs_own_vehicle_check", sql`${t.transportMode} <> 'own_vehicle' or (${t.km} is not null and ${t.ratePerKmPaise} is not null)`),
    check("erp_pr_costs_none_check", sql`${t.transportMode} <> 'none' or ${t.transportCostPaise} = 0`),
  ],
);

/**
 * A purchase quality test (spec §5.4). The evidence columns hold attachment
 * ids (bound to this row as parent `erp_test`). Only the verifier decides it,
 * and verifying creates the purchase register row in the same transaction.
 */
export const erpTests = pgTable(
  "erp_tests",
  {
    id: text("id").primaryKey(),
    inwardId: text("inward_id").references(() => erpInward.id),
    prNumber: integer("pr_number").notNull(),
    rawMaterialId: text("raw_material_id")
      .notNull()
      .references(() => erpRawMaterials.id),
    supplierId: text("supplier_id").references(() => erpSuppliers.id),
    godownId: text("godown_id")
      .notNull()
      .references(() => erpGodowns.id),
    unit: text("unit"),
    quantity: numeric("quantity", { precision: 14, scale: 3, mode: "number" }),
    drums: integer("drums"),
    weightWithDrum: numeric("weight_with_drum", { precision: 14, scale: 3, mode: "number" }),
    /** The item's testing list when the test was recorded. */
    tests: text("tests").array().notNull().default(sql`'{}'::text[]`),
    phPhotoId: text("ph_photo_id"),
    /** AI-8's reading of the pH photo, confirmed by a person. */
    phValue: numeric("ph_value", { precision: 6, scale: 2, mode: "number" }),
    /** Good | Moderate | Bad. */
    smell: text("smell"),
    colorPhotoId: text("color_photo_id"),
    oilPhotoId: text("oil_photo_id"),
    fastPhotoId: text("fast_photo_id"),
    ncPhotoId: text("nc_photo_id"),
    primerPhotoId: text("primer_photo_id"),
    density: numeric("density", { precision: 8, scale: 3, mode: "number" }),
    densityPhotoId: text("density_photo_id"),
    thermocolPhotoId: text("thermocol_photo_id"),
    videoId: text("video_id"),
    testerId: text("tester_id").references(() => users.id),
    testingDate: date("testing_date").notNull(),
    /** Verified | Not Verified. */
    status: text("status").notNull().default("Not Verified"),
    remark: text("remark"),
    decidedById: text("decided_by_id").references(() => users.id),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    createdById: text("created_by_id").references(() => users.id),
    updatedById: text("updated_by_id"),
  },
  (t) => [
    index("erp_tests_status_idx").on(t.status, t.testingDate),
    check("erp_tests_status_check", sql`${t.status} in ('Verified', 'Not Verified')`),
  ],
);

/**
 * The purchase register (spec §5.5). One row per purchased lot. Litres,
 * amounts and the lot number are derived by `engines/purchase.ts`; the
 * available litres are CACHED here because the raw-material ledger posts them,
 * and they are rewritten on every save of the row, never by hand.
 */
export const erpPurchases = pgTable(
  "erp_purchases",
  {
    id: text("id").primaryKey(),
    prNumber: integer("pr_number").notNull(),
    purchaseDate: date("purchase_date").notNull(),
    poNumber: text("po_number"),
    supplierId: text("supplier_id")
      .notNull()
      .references(() => erpSuppliers.id),
    rawMaterialId: text("raw_material_id")
      .notNull()
      .references(() => erpRawMaterials.id),
    /** Party code & item code & PR number — the identity of this lot everywhere. */
    lotNo: text("lot_no").notNull(),
    quantity: numeric("quantity", { precision: 14, scale: 3, mode: "number" }).notNull(),
    /** Kg | Litre | Pcs. */
    unit: text("unit").notNull(),
    ratePaise: bigint("rate_paise", { mode: "number" }),
    density: numeric("density", { precision: 8, scale: 3, mode: "number" }),
    drums: integer("drums"),
    weightWithDrum: numeric("weight_with_drum", { precision: 14, scale: 3, mode: "number" }),
    feedAdjustedLitre: numeric("feed_adjusted_litre", { precision: 14, scale: 3, mode: "number" }).notNull().default(0),
    feedAdjustedAmountPaise: bigint("feed_adjusted_amount_paise", { mode: "number" }).notNull().default(0),
    /** 1800 = 18%. */
    gstBp: integer("gst_bp").notNull().default(1800),
    /** Cache: what the ledger posts. Rewritten on every save. */
    availableLitres: numeric("available_litres", { precision: 14, scale: 3, mode: "number" }).notNull().default(0),
    /** Mahek Marketing India | MYLAC. */
    company: text("company").notNull().default("Mahek Marketing India"),
    /** Pending | Invoice Received | Purchase Matched | Purchase Verified. */
    status: text("status").notNull().default("Pending"),
    /** null | Received | Bill Not Received. */
    billReceived: text("bill_received"),
    billNumber: text("bill_number"),
    /**
     * The date printed on the SUPPLIER'S invoice. Not `purchase_date`, which is
     * when the goods came, and never filled from it: null means nobody has read
     * the date off the invoice, and the screens say "Not Available".
     */
    billDate: date("bill_date"),
    notes: text("notes"),
    remark: text("remark"),
    godownId: text("godown_id")
      .notNull()
      .references(() => erpGodowns.id),
    testId: text("test_id").references(() => erpTests.id),
    inwardId: text("inward_id").references(() => erpInward.id),
    /** The PO line this lot was bought on — the rate and GST it started from. */
    poId: text("po_id").references(() => erpPurchaseOrders.id),
    poLineId: text("po_line_id").references(() => erpPoLines.id),
    /** inward | test | manual. */
    source: text("source").notNull(),
    /** AI-1: the values were read off a supplier bill and accepted by a person. */
    aiFilled: boolean("ai_filled").notNull().default(false),
    /**
     * Who owns this lot's drums, where a person decided it for the lot (the
     * first version of the empty-drum module, 0256). Wins over the GRN line
     * and the supplier when a drum is recorded empty. `mahek` | `returnable`.
     */
    drumOwnership: text("drum_ownership"),
    drumOwnershipSetById: text("drum_ownership_set_by_id").references(() => users.id),
    drumOwnershipSetAt: timestamp("drum_ownership_set_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    createdById: text("created_by_id").references(() => users.id),
    updatedById: text("updated_by_id"),
  },
  (t) => [
    uniqueIndex("erp_purchases_lot_key").on(t.lotNo),
    index("erp_purchases_pr_idx").on(t.prNumber),
    uniqueIndex("erp_purchases_test_key").on(t.testId),
    uniqueIndex("erp_purchases_inward_key").on(t.inwardId),
    check("erp_purchases_status_check", sql`${t.status} in ('Pending', 'Invoice Received', 'Purchase Matched', 'Purchase Verified')`),
    check("erp_purchases_unit_check", sql`${t.unit} in ('Kg', 'Litre', 'Pcs')`),
  ],
);

/**
 * 0407: THE NAME PRINTED ON A SUPPLIER'S INVOICE, where it is not the party's
 * own — Shree Ganesh Chemical billing under Shree Aaiji Traders. One row per
 * BILL (the party and its bill number, as `erp_purchases` carries them), not
 * per lot: every lot on the bill reads the same row, so they cannot disagree,
 * and a lot recorded onto the bill later shows it without anything copying it.
 * The party itself (`erp_purchases.supplier_id`) is never touched. No row is
 * no name, and the screens show nothing extra.
 */
export const erpPurchaseBillNames = pgTable(
  "erp_purchase_bill_names",
  {
    id: text("id").primaryKey(),
    supplierId: text("supplier_id")
      .notNull()
      .references(() => erpSuppliers.id),
    /** As on the lots, trimmed. */
    billNumber: text("bill_number").notNull(),
    nameOnBill: text("name_on_bill").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    createdById: text("created_by_id").references(() => users.id),
    updatedById: text("updated_by_id"),
  },
  (t) => [uniqueIndex("erp_purchase_bill_names_bill_key").on(t.supplierId, t.billNumber)],
);

/**
 * 0373: EVERY TIME A PURCHASED LOT'S DRUM LABELS WENT TO PAPER, reprints
 * included — one row per lot per print, written where the label page actually
 * printed (sent to the label printer, saved as a print file, or the print
 * dialog shown). Drum labels reads it: To print is a chemical lot with no row,
 * Printed is a lot with one, its last time, who and how many prints. `reprint`
 * says whether the lot had been printed before this one.
 */
export const erpLabelPrints = pgTable(
  "erp_label_prints",
  {
    id: text("id").primaryKey(),
    purchaseId: text("purchase_id")
      .notNull()
      .references(() => erpPurchases.id, { onDelete: "cascade" }),
    /** Labels printed for the lot this time — one a drum unless the page was asked for another number. */
    copies: integer("copies").notNull(),
    reprint: boolean("reprint").notNull().default(false),
    printedById: text("printed_by_id").references(() => users.id),
    printedAt: timestamp("printed_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("erp_label_prints_purchase_idx").on(t.purchaseId, t.printedAt), check("erp_label_prints_copies_check", sql`${t.copies} > 0`)],
);

/**
 * A vendor's quotation against one requirement, from when a requirement's
 * Quotations tab collected and compared them. RETIRED (Oct 2026): supplier
 * rates are kept on the Quotation manager, and nothing reads or writes this
 * table any more; it is kept as the record it is.
 */
export const erpQuotations = pgTable(
  "erp_quotations",
  {
    id: text("id").primaryKey(),
    requisitionId: text("requisition_id")
      .notNull()
      .references(() => erpRequisitions.id, { onDelete: "cascade" }),
    supplierId: text("supplier_id")
      .notNull()
      .references(() => erpSuppliers.id),
    quoteDate: date("quote_date").notNull(),
    /** The vendor's own quotation number, if they gave one. */
    reference: text("reference"),
    /** Per unit of the requirement (Kg, Litre or Pcs), before GST. */
    ratePaise: bigint("rate_paise", { mode: "number" }).notNull(),
    gstBp: integer("gst_bp").notNull().default(1800),
    /** Freight the vendor charges on top, for the whole quantity. */
    freightPaise: bigint("freight_paise", { mode: "number" }).notNull().default(0),
    /** Days from the PO to delivery. */
    deliveryDays: integer("delivery_days"),
    paymentTerms: text("payment_terms"),
    validUntil: date("valid_until"),
    /** The quotation itself — a photograph or PDF (attachment parent `erp_quotation`). */
    documentId: text("document_id"),
    remarks: text("remarks"),
    /** Received | Selected | Not selected. */
    status: text("status").notNull().default("Received"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    createdById: text("created_by_id").references(() => users.id),
    updatedById: text("updated_by_id"),
  },
  (t) => [
    uniqueIndex("erp_quotations_vendor_key").on(t.requisitionId, t.supplierId),
    uniqueIndex("erp_quotations_selected_key").on(t.requisitionId).where(sql`${t.status} = 'Selected'`),
    check("erp_quotations_status_check", sql`${t.status} in ('Received', 'Selected', 'Not selected')`),
    check("erp_quotations_amounts_check", sql`${t.ratePaise} > 0 and ${t.freightPaise} >= 0 and ${t.gstBp} >= 0`),
  ],
);

/**
 * THE PURCHASE ORDER. No purchase is completed without one: goods inward and
 * a hand-entered register row both name a PO line, and the PO must be
 * approved first. Raised from requirements whose vendor is chosen; approved
 * by somebody holding `approvePurchaseOrder`; sent to the vendor; received
 * against, line by line. `status` past Sent is rewritten from what has been
 * received (`refreshPurchaseOrder`), never typed.
 */
export const erpPurchaseOrders = pgTable(
  "erp_purchase_orders",
  {
    id: text("id").primaryKey(),
    poNumber: integer("po_number").notNull(),
    poDate: date("po_date").notNull(),
    supplierId: text("supplier_id")
      .notNull()
      .references(() => erpSuppliers.id),
    /** Where the goods are to be delivered. */
    godownId: text("godown_id")
      .notNull()
      .references(() => erpGodowns.id),
    deliveryDate: date("delivery_date").notNull(),
    paymentTerms: text("payment_terms").notNull(),
    /** Freight on the whole PO, beyond the lines. */
    freightPaise: bigint("freight_paise", { mode: "number" }).notNull().default(0),
    remarks: text("remarks"),
    /** Pending approval | Approved | Sent | Partly received | Received | Closed | Cancelled | Rejected. */
    status: text("status").notNull().default("Pending approval"),
    approvedById: text("approved_by_id").references(() => users.id),
    approvedAt: timestamp("approved_at", { withTimezone: true }),
    /** The approver's note, or why it was sent back. */
    decisionNote: text("decision_note"),
    sentAt: timestamp("sent_at", { withTimezone: true }),
    sentById: text("sent_by_id").references(() => users.id),
    /** WhatsApp | Email | Printed copy | Phone. */
    sentVia: text("sent_via"),
    /** Why it was closed short or cancelled. */
    closeReason: text("close_reason"),
    closedAt: timestamp("closed_at", { withTimezone: true }),
    closedById: text("closed_by_id").references(() => users.id),
    /**
     * erp | quotation_manager. A Quotation manager PO was bought there — the
     * admin marked the rate Ready to buy, Purchase it made the PO number from
     * the ERP's own series — so it is never approved in the ERP: it arrives
     * Sent, ready to receive, and keeps that number as its `po_number`.
     */
    source: text("source").notNull().default("erp"),
    /** The PO number as the Quotation manager carries it (an older, typed one too); the name every screen prints. */
    qmPoNo: text("qm_po_no"),
    /**
     * The key in the PO's shared link (`/po/<token>`, the PDF a vendor opens
     * with no sign-in): twenty random characters, minted the first time the PO
     * is shared and kept, so every message about it carries the same link.
     */
    shareToken: text("share_token"),
    /**
     * How many times the PO has been CORRECTED since it was made: a correction
     * line added at the gate, cancelled, or re-rated. 0 is the PO as raised.
     * Printed as "Rev n" beside the number, which itself never changes (0357).
     */
    revision: integer("revision").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    createdById: text("created_by_id").references(() => users.id),
    updatedById: text("updated_by_id"),
  },
  (t) => [
    uniqueIndex("erp_purchase_orders_number_key").on(t.poNumber),
    uniqueIndex("erp_purchase_orders_share_token_key").on(t.shareToken),
    uniqueIndex("erp_purchase_orders_qm_po_no_key").on(sql`upper(${t.qmPoNo})`).where(sql`${t.qmPoNo} is not null`),
    check("erp_purchase_orders_source_check", sql`${t.source} in ('erp', 'quotation_manager')`),
    index("erp_purchase_orders_status_idx").on(t.status, t.poDate),
    check(
      "erp_purchase_orders_status_check",
      sql`${t.status} in ('Pending approval', 'Approved', 'Sent', 'Partly received', 'Received', 'Closed', 'Cancelled', 'Rejected')`,
    ),
    check("erp_purchase_orders_freight_check", sql`${t.freightPaise} >= 0`),
  ],
);

/** One item on a PO, always for one requirement. What arrived against it is read from inward, never stored here. */
export const erpPoLines = pgTable(
  "erp_po_lines",
  {
    id: text("id").primaryKey(),
    poId: text("po_id")
      .notNull()
      .references(() => erpPurchaseOrders.id, { onDelete: "cascade" }),
    requisitionId: text("requisition_id")
      .notNull()
      .references(() => erpRequisitions.id),
    rawMaterialId: text("raw_material_id")
      .notNull()
      .references(() => erpRawMaterials.id),
    quantity: numeric("quantity", { precision: 14, scale: 3, mode: "number" }).notNull(),
    /** Kg | Litre | Pcs — the item's own purchase unit. */
    unit: text("unit").notNull(),
    ratePaise: bigint("rate_paise", { mode: "number" }).notNull(),
    gstBp: integer("gst_bp").notNull().default(1800),
    sortOrder: integer("sort_order").notNull().default(0),
    /** The Quotation manager cell this line was bought on: its row and column. Plain text, so a row tidied off the sheet leaves the PO alone. */
    quoteRowId: text("quote_row_id"),
    quoteColumnId: text("quote_column_id"),
    /** Drums bought, as the desk recorded them on Purchase it. */
    drums: integer("drums"),
  },
  (t) => [
    index("erp_po_lines_po_idx").on(t.poId),
    index("erp_po_lines_requisition_idx").on(t.requisitionId),
    check("erp_po_lines_amounts_check", sql`${t.quantity} > 0 and ${t.ratePaise} >= 0 and ${t.gstBp} >= 0`),
    check("erp_po_lines_unit_check", sql`${t.unit} in ('Kg', 'Litre', 'Pcs')`),
  ],
);

/**
 * A CORRECTION LINE on a PO (0357): what the gate found when goods arrived,
 * written under the PO line it corrects so the line itself always reads as it
 * was ordered. `quantity` is signed — +150 is an extra received, −200 a
 * shortfall nothing more will make up — at the line's own rate and GST,
 * copied when it is made, so a later change to the line cannot reprice it.
 * Only an ERP administrator re-rates one (`original_rate_paise` keeps what it
 * was). A wrong one is CANCELLED with a reason, never deleted: it stays on the
 * PO struck through. What a line now expects is its quantity plus its live
 * corrections; nothing stores that sum.
 */
export const erpPoCorrections = pgTable(
  "erp_po_corrections",
  {
    id: text("id").primaryKey(),
    poId: text("po_id")
      .notNull()
      .references(() => erpPurchaseOrders.id, { onDelete: "cascade" }),
    poLineId: text("po_line_id")
      .notNull()
      .references(() => erpPoLines.id, { onDelete: "cascade" }),
    /** extra | short. */
    kind: text("kind").notNull(),
    quantity: numeric("quantity", { precision: 14, scale: 3, mode: "number" }).notNull(),
    ratePaise: bigint("rate_paise", { mode: "number" }).notNull(),
    gstBp: integer("gst_bp").notNull(),
    /** The goods receipt line it was made on. Plain text, so a receipt edited away leaves the record readable. */
    inwardId: text("inward_id"),
    prNumber: integer("pr_number"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    createdById: text("created_by_id").references(() => users.id),
    cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
    cancelledById: text("cancelled_by_id").references(() => users.id),
    cancelReason: text("cancel_reason"),
    originalRatePaise: bigint("original_rate_paise", { mode: "number" }),
    rateChangedAt: timestamp("rate_changed_at", { withTimezone: true }),
    rateChangedById: text("rate_changed_by_id").references(() => users.id),
    rateChangeReason: text("rate_change_reason"),
  },
  (t) => [
    index("erp_po_corrections_line_idx").on(t.poLineId),
    index("erp_po_corrections_po_idx").on(t.poId),
    check("erp_po_corrections_kind_check", sql`${t.kind} in ('extra', 'short')`),
    check(
      "erp_po_corrections_sign_check",
      sql`(${t.kind} = 'extra' and ${t.quantity} > 0) or (${t.kind} = 'short' and ${t.quantity} < 0)`,
    ),
    check("erp_po_corrections_rate_check", sql`${t.ratePaise} >= 0 and ${t.gstBp} >= 0`),
    check("erp_po_corrections_cancel_check", sql`(${t.cancelledAt} is null) = (${t.cancelReason} is null)`),
  ],
);

/**
 * The raw-material inventory LOG (spec §6): one inflow entry per source
 * document — a purchase that has a rate, or a transfer into a godown. Outflows
 * are never entries; they are read from the documents that consume stock.
 * `source_id` is deliberately NOT a foreign key: an entry whose source was
 * deleted stays, and is flagged "Source deleted" rather than vanishing.
 */
export const erpRmEntries = pgTable(
  "erp_rm_entries",
  {
    id: text("id").primaryKey(),
    /** purchase | transfer | adjustment (an approved stock adjustment's surplus — Inventory Accuracy Control). */
    sourceType: text("source_type").notNull(),
    sourceId: text("source_id").notNull(),
    entryDate: date("entry_date").notNull(),
    rawMaterialId: text("raw_material_id")
      .notNull()
      .references(() => erpRawMaterials.id),
    lotNo: text("lot_no").notNull(),
    godownId: text("godown_id")
      .notNull()
      .references(() => erpGodowns.id),
    quantity: numeric("quantity", { precision: 14, scale: 3, mode: "number" }).notNull(),
    postedAt: timestamp("posted_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("erp_rm_entries_source_key").on(t.sourceType, t.sourceId),
    index("erp_rm_entries_lot_idx").on(t.lotNo, t.godownId),
  ],
);

/* ---- ERP phase 3: production, transfers and re-order levels (spec §7–§10) ---- */

const erpQty = (name: string) => numeric(name, { precision: 14, scale: 3, mode: "number" });

export const erpTransfers = pgTable(
  "erp_transfers",
  {
    id: text("id").primaryKey(),
    transferDate: date("transfer_date").notNull(),
    /** Purchase | Semi Finished | Finish Goods | FG Packing. */
    itemType: text("item_type").notNull(),
    fromGodownId: text("from_godown_id")
      .notNull()
      .references(() => erpGodowns.id),
    toGodownId: text("to_godown_id")
      .notNull()
      .references(() => erpGodowns.id),
    /** A raw material, a formulation, a finished good or an SKU, by item type. */
    itemId: text("item_id").notNull(),
    itemName: text("item_name").notNull(),
    lotNo: text("lot_no").notNull(),
    quantity: erpQty("quantity").notNull(),
    remark: text("remark"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    createdById: text("created_by_id").references(() => users.id),
  },
  (t) => [index("erp_transfers_out_idx").on(t.itemType, t.lotNo, t.fromGodownId)],
);

export const erpSfgLines = pgTable(
  "erp_sfg_lines",
  {
    id: text("id").primaryKey(),
    sfgNo: integer("sfg_no").notNull(),
    batchDate: date("batch_date").notNull(),
    godownId: text("godown_id")
      .notNull()
      .references(() => erpGodowns.id),
    formulationId: text("formulation_id")
      .notNull()
      .references(() => productFormulations.id),
    batches: numeric("batches", { precision: 10, scale: 2, mode: "number" }).notNull(),
    rawMaterialId: text("raw_material_id")
      .notNull()
      .references(() => erpRawMaterials.id),
    rmLotNo: text("rm_lot_no").notNull(),
    qtyPerBatch: erpQty("qty_per_batch").notNull(),
    /** batches × qty per batch, written with the line and never on its own. */
    totalUse: erpQty("total_use").notNull(),
    litresAdjusted: erpQty("litres_adjusted").notNull().default(0),
    lotCode: text("lot_code").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    createdById: text("created_by_id").references(() => users.id),
    updatedById: text("updated_by_id"),
  },
  (t) => [index("erp_sfg_lines_rm_idx").on(t.rmLotNo, t.godownId), index("erp_sfg_lines_no_idx").on(t.sfgNo)],
);

export const erpSfgEntries = pgTable(
  "erp_sfg_entries",
  {
    id: text("id").primaryKey(),
    /** sfg | transfer. */
    sourceType: text("source_type").notNull(),
    sourceId: text("source_id").notNull(),
    entryDate: date("entry_date").notNull(),
    formulationId: text("formulation_id")
      .notNull()
      .references(() => productFormulations.id),
    lotCode: text("lot_code").notNull(),
    godownId: text("godown_id")
      .notNull()
      .references(() => erpGodowns.id),
    quantity: erpQty("quantity").notNull(),
    batches: numeric("batches", { precision: 10, scale: 2, mode: "number" }),
    remark: text("remark"),
    postedAt: timestamp("posted_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("erp_sfg_entries_source_key").on(t.sourceType, t.sourceId),
    index("erp_sfg_entries_lot_idx").on(t.lotCode, t.godownId),
  ],
);

/**
 * A STANDARD RECIPE: how much of each raw material one batch of an SFG product
 * takes. New, not in Mahek Plus — there every batch was typed from scratch,
 * so nothing could say a batch had used more than it should. It prefills a
 * new batch ("Start a batch" on the Recipes screen) and flags a batch line
 * that used more than the recipe allows (`erp.production.recipeTolerancePercent`).
 * It never refuses a batch: a recipe is what is expected, not a gate.
 */
export const erpRecipes = pgTable(
  "erp_recipes",
  {
    id: text("id").primaryKey(),
    formulationId: text("formulation_id")
      .notNull()
      .references(() => productFormulations.id),
    rawMaterialId: text("raw_material_id")
      .notNull()
      .references(() => erpRawMaterials.id),
    qtyPerBatch: erpQty("qty_per_batch").notNull(),
    note: text("note"),
    /** Set on every line of the product when its recipe is retired (0365); every reader filters it out. */
    retiredAt: timestamp("retired_at", { withTimezone: true }),
    retiredById: text("retired_by_id").references(() => users.id),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    createdById: text("created_by_id").references(() => users.id),
    updatedById: text("updated_by_id"),
  },
  (t) => [uniqueIndex("erp_recipes_key").on(t.formulationId, t.rawMaterialId)],
);

export const erpFgFills = pgTable(
  "erp_fg_fills",
  {
    id: text("id").primaryKey(),
    fgNum: integer("fg_num").notNull(),
    fillDate: date("fill_date").notNull(),
    godownId: text("godown_id")
      .notNull()
      .references(() => erpGodowns.id),
    formulationId: text("formulation_id")
      .notNull()
      .references(() => productFormulations.id),
    sfgLotCode: text("sfg_lot_code").notNull(),
    finishedGoodId: text("finished_good_id")
      .notNull()
      .references(() => finishedGoods.id),
    /** Litres per can or drum. */
    canSize: numeric("can_size", { precision: 8, scale: 3, mode: "number" }).notNull(),
    canUseId: text("can_use_id").references(() => erpRawMaterials.id),
    /** Can | Drum | Naket. */
    packingType: text("packing_type").notNull(),
    cans: integer("cans").notNull(),
    canAdjusted: integer("can_adjusted").notNull().default(0),
    lotCode: text("lot_code").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    createdById: text("created_by_id").references(() => users.id),
    updatedById: text("updated_by_id"),
  },
  (t) => [index("erp_fg_fills_sfg_idx").on(t.sfgLotCode, t.godownId)],
);

export const erpFgEntries = pgTable(
  "erp_fg_entries",
  {
    id: text("id").primaryKey(),
    /** fill | transfer. */
    sourceType: text("source_type").notNull(),
    sourceId: text("source_id").notNull(),
    entryDate: date("entry_date").notNull(),
    finishedGoodId: text("finished_good_id")
      .notNull()
      .references(() => finishedGoods.id),
    lotCode: text("lot_code").notNull(),
    godownId: text("godown_id")
      .notNull()
      .references(() => erpGodowns.id),
    /** Cans. */
    quantity: erpQty("quantity").notNull(),
    canUseId: text("can_use_id").references(() => erpRawMaterials.id),
    packingType: text("packing_type"),
    /** The loose SKU these cans sell as (spec §8.2 "Description Of Goods"). */
    skuId: text("sku_id").references(() => products.id),
    postedAt: timestamp("posted_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("erp_fg_entries_source_key").on(t.sourceType, t.sourceId),
    index("erp_fg_entries_lot_idx").on(t.lotCode, t.godownId),
  ],
);

export const erpPackLines = pgTable(
  "erp_pack_lines",
  {
    id: text("id").primaryKey(),
    batchSerial: integer("batch_serial").notNull(),
    batchNo: text("batch_no").notNull(),
    packDate: date("pack_date").notNull(),
    godownId: text("godown_id")
      .notNull()
      .references(() => erpGodowns.id),
    finishedGoodId: text("finished_good_id")
      .notNull()
      .references(() => finishedGoods.id),
    skuId: text("sku_id")
      .notNull()
      .references(() => products.id),
    /** Boxes in the WHOLE batch, carried on every line (spec §9.1). */
    boxes: integer("boxes").notNull(),
    fgLotCode: text("fg_lot_code").notNull(),
    /** Cans taken from this line's FG lot. */
    cans: integer("cans").notNull(),
    remarks: text("remarks"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    createdById: text("created_by_id").references(() => users.id),
    updatedById: text("updated_by_id"),
  },
  (t) => [index("erp_pack_lines_batch_idx").on(t.batchNo), index("erp_pack_lines_fg_idx").on(t.fgLotCode, t.godownId)],
);

/** One entry per COMPLETE batch (spec §14 A-15), never one per line. */
export const erpPackEntries = pgTable(
  "erp_pack_entries",
  {
    id: text("id").primaryKey(),
    /** batch | transfer. */
    sourceType: text("source_type").notNull(),
    sourceId: text("source_id").notNull(),
    entryDate: date("entry_date").notNull(),
    skuId: text("sku_id")
      .notNull()
      .references(() => products.id),
    batchNo: text("batch_no").notNull(),
    godownId: text("godown_id")
      .notNull()
      .references(() => erpGodowns.id),
    boxes: erpQty("boxes").notNull(),
    postedAt: timestamp("posted_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("erp_pack_entries_source_key").on(t.sourceType, t.sourceId),
    index("erp_pack_entries_batch_idx").on(t.batchNo, t.godownId),
  ],
);

export const erpRmLevels = pgTable(
  "erp_rm_levels",
  {
    id: text("id").primaryKey(),
    godownId: text("godown_id")
      .notNull()
      .references(() => erpGodowns.id),
    materialType: text("material_type").notNull(),
    rawMaterialId: text("raw_material_id")
      .notNull()
      .references(() => erpRawMaterials.id),
    minQty: erpQty("min_qty").notNull(),
    maxQty: erpQty("max_qty").notNull(),
    /** Follow | UnFollow. */
    status: text("status").notNull().default("Follow"),
    /**
     * The planner keeps this level (0280): min and max are rewritten nightly
     * from the item's own history. A person editing the level turns it off,
     * and the planner never touches a level a person set.
     */
    autoManaged: boolean("auto_managed").notNull().default(false),
    /** The last plan worked out for this item here, kept even on a hand-set level. `LevelPlan` + the AI's review. */
    plan: jsonb("plan").$type<Record<string, unknown>>(),
    plannedAt: timestamp("planned_at", { withTimezone: true }),
    /** The AI's adjustment to the statistical plan (1 = none), its reason, and when it last looked. */
    aiFactor: numeric("ai_factor", { precision: 6, scale: 3, mode: "number" }),
    aiReason: text("ai_reason"),
    aiReviewedAt: timestamp("ai_reviewed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    updatedById: text("updated_by_id").references(() => users.id),
  },
  (t) => [uniqueIndex("erp_rm_levels_key").on(t.godownId, t.rawMaterialId)],
);

export const erpFgLevels = pgTable(
  "erp_fg_levels",
  {
    id: text("id").primaryKey(),
    godownId: text("godown_id")
      .notNull()
      .references(() => erpGodowns.id),
    productId: text("product_id")
      .notNull()
      .references(() => products.id),
    minQty: erpQty("min_qty").notNull(),
    status: text("status").notNull().default("Follow"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    updatedById: text("updated_by_id").references(() => users.id),
  },
  (t) => [uniqueIndex("erp_fg_levels_key").on(t.godownId, t.productId)],
);

/* ---- ERP phase 4: sales orders, lot allocations and order details (spec §11) ---- */

export const erpOrders = pgTable(
  "erp_orders",
  {
    id: text("id").primaryKey(),
    orderNo: integer("order_no").notNull(),
    orderDate: date("order_date").notNull(),
    godownId: text("godown_id")
      .notNull()
      .references(() => erpGodowns.id),
    billingCustomerId: text("billing_customer_id")
      .notNull()
      .references(() => customers.id),
    deliveryCustomerId: text("delivery_customer_id")
      .notNull()
      .references(() => customers.id),
    transporter: text("transporter"),
    skuId: text("sku_id")
      .notNull()
      .references(() => products.id),
    qtyCans: integer("qty_cans").notNull(),
    /**
     * Under Process | Ready | Hold From Office | Cancel.
     *
     * Mahek Plus also had Today, Tomorrow and Delay, which are dates written as
     * statuses: "Tomorrow" is wrong the day after somebody sets it, and only a
     * person remembering fixes it. They are `dispatch_on` now, and the screens
     * say today / tomorrow / late from the date (0183 moved every old value).
     */
    status: text("status").notNull().default("Under Process"),
    /** The day this line is planned to leave the godown. Null: not planned yet. */
    dispatchOn: date("dispatch_on"),
    ratePaise: bigint("rate_paise", { mode: "number" }),
    /** 1000 = 10%. */
    discountBp: integer("discount_bp"),
    tallyBillNo: text("tally_bill_no"),
    transportCostPaise: bigint("transport_cost_paise", { mode: "number" }).notNull().default(0),
    remark: text("remark"),
    /**
     * Done | Not Done — whether the line is BILLED. Done and "Add to order
     * details" were two presses for one fact in Mahek Plus (the office has
     * entered the bill); "Bill it" sets this and writes the line's
     * `erp_order_details` row in one transaction.
     */
    entryStatus: text("entry_status").notNull().default("Not Done"),
    /** "Pending" when the billing party was pending on entry; "Approved By Admin" once approved. */
    partyStatus: text("party_status"),
    /**
     * WHERE THE LINE WAS WRITTEN: `erp` for an order taken in the ERP, `sheet`
     * for one copied in from the Taken Order tab (0272). The book already holds
     * a sheet order as its own `SHEET-` row, so `syncBookOrders` never writes a
     * `sheet` line — switching `erp.orders.live` on must not count the copied
     * history a second time. `sourceRef` is the tab's line key, so the copy can
     * be re-run while the sheet is still where orders are typed.
     */
    source: text("source").notNull().default("erp"),
    sourceRef: text("source_ref"),
    /* ---- 0285: the Order-to-Delivery PRD. See "Order to delivery" in docs/erp/orders. ---- */
    /** How the order reached us: WhatsApp | Phone | Sales Order | Other. Null on lines taken before it was asked. */
    orderSource: text("order_source"),
    /**
     * The back office's check of what was entered against what the customer
     * asked for — Pending | Verified | Correction. Shared by every line of the
     * order; a line cannot be marked Ready until its order is Verified, and a
     * material change before billing puts it back to Pending.
     */
    orderCheck: text("order_check").notNull().default("Pending"),
    orderCheckedById: text("order_checked_by_id").references(() => users.id),
    orderCheckedAt: timestamp("order_checked_at", { withTimezone: true }),
    orderCheckNote: text("order_check_note"),
    /** The order this line was moved out of, to be dispatched later on an order of its own (PRD rule 2). */
    linkedFromOrderNo: integer("linked_from_order_no"),
    /** The Tally invoice's date, recorded beside its number. */
    invoiceDate: date("invoice_date"),
    /** Dispatch stickers recorded on the LINE: they go on before billing, when there is no order-details row yet (0286). */
    stickersAt: timestamp("stickers_at", { withTimezone: true }),
    stickersById: text("stickers_by_id").references(() => users.id),
    /*
     * 0300: WHO DECIDED THE PRICE, where the list did not. `list_rate_paise` is
     * what the price list said when the rate was set (null: no list rate);
     * `rate_set_by_id`/`rate_set_at` name whoever typed a rate other than it;
     * `discount_authorised_by_id` whoever saved a line whose discount — rate
     * and discount together, `effectiveDiscountBp` — is above what an associate
     * may give alone. Null on every line written before, and on a line nobody
     * had to decide anything about.
     */
    listRatePaise: bigint("list_rate_paise", { mode: "number" }),
    rateSetById: text("rate_set_by_id").references(() => users.id),
    rateSetAt: timestamp("rate_set_at", { withTimezone: true }),
    discountAuthorisedById: text("discount_authorised_by_id").references(() => users.id),
    /* ---- 0347: the Order Hub. See "The Order Hub" in AGENTS.md. ---- */
    /** The TO this line was made from; null on every line from before the hub. */
    intakeId: text("intake_id").references((): AnyPgColumn => erpOrderIntakes.id),
    /** Pending | Approved | Hold | Declined — Accounts' check of the order. Defaults Approved so older lines move as before. */
    accountsCheck: text("accounts_check").notNull().default("Approved"),
    accountsCheckedById: text("accounts_checked_by_id").references(() => users.id),
    accountsCheckedAt: timestamp("accounts_checked_at", { withTimezone: true }),
    /** Pending | Cleared | Hold — the Production Head's MRP check. Defaults Cleared for the same reason. */
    productionCheck: text("production_check").notNull().default("Cleared"),
    productionCheckedById: text("production_checked_by_id").references(() => users.id),
    productionCheckedAt: timestamp("production_checked_at", { withTimezone: true }),
    productionNote: text("production_note"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    createdById: text("created_by_id").references(() => users.id),
    updatedById: text("updated_by_id"),
  },
  (t) => [
    index("erp_orders_no_idx").on(t.orderNo),
    index("erp_orders_billing_idx").on(t.billingCustomerId),
    uniqueIndex("erp_orders_source_ref_key").on(t.sourceRef).where(sql`${t.sourceRef} is not null`),
    check("erp_orders_source_check", sql`${t.source} in ('erp', 'sheet')`),
  ],
);

/**
 * A TEMPORARY ORDER — the TO number. Every order starts here, from the ERP
 * form, a TeleCRM call or the Salesman App, and nothing downstream sees it
 * until the back office AND the Production Head have checked it; the second
 * check makes the order number and writes `erp_orders`. Editable only while it
 * is a TO. Rules: `lib/erp/engines/order-hub.ts`.
 */
export const erpOrderIntakes = pgTable(
  "erp_order_intakes",
  {
    id: text("id").primaryKey(),
    toNo: integer("to_no").notNull(),
    /** open | correction | hold | verified | cancelled | declined. */
    status: text("status").notNull().default("open"),
    /** Where it was taken: erp | crm | mbos. */
    origin: text("origin").notNull().default("erp"),
    /** The TeleCRM / Salesman App `orders` row this TO is; the book adopts it when the order number is made. */
    originOrderId: text("origin_order_id").references(() => orders.id, { onDelete: "set null" }),
    orderSource: text("order_source"),
    orderDate: date("order_date").notNull(),
    godownId: text("godown_id").references(() => erpGodowns.id),
    billingCustomerId: text("billing_customer_id")
      .notNull()
      .references(() => customers.id),
    deliveryCustomerId: text("delivery_customer_id").references(() => customers.id),
    transporter: text("transporter"),
    dispatchOn: date("dispatch_on"),
    remark: text("remark"),
    inboxId: text("inbox_id"),
    takenById: text("taken_by_id").references(() => users.id),
    backOfficeById: text("back_office_by_id").references(() => users.id),
    backOfficeAt: timestamp("back_office_at", { withTimezone: true }),
    backOfficeNote: text("back_office_note"),
    productionById: text("production_by_id").references(() => users.id),
    productionAt: timestamp("production_at", { withTimezone: true }),
    productionNote: text("production_note"),
    correctionNote: text("correction_note"),
    correctionById: text("correction_by_id").references(() => users.id),
    correctionAt: timestamp("correction_at", { withTimezone: true }),
    holdReason: text("hold_reason"),
    holdNote: text("hold_note"),
    heldById: text("held_by_id").references(() => users.id),
    heldAt: timestamp("held_at", { withTimezone: true }),
    cancelReason: text("cancel_reason"),
    cancelledById: text("cancelled_by_id").references(() => users.id),
    cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
    /** Accounts declined it (0350): the reason the taker is told, who and when. */
    declineReason: text("decline_reason"),
    declinedById: text("declined_by_id").references(() => users.id),
    declinedAt: timestamp("declined_at", { withTimezone: true }),
    /**
     * The TO this one looks like (same billing and delivery party, same items,
     * same day) — `possible` where nobody has said otherwise (an offline
     * handset's order, checked when it synced), `different` where the person
     * punching it said it is a different order, with the reason (0350).
     */
    duplicateOfId: text("duplicate_of_id").references((): AnyPgColumn => erpOrderIntakes.id, { onDelete: "set null" }),
    duplicateState: text("duplicate_state"),
    duplicateReason: text("duplicate_reason"),
    duplicateDecidedById: text("duplicate_decided_by_id").references(() => users.id),
    duplicateDecidedAt: timestamp("duplicate_decided_at", { withTimezone: true }),
    orderNo: integer("order_no"),
    createdById: text("created_by_id").references(() => users.id),
    updatedById: text("updated_by_id").references(() => users.id),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("erp_order_intakes_to_no_key").on(t.toNo),
    uniqueIndex("erp_order_intakes_order_no_key").on(t.orderNo).where(sql`${t.orderNo} is not null`),
    uniqueIndex("erp_order_intakes_origin_order_key").on(t.originOrderId).where(sql`${t.originOrderId} is not null`),
    check("erp_order_intakes_status_check", sql`${t.status} in ('open','correction','hold','verified','cancelled','declined')`),
    index("erp_order_intakes_dup_day_idx").on(t.billingCustomerId, t.orderDate),
    check("erp_order_intakes_origin_check", sql`${t.origin} in ('erp','crm','mbos')`),
  ],
);

export const erpOrderIntakeLines = pgTable(
  "erp_order_intake_lines",
  {
    id: text("id").primaryKey(),
    intakeId: text("intake_id")
      .notNull()
      .references(() => erpOrderIntakes.id, { onDelete: "cascade" }),
    position: integer("position").notNull().default(0),
    skuId: text("sku_id")
      .notNull()
      .references(() => products.id),
    qtyCans: integer("qty_cans").notNull(),
    ratePaise: bigint("rate_paise", { mode: "number" }),
    discountBp: integer("discount_bp"),
    listRatePaise: bigint("list_rate_paise", { mode: "number" }),
    rateSetById: text("rate_set_by_id").references(() => users.id),
    rateSetAt: timestamp("rate_set_at", { withTimezone: true }),
    discountAuthorisedById: text("discount_authorised_by_id").references(() => users.id),
    remark: text("remark"),
  },
  (t) => [index("erp_order_intake_lines_intake_idx").on(t.intakeId, t.position)],
);

/** A lot allocated to an order line: it takes the stock the moment it is written (spec §11.4). */
export const erpBatchCodes = pgTable(
  "erp_batch_codes",
  {
    id: text("id").primaryKey(),
    orderId: text("order_id")
      .notNull()
      .references(() => erpOrders.id),
    /** fg (cans from an FG lot) | pack (boxes from a packing batch). */
    lotFrom: text("lot_from").notNull(),
    lotCode: text("lot_code").notNull(),
    finishedGoodId: text("finished_good_id").references(() => finishedGoods.id),
    godownId: text("godown_id")
      .notNull()
      .references(() => erpGodowns.id),
    quantity: erpQty("quantity").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    createdById: text("created_by_id").references(() => users.id),
  },
  (t) => [index("erp_batch_codes_order_idx").on(t.orderId), index("erp_batch_codes_lot_idx").on(t.lotFrom, t.lotCode, t.godownId)],
);

/** One per order line, created only by "Add To Order Details"; everything else is read live from the line. */
export const erpOrderDetails = pgTable("erp_order_details", {
  orderId: text("order_id")
    .primaryKey()
    .references(() => erpOrders.id),
  gstBp: integer("gst_bp").notNull().default(1800),
  extraExpensesPaise: bigint("extra_expenses_paise", { mode: "number" }),
  /**
   * The old order sheet's own cost for this line — its "Lotcode Costing" cell —
   * for a line that left before the dispatch desk allocated lots (26 Oct 2026).
   * The WHOLE cost the sheet subtracted to reach its margin, extras included.
   * Read only where the line has no allocated lot: an allocation always wins.
   * Written by `npm run jobs -- sheet-lot-costing` (0317); never typed.
   */
  sheetCostingPaise: bigint("sheet_costing_paise", { mode: "number" }),
  /** Pending | Dispatched. */
  dispatchStatus: text("dispatch_status").notNull().default("Pending"),
  dispatchedAt: timestamp("dispatched_at", { withTimezone: true }),
  dispatchDate: date("dispatch_date"),
  /** Verified | Not Verify | Pending, or null (not yet looked at). */
  /* erp_order_details_unverified_idx (order_id) WHERE verification is null
     or = 'Pending' is in drizzle/0314 — the verification badge reads it. */
  verification: text("verification"),
  withoutGstPaise: bigint("without_gst_paise", { mode: "number" }),
  transportFollowUp: text("transport_follow_up"),
  /** The consignment (`erp_transports`) this line left on, set when it is dispatch-verified (0279). */
  transportId: text("transport_id"),
  /**
   * THE INDEPENDENT INVOICE CHECK (0285) — Pending | Approved | Rejected. The
   * checker compares the Tally invoice with the order; nobody checks a bill they
   * entered, unless they are an ERP administrator. Dispatch waits for Approved,
   * and a change to the invoice's figures after approval puts it back to Pending.
   */
  invoiceCheck: text("invoice_check").notNull().default("Pending"),
  invoiceCheckedById: text("invoice_checked_by_id").references(() => users.id),
  invoiceCheckedAt: timestamp("invoice_checked_at", { withTimezone: true }),
  invoiceCheckNote: text("invoice_check_note"),
  /** When the dispatch stickers were put on, and by whom — recorded, never required. */
  stickersAt: timestamp("stickers_at", { withTimezone: true }),
  stickersById: text("stickers_by_id").references(() => users.id),
  /** What dispatch records as the goods leave: the vehicle, its driver, and any remark or exception. */
  vehicleNo: text("vehicle_no"),
  driver: text("driver"),
  dispatchRemark: text("dispatch_remark"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  createdById: text("created_by_id").references(() => users.id),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  updatedById: text("updated_by_id"),
});

/* ---- ERP traceability: SFG QC, box ids, dispatch scanning (0237) ---- */

/**
 * The QC verdict on an SFG lot. No row reads as Pending, and only an Approved
 * lot can be filled (`saveFill`). Keyed on the LOT CODE rather than the batch
 * line, because a lot is what moves — a transfer carries the code to another
 * godown and the verdict goes with it.
 */
export const erpSfgQc = pgTable(
  "erp_sfg_qc",
  {
    lotCode: text("lot_code").primaryKey(),
    /** Pending | Approved | Rejected. */
    status: text("status").notNull().default("Pending"),
    note: text("note"),
    /**
     * The Testing list's checks as answered at this decision: test name →
     * Pass | Fail. Keyed by name so a test renamed or switched off later still
     * reads back as what was checked. Empty for a decision made before the
     * checks were asked, and for a reject that stopped at the first failure.
     */
    tests: jsonb("tests").$type<Record<string, "Pass" | "Fail">>().notNull().default(sql`'{}'::jsonb`),
    /**
     * The evidence the ERP's approve and reject prompts record, the same as a
     * purchase test's: a photograph per test, the smell, the pH and density
     * readings and a video (`QcEvidence` in `lib/erp/engines/sfg-tests.ts`).
     * None of it is required. Empty for a decision made before it was asked.
     */
    evidence: jsonb("evidence").$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
    decidedById: text("decided_by_id").references(() => users.id),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [check("erp_sfg_qc_status_check", sql`${t.status} in ('Pending', 'Approved', 'Rejected')`)],
);

/**
 * ONE PHYSICAL UNIT: a box from a packing batch (`kind = box`, minted when the
 * batch completes) or a labelled loose can or drum from an FG lot
 * (`kind = loose`, minted when its labels are asked for). The id is what the
 * QR carries; the lot it came from is linked data, so one lot can make many
 * boxes and one dispatch can carry boxes of several lots.
 *
 * The status is the unit's place in the lifecycle; HOW it got there is
 * `erp_unit_events`, appended and never edited.
 */
export const erpUnits = pgTable(
  "erp_units",
  {
    id: text("id").primaryKey(),
    /** box | loose. */
    kind: text("kind").notNull(),
    skuId: text("sku_id")
      .notNull()
      .references(() => products.id),
    /** pack (a packing batch) | fg (an FG lot) — the same words `erp_batch_codes` uses. */
    lotFrom: text("lot_from").notNull(),
    lotCode: text("lot_code").notNull(),
    finishedGoodId: text("finished_good_id").references(() => finishedGoods.id),
    /** Box number within its batch (1…boxes), or label number within its lot. */
    seq: integer("seq").notNull(),
    /** Cans in the unit: the SKU's cans per box, or 1. */
    cans: integer("cans").notNull(),
    godownId: text("godown_id")
      .notNull()
      .references(() => erpGodowns.id),
    /** available | scanned | dispatched | hold | rejected | returned | lost | cancelled. */
    status: text("status").notNull().default("available"),
    statusNote: text("status_note"),
    /** The order line it is scanned against (scanned) or left on (dispatched). */
    orderId: text("order_id").references(() => erpOrders.id),
    scannedAt: timestamp("scanned_at", { withTimezone: true }),
    scannedById: text("scanned_by_id").references(() => users.id),
    dispatchedAt: timestamp("dispatched_at", { withTimezone: true }),
    labelPrintedAt: timestamp("label_printed_at", { withTimezone: true }),
    labelPrints: integer("label_prints").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    createdById: text("created_by_id").references(() => users.id),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("erp_units_lot_idx").on(t.lotFrom, t.lotCode, t.godownId),
    index("erp_units_order_idx").on(t.orderId),
    index("erp_units_status_idx").on(t.status),
    uniqueIndex("erp_units_seq_key").on(t.lotFrom, t.lotCode, t.seq),
    check("erp_units_kind_check", sql`${t.kind} in ('box', 'loose')`),
    check(
      "erp_units_status_check",
      sql`${t.status} in ('available', 'scanned', 'dispatched', 'hold', 'rejected', 'returned', 'lost', 'cancelled')`,
    ),
  ],
);

/** Every change of a unit, appended. A correction is a further event, never an edit. */
export const erpUnitEvents = pgTable(
  "erp_unit_events",
  {
    id: text("id").primaryKey(),
    unitId: text("unit_id")
      .notNull()
      .references(() => erpUnits.id),
    /** created | labelled | scanned | unscanned | dispatched | transfer | hold | release | reject | return | cancel | lost | override. */
    event: text("event").notNull(),
    fromStatus: text("from_status"),
    toStatus: text("to_status"),
    orderId: text("order_id"),
    godownId: text("godown_id"),
    note: text("note"),
    byId: text("by_id").references(() => users.id),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("erp_unit_events_unit_idx").on(t.unitId, t.at)],
);

/** Every scan at the dispatch desk, refused ones included. */
export const erpDispatchScans = pgTable(
  "erp_dispatch_scans",
  {
    id: text("id").primaryKey(),
    code: text("code").notNull(),
    orderNo: integer("order_no"),
    /** ok | duplicate | mismatch | blocked | unknown. */
    result: text("result").notNull(),
    message: text("message").notNull(),
    unitId: text("unit_id"),
    orderId: text("order_id"),
    byId: text("by_id").references(() => users.id),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("erp_dispatch_scans_at_idx").on(t.at), index("erp_dispatch_scans_order_idx").on(t.orderNo, t.at)],
);

/** A mismatched scan asked to go anyway: who asked, why, and who decided. */
export const erpDispatchOverrides = pgTable(
  "erp_dispatch_overrides",
  {
    id: text("id").primaryKey(),
    unitId: text("unit_id")
      .notNull()
      .references(() => erpUnits.id),
    orderId: text("order_id")
      .notNull()
      .references(() => erpOrders.id),
    orderedSkuId: text("ordered_sku_id")
      .notNull()
      .references(() => products.id),
    scannedSkuId: text("scanned_sku_id")
      .notNull()
      .references(() => products.id),
    /** product | size. */
    mismatch: text("mismatch").notNull(),
    reason: text("reason").notNull(),
    /** Pending | Approved | Declined | Used. */
    status: text("status").notNull().default("Pending"),
    requestedById: text("requested_by_id").references(() => users.id),
    requestedAt: timestamp("requested_at", { withTimezone: true }).notNull().defaultNow(),
    decidedById: text("decided_by_id").references(() => users.id),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    decisionNote: text("decision_note"),
    usedAt: timestamp("used_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("erp_dispatch_overrides_open_key").on(t.unitId, t.orderId).where(sql`${t.status} in ('Pending', 'Approved')`),
    check("erp_dispatch_overrides_status_check", sql`${t.status} in ('Pending', 'Approved', 'Declined', 'Used')`),
  ],
);

/**
 * ONE ROW PER PRINTED DISPATCH STICKER. Its id is what the sticker's QR
 * carries and what is printed under it to type when the QR will not read, so
 * it is short, random and stable: printing the order again prints the same
 * ids, a line given more boxes gains new ones and one given fewer cancels its
 * last. Loading pairs each sticker with the box it is stuck on (`unit_id`) —
 * an order with stickers is loaded by scanning both. An order printed before
 * stickers had ids has no rows here, and loads as it always did.
 */
export const erpDispatchStickers = pgTable(
  "erp_dispatch_stickers",
  {
    id: text("id").primaryKey(),
    orderId: text("order_id")
      .notNull()
      .references(() => erpOrders.id),
    orderNo: integer("order_no").notNull(),
    /** Minted order within the LINE; the "3 of 10" printed is worked out across the order's live stickers. */
    seq: integer("seq").notNull(),
    /** active | cancelled. */
    status: text("status").notNull().default("active"),
    unitId: text("unit_id").references(() => erpUnits.id),
    loadedAt: timestamp("loaded_at", { withTimezone: true }),
    loadedById: text("loaded_by_id").references(() => users.id),
    printedById: text("printed_by_id").references(() => users.id),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("erp_dispatch_stickers_line_seq_key").on(t.orderId, t.seq),
    uniqueIndex("erp_dispatch_stickers_unit_key").on(t.unitId).where(sql`${t.unitId} is not null and ${t.status} = 'active'`),
    index("erp_dispatch_stickers_order_no_idx").on(t.orderNo),
    check("erp_dispatch_stickers_status_check", sql`${t.status} in ('active', 'cancelled')`),
  ],
);

/* ---- ERP phase 5: logistics, requests, follow-up, petty cash, videos (spec §12–§13) ---- */

/**
 * One per DISPATCH: the lines of one order and one bill verified together (or
 * joining it before it leaves the gate). Not unique on the order number since
 * 0279 — an order shipped in two goes, or one whose number carries an old row
 * from the Taken Order history, is two consignments. `erp_order_details.transport_id`
 * says which lines are on which.
 */
export const erpTransports = pgTable(
  "erp_transports",
  {
    id: text("id").primaryKey(),
    orderNo: integer("order_no").notNull(),
    billDate: date("bill_date"),
    billingCustomerId: text("billing_customer_id")
      .notNull()
      .references(() => customers.id),
    billNo: text("bill_no"),
    lrNo: text("lr_no"),
    transporter: text("transporter"),
    area: text("area"),
    note: text("note"),
    paymentType: text("payment_type"),
    extraExpensePaise: bigint("extra_expense_paise", { mode: "number" }),
    /** Track | Don't Track. */
    trackStatus: text("track_status").notNull().default("Don't Track"),
    materialStage: text("material_stage").notNull().default("Dispatched"),
    /** The next call to the transporter about this consignment. */
    reminderDate: date("reminder_date"),
    /* ---- 0250: the logistics flow. See "## Logistics" in AGENTS.md. ---- */
    /** Boxes (packages) the bill left the factory as — read off its lines when it opened, corrected by logistics. */
    packages: integer("packages"),
    /** Litres on the bill, read off its lines when it opened. */
    litres: numeric("litres", { precision: 12, scale: 2, mode: "number" }),
    /** The day the material is expected to reach the transporter's godown. */
    transportDueOn: date("transport_due_on"),
    /** When logistics confirmed the transporter has it. */
    atTransportAt: timestamp("at_transport_at", { withTimezone: true }),
    /* ---- 0410: who marked it reached, from where, and whether a phone stood at the godown. ---- */
    atTransportById: text("at_transport_by_id").references(() => users.id),
    /** office (the Logistics desk) | factory (a loader at the godown, location checked) | request (the desk, on a loader's "send to supervisor"). Null before 0410. */
    atTransportFrom: text("at_transport_from"),
    /**
     * The transporter godown the phone was checked against. NOT a foreign key:
     * the transporter form rewrites its godown rows whole (`writeGodowns`), and
     * `on delete set null` would clear this on every save of the form.
     */
    atTransportGodownId: text("at_transport_godown_id"),
    /** Where the phone was, how sure it was, and how far from the godown's pin — the proof behind "Verified at godown". */
    atTransportLat: doublePrecision("at_transport_lat"),
    atTransportLng: doublePrecision("at_transport_lng"),
    atTransportAccuracyM: doublePrecision("at_transport_accuracy_m"),
    atTransportDistanceM: integer("at_transport_distance_m"),
    /** The uploaded LR this bill travels under; `lr_no` mirrors its number. */
    lrId: text("lr_id"),
    /** The day the transporter expects it to reach the party. */
    expectedDeliveryOn: date("expected_delivery_on"),
    /** Closed: the day the party received it, and who signed for it. */
    deliveredOn: date("delivered_on"),
    receivedBy: text("received_by"),
    /** An open problem on the road — Delayed, Damaged, Short, Held at transport, Wrong address, Other — and what was said. */
    issue: text("issue"),
    issueNote: text("issue_note"),
    issueAt: timestamp("issue_at", { withTimezone: true }),
    /** The unguessable part of the customer's tracking link (/track/<token>). */
    trackToken: text("track_token"),
    /* ---- 0285: one vehicle trip carries many bills; delivery is confirmed by somebody. ---- */
    /** The vehicle trip (`erp_trips`) this bill travelled on. */
    tripId: text("trip_id"),
    /** The vehicle number dispatch recorded, copied from the lines as the record opened. */
    vehicleNo: text("vehicle_no"),
    deliveredById: text("delivered_by_id").references(() => users.id),
    /** A proof or reference for the delivery — a POD number, who signed, a photo's name. */
    deliveryProof: text("delivery_proof"),
    /** 0296 — the transporter's godown or booking office the LR left from, as said on the call. */
    dispatchedFrom: text("dispatched_from"),
    /** The last city the transporter said the goods reached; every city is an `erp_transport_events` row with `city`. */
    currentCity: text("current_city"),
    /** The city it is going to. Null: read the LR's own destination. */
    destination: text("destination"),
    /** Ready for pickup: where the party collects it, and whom to ask there. */
    pickupPoint: text("pickup_point"),
    pickupContact: text("pickup_contact"),
    /** 0301: a Mahek Vehicle delivery's customer-signed copy (an `erp_lrs` row of kind signed_copy). */
    signedCopyId: text("signed_copy_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    updatedById: text("updated_by_id").references(() => users.id),
  },
  (t) => [
    index("erp_transports_order_idx").on(t.orderNo),
    uniqueIndex("erp_transports_track_token_key").on(t.trackToken),
    index("erp_transports_lr_idx").on(t.lrId),
    /* The LR lists count a bill under its LR OR its signed copy (drizzle/0344). */
    index("erp_transports_signed_copy_idx").on(t.signedCopyId).where(sql`${t.signedCopyId} is not null`),
  ],
);

/**
 * A lorry receipt as the dispatch team uploads it, BEFORE anybody has said
 * which bills it carries. Logistics then attaches it to the bills on the LR
 * desk (status `assigned`); a wrong upload is voided, never deleted. One LR is
 * one physical consignment to one consignee, so it may carry several bills.
 */
export const erpLrs = pgTable(
  "erp_lrs",
  {
    id: text("id").primaryKey(),
    /** Optional at upload — logistics may read it off the photo — and required before the LR is attached. */
    lrNo: text("lr_no"),
    lrDate: date("lr_date"),
    transporter: text("transporter"),
    /** The destination printed on the LR. */
    destination: text("destination"),
    /** Articles / packages printed on the LR. */
    packages: integer("packages"),
    weightKg: numeric("weight_kg", { precision: 10, scale: 2, mode: "number" }),
    freightPaise: bigint("freight_paise", { mode: "number" }),
    /** Paid | To pay | TBB. */
    freightTerm: text("freight_term"),
    /** The photograph or PDF of the receipt (attachment parent `erp_lr`). */
    fileId: text("file_id"),
    godownId: text("godown_id").references(() => erpGodowns.id),
    note: text("note"),
    /** unassigned | assigned | void. */
    status: text("status").notNull().default("unassigned"),
    voidReason: text("void_reason"),
    uploadedById: text("uploaded_by_id").references(() => users.id),
    uploadedAt: timestamp("uploaded_at", { withTimezone: true }).notNull().defaultNow(),
    assignedById: text("assigned_by_id").references(() => users.id),
    assignedAt: timestamp("assigned_at", { withTimezone: true }),
    /* ---- 0301: delivery proof. See "## Delivery proof" in AGENTS.md. ---- */
    /** lr | signed_copy — a customer-signed delivery copy is uploaded, read and checked by the same desk. */
    kind: text("kind").notNull().default("lr"),
    /** What the AI read off the photo, kept even where it was not written into `lr_no` (unsure, or already on another LR) — the duplicate check reads it. */
    readLrNo: text("read_lr_no"),
    /** What the AI thought the paper is: lr | signed_copy | other. */
    readKind: text("read_kind"),
    /** When the photo was read; null while it is still waiting to be read. */
    readAt: timestamp("read_at", { withTimezone: true }),
    /** Our bill number and the party the paper names, to match it to its bills: on a signed copy what it is stamped with, on an LR its consignee and the invoice number the transporter wrote. Read by the AI, corrected on the Documents desk. */
    billHint: text("bill_hint"),
    partyHint: text("party_hint"),
    /** A signed copy: who signed, and the day written on it. */
    receivedBy: text("received_by"),
    deliveredOn: date("delivered_on"),
    /** A person said this is NOT a duplicate of the copy it looked like — it is never flagged again. */
    dupClearedAt: timestamp("dup_cleared_at", { withTimezone: true }),
    dupClearedById: text("dup_cleared_by_id").references(() => users.id),
  },
  (t) => [
    index("erp_lrs_kind_status_idx").on(t.kind, t.status),
    check("erp_lrs_kind_check", sql`${t.kind} in ('lr', 'signed_copy')`),
    uniqueIndex("erp_lrs_number_key").on(sql`lower(coalesce(${t.transporter}, ''))`, sql`upper(${t.lrNo})`).where(sql`${t.status} <> 'void'`),
    index("erp_lrs_status_idx").on(t.status),
    check("erp_lrs_status_check", sql`${t.status} in ('unassigned', 'assigned', 'void')`),
  ],
);

/**
 * Everything that happened to a consignment, append-only: it opened, it is due
 * at the transporter, it reached them, its LR was attached, a call was made, its
 * stage moved, a problem was raised or cleared, it was delivered. The customer's
 * tracking page and the consignment's own page are both read from here.
 */
export const erpTransportEvents = pgTable(
  "erp_transport_events",
  {
    id: text("id").primaryKey(),
    transportId: text("transport_id")
      .notNull()
      .references(() => erpTransports.id, { onDelete: "cascade" }),
    /** opened | due | at_transport | lr | lr_removed | lr_edit | call | stage | dispatched | checkpoint | issue | issue_cleared | delivered | reopened | note | packages. */
    kind: text("kind").notNull(),
    /** The stage the consignment was at after this event. */
    stage: text("stage"),
    note: text("note"),
    /** Shown on the customer's tracking page — a call note about a transporter's excuses is not. */
    shared: boolean("shared").notNull().default(true),
    /** 0296 — the city the goods were at: a `checkpoint` names one, and the godown a `dispatched` left from. */
    city: text("city"),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
    byId: text("by_id").references(() => users.id),
  },
  (t) => [index("erp_transport_events_transport_idx").on(t.transportId, t.at)],
);

/**
 * 0345 — EVERY CALL TO A TRANSPORTER, one row per call, however many LRs it
 * covered. `erp_transport_events` says what happened to each LR; this says
 * that somebody rang, whom, how it went and what came of it — the history the
 * calling window draws and the answer rate is read from. A no-answer is a row
 * too: it moves no LR, and it is the fact that the transporter is hard to get.
 * Append-only; nothing edits a call after it is logged.
 */
export const erpTransporterCalls = pgTable(
  "erp_transporter_calls",
  {
    id: text("id").primaryKey(),
    /** The transporter as the bills name it — the On the road groups key on this. */
    transporter: text("transporter").notNull(),
    transporterId: text("transporter_id").references(() => erpTransporters.id, { onDelete: "set null" }),
    /** update | no_change | no_answer | call_back. */
    outcome: text("outcome").notNull(),
    /** call | whatsapp | tracking — how the news came. Only a call can go unanswered. */
    source: text("source").notNull().default("call"),
    contactId: text("contact_id").references(() => erpTransporterContacts.id, { onDelete: "set null" }),
    spokeTo: text("spoke_to"),
    phone: text("phone"),
    note: text("note"),
    nextCallOn: date("next_call_on", { mode: "string" }),
    transportIds: text("transport_ids").array().notNull().default(sql`'{}'::text[]`),
    /** What moved, LR by LR: `{ lrNo, what }[]`, written as it was said back on save. */
    changes: jsonb("changes").$type<{ lrNo: string | null; what: string }[]>().notNull().default(sql`'[]'::jsonb`),
    byId: text("by_id").references(() => users.id),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("erp_transporter_calls_transporter_idx").on(sql`lower(${t.transporter})`, t.at),
    check("erp_transporter_calls_outcome", sql`${t.outcome} in ('update','no_change','no_answer','call_back')`),
    check("erp_transporter_calls_source", sql`${t.source} in ('call','whatsapp','tracking')`),
    check("erp_transporter_calls_unanswered_is_a_call", sql`${t.outcome} not in ('no_answer','call_back') or ${t.source} = 'call'`),
  ],
);

/**
 * Every WhatsApp the logistics flow sent a customer, or has ready for a person
 * to send. Kept apart from `wa_messages` on purpose: a confirmed message there
 * is CONTACT, and quiets the customer on the Call Log — a note saying the goods
 * are on a lorry is not a sales conversation and must not cost one.
 */
export const erpTransportMessages = pgTable(
  "erp_transport_messages",
  {
    id: text("id").primaryKey(),
    customerId: text("customer_id")
      .notNull()
      .references(() => customers.id),
    /** The bills this message speaks for. */
    transportIds: text("transport_ids").array().notNull(),
    /** The order a tracking message speaks for (0292) — confirmation, invoice, dispatch, hold — where no consignment exists yet. */
    orderNo: integer("order_no"),
    lrId: text("lr_id"),
    eventId: text("event_id"),
    /** lr | stage | issue | delivered. */
    kind: text("kind").notNull(),
    phone: text("phone"),
    body: text("body").notNull(),
    /** sent | to_send | sent_by_hand | failed | skipped | delivered | read. */
    status: text("status").notNull(),
    /** Why it was not sent through Wati, or why it failed. */
    why: text("why"),
    providerRef: text("provider_ref"),
    sentAt: timestamp("sent_at", { withTimezone: true }),
    sentById: text("sent_by_id").references(() => users.id),
    deliveredAt: timestamp("delivered_at", { withTimezone: true }),
    readAt: timestamp("read_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    createdById: text("created_by_id").references(() => users.id),
  },
  (t) => [
    index("erp_transport_messages_status_idx").on(t.status),
    index("erp_transport_messages_customer_idx").on(t.customerId, t.createdAt),
    check("erp_transport_messages_status_check", sql`${t.status} in ('sent', 'to_send', 'sent_by_hand', 'failed', 'skipped', 'delivered', 'read')`),
  ],
);

/**
 * Every time a PO was SHARED, one row per person it went to: the vendor, the
 * godown, anybody typed in. `channel` is how — whatsapp, email, or link (the
 * link copied to be pasted somewhere by hand) — and `status` what became of it:
 * sent through Wati or the mail provider, opened on the person's own WhatsApp
 * or mail app (`by_hand`, which MahekOne cannot see go), failed, or copied.
 * Wati's delivery ticks move a sent row on to delivered and read.
 */
export const erpPoShares = pgTable(
  "erp_po_shares",
  {
    id: text("id").primaryKey(),
    poId: text("po_id")
      .notNull()
      .references(() => erpPurchaseOrders.id),
    /** whatsapp | email | link. */
    channel: text("channel").notNull(),
    /** Who it is for, as the dialog named them ("Vendor B", "Godown — Bhiwandi", a typed number). */
    recipient: text("recipient").notNull(),
    /** The WhatsApp number (country code, digits) or the email address; null for a copied link. */
    address: text("address"),
    body: text("body").notNull(),
    /** sent | by_hand | failed | copied | delivered | read. */
    status: text("status").notNull(),
    /** Why it did not go through Wati or the mail provider, or why it failed. */
    why: text("why"),
    providerRef: text("provider_ref"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    createdById: text("created_by_id").references(() => users.id),
  },
  (t) => [
    index("erp_po_shares_po_idx").on(t.poId, t.createdAt),
    check("erp_po_shares_channel_check", sql`${t.channel} in ('whatsapp', 'email', 'link')`),
    check("erp_po_shares_status_check", sql`${t.status} in ('sent', 'by_hand', 'failed', 'copied', 'delivered', 'read')`),
  ],
);

/* ---- 0285: the Order-to-Delivery PRD — check history, trips, and the transport payment ---- */

/**
 * EVERY CHECK OF AN ORDER, appended and never edited: the back office's order
 * verification (`kind = order`) and the independent invoice check
 * (`kind = invoice`). The current answer lives on the lines
 * (`erp_orders.order_check`, `erp_order_details.invoice_check`); this is how it
 * got there — who verified, who rejected and why, and which change sent an
 * approved invoice back for checking. `snapshot` is what was checked.
 */
export const erpOrderReviews = pgTable(
  "erp_order_reviews",
  {
    id: text("id").primaryKey(),
    orderNo: integer("order_no").notNull(),
    /** order | invoice. */
    kind: text("kind").notNull(),
    /** submitted | verified | correction | approved | rejected | reset. */
    result: text("result").notNull(),
    note: text("note"),
    snapshot: jsonb("snapshot").$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
    byId: text("by_id").references(() => users.id),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("erp_order_reviews_order_idx").on(t.orderNo, t.kind, t.at),
    check("erp_order_reviews_kind_check", sql`${t.kind} in ('order', 'invoice')`),
    check("erp_order_reviews_result_check", sql`${t.result} in ('submitted', 'verified', 'correction', 'approved', 'rejected', 'reset')`),
  ],
);

/* ---- 0389: the Bill requested step. See "Bill requested" in docs/agents/erp.md. ---- */

/**
 * A BILL ASKED OF ACCOUNTS, one row per order per request. The factory does
 * not make the bill: it presses Request bill on a Ready order, Accounts make
 * the bill in Tally and confirm it here with the invoice number, and only then
 * is the order billed (`erp_order_details`). The row is the request's whole
 * story — who asked, who started it, who confirmed it or sent it back and why
 * — and is never deleted; a later request for the same order is a new row.
 *
 * Status: requested (waiting for Accounts) · in_progress (somebody in
 * Accounts pressed Start) · billed (confirmed; the order is billed) ·
 * sent_back (Accounts need something fixed, `reason` says what) · withdrawn
 * (the factory took it back before Accounts started). One OPEN request
 * (requested or in_progress) per order, enforced by the partial unique index.
 */
export const erpBillRequests = pgTable(
  "erp_bill_requests",
  {
    id: text("id").primaryKey(),
    orderNo: integer("order_no").notNull(),
    status: text("status").notNull().default("requested"),
    note: text("note"),
    requestedById: text("requested_by_id").references(() => users.id),
    requestedAt: timestamp("requested_at", { withTimezone: true }).notNull().defaultNow(),
    startedById: text("started_by_id").references(() => users.id),
    startedAt: timestamp("started_at", { withTimezone: true }),
    /** Who confirmed, sent back or withdrew it, and when. */
    decidedById: text("decided_by_id").references(() => users.id),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    /** Why Accounts sent it back. */
    reason: text("reason"),
    /** The Tally invoice it was confirmed with — a copy for the history; the order's own columns are the truth. */
    tallyBillNo: text("tally_bill_no"),
    invoiceDate: date("invoice_date"),
    /** 0394: how it was confirmed — `tally` (MahekOne created the voucher) or `hand` (Accounts made it there and typed its number). Null before. */
    madeIn: text("made_in"),
    /** 0394: why by hand, where Create in Tally was the default — "Tally not reachable", "Other: …". */
    handReason: text("hand_reason"),
  },
  (t) => [
    check("erp_bill_requests_made_in_check", sql`${t.madeIn} is null or ${t.madeIn} in ('tally', 'hand')`),
    index("erp_bill_requests_order_idx").on(t.orderNo, t.requestedAt.desc()),
    index("erp_bill_requests_open_idx").on(t.status).where(sql`${t.status} in ('requested', 'in_progress')`),
    uniqueIndex("erp_bill_requests_one_open").on(t.orderNo).where(sql`${t.status} in ('requested', 'in_progress')`),
    check("erp_bill_requests_status_check", sql`${t.status} in ('requested', 'in_progress', 'billed', 'sent_back', 'withdrawn')`),
  ],
);
export type ErpBillRequest = typeof erpBillRequests.$inferSelect;

/* ---- 0292: customer order tracking. See "## Customer order tracking" in AGENTS.md. ---- */

/**
 * ONE TRACKING LINK PER ORDER NUMBER, made when the order is confirmed. `token`
 * is the billing party's view; `delivery_token` the delivery party's where it is
 * somebody else (a third-party shop must not see its distributor's invoice).
 * Regenerating revokes the row and makes a new one, so the old link stops.
 * `backfilled`: made for an order already in flight on the day this shipped —
 * nothing is sent to its customer automatically.
 */
export const erpOrderTracking = pgTable(
  "erp_order_tracking",
  {
    id: text("id").primaryKey(),
    orderNo: integer("order_no").notNull(),
    token: text("token").notNull(),
    deliveryToken: text("delivery_token"),
    backfilled: boolean("backfilled").notNull().default(false),
    /** Links sent before this (/track/<consignment token>) still open the order — until a regenerate says otherwise. */
    legacyLinks: boolean("legacy_links").notNull().default(true),
    opens: integer("opens").notNull().default(0),
    lastOpenedAt: timestamp("last_opened_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    revokedById: text("revoked_by_id").references(() => users.id),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    createdById: text("created_by_id").references(() => users.id),
  },
  (t) => [
    uniqueIndex("erp_order_tracking_token_key").on(t.token),
    uniqueIndex("erp_order_tracking_delivery_token_key").on(t.deliveryToken),
    uniqueIndex("erp_order_tracking_live_key").on(t.orderNo).where(sql`${t.revokedAt} is null`),
  ],
);

/**
 * A STEP THE CUSTOMER IS SHOWN, recorded once when it first became true —
 * append-only. A step that stops being true (verification undone, billing
 * undone, a delivery reopened) is WITHDRAWN, never deleted; reaching it again
 * writes a new row. One live row per order per step is what makes a repeated
 * save write nothing and tell nobody twice.
 */
export const erpOrderMilestones = pgTable(
  "erp_order_milestones",
  {
    id: text("id").primaryKey(),
    orderNo: integer("order_no").notNull(),
    /** confirmed | preparing | ready | invoice | dispatched | at_transport | lr | in_transit | at_destination | out_for_delivery | ready_for_pickup | delivered. */
    step: text("step").notNull(),
    at: timestamp("at", { withTimezone: true }).notNull(),
    byId: text("by_id").references(() => users.id),
    /** A sentence the customer may read beside the step, where there is one. */
    note: text("note"),
    backfilled: boolean("backfilled").notNull().default(false),
    withdrawnAt: timestamp("withdrawn_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("erp_order_milestones_order_idx").on(t.orderNo, t.at),
    uniqueIndex("erp_order_milestones_live_key").on(t.orderNo, t.step).where(sql`${t.withdrawnAt} is null`),
  ],
);

/**
 * AN ORDER ON HOLD OR A DELIVERY DELAYED, with the reason the customer reads
 * and the note they never do. Resolved, never deleted: both ends stay in the
 * order's history. One open at a time per order.
 */
export const erpOrderHolds = pgTable(
  "erp_order_holds",
  {
    id: text("id").primaryKey(),
    orderNo: integer("order_no").notNull(),
    /** hold (before dispatch, on Orders) | delay (on the road, from Logistics). */
    kind: text("kind").notNull(),
    /** A code from HOLD_REASONS in lib/erp/engines/order-tracking.ts. */
    reason: text("reason").notNull(),
    customerText: text("customer_text").notNull(),
    internalNote: text("internal_note"),
    nextUpdateOn: date("next_update_on"),
    revisedDeliveryOn: date("revised_delivery_on"),
    /** The consignments a delay was raised on. */
    transportIds: text("transport_ids").array().notNull().default(sql`'{}'::text[]`),
    /** Line id → its status before the hold, so resolving puts each back. */
    lineStatuses: jsonb("line_statuses").$type<Record<string, string>>().notNull().default(sql`'{}'::jsonb`),
    /** Which desk held it — office | accounts | production — so releasing sends it back there (0347). */
    department: text("department").notNull().default("office"),
    /** False keeps the hold off the customer's tracking page and out of their messages (0350). */
    customerVisible: boolean("customer_visible").notNull().default(true),
    raisedAt: timestamp("raised_at", { withTimezone: true }).notNull().defaultNow(),
    raisedById: text("raised_by_id").references(() => users.id),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    resolvedById: text("resolved_by_id").references(() => users.id),
    resolutionText: text("resolution_text"),
  },
  (t) => [
    index("erp_order_holds_order_idx").on(t.orderNo, t.raisedAt),
    uniqueIndex("erp_order_holds_open_key").on(t.orderNo).where(sql`${t.resolvedAt} is null`),
    check("erp_order_holds_kind_check", sql`${t.kind} in ('hold', 'delay')`),
  ],
);

/**
 * ONE VEHICLE TRIP: a tempo or truck that carries several bills, for several
 * customers, at once. A bill's record (`erp_transports.trip_id`) says which
 * trip it went on; dispatch opens or joins one from the vehicle number it
 * records, and Logistics can regroup them. The transport payment is recorded
 * against a trip and shared out over its bills by dispatched litres.
 */
export const erpTrips = pgTable(
  "erp_trips",
  {
    id: text("id").primaryKey(),
    /** Series `trip`. */
    tripNo: integer("trip_no").notNull(),
    tripDate: date("trip_date").notNull(),
    vehicleNo: text("vehicle_no"),
    driver: text("driver"),
    transporter: text("transporter"),
    note: text("note"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    createdById: text("created_by_id").references(() => users.id),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    updatedById: text("updated_by_id").references(() => users.id),
  },
  (t) => [uniqueIndex("erp_trips_no_key").on(t.tripNo), index("erp_trips_vehicle_idx").on(t.tripDate, sql`upper(${t.vehicleNo})`)],
);

/**
 * A CONFIRMED TRANSPORT PAYMENT, as Logistics records it. Logistics does not
 * make the payment — recording one says somebody has paid, or will, this
 * amount for this trip. The amount is recorded once and shared out over the
 * chosen bills by dispatched litres (`erp_transport_allocations`); reversing
 * it keeps the row and frees the bills to be allocated again.
 */
export const erpTransportPayments = pgTable(
  "erp_transport_payments",
  {
    id: text("id").primaryKey(),
    tripId: text("trip_id")
      .notNull()
      .references(() => erpTrips.id),
    amountPaise: bigint("amount_paise", { mode: "number" }).notNull(),
    paidOn: date("paid_on"),
    /** Who the money goes to — usually the transporter. */
    paidTo: text("paid_to"),
    reference: text("reference"),
    /** Which part of the trip it covers, where it does not cover all of it. */
    scope: text("scope"),
    note: text("note"),
    /** recorded | allocated | reversed. */
    status: text("status").notNull().default("recorded"),
    recordedById: text("recorded_by_id").references(() => users.id),
    recordedAt: timestamp("recorded_at", { withTimezone: true }).notNull().defaultNow(),
    reversedById: text("reversed_by_id").references(() => users.id),
    reversedAt: timestamp("reversed_at", { withTimezone: true }),
    reverseReason: text("reverse_reason"),
  },
  (t) => [
    index("erp_transport_payments_trip_idx").on(t.tripId),
    check("erp_transport_payments_amount_check", sql`${t.amountPaise} > 0`),
    check("erp_transport_payments_status_check", sql`${t.status} in ('recorded', 'allocated', 'reversed')`),
  ],
);

/**
 * One bill's share of a transport payment: its dispatched litres and the
 * paise they carry. The shares of one payment add up to its amount exactly.
 * A bill holds at most one live share, so the same cost cannot reach it twice.
 */
export const erpTransportAllocations = pgTable(
  "erp_transport_allocations",
  {
    id: text("id").primaryKey(),
    paymentId: text("payment_id")
      .notNull()
      .references(() => erpTransportPayments.id),
    transportId: text("transport_id")
      .notNull()
      .references(() => erpTransports.id),
    litres: numeric("litres", { precision: 12, scale: 2, mode: "number" }).notNull(),
    amountPaise: bigint("amount_paise", { mode: "number" }).notNull(),
    reversed: boolean("reversed").notNull().default(false),
  },
  (t) => [
    uniqueIndex("erp_transport_allocations_pair_key").on(t.paymentId, t.transportId),
    uniqueIndex("erp_transport_allocations_live_key").on(t.transportId).where(sql`${t.reversed} = false`),
    check("erp_transport_allocations_litres_check", sql`${t.litres} > 0`),
    check("erp_transport_allocations_amount_check", sql`${t.amountPaise} >= 0`),
  ],
);

/**
 * A TRANSPORTER'S BILL, entered on Logistics → Transport expenses (the
 * Transportation Expense PRD). One bill is one vehicle that left on one day;
 * it is split by litres over every PAID-freight order line on that vehicle
 * (`erp_freight_bill_lines`) the moment it is saved. Pending until somebody
 * marks it paid; a manager can undo a payment, with a reason. Never deleted:
 * a deleted bill keeps its row, its lines go not-live and the reason is kept.
 */
export const erpFreightBills = pgTable(
  "erp_freight_bills",
  {
    id: text("id").primaryKey(),
    /** Series `freightBill`, shown as TB-<n>. */
    billNo: integer("bill_no").notNull(),
    lrNo: text("lr_no").notNull(),
    billDate: date("bill_date").notNull(),
    transporter: text("transporter").notNull(),
    vehicleNo: text("vehicle_no").notNull(),
    /** The day the vehicle left — what picks its dispatches. */
    dispatchOn: date("dispatch_on").notNull(),
    amountPaise: bigint("amount_paise", { mode: "number" }).notNull(),
    remarks: text("remarks"),
    /** pending | paid | deleted. */
    status: text("status").notNull().default("pending"),
    paidOn: date("paid_on"),
    /** bank | upi | cash. */
    paymentMode: text("payment_mode"),
    paymentRef: text("payment_ref"),
    paymentRemarks: text("payment_remarks"),
    paidById: text("paid_by_id").references(() => users.id),
    paidAt: timestamp("paid_at", { withTimezone: true }),
    deleteReason: text("delete_reason"),
    deletedById: text("deleted_by_id").references(() => users.id),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    createdById: text("created_by_id").references(() => users.id),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    updatedById: text("updated_by_id").references(() => users.id),
  },
  (t) => [
    uniqueIndex("erp_freight_bills_no_key").on(t.billNo),
    index("erp_freight_bills_status_idx").on(t.status, t.billDate),
    index("erp_freight_bills_vehicle_idx").on(t.dispatchOn, sql`upper(${t.vehicleNo})`),
    check("erp_freight_bills_amount_check", sql`${t.amountPaise} >= 0`),
    check("erp_freight_bills_status_check", sql`${t.status} in ('pending', 'paid', 'deleted')`),
    check("erp_freight_bills_mode_check", sql`${t.paymentMode} is null or ${t.paymentMode} in ('bank', 'upi', 'cash')`),
    check("erp_freight_bills_paid_check", sql`(${t.status} = 'paid') = (${t.paidOn} is not null and ${t.paymentMode} is not null and ${t.paidAt} is not null)`),
  ],
);

/**
 * One order line's share of a transport bill: its litres and the paise they
 * carry. The live shares of a bill add up to its amount exactly. An order line
 * holds at most one live share, so the same freight cannot reach it twice.
 * Splitting again marks the old shares not live and writes new ones.
 */
export const erpFreightBillLines = pgTable(
  "erp_freight_bill_lines",
  {
    id: text("id").primaryKey(),
    billId: text("bill_id")
      .notNull()
      .references(() => erpFreightBills.id),
    orderId: text("order_id")
      .notNull()
      .references(() => erpOrders.id),
    transportId: text("transport_id").references(() => erpTransports.id),
    litres: numeric("litres", { precision: 12, scale: 3, mode: "number" }).notNull(),
    amountPaise: bigint("amount_paise", { mode: "number" }).notNull(),
    live: boolean("live").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("erp_freight_bill_lines_bill_idx").on(t.billId),
    uniqueIndex("erp_freight_bill_lines_live_key").on(t.orderId).where(sql`${t.live}`),
    check("erp_freight_bill_lines_litres_check", sql`${t.litres} > 0`),
    check("erp_freight_bill_lines_amount_check", sql`${t.amountPaise} >= 0`),
  ],
);

/** What happened to a transport bill, append-only: created, edited, split, paid, unpaid, deleted. */
export const erpFreightBillEvents = pgTable(
  "erp_freight_bill_events",
  {
    id: text("id").primaryKey(),
    billId: text("bill_id")
      .notNull()
      .references(() => erpFreightBills.id),
    kind: text("kind").notNull(),
    note: text("note"),
    byId: text("by_id").references(() => users.id),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("erp_freight_bill_events_bill_idx").on(t.billId, t.at),
    check("erp_freight_bill_events_kind_check", sql`${t.kind} in ('created', 'edited', 'split', 'paid', 'unpaid', 'deleted')`),
  ],
);

/**
 * The transport companies logistics rings. A name is what bills and LRs carry
 * as text, so a transporter here is matched to them by name; the row adds the
 * numbers to call and, where the company has one, its online tracking page.
 */
export const erpTransporters = pgTable(
  "erp_transporters",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    /**
     * MIRRORS of the first godown's first person — their name and first two
     * numbers — written by `saveTransporter` so the call buttons on bills and
     * LRs, which read these, need no join. The godowns are the truth.
     */
    phone: text("phone"),
    altPhone: text("alt_phone"),
    contactPerson: text("contact_person"),
    /** Its GST number, upper case, checked against the GSTIN checksum on save. */
    gstin: text("gstin"),
    /**
     * What this company calls its consignment number — "LR Number", "GR
     * Number", "G.C Number"… A value of the `consignmentLabel` reference list.
     */
    consignmentLabel: text("consignment_label"),
    /** Where its godown was, as typed before godowns were rows. Carried into one by 0255; read by nothing. */
    address: text("address"),
    /** Its tracking page, with {lr} where the LR number goes. */
    trackingUrl: text("tracking_url"),
    active: boolean("active").notNull().default(true),
    /**
     * DELIVERS STRAIGHT TO THE SHOP, with no LR — a hired tempo (0336). Its
     * bills skip the LR wait and travel like Mahek Vehicle's (`deliversDirect`),
     * and keep their own name on every screen.
     */
    deliversDirect: boolean("delivers_direct").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    updatedById: text("updated_by_id").references(() => users.id),
  },
  (t) => [uniqueIndex("erp_transporters_name_key").on(sql`lower(${t.name})`)],
);

/**
 * A transporter's godown: ONE town on the reviewed place tree, the street
 * address as typed, and the people there to ring. A company with godowns in
 * Bhiwandi and Pune is two rows, each in one town — never a state, district,
 * city and area picked separately.
 */
export const erpTransporterGodowns = pgTable(
  "erp_transporter_godowns",
  {
    id: text("id").primaryKey(),
    transporterId: text("transporter_id")
      .notNull()
      .references(() => erpTransporters.id, { onDelete: "cascade" }),
    /** What they call it — "Main godown", "Booking office". */
    label: text("label"),
    /**
     * The AREA the godown is in, State → District → City → Area all picked (or
     * added) on the godown dialog. A godown saved before that is filed at a
     * district and asks for its city and area the next time it is edited.
     */
    placeId: text("place_id").references(() => places.id, { onDelete: "set null" }),
    /** This godown's own GST number — registered per state, so the first two digits name the state it is in. Null only on godowns saved before it was asked. */
    gstin: text("gstin"),
    /** Street, landmark. No longer asked for; kept where a godown had one. */
    address: text("address"),
    /** Where the godown is, as a map pin: picked on the map, typed, or read off a device standing in it. Both or neither. */
    lat: doublePrecision("lat"),
    lng: doublePrecision("lng"),
    /** 0410 — who put the pin there: office (the form) | factory (a loader standing at the godown). Null before it was asked. */
    pinFrom: text("pin_from"),
    pinById: text("pin_by_id").references(() => users.id),
    pinAt: timestamp("pin_at", { withTimezone: true }),
    /** The GPS accuracy, in metres, of a pin read off a phone standing in the godown. */
    pinAccuracyM: doublePrecision("pin_accuracy_m"),
    sortOrder: integer("sort_order").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("erp_transporter_godowns_transporter_idx").on(t.transporterId, t.sortOrder),
    check("erp_transporter_godowns_pin_check", sql`(${t.lat} is null) = (${t.lng} is null)`),
  ],
);

/** A person at a transporter's godown, with up to three numbers to ring. */
export const erpTransporterContacts = pgTable(
  "erp_transporter_contacts",
  {
    id: text("id").primaryKey(),
    godownId: text("godown_id")
      .notNull()
      .references(() => erpTransporterGodowns.id, { onDelete: "cascade" }),
    name: text("name"),
    /** What they look after — "Booking", "Delivery", "Owner". Free text. */
    role: text("role"),
    phones: text("phones").array().notNull().default(sql`'{}'::text[]`),
    sortOrder: integer("sort_order").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("erp_transporter_contacts_godown_idx").on(t.godownId, t.sortOrder),
    check("erp_transporter_contacts_phones_max", sql`cardinality(${t.phones}) <= 3`),
  ],
);

/**
 * RETIRED — the ERP's customer requests are the CRM's `complaints` now (0184
 * carried every row across under the same id). Nothing reads or writes this
 * table; it is kept because deleting records somebody typed is a decision
 * nobody has made.
 */
export const erpRequests = pgTable(
  "erp_requests",
  {
    id: text("id").primaryKey(),
    raisedAt: timestamp("raised_at", { withTimezone: true }).notNull().defaultNow(),
    salesmanName: text("salesman_name"),
    /** The salesman by account, filled from the name by `person-ids-backfill`. */
    salesmanId: text("salesman_id").references(() => users.id, { onDelete: "set null" }),
    customerId: text("customer_id")
      .notNull()
      .references(() => customers.id),
    mobile: text("mobile"),
    complaintType: text("complaint_type"),
    description: text("description"),
    photoId: text("photo_id"),
    cnRequired: boolean("cn_required").notNull().default(false),
    billNo: text("bill_no"),
    billDate: date("bill_date"),
    goods: text("goods"),
    /** Requested | Accepted | Rejected. */
    status: text("status").notNull().default("Requested"),
    cnAmountPaise: bigint("cn_amount_paise", { mode: "number" }),
    cnDate: date("cn_date"),
    cnNumber: text("cn_number"),
    remark: text("remark"),
    cnFileId: text("cn_file_id"),
    responsible: text("responsible"),
    approvedAt: timestamp("approved_at", { withTimezone: true }),
    approvedById: text("approved_by_id").references(() => users.id),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    createdById: text("created_by_id").references(() => users.id),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("erp_requests_customer_idx").on(t.customerId)],
);

/**
 * RETIRED — nothing writes or reads it. Mahek Plus's order follow-up predicted
 * each party's next order from its order dates; the CRM does that from the
 * measured buying cycle and puts the call on a telecaller's list, so the ERP's
 * screens were removed (0183). The rows are kept rather than dropped: they are
 * remarks somebody typed, and deleting them is a decision nobody has made.
 */
export const erpFollowups = pgTable("erp_followups", {
  orderId: text("order_id")
    .primaryKey()
    .references(() => erpOrders.id),
  reminderDaysParty: integer("reminder_days_party"),
  reminderDaysProduct: integer("reminder_days_product"),
  remark: text("remark"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  updatedById: text("updated_by_id").references(() => users.id),
});

export const erpCredits = pgTable("erp_credits", {
  id: text("id").primaryKey(),
  creditDate: date("credit_date").notNull(),
  godownId: text("godown_id")
    .notNull()
    .references(() => erpGodowns.id),
  employeeName: text("employee_name").notNull(),
  /** Who was given it, by account: filled from the name by `person-ids-backfill`. */
  userId: text("user_id").references(() => users.id, { onDelete: "set null" }),
  /** Bank Cash | Cash | Other. */
  mode: text("mode").notNull(),
  amountPaise: bigint("amount_paise", { mode: "number" }).notNull(),
  note: text("note"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  createdById: text("created_by_id").references(() => users.id),
});

export const erpExpenses = pgTable("erp_expenses", {
  id: text("id").primaryKey(),
  expenseDate: date("expense_date").notNull(),
  godownId: text("godown_id")
    .notNull()
    .references(() => erpGodowns.id),
  expenseBy: text("expense_by").notNull(),
  /** Who spent it, by account: filled from the name by `person-ids-backfill`. */
  expenseById: text("expense_by_id").references(() => users.id, { onDelete: "set null" }),
  category: text("category"),
  mode: text("mode").notNull(),
  particular: text("particular"),
  amountPaise: bigint("amount_paise", { mode: "number" }).notNull(),
  note: text("note"),
  /** Verify | Pending. */
  status: text("status").notNull().default("Pending"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  createdById: text("created_by_id").references(() => users.id),
  updatedById: text("updated_by_id"),
});

export const erpVideos = pgTable("erp_videos", {
  id: text("id").primaryKey(),
  title: text("title").notNull(),
  /** youtube | file. */
  source: text("source").notNull(),
  fileId: text("file_id"),
  youtubeUrl: text("youtube_url"),
  tags: text("tags").array().notNull().default([]),
  description: text("description"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  createdById: text("created_by_id").references(() => users.id),
});

/* ---- ERP phase 6: alerts and the AI features' records (AI PRD §5, §10) ---- */

export const erpAlerts = pgTable(
  "erp_alerts",
  {
    id: text("id").primaryKey(),
    kind: text("kind").notNull(),
    /** The condition's identity within its kind, e.g. the purchase id. */
    subject: text("subject").notNull(),
    screen: text("screen").notNull(),
    recordIds: text("record_ids").array().notNull().default([]),
    /** The ERP power needed to see it, where it shows money or cost. */
    power: text("power"),
    values: jsonb("values").$type<Record<string, unknown>>().notNull().default({}),
    explanation: text("explanation").notNull(),
    /** Open | Acknowledged | Resolved. */
    status: text("status").notNull().default("Open"),
    note: text("note"),
    raisedAt: timestamp("raised_at", { withTimezone: true }).notNull().defaultNow(),
    acknowledgedAt: timestamp("acknowledged_at", { withTimezone: true }),
    acknowledgedById: text("acknowledged_by_id").references(() => users.id),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    resolvedById: text("resolved_by_id").references(() => users.id),
    resolveReason: text("resolve_reason"),
  },
  (t) => [index("erp_alerts_status_idx").on(t.status, t.raisedAt)],
);

/* ---- Inventory Accuracy Control (AGENTS.md) ---- */

/**
 * ONE PHYSICAL COUNT of one raw material at one godown. Counted BLIND: the
 * book figure is snapshotted at the moment the count is submitted and never
 * shown to the counter before. A count is never edited after it is
 * submitted — a doubt is a RECOUNT (`recount_of_id`), by somebody else.
 */
export const erpStockCounts = pgTable(
  "erp_stock_counts",
  {
    id: text("id").primaryKey(),
    countNo: integer("count_no").notNull(),
    /** reorder | cycle | recount | event | full. */
    kind: text("kind").notNull(),
    /** open | matched | flagged | recount | investigating | resolved | cancelled. */
    status: text("status").notNull().default("open"),
    rawMaterialId: text("raw_material_id")
      .notNull()
      .references(() => erpRawMaterials.id),
    godownId: text("godown_id")
      .notNull()
      .references(() => erpGodowns.id),
    /** Ltr | Pcs — the unit stock is held in. */
    unit: text("unit").notNull(),
    requisitionId: text("requisition_id").references(() => erpRequisitions.id),
    recountOfId: text("recount_of_id"),
    reason: text("reason").notNull(),
    assignedToId: text("assigned_to_id").references(() => users.id),
    dueDate: date("due_date").notNull(),
    countedQty: erpQty("counted_qty"),
    bin: text("bin"),
    lotNote: text("lot_note"),
    countNote: text("count_note"),
    countedById: text("counted_by_id").references(() => users.id),
    countedAt: timestamp("counted_at", { withTimezone: true }),
    /** The reconciled book at the moment of the count. A snapshot, never recomputed. */
    bookQty: erpQty("book_qty"),
    pendingIn: erpQty("pending_in"),
    pendingOut: erpQty("pending_out"),
    /** Counted − book. */
    difference: erpQty("difference"),
    tolerance: erpQty("tolerance"),
    /** The assistant's last reading of the possible causes. A suggestion, never an entry. */
    aiCauses: jsonb("ai_causes").$type<Record<string, unknown>>(),
    /** book_confirmed | missing_entry | adjusted | cancelled. */
    resolution: text("resolution"),
    resolutionNote: text("resolution_note"),
    resolvedById: text("resolved_by_id").references(() => users.id),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    createdById: text("created_by_id").references(() => users.id),
  },
  (t) => [
    uniqueIndex("erp_stock_counts_no_key").on(t.countNo),
    index("erp_stock_counts_status_idx").on(t.status, t.dueDate),
    index("erp_stock_counts_item_idx").on(t.rawMaterialId, t.godownId),
    index("erp_stock_counts_requisition_idx").on(t.requisitionId),
    uniqueIndex("erp_stock_counts_one_open_key").on(t.rawMaterialId, t.godownId).where(sql`${t.status} = 'open'`),
    check("erp_stock_counts_kind_check", sql`${t.kind} in ('reorder', 'cycle', 'recount', 'event', 'full')`),
    check("erp_stock_counts_status_check", sql`${t.status} in ('open', 'matched', 'flagged', 'recount', 'investigating', 'resolved', 'cancelled')`),
    check("erp_stock_counts_unit_check", sql`${t.unit} in ('Ltr', 'Pcs')`),
    check("erp_stock_counts_resolution_check", sql`${t.resolution} is null or ${t.resolution} in ('book_confirmed', 'missing_entry', 'adjusted', 'cancelled')`),
    check("erp_stock_counts_counted_check", sql`(${t.countedQty} is null) = (${t.countedAt} is null)`),
  ],
);

/**
 * A STOCK CHECK FROM THE FLOOR — anybody, any time, any kind of stock. The
 * person picks an item at their godown, counts it and sends the figure; the
 * book is read and snapshotted only then, and a check outside its tolerance is
 * a MISMATCH the office reviews (ERP → Stock accuracy → Stock checks, and the
 * dashboard). It moves no stock: a real difference on a raw material becomes a
 * formal count (`stock_count_id`), whose red flag, recount and approved
 * adjustment are the only way the book changes.
 */
export const erpFloorChecks = pgTable(
  "erp_floor_checks",
  {
    id: text("id").primaryKey(),
    /** rm | sfg | fg | pack — which ledger the book is read from. */
    stage: text("stage").notNull(),
    /** A raw material, a formulation, a finished good or a SKU, by `stage`. */
    itemId: text("item_id").notNull(),
    itemName: text("item_name").notNull(),
    godownId: text("godown_id")
      .notNull()
      .references(() => erpGodowns.id),
    /** Ltr | Pcs | Cans | Boxes. */
    unit: text("unit").notNull(),
    countedQty: erpQty("counted_qty").notNull(),
    /** The book at the moment the figure arrived. A snapshot, never recomputed. */
    bookQty: erpQty("book_qty").notNull(),
    /** On the shelf and not yet in the book (raw materials: at the gate, under test, unposted). */
    pendingIn: erpQty("pending_in").notNull().default(0),
    /** Counted − (book + pending). */
    difference: erpQty("difference").notNull(),
    tolerance: erpQty("tolerance").notNull(),
    matched: boolean("matched").notNull(),
    /** Why the counter thinks it differs — optional, asked only on a mismatch. */
    reason: text("reason"),
    bin: text("bin"),
    /** factory | erp — where the check was entered. */
    source: text("source").notNull().default("factory"),
    /** The phone's own key: a resend answers with the first save. */
    clientKey: text("client_key"),
    countedById: text("counted_by_id")
      .notNull()
      .references(() => users.id),
    countedAt: timestamp("counted_at", { withTimezone: true }).notNull().defaultNow(),
    reviewedById: text("reviewed_by_id").references(() => users.id),
    reviewedAt: timestamp("reviewed_at", { withTimezone: true }),
    reviewNote: text("review_note"),
    /** The formal count a mismatch was escalated into. */
    stockCountId: text("stock_count_id").references(() => erpStockCounts.id),
  },
  (t) => [
    uniqueIndex("erp_floor_checks_client_key").on(t.clientKey),
    index("erp_floor_checks_open_idx").on(t.matched, t.reviewedAt),
    index("erp_floor_checks_item_idx").on(t.stage, t.itemId, t.godownId, t.countedAt),
    check("erp_floor_checks_stage_check", sql`${t.stage} in ('rm', 'sfg', 'fg', 'pack')`),
    check("erp_floor_checks_unit_check", sql`${t.unit} in ('Ltr', 'Pcs', 'Cans', 'Boxes')`),
    check("erp_floor_checks_source_check", sql`${t.source} in ('factory', 'erp')`),
  ],
);

/**
 * A STOCK ADJUSTMENT, requested from a flagged count and posted only once a
 * holder of `stockControl` approves it. Never a silent edit: a shortage is
 * written off to Item Lost Record as transfers, a surplus is an inflow entry
 * of its own, and `posted` names what was written.
 */
export const erpStockAdjustments = pgTable(
  "erp_stock_adjustments",
  {
    id: text("id").primaryKey(),
    countId: text("count_id")
      .notNull()
      .references(() => erpStockCounts.id),
    rawMaterialId: text("raw_material_id")
      .notNull()
      .references(() => erpRawMaterials.id),
    godownId: text("godown_id")
      .notNull()
      .references(() => erpGodowns.id),
    /** Signed: below zero takes stock off, above zero puts it on. */
    quantity: erpQty("quantity").notNull(),
    reasonCode: text("reason_code").notNull(),
    reason: text("reason").notNull(),
    /** pending | approved | rejected | withdrawn (by whoever asked, 0367). */
    status: text("status").notNull().default("pending"),
    requestedById: text("requested_by_id").references(() => users.id),
    requestedAt: timestamp("requested_at", { withTimezone: true }).notNull().defaultNow(),
    decidedById: text("decided_by_id").references(() => users.id),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    decisionNote: text("decision_note"),
    posted: jsonb("posted").$type<{ transfers?: string[]; entry?: string }>(),
  },
  (t) => [
    uniqueIndex("erp_stock_adjustments_one_pending_key").on(t.countId).where(sql`${t.status} = 'pending'`),
    index("erp_stock_adjustments_status_idx").on(t.status, t.requestedAt),
    check("erp_stock_adjustments_status_check", sql`${t.status} in ('pending', 'approved', 'rejected', 'withdrawn')`),
    check(
      "erp_stock_adjustments_reason_check",
      sql`${t.reasonCode} in ('damage', 'spillage', 'evaporation', 'theft', 'unrecorded_issue', 'unrecorded_receipt', 'measurement', 'other')`,
    ),
    check("erp_stock_adjustments_qty_check", sql`${t.quantity} <> 0`),
    check("erp_stock_adjustments_reason_len_check", sql`length(trim(${t.reason})) >= 10`),
  ],
);

/* ---- Stock adjusted by hand (0276) ---------------------------------------
 * Add or Remove on any row of Stock on hand, with a reason; it takes effect on
 * save. Adding posts an inflow entry (`source_type = 'adjustment'`, source_id
 * this row) in the stage's ledger; removing writes the quantity off to Item
 * Lost Record as a transfer. `posted` names what it wrote. See AGENTS.md,
 * "STOCK IS ADJUSTED FROM ITS ROW".
 * ------------------------------------------------------------------------- */
export const erpManualAdjustments = pgTable(
  "erp_manual_adjustments",
  {
    id: text("id").primaryKey(),
    /** rm | sfg | fg | pack. */
    stage: text("stage").notNull(),
    /** The raw material, formulation, finished good or SKU. */
    itemId: text("item_id").notNull(),
    itemName: text("item_name").notNull(),
    lot: text("lot").notNull(),
    godownId: text("godown_id")
      .notNull()
      .references(() => erpGodowns.id),
    /** Signed: above zero added, below zero removed. */
    quantity: erpQty("quantity").notNull(),
    unit: text("unit"),
    /** The lot's stock just before, read under its lock. */
    stockBefore: erpQty("stock_before").notNull(),
    reasonCode: text("reason_code").notNull(),
    /** What the person wrote; required for "other". */
    note: text("note"),
    posted: jsonb("posted").$type<{ transfer?: string; entry?: string }>(),
    createdById: text("created_by_id").references(() => users.id),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("erp_manual_adjustments_item_idx").on(t.stage, t.itemId, t.createdAt),
    check("erp_manual_adjustments_stage_check", sql`${t.stage} in ('rm', 'sfg', 'fg', 'pack')`),
    check("erp_manual_adjustments_qty_check", sql`${t.quantity} <> 0`),
    check("erp_manual_adjustments_reason_check", sql`${t.reasonCode} in ('damaged', 'leakage', 'lost', 'count', 'missed', 'other')`),
    check("erp_manual_adjustments_other_check", sql`${t.reasonCode} <> 'other' or length(trim(coalesce(${t.note}, ''))) >= 3`),
  ],
);

/* ---- Empty drums, scrap sale and vendor-returnable drums (0257) ----------
 * A drum is registered when it becomes EMPTY: scanned off its GRN/lot label
 * and weighed. The record carries the GRN, supplier, material and lot from
 * then on, so the label can fall off. Mahek-owned drums are scrap stock sold
 * by quantity, oldest first; supplier-owned ones are returned to the supplier
 * by quantity, oldest first, and can never be sold. See AGENTS.md, "## Empty
 * drums and scrap".
 * ------------------------------------------------------------------------- */

/** A party scrap is sold to. Not a supplier and not a customer: nobody buys paint from a scrap dealer. */
export const erpScrapBuyers = pgTable(
  "erp_scrap_buyers",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    phone: text("phone"),
    gstin: text("gstin"),
    address: text("address"),
    active: boolean("active").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    createdById: text("created_by_id").references(() => users.id),
  },
  (t) => [uniqueIndex("erp_scrap_buyers_name_key").on(sql`lower(${t.name})`)],
);

/**
 * A scrap sale: one category, a quantity, a rate. For empty drums the
 * quantity is drums, and the drums are allocated oldest first in the same
 * transaction (`erp_empty_drums.scrap_sale_id`). `ref_kind = 'none'` is a sale
 * with no external invoice or challan; it carries NO reference, and its
 * identity is `sale_no`. What is still owed is read from allocations, never
 * stored.
 */
export const erpScrapSales = pgTable(
  "erp_scrap_sales",
  {
    id: text("id").primaryKey(),
    saleNo: integer("sale_no").notNull(),
    saleDate: date("sale_date").notNull(),
    buyerId: text("buyer_id")
      .notNull()
      .references(() => erpScrapBuyers.id),
    /** `drum` for empty metal drums, else a value of the scrapCategory reference list. */
    category: text("category").notNull(),
    godownId: text("godown_id").references(() => erpGodowns.id),
    quantity: numeric("quantity", { precision: 14, scale: 3, mode: "number" }).notNull(),
    /** Pcs | Kg. */
    unit: text("unit").notNull(),
    ratePaise: bigint("rate_paise", { mode: "number" }).notNull(),
    amountPaise: bigint("amount_paise", { mode: "number" }).notNull(),
    /** invoice | challan | none. */
    refKind: text("ref_kind").notNull(),
    externalRef: text("external_ref"),
    dueDate: date("due_date"),
    remark: text("remark"),
    /** confirmed | cancelled. */
    status: text("status").notNull().default("confirmed"),
    cancelReason: text("cancel_reason"),
    cancelledById: text("cancelled_by_id").references(() => users.id),
    cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    createdById: text("created_by_id").references(() => users.id),
  },
  (t) => [
    uniqueIndex("erp_scrap_sales_no_key").on(t.saleNo),
    index("erp_scrap_sales_buyer_idx").on(t.buyerId, t.saleDate),
    check("erp_scrap_sales_status_check", sql`${t.status} in ('confirmed', 'cancelled')`),
    check("erp_scrap_sales_qty_check", sql`${t.quantity} > 0`),
    check("erp_scrap_sales_amount_check", sql`${t.ratePaise} >= 0 and ${t.amountPaise} >= 0`),
    check("erp_scrap_sales_ref_check", sql`(${t.refKind} = 'none') = (${t.externalRef} is null) and ${t.refKind} in ('invoice', 'challan', 'none')`),
    check("erp_scrap_sales_cancel_check", sql`(${t.status} = 'cancelled') = (${t.cancelledAt} is not null)`),
  ],
);

/** Supplier-owned empty drums sent back to the supplier, by quantity; the drums are allocated oldest first. */
export const erpDrumReturns = pgTable(
  "erp_drum_returns",
  {
    id: text("id").primaryKey(),
    returnNo: integer("return_no").notNull(),
    supplierId: text("supplier_id")
      .notNull()
      .references(() => erpSuppliers.id),
    returnDate: date("return_date").notNull(),
    quantity: integer("quantity").notNull(),
    challanRef: text("challan_ref"),
    remark: text("remark"),
    /** confirmed | cancelled. */
    status: text("status").notNull().default("confirmed"),
    cancelReason: text("cancel_reason"),
    cancelledById: text("cancelled_by_id").references(() => users.id),
    cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    createdById: text("created_by_id").references(() => users.id),
  },
  (t) => [
    uniqueIndex("erp_drum_returns_no_key").on(t.returnNo),
    check("erp_drum_returns_status_check", sql`${t.status} in ('confirmed', 'cancelled')`),
    check("erp_drum_returns_qty_check", sql`${t.quantity} > 0`),
  ],
);

/**
 * The authorised way a drum count or a drum's ownership changes: an opening
 * stock of drums that predate MahekOne, a write-off of drums that are gone,
 * or a drum's ownership corrected. Asked for by one person, decided by
 * another holding `scrapApprove`; only an approved one touches a drum.
 */
export const erpDrumAdjustments = pgTable(
  "erp_drum_adjustments",
  {
    id: text("id").primaryKey(),
    /** opening | write_off | ownership. */
    kind: text("kind").notNull(),
    ownership: text("ownership"),
    supplierId: text("supplier_id").references(() => erpSuppliers.id),
    godownId: text("godown_id").references(() => erpGodowns.id),
    quantity: integer("quantity"),
    drumId: text("drum_id"),
    newOwnership: text("new_ownership"),
    reason: text("reason").notNull(),
    /** pending | approved | rejected | withdrawn (by whoever asked, 0367). */
    status: text("status").notNull().default("pending"),
    requestedById: text("requested_by_id").references(() => users.id),
    requestedAt: timestamp("requested_at", { withTimezone: true }).notNull().defaultNow(),
    decidedById: text("decided_by_id").references(() => users.id),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    decisionNote: text("decision_note"),
    posted: jsonb("posted").$type<{ drums?: string[] }>(),
  },
  (t) => [
    index("erp_drum_adjustments_status_idx").on(t.status, t.requestedAt),
    check("erp_drum_adjustments_kind_check", sql`${t.kind} in ('opening', 'write_off', 'ownership')`),
    check("erp_drum_adjustments_status_check", sql`${t.status} in ('pending', 'approved', 'rejected', 'withdrawn')`),
    check("erp_drum_adjustments_reason_check", sql`length(trim(${t.reason})) >= 10`),
  ],
);

/**
 * One empty drum. `status` is the lifecycle: available (Mahek's, for scrap)
 * | returnable (the supplier's, awaiting return) | review (ownership unknown
 * or a source gap — the Production Head decides) | sold | returned |
 * adjusted (written off) | cancelled (an entry made in error, kept).
 * The GRN columns are copied when the drum is registered and never edited.
 */
export const erpEmptyDrums = pgTable(
  "erp_empty_drums",
  {
    id: text("id").primaryKey(),
    drumNo: integer("drum_no").notNull(),
    purchaseId: text("purchase_id").references(() => erpPurchases.id),
    lotNo: text("lot_no"),
    inwardId: text("inward_id").references(() => erpInward.id),
    prNumber: integer("pr_number"),
    supplierId: text("supplier_id").references(() => erpSuppliers.id),
    rawMaterialId: text("raw_material_id").references(() => erpRawMaterials.id),
    godownId: text("godown_id")
      .notNull()
      .references(() => erpGodowns.id),
    /** Which drum of its lot: 1..drums on the GRN. */
    seq: integer("seq"),
    /** mahek | returnable | null (unknown — never guessed). */
    ownership: text("ownership"),
    /** The supplier's empty-drum weight from the GRN, copied. Null where the GRN carried none. */
    declaredTareKg: numeric("declared_tare_kg", { precision: 10, scale: 3, mode: "number" }),
    actualKg: numeric("actual_kg", { precision: 10, scale: 3, mode: "number" }),
    status: text("status").notNull(),
    /** scan (the factory phone) | desk (the ERP) | opening (an approved opening adjustment). */
    source: text("source").notNull(),
    reviewReason: text("review_reason"),
    /** Why a weight outside the configured limits was accepted, and by whom it was approved. */
    weightException: text("weight_exception"),
    scrapSaleId: text("scrap_sale_id").references(() => erpScrapSales.id),
    returnId: text("return_id").references(() => erpDrumReturns.id),
    adjustmentId: text("adjustment_id").references(() => erpDrumAdjustments.id),
    clientKey: text("client_key"),
    recordedById: text("recorded_by_id").references(() => users.id),
    recordedAt: timestamp("recorded_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("erp_empty_drums_no_key").on(t.drumNo),
    uniqueIndex("erp_empty_drums_lot_seq_key").on(t.purchaseId, t.seq).where(sql`${t.status} <> 'cancelled' AND ${t.purchaseId} IS NOT NULL`),
    uniqueIndex("erp_empty_drums_client_key").on(t.clientKey).where(sql`${t.clientKey} IS NOT NULL`),
    index("erp_empty_drums_status_idx").on(t.status, t.recordedAt),
    index("erp_empty_drums_supplier_idx").on(t.supplierId, t.status),
    check("erp_empty_drums_status_check", sql`${t.status} in ('available', 'returnable', 'review', 'sold', 'returned', 'adjusted', 'cancelled')`),
    check("erp_empty_drums_ownership_check", sql`${t.ownership} is null or ${t.ownership} in ('mahek', 'returnable')`),
    check("erp_empty_drums_source_check", sql`${t.source} in ('scan', 'desk', 'opening')`),
  ],
);

/** A drum's history, appended to and never rewritten (a trigger refuses UPDATE and DELETE). */
export const erpDrumEvents = pgTable(
  "erp_drum_events",
  {
    id: text("id").primaryKey(),
    drumId: text("drum_id")
      .notNull()
      .references(() => erpEmptyDrums.id),
    kind: text("kind").notNull(),
    fromStatus: text("from_status"),
    toStatus: text("to_status"),
    note: text("note"),
    detail: jsonb("detail"),
    byId: text("by_id").references(() => users.id),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("erp_drum_events_drum_idx").on(t.drumId, t.at)],
);

/** Plastic, cardboard and other non-drum scrap, recorded by category a batch at a time. */
export const erpScrapEntries = pgTable(
  "erp_scrap_entries",
  {
    id: text("id").primaryKey(),
    entryDate: date("entry_date").notNull(),
    category: text("category").notNull(),
    godownId: text("godown_id")
      .notNull()
      .references(() => erpGodowns.id),
    quantity: numeric("quantity", { precision: 14, scale: 3, mode: "number" }).notNull(),
    /** Kg | Pcs. */
    unit: text("unit").notNull(),
    note: text("note"),
    /** active | cancelled. */
    status: text("status").notNull().default("active"),
    cancelReason: text("cancel_reason"),
    cancelledById: text("cancelled_by_id").references(() => users.id),
    cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    createdById: text("created_by_id").references(() => users.id),
  },
  (t) => [
    check("erp_scrap_entries_qty_check", sql`${t.quantity} > 0`),
    check("erp_scrap_entries_unit_check", sql`${t.unit} in ('Kg', 'Pcs')`),
    check("erp_scrap_entries_status_check", sql`${t.status} in ('active', 'cancelled')`),
  ],
);

/**
 * Money that came in from a scrap buyer (each also a Petty Cash receipt). The accountant
 * records it and matches it to one or more scrap sales; what is left of it is
 * read from the allocations, never stored. A wrong receipt is voided, never
 * deleted, and only once nothing is matched to it.
 */
export const erpCashReceipts = pgTable(
  "erp_cash_receipts",
  {
    id: text("id").primaryKey(),
    receiptNo: integer("receipt_no").notNull(),
    receiptDate: date("receipt_date").notNull(),
    /** Cash | Bank transfer | UPI | Cheque. */
    mode: text("mode").notNull(),
    amountPaise: bigint("amount_paise", { mode: "number" }).notNull(),
    buyerId: text("buyer_id").references(() => erpScrapBuyers.id),
    /** The name on the bank line, where it is not a buyer we know. */
    payer: text("payer"),
    /** UTR, cheque number or the cash slip. */
    reference: text("reference"),
    note: text("note"),
    /** active | void. */
    status: text("status").notNull().default("active"),
    voidReason: text("void_reason"),
    voidedById: text("voided_by_id").references(() => users.id),
    voidedAt: timestamp("voided_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    createdById: text("created_by_id").references(() => users.id),
  },
  (t) => [
    uniqueIndex("erp_cash_receipts_no_key").on(t.receiptNo),
    check("erp_cash_receipts_amount_check", sql`${t.amountPaise} > 0`),
    check("erp_cash_receipts_status_check", sql`${t.status} in ('active', 'void')`),
  ],
);

/** A receipt matched to a scrap sale. Undone by voiding, with a reason — never deleted. */
export const erpScrapAllocations = pgTable(
  "erp_scrap_allocations",
  {
    id: text("id").primaryKey(),
    receiptId: text("receipt_id")
      .notNull()
      .references(() => erpCashReceipts.id),
    saleId: text("sale_id")
      .notNull()
      .references(() => erpScrapSales.id),
    amountPaise: bigint("amount_paise", { mode: "number" }).notNull(),
    byId: text("by_id").references(() => users.id),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
    voidedAt: timestamp("voided_at", { withTimezone: true }),
    voidedById: text("voided_by_id").references(() => users.id),
    voidReason: text("void_reason"),
  },
  (t) => [
    index("erp_scrap_allocations_sale_idx").on(t.saleId),
    index("erp_scrap_allocations_receipt_idx").on(t.receiptId),
    check("erp_scrap_allocations_amount_check", sql`${t.amountPaise} > 0`),
    check("erp_scrap_allocations_void_check", sql`(${t.voidedAt} is null) = (${t.voidReason} is null)`),
  ],
);

/* ===================================================================== Petty Cash
 * The ERP's money module (spec v1.0, 20 Oct 2026). One real movement of money
 * is ONE row of `erp_money_txns`, numbered once (TXN-26-00001), posted once.
 * Balances are read from the rows, never stored: a row takes its amount off
 * `from_account_id` and puts it on `to_account_id`. An expense is entered when
 * it is paid — there is no unpaid state. A transfer between our own accounts
 * is never income or expense. Nothing is deleted: a wrong row is cancelled
 * with a reason. Rules: `lib/erp/engines/money.ts`; reads and writes:
 * `lib/erp/money.ts`; screens: `lib/erp/screens/money.ts`.
 * -------------------------------------------------------------------------- */

/** Kotak, ICICI, Cash in Hand, Petty Cash — the places money sits. */
export const erpMoneyAccounts = pgTable(
  "erp_money_accounts",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    /** bank | cash | petty. */
    kind: text("kind").notNull(),
    /** The last four digits of a bank account, shown beside its name. */
    last4: text("last4"),
    /** The bank as its statements name it — "Kotak Mahindra". Bank accounts only. */
    bankName: text("bank_name"),
    /** Current, OD, Savings, CC. Bank accounts only. */
    accountType: text("account_type"),
    /** What it held on `opening_date`, before the first row here. */
    openingPaise: bigint("opening_paise", { mode: "number" }).notNull().default(0),
    openingDate: date("opening_date"),
    active: boolean("active").notNull().default(true),
    sort: integer("sort").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("erp_money_accounts_name_key").on(t.name), check("erp_money_accounts_kind_check", sql`${t.kind} in ('bank', 'cash', 'petty')`)],
);

/** Cash handed to an employee to spend and account for. Its position is read from its transactions. */
export const erpAdvances = pgTable(
  "erp_advances",
  {
    id: text("id").primaryKey(),
    advanceNo: integer("advance_no").notNull(),
    /** WHO holds it, by id — what "already holds an open advance" is asked of. Null on a name nobody could resolve. */
    employeeId: text("employee_id").references(() => employees.id, { onDelete: "set null" }),
    /** WHO holds it, by account: what every decision asks. The picker sends it; older rows get it from `person-ids-backfill`. */
    userId: text("user_id").references(() => users.id, { onDelete: "set null" }),
    /** The employee's name as it was typed on the day — a label, not the key. */
    employeeName: text("employee_name").notNull(),
    purpose: text("purpose"),
    issuedOn: date("issued_on").notNull(),
    /** When their bills are expected. */
    billsDueOn: date("bills_due_on"),
    /** open | settled | cancelled. */
    status: text("status").notNull().default("open"),
    settledAt: timestamp("settled_at", { withTimezone: true }),
    settledById: text("settled_by_id").references(() => users.id),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    createdById: text("created_by_id").references(() => users.id),
  },
  (t) => [
    uniqueIndex("erp_advances_no_key").on(t.advanceNo),
    check("erp_advances_status_check", sql`${t.status} in ('open', 'settled', 'cancelled')`),
  ],
);

export const erpMoneyTxns = pgTable(
  "erp_money_txns",
  {
    id: text("id").primaryKey(),
    txnNo: integer("txn_no").notNull(),
    txnDate: date("txn_date").notNull(),
    /** expense | receipt | transfer | advance | advance_return | advance_topup. */
    kind: text("kind").notNull(),
    amountPaise: bigint("amount_paise", { mode: "number" }).notNull(),
    fromAccountId: text("from_account_id").references(() => erpMoneyAccounts.id),
    toAccountId: text("to_account_id").references(() => erpMoneyAccounts.id),
    /** NEFT | RTGS | IMPS | UPI | Cheque | Cash | Card. */
    mode: text("mode"),
    /** UTR, cheque number or slip — what a bank line is matched on. */
    reference: text("reference"),
    category: text("category"),
    /** Narrower than the category, picked from the Masters list "Expense subcategory" (`Category=Subcategory`). Null: none chosen. */
    subcategory: text("subcategory"),
    /** The HRMS department the expense is for (`employees.department`). Null: not asked, which is every row before the Add expense form asked it. */
    department: text("department"),
    payee: text("payee"),
    invoiceNo: text("invoice_no"),
    description: text("description"),
    /** The Production Head's small spends: a sub-tab of Expenses, reviewed by the accountant. */
    petty: boolean("petty").notNull().default(false),
    /** A receipt from a customer of the book. */
    customerId: text("customer_id").references(() => customers.id),
    /** Who paid, where it is not a customer of the book. */
    payer: text("payer"),
    /** The bills a receipt pays, as written. */
    billsText: text("bills_text"),
    /** A receipt from a scrap buyer: the scrap side of the same money. */
    scrapReceiptId: text("scrap_receipt_id").references(() => erpCashReceipts.id),
    /** The cash this was paid from: a customer's cash receipt, or a withdrawal. */
    sourceTxnId: text("source_txn_id").references((): AnyPgColumn => erpMoneyTxns.id),
    advanceId: text("advance_id").references(() => erpAdvances.id),
    /** A bill submitted with no paper: why. */
    noBillReason: text("no_bill_reason"),
    /** none | to_review | approved | sent_back. */
    review: text("review").notNull().default("none"),
    reviewNote: text("review_note"),
    reviewedById: text("reviewed_by_id").references(() => users.id),
    reviewedAt: timestamp("reviewed_at", { withTimezone: true }),
    /** Saved although the invoice number was already on another row. */
    duplicateOverride: boolean("duplicate_override").notNull().default(false),
    /** active | cancelled. */
    status: text("status").notNull().default("active"),
    cancelReason: text("cancel_reason"),
    cancelledById: text("cancelled_by_id").references(() => users.id),
    cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
    note: text("note"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    createdById: text("created_by_id").references(() => users.id),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("erp_money_txns_no_key").on(t.txnNo),
    index("erp_money_txns_date_idx").on(t.txnDate),
    index("erp_money_txns_kind_idx").on(t.kind, t.status),
    index("erp_money_txns_invoice_idx").on(t.invoiceNo),
    index("erp_money_txns_advance_idx").on(t.advanceId),
    index("erp_money_txns_source_idx").on(t.sourceTxnId),
    uniqueIndex("erp_money_txns_scrap_key").on(t.scrapReceiptId),
    check("erp_money_txns_amount_check", sql`${t.amountPaise} > 0`),
    check("erp_money_txns_kind_check", sql`${t.kind} in ('expense', 'receipt', 'transfer', 'advance', 'advance_return', 'advance_topup')`),
    check("erp_money_txns_status_check", sql`${t.status} in ('active', 'cancelled')`),
    check("erp_money_txns_review_check", sql`${t.review} in ('none', 'to_review', 'approved', 'sent_back')`),
    check("erp_money_txns_cancel_check", sql`(${t.status} = 'cancelled') = (${t.cancelReason} is not null)`),
    check("erp_money_txns_transfer_check", sql`${t.kind} <> 'transfer' or (${t.fromAccountId} is not null and ${t.toAccountId} is not null and ${t.fromAccountId} <> ${t.toAccountId})`),
    check("erp_money_txns_receipt_check", sql`${t.kind} <> 'receipt' or (${t.toAccountId} is not null and ${t.fromAccountId} is null)`),
    check("erp_money_txns_expense_check", sql`${t.kind} <> 'expense' or (${t.toAccountId} is null and ((${t.fromAccountId} is null) = (${t.advanceId} is not null)))`),
  ],
);

/**
 * A bank's own statement PDF, uploaded on Accounts → Bank statement management.
 * It is read by OpenAI into `rows`, checked, and its new rows imported into
 * `erp_bank_lines`. The PDF itself is kept until `pdf_expires_at` and then
 * deleted (`file_ref` null, `pdf_deleted_at` set); the row and the lines stay.
 */
export const bankStatementUploads = pgTable(
  "bank_statement_uploads",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id")
      .notNull()
      .references(() => erpMoneyAccounts.id),
    fileName: text("file_name").notNull(),
    fileSize: integer("file_size").notNull(),
    /** Where the PDF sits in file storage. Null once deleted. */
    fileRef: text("file_ref"),
    pages: integer("pages"),
    note: text("note"),
    /** reading | ready | failed | imported | discarded. */
    status: text("status").notNull().default("reading"),
    /** While reading: which step it is on, said in words. */
    step: text("step"),
    error: text("error"),
    /** The statement's own period, as printed ("21 Oct 2026 00:00"). */
    periodFrom: text("period_from"),
    periodTo: text("period_to"),
    openingPaise: bigint("opening_paise", { mode: "number" }),
    closingPaise: bigint("closing_paise", { mode: "number" }),
    /** The lines read from it, with what the check found — see `lib/engines/bank-statements.ts`. */
    rows: jsonb("rows").notNull().default(sql`'[]'::jsonb`),
    warnings: jsonb("warnings").notNull().default(sql`'[]'::jsonb`),
    balanceOk: boolean("balance_ok"),
    /** The first line whose running balance does not follow. */
    breakAt: integer("break_at"),
    linesRead: integer("lines_read").notNull().default(0),
    linesNew: integer("lines_new").notNull().default(0),
    linesExisting: integer("lines_existing").notNull().default(0),
    model: text("model"),
    inputTokens: integer("input_tokens"),
    outputTokens: integer("output_tokens"),
    uploadedById: text("uploaded_by_id").references(() => users.id),
    uploadedAt: timestamp("uploaded_at", { withTimezone: true }).notNull().defaultNow(),
    readAt: timestamp("read_at", { withTimezone: true }),
    importedAt: timestamp("imported_at", { withTimezone: true }),
    importedById: text("imported_by_id").references(() => users.id),
    pdfExpiresAt: timestamp("pdf_expires_at", { withTimezone: true }).notNull(),
    pdfDeletedAt: timestamp("pdf_deleted_at", { withTimezone: true }),
  },
  (t) => [
    index("bank_statement_uploads_account_idx").on(t.accountId, t.uploadedAt),
    check("bank_statement_uploads_status_check", sql`${t.status} in ('reading', 'ready', 'failed', 'imported', 'discarded')`),
  ],
);

/** A line of a bank's own statement, imported as it came. Matched to the transactions that explain it, never re-entered. */
export const erpBankLines = pgTable(
  "erp_bank_lines",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id")
      .notNull()
      .references(() => erpMoneyAccounts.id),
    lineDate: date("line_date").notNull(),
    description: text("description").notNull(),
    reference: text("reference"),
    /** Money out of the account. */
    debitPaise: bigint("debit_paise", { mode: "number" }).notNull().default(0),
    /** Money into the account. */
    creditPaise: bigint("credit_paise", { mode: "number" }).notNull().default(0),
    balancePaise: bigint("balance_paise", { mode: "number" }),
    /** The same line imported twice is one line. */
    lineKey: text("line_key").notNull(),
    importBatch: text("import_batch").notNull(),
    /** open | ignored. Matched is read from the matches. */
    status: text("status").notNull().default("open"),
    ignoreReason: text("ignore_reason"),
    /** The PDF upload it came from; null for a line imported from a CSV on Petty Cash. */
    uploadId: text("upload_id").references(() => bankStatementUploads.id),
    lineNo: integer("line_no"),
    page: integer("page"),
    /** How sure the reading was, 0–100. */
    confidence: integer("confidence"),
    /** Its printed balance did not follow from the line before when it was read. Cleared when a person fixes the line. */
    balanceBreak: boolean("balance_break").notNull().default(false),
    /** Why a person must look at it — `BANK_FLAGS` in `lib/engines/bank-statements.ts`. Recomputed, never typed. */
    flag: text("flag"),
    flagNote: text("flag_note"),
    /** The receipt a flag is about — the cheque that came back, the payment that was short, the one on hold. */
    flagReceiptId: text("flag_receipt_id").references(() => paymentReceipts.id),
    /** The best match found, recomputed after every import and match. Never acted on without a person. */
    suggestion: jsonb("suggestion"),
    /** Candidates a person said "Not this" to, so they are not suggested again. */
    dismissed: jsonb("dismissed").notNull().default(sql`'[]'::jsonb`),
    /** What a person marked it as: customer_payment, vendor_payment, expense, salary, tax, charges, transfer, other_in, other_out. */
    markedAs: text("marked_as"),
    editedAt: timestamp("edited_at", { withTimezone: true }),
    editedById: text("edited_by_id").references(() => users.id),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    createdById: text("created_by_id").references(() => users.id),
  },
  (t) => [
    uniqueIndex("erp_bank_lines_key").on(t.accountId, t.lineKey),
    index("erp_bank_lines_date_idx").on(t.accountId, t.lineDate),
    check("erp_bank_lines_side_check", sql`(${t.debitPaise} > 0) <> (${t.creditPaise} > 0)`),
    check("erp_bank_lines_status_check", sql`${t.status} in ('open', 'ignored')`),
  ],
);

/** A bank line explained by a transaction, in whole or in part. Undone by voiding, never deleted. */
export const erpBankMatches = pgTable(
  "erp_bank_matches",
  {
    id: text("id").primaryKey(),
    lineId: text("line_id")
      .notNull()
      .references(() => erpBankLines.id),
    /** Exactly one of these three: a Petty Cash transaction, a customer receipt, a vendor payout. */
    txnId: text("txn_id").references(() => erpMoneyTxns.id),
    receiptId: text("receipt_id").references(() => paymentReceipts.id),
    payoutId: text("payout_id").references(() => vendorPayouts.id),
    amountPaise: bigint("amount_paise", { mode: "number" }).notNull(),
    /** suggestion — accepted as suggested; hand — chosen or created by a person. Null before bank statement management. */
    via: text("via"),
    byId: text("by_id").references(() => users.id),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
    voidedAt: timestamp("voided_at", { withTimezone: true }),
    voidedById: text("voided_by_id").references(() => users.id),
  },
  (t) => [
    index("erp_bank_matches_line_idx").on(t.lineId),
    index("erp_bank_matches_txn_idx").on(t.txnId),
    uniqueIndex("erp_bank_matches_live_key").on(t.lineId, t.txnId).where(sql`${t.voidedAt} is null`),
    check("erp_bank_matches_amount_check", sql`${t.amountPaise} > 0`),
    check("erp_bank_matches_one_target_check", sql`num_nonnulls(${t.txnId}, ${t.receiptId}, ${t.payoutId}) = 1`),
    uniqueIndex("erp_bank_matches_receipt_live_key").on(t.receiptId).where(sql`${t.voidedAt} is null and ${t.receiptId} is not null`),
    uniqueIndex("erp_bank_matches_payout_live_key").on(t.payoutId).where(sql`${t.voidedAt} is null and ${t.payoutId} is not null`),
  ],
);

export const erpAiSuggestions = pgTable(
  "erp_ai_suggestions",
  {
    id: text("id").primaryKey(),
    feature: text("feature").notNull(),
    recordType: text("record_type"),
    recordId: text("record_id"),
    inputRef: text("input_ref"),
    proposed: jsonb("proposed").$type<Record<string, unknown>>().notNull().default({}),
    confidence: jsonb("confidence").$type<Record<string, string>>().notNull().default({}),
    /** pending | accepted | edited | rejected. */
    outcome: text("outcome").notNull().default("pending"),
    final: jsonb("final").$type<Record<string, unknown>>(),
    servedBy: text("served_by"),
    userId: text("user_id").references(() => users.id),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
  },
  (t) => [index("erp_ai_suggestions_feature_idx").on(t.feature, t.createdAt)],
);

export const erpOrderInbox = pgTable("erp_order_inbox", {
  id: text("id").primaryKey(),
  /** paste | voice | whatsapp. */
  source: text("source").notNull().default("paste"),
  sender: text("sender"),
  customerId: text("customer_id").references(() => customers.id),
  text: text("text").notNull(),
  draft: jsonb("draft").$type<Record<string, unknown>>(),
  /** New | Converted | Not an order | Duplicate. */
  status: text("status").notNull().default("New"),
  orderNo: integer("order_no"),
  receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
  decidedAt: timestamp("decided_at", { withTimezone: true }),
  decidedById: text("decided_by_id").references(() => users.id),
});

export const erpDigests = pgTable("erp_digests", {
  day: date("day").primaryKey(),
  text: text("text").notNull(),
  servedBy: text("served_by"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export type ErpPurchase = typeof erpPurchases.$inferSelect;
export type ErpInward = typeof erpInward.$inferSelect;
export type ErpTest = typeof erpTests.$inferSelect;

/* ===================================================================== HRMS
 * The HRMS app's own records (docs/hrms/02-HRMS-FUNCTIONAL-SPEC.md). Every
 * row names an EMPLOYEE — `employees.id` — not a MahekOne account, because
 * most of the company is on the payroll long before (or without ever) having
 * a login, and the head who marks a godown hand present is doing it FOR them.
 *
 * Times of day are "HH:MM" text, dates are ISO dates, durations are minutes
 * and money is paise, as everywhere else in MahekOne.
 * ======================================================================= */

const hrmsStamps = () => ({
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  createdById: text("created_by_id"),
  updatedById: text("updated_by_id"),
});

/** Where people check in: the pin, the radius and the hours (spec §5.1). */
export const hrmsOffices = pgTable(
  "hrms_offices",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    city: text("city"),
    state: text("state"),
    region: text("region"),
    lat: doublePrecision("lat"),
    lng: doublePrecision("lng"),
    address: text("address"),
    radiusM: integer("radius_m").notNull().default(200),
    openingTime: text("opening_time"),
    closingTime: text("closing_time"),
    timingType: text("timing_type").notNull().default("Full Day"),
    paidLeaveNote: text("paid_leave_note"),
    imageAttachmentId: text("image_attachment_id"),
    /** The text the office's printed QR code carries. */
    qrText: text("qr_text"),
    active: boolean("active").notNull().default(true),
    ...hrmsStamps(),
  },
  (t) => [uniqueIndex("hrms_offices_name_key").on(t.name), uniqueIndex("hrms_offices_qr_key").on(t.qrText)],
);

/** Each person's in and out time for a weekday (spec §5.2). */
export const hrmsStaffTimings = pgTable(
  "hrms_staff_timings",
  {
    id: text("id").primaryKey(),
    employeeId: text("employee_id")
      .notNull()
      .references(() => employees.id, { onDelete: "cascade" }),
    /** "Monday" … "Sunday". */
    weekday: text("weekday").notNull(),
    inTime: text("in_time").notNull(),
    outTime: text("out_time").notNull(),
    /** Minutes worked to be Present / a Half day on this weekday; null = the settings. */
    presentMin: integer("present_min"),
    halfMin: integer("half_min"),
    ...hrmsStamps(),
  },
  (t) => [uniqueIndex("hrms_staff_timings_key").on(t.employeeId, t.weekday)],
);

/**
 * An office's working week (the Workday Clock design's "Office timings"). A
 * row per WORKING weekday — no row is a week off. Everybody at the office
 * works this week unless they have rows of their own in `hrms_staff_timings`,
 * which replace it whole for that person.
 */
export const hrmsOfficeTimings = pgTable(
  "hrms_office_timings",
  {
    id: text("id").primaryKey(),
    officeId: text("office_id")
      .notNull()
      .references(() => hrmsOffices.id, { onDelete: "cascade" }),
    /** "Monday" … "Sunday". */
    weekday: text("weekday").notNull(),
    inTime: text("in_time").notNull(),
    outTime: text("out_time").notNull(),
    presentMin: integer("present_min"),
    halfMin: integer("half_min"),
    ...hrmsStamps(),
  },
  (t) => [uniqueIndex("hrms_office_timings_key").on(t.officeId, t.weekday)],
);

/**
 * One attendance day per employee (spec §6). The official in/out time and
 * the target are STAMPED at check-in from that weekday's timing, the way the
 * source's app formulas were computed when the row was written: changing a
 * timing next month must not move last month's late counts or salaries.
 */
export const hrmsAttendance = pgTable(
  "hrms_attendance",
  {
    id: text("id").primaryKey(),
    employeeId: text("employee_id")
      .notNull()
      .references(() => employees.id, { onDelete: "cascade" }),
    date: date("date").notNull(),
    officeName: text("office_name"),
    /** geo · qr · officer · import · admin. */
    method: text("method").notNull().default("geo"),
    checkIn: text("check_in").notNull(),
    checkOut: text("check_out"),
    stoppageMin: integer("stoppage_min").notNull().default(0),
    officialIn: text("official_in"),
    officialOut: text("official_out"),
    targetMin: integer("target_min"),
    lat: doublePrecision("lat"),
    lng: doublePrecision("lng"),
    accuracyM: integer("accuracy_m"),
    distanceM: integer("distance_m"),
    outLat: doublePrecision("out_lat"),
    outLng: doublePrecision("out_lng"),
    outDistanceM: integer("out_distance_m"),
    checkInCode: text("check_in_code"),
    inPhotoId: text("in_photo_id"),
    outPhotoId: text("out_photo_id"),
    remark: text("remark"),
    /** The account that marked it for somebody else (a head, HR, an import). */
    markedById: text("marked_by_id"),
    markedByName: text("marked_by_name"),
    /** The source's "Report To" column: the position of whoever wrote the row. */
    reportToStamp: text("report_to_stamp"),
    /** The QR record's "Edit Help Button" flag. */
    editHelp: boolean("edit_help").notNull().default(false),
    /**
     * THE WORKDAY CLOCK (Nov 2026): the day as a list of working stretches,
     * the MBOS handset's own shape — `[{ in, out, end, reason }]`, instants
     * in epoch ms. A break is the gap between two stretches. `check_in`,
     * `check_out` and `stoppage_min` are kept as MIRRORS of this list
     * (first in, last out, the gaps) so the register, the monthly summary and
     * payroll read the same row they always did. Empty on a row written before
     * it, which is read as one stretch from check-in to check-out.
     */
    sessions: jsonb("sessions").$type<WorkdaySessionJson[]>().notNull().default([]),
    /** The last time this person did anything in MahekOne. Idle is measured from it. */
    lastActivityAt: timestamp("last_activity_at", { withTimezone: true }),
    /** week_off · holiday · leave: a day off somebody worked anyway — extra work, never Present or Absent. */
    offDay: text("off_day"),
    /** Hours needed to be Present and to be a Half day, stamped at punch-in from the weekday's timing or the settings. */
    presentMin: integer("present_min"),
    halfMin: integer("half_min"),
    ...hrmsStamps(),
  },
  (t) => [uniqueIndex("hrms_attendance_day_key").on(t.employeeId, t.date), index("hrms_attendance_date_idx").on(t.date)],
);

/** One working stretch of an office day. `end` says how it ended. */
export type WorkdaySessionJson = {
  in: number;
  out: number | null;
  end?: "break" | "idle" | "auto_out" | "punch_out" | null;
  /** The break reason picked when it ended on a break. */
  reason?: string | null;
};

/**
 * "I WAS WORKING AWAY FROM THE SCREEN": a claim that an automatic break or an
 * automatic punch-out was really work. Decided by the person's manager; an
 * approved claim is counted as worked time, a declined one stays a break.
 */
export const hrmsWorkdayClaims = pgTable(
  "hrms_workday_claims",
  {
    id: text("id").primaryKey(),
    attendanceId: text("attendance_id")
      .notNull()
      .references(() => hrmsAttendance.id, { onDelete: "cascade" }),
    employeeId: text("employee_id")
      .notNull()
      .references(() => employees.id, { onDelete: "cascade" }),
    date: date("date").notNull(),
    fromAt: timestamp("from_at", { withTimezone: true }).notNull(),
    toAt: timestamp("to_at", { withTimezone: true }).notNull(),
    /** auto_break · auto_out */
    kind: text("kind").notNull(),
    category: text("category").notNull(),
    note: text("note").notNull(),
    /** pending · approved · declined */
    status: text("status").notNull().default("pending"),
    decidedById: text("decided_by_id"),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    decidedNote: text("decided_note"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("hrms_workday_claims_emp_idx").on(t.employeeId, t.date),
    index("hrms_workday_claims_status_idx").on(t.status),
    /* pending | approved | declined | withdrawn (by the claimant, 0368). */
    check("hrms_workday_claims_status", sql`${t.status} in ('pending','approved','declined','withdrawn')`),
  ],
);

/** A leave or half-day request (spec §7.1). */
export const hrmsLeaveRequests = pgTable(
  "hrms_leave_requests",
  {
    id: text("id").primaryKey(),
    reqNo: text("req_no").notNull(),
    employeeId: text("employee_id")
      .notNull()
      .references(() => employees.id, { onDelete: "cascade" }),
    officeName: text("office_name"),
    appliedOn: date("applied_on").notNull(),
    /** "Leave" or "Half Day". */
    type: text("type").notNull(),
    startDate: date("start_date").notNull(),
    endDate: date("end_date").notNull(),
    days: numeric("days", { precision: 5, scale: 2, mode: "number" }).notNull(),
    reason: text("reason"),
    /** Waiting · Approved · Rejected (src/lib/hrms/values.ts). */
    status: text("status").notNull().default("Waiting"),
    paid: numeric("paid", { precision: 5, scale: 2, mode: "number" }),
    unpaid: numeric("unpaid", { precision: 5, scale: 2, mode: "number" }),
    approvedByName: text("approved_by_name"),
    approvedById: text("approved_by_id"),
    approvedOn: date("approved_on"),
    officerRemark: text("officer_remark"),
    statusAt: timestamp("status_at", { withTimezone: true }),
    lat: doublePrecision("lat"),
    lng: doublePrecision("lng"),
    ...hrmsStamps(),
  },
  (t) => [
    uniqueIndex("hrms_leave_requests_no_key").on(t.reqNo),
    index("hrms_leave_requests_emp_idx").on(t.employeeId, t.startDate),
  ],
);

/** A paid-leave credit for a month (spec §7.4). One from the job per person per month. */
export const hrmsLeaveCredits = pgTable(
  "hrms_leave_credits",
  {
    id: text("id").primaryKey(),
    employeeId: text("employee_id")
      .notNull()
      .references(() => employees.id, { onDelete: "cascade" }),
    /** "YYYY-MM". */
    month: text("month").notNull(),
    days: numeric("days", { precision: 5, scale: 2, mode: "number" }).notNull(),
    /** job · hand. */
    source: text("source").notNull().default("hand"),
    ...hrmsStamps(),
  },
  (t) => [
    uniqueIndex("hrms_leave_credits_job_key").on(t.employeeId, t.month).where(sql`${t.source} = 'job'`),
    index("hrms_leave_credits_emp_idx").on(t.employeeId, t.month),
  ],
);

/** A holiday and who it applies to (spec §7.6). */
export const hrmsHolidays = pgTable(
  "hrms_holidays",
  {
    id: text("id").primaryKey(),
    date: date("date").notNull(),
    /** Festival · Weekly · National · Weather (src/lib/hrms/values.ts). */
    category: text("category").notNull(),
    name: text("name").notNull(),
    /** "All employees", or an office name. */
    tagged: text("tagged").notNull().default("All employees"),
    /** Named employees, when a holiday was tagged person by person (imports, the source's own rows). */
    taggedEmployeeIds: jsonb("tagged_employee_ids").$type<string[]>().notNull().default([]),
    remark: text("remark"),
    createdByName: text("created_by_name"),
    ...hrmsStamps(),
  },
  (t) => [index("hrms_holidays_date_idx").on(t.date)],
);

/** Overtime, one per employee per date (spec §8). */
export const hrmsOvertime = pgTable(
  "hrms_overtime",
  {
    id: text("id").primaryKey(),
    employeeId: text("employee_id")
      .notNull()
      .references(() => employees.id, { onDelete: "cascade" }),
    date: date("date").notNull(),
    /** "Before Duty" or "After Duty". */
    slot: text("slot").notNull(),
    startTime: text("start_time").notNull(),
    endTime: text("end_time").notNull(),
    minutes: integer("minutes").notNull(),
    remark: text("remark"),
    ...hrmsStamps(),
  },
  (t) => [uniqueIndex("hrms_overtime_day_key").on(t.employeeId, t.date)],
);

/** The one stored input on a monthly report (spec §9). */
export const hrmsMonthlyRemarks = pgTable(
  "hrms_monthly_remarks",
  {
    employeeId: text("employee_id")
      .notNull()
      .references(() => employees.id, { onDelete: "cascade" }),
    month: text("month").notNull(),
    remark: text("remark").notNull(),
    ...hrmsStamps(),
  },
  (t) => [primaryKey({ columns: [t.employeeId, t.month] })],
);

/** A salary for a month (spec §10). `figures` is the breakdown, frozen at approval. */
export const hrmsSalaries = pgTable(
  "hrms_salaries",
  {
    id: text("id").primaryKey(),
    salaryNo: text("salary_no").notNull(),
    employeeId: text("employee_id")
      .notNull()
      .references(() => employees.id, { onDelete: "cascade" }),
    /** The month it pays for, "YYYY-MM". */
    month: text("month").notNull(),
    salaryDate: date("salary_date").notNull(),
    /** Prepared · Approved · Paid. */
    status: text("status").notNull().default("Prepared"),
    compDays: numeric("comp_days", { precision: 5, scale: 2, mode: "number" }).notNull().default(0),
    incentivePaise: bigint("incentive_paise", { mode: "number" }).notNull().default(0),
    advanceDeductionPaise: bigint("advance_deduction_paise", { mode: "number" }).notNull().default(0),
    daysInMonth: integer("days_in_month").notNull(),
    figures: jsonb("figures").$type<Record<string, number | string>>().notNull(),
    inHandPaise: bigint("in_hand_paise", { mode: "number" }).notNull(),
    remark: text("remark"),
    approvedByName: text("approved_by_name"),
    approvedById: text("approved_by_id"),
    approvedAt: timestamp("approved_at", { withTimezone: true }),
    preparedByName: text("prepared_by_name"),
    utr: text("utr"),
    paidOn: date("paid_on"),
    payslipCode: text("payslip_code"),
    ...hrmsStamps(),
  },
  (t) => [uniqueIndex("hrms_salaries_month_key").on(t.employeeId, t.month), uniqueIndex("hrms_salaries_no_key").on(t.salaryNo)],
);

/** A salary advance (spec §10.4). What is outstanding is derived. */
export const hrmsAdvances = pgTable(
  "hrms_advances",
  {
    id: text("id").primaryKey(),
    employeeId: text("employee_id")
      .notNull()
      .references(() => employees.id, { onDelete: "cascade" }),
    date: date("date").notNull(),
    amountPaise: bigint("amount_paise", { mode: "number" }).notNull(),
    remark: text("remark"),
    ...hrmsStamps(),
  },
  (t) => [index("hrms_advances_emp_idx").on(t.employeeId)],
);

/**
 * A leaver: notice, clearance and the full and final settlement (Dec 2026).
 * The statement's lines are kept as written (`engines/exit.ts`), with what
 * it recovered against salary advances stored apart, because that figure is
 * part of what is still owed (`advanceTotals`). Settling ends the employment
 * the way Deactivate does.
 */
export const hrmsExits = pgTable(
  "hrms_exits",
  {
    id: text("id").primaryKey(),
    exitNo: text("exit_no").notNull(),
    employeeId: text("employee_id")
      .notNull()
      .references(() => employees.id, { onDelete: "cascade" }),
    /** Resigned · Asked to leave · Absconding · Retired · Other. */
    kind: text("kind").notNull(),
    noticeOn: date("notice_on").notNull(),
    lastDay: date("last_day").notNull(),
    reason: text("reason"),
    /** Notice · Settled · Cancelled. */
    status: text("status").notNull().default("Notice"),
    clearance: jsonb("clearance").$type<Record<string, { by: string; at: string } | null>>().notNull().default({}),
    lines: jsonb("lines").$type<{ key: string; label: string; paise: number; kind: "pay" | "recover" | "shown"; note?: string }[]>(),
    preparedById: text("prepared_by_id"),
    preparedAt: timestamp("prepared_at", { withTimezone: true }),
    netPaise: bigint("net_paise", { mode: "number" }),
    advanceRecoveredPaise: bigint("advance_recovered_paise", { mode: "number" }).notNull().default(0),
    settledById: text("settled_by_id"),
    settledAt: timestamp("settled_at", { withTimezone: true }),
    paidOn: date("paid_on"),
    utr: text("utr"),
    remark: text("remark"),
    ...hrmsStamps(),
  },
  (t) => [
    uniqueIndex("hrms_exits_no_key").on(t.exitNo),
    index("hrms_exits_emp_idx").on(t.employeeId),
    check("hrms_exits_status", sql`${t.status} in ('Notice','Settled','Cancelled')`),
  ],
);

/**
 * A salary advance somebody ASKED for (Dec 2026). It moves Requested → HR
 * verified → management approved → paid by accounts, and paying it writes
 * the `hrms_advances` row salaries recover from — so what is owed stays
 * derived in one place. The limit and the balance at the moment it was asked
 * are kept with it, because both move afterwards and the deciders need to
 * see what the person was told.
 */
export const hrmsAdvanceRequests = pgTable(
  "hrms_advance_requests",
  {
    id: text("id").primaryKey(),
    reqNo: text("req_no").notNull(),
    employeeId: text("employee_id")
      .notNull()
      .references(() => employees.id, { onDelete: "cascade" }),
    appliedOn: date("applied_on").notNull(),
    amountPaise: bigint("amount_paise", { mode: "number" }).notNull(),
    /** Months the person asks to repay it over. */
    months: integer("months").notNull(),
    reason: text("reason").notNull(),
    /** Requested · Verified · Approved · Paid · Declined · Withdrawn (engines/advance.ts). */
    status: text("status").notNull().default("Requested"),
    capPaise: bigint("cap_paise", { mode: "number" }).notNull(),
    owedPaise: bigint("owed_paise", { mode: "number" }).notNull(),
    verifiedById: text("verified_by_id"),
    verifiedAt: timestamp("verified_at", { withTimezone: true }),
    approvedById: text("approved_by_id"),
    approvedAt: timestamp("approved_at", { withTimezone: true }),
    paidById: text("paid_by_id"),
    paidAt: timestamp("paid_at", { withTimezone: true }),
    paidOn: date("paid_on"),
    utr: text("utr"),
    /** The advance it became, once paid. */
    advanceId: text("advance_id").references(() => hrmsAdvances.id, { onDelete: "set null" }),
    declinedById: text("declined_by_id"),
    declinedAt: timestamp("declined_at", { withTimezone: true }),
    /** Why it was declined, or the last decider's note. */
    remark: text("remark"),
    ...hrmsStamps(),
  },
  (t) => [
    uniqueIndex("hrms_advance_requests_no_key").on(t.reqNo),
    index("hrms_advance_requests_emp_idx").on(t.employeeId, t.appliedOn),
    index("hrms_advance_requests_status_idx").on(t.status),
    check("hrms_advance_requests_status", sql`${t.status} in ('Requested','Verified','Approved','Paid','Declined','Withdrawn')`),
  ],
);

/** An expense claim or payment (spec §11). */
export const hrmsExpenses = pgTable(
  "hrms_expenses",
  {
    id: text("id").primaryKey(),
    serial: text("serial").notNull(),
    employeeId: text("employee_id")
      .notNull()
      .references(() => employees.id, { onDelete: "cascade" }),
    date: date("date").notNull(),
    /** "Claim" or "Payment" (src/lib/hrms/values.ts). */
    payType: text("pay_type").notNull(),
    location: text("location"),
    category: text("category"),
    particular: text("particular"),
    claimPaise: bigint("claim_paise", { mode: "number" }),
    paidPaise: bigint("paid_paise", { mode: "number" }),
    reason: text("reason"),
    /** Pending · Verified. */
    verify: text("verify").notNull().default("Pending"),
    createdByName: text("created_by_name"),
    ...hrmsStamps(),
  },
  (t) => [uniqueIndex("hrms_expenses_serial_key").on(t.serial), index("hrms_expenses_emp_idx").on(t.employeeId, t.date)],
);

/** A task template (spec §13.1). */
export const hrmsTaskTemplates = pgTable(
  "hrms_task_templates",
  {
    id: text("id").primaryKey(),
    serial: integer("serial").notNull(),
    employeeId: text("employee_id")
      .notNull()
      .references(() => employees.id, { onDelete: "cascade" }),
    task: text("task").notNull(),
    /** Daily · Weekly · Monthly. */
    frequency: text("frequency").notNull(),
    /** Weekday names, for Daily and Weekly. */
    weekdays: jsonb("weekdays").$type<string[]>().notNull().default([]),
    category: text("category"),
    dayOfMonth: integer("day_of_month"),
    beforeDay: integer("before_day"),
    startTime: text("start_time"),
    endTime: text("end_time"),
    ...hrmsStamps(),
  },
  (t) => [index("hrms_task_templates_emp_idx").on(t.employeeId)],
);

/** Today's checklist items (spec §13.2). */
export const hrmsChecklist = pgTable(
  "hrms_checklist",
  {
    id: text("id").primaryKey(),
    date: date("date").notNull(),
    employeeId: text("employee_id")
      .notNull()
      .references(() => employees.id, { onDelete: "cascade" }),
    templateId: text("template_id"),
    task: text("task").notNull(),
    frequency: text("frequency"),
    weekday: text("weekday"),
    startTime: text("start_time"),
    endTime: text("end_time"),
    /** "" (not yet) · Done · Not applicable; "Not Done" from the source reads as not yet. */
    status: text("status").notNull().default(""),
    workingTime: text("working_time"),
    remark: text("remark"),
    naReason: text("na_reason"),
    stampedAt: timestamp("stamped_at", { withTimezone: true }),
    ...hrmsStamps(),
  },
  (t) => [index("hrms_checklist_day_idx").on(t.employeeId, t.date)],
);

/** An assigned to-do (spec §13.3). */
export const hrmsTodos = pgTable(
  "hrms_todos",
  {
    id: text("id").primaryKey(),
    forDate: date("for_date").notNull(),
    tillDate: date("till_date"),
    /** The giver; null for a monthly template's copy. */
    fromEmployeeId: text("from_employee_id"),
    /** "Monthly Task" or the giver's name, as it was when given. */
    fromLabel: text("from_label").notNull(),
    toEmployeeId: text("to_employee_id")
      .notNull()
      .references(() => employees.id, { onDelete: "cascade" }),
    category: text("category"),
    task: text("task").notNull(),
    urgent: boolean("urgent").notNull().default(false),
    /** Open · Done. */
    status: text("status").notNull().default("Open"),
    /** "" · Verified · Pending. */
    recheck: text("recheck").notNull().default(""),
    remark: text("remark"),
    doneAt: timestamp("done_at", { withTimezone: true }),
    doneOn: date("done_on"),
    /** "YYYY-MM" for a to-do Take monthly task created — the once-a-month guard. */
    monthlyKey: text("monthly_key"),
    templateId: text("template_id"),
    ...hrmsStamps(),
  },
  (t) => [index("hrms_todos_to_idx").on(t.toEmployeeId, t.status), index("hrms_todos_from_idx").on(t.fromEmployeeId)],
);

/** A task shared with a buddy (spec §13.4). */
export const hrmsBuddyTasks = pgTable(
  "hrms_buddy_tasks",
  {
    id: text("id").primaryKey(),
    date: date("date").notNull(),
    fromEmployeeId: text("from_employee_id")
      .notNull()
      .references(() => employees.id, { onDelete: "cascade" }),
    toEmployeeId: text("to_employee_id")
      .notNull()
      .references(() => employees.id, { onDelete: "cascade" }),
    task: text("task").notNull(),
    note: text("note"),
    /** Shared · Accepted · Done. */
    status: text("status").notNull().default("Shared"),
    acceptedAt: timestamp("accepted_at", { withTimezone: true }),
    doneAt: timestamp("done_at", { withTimezone: true }),
    ...hrmsStamps(),
  },
  (t) => [index("hrms_buddy_tasks_to_idx").on(t.toEmployeeId, t.date)],
);

/** A salesman's daily KPI entry (spec §12.1). */
export const hrmsKpi = pgTable(
  "hrms_kpi",
  {
    id: text("id").primaryKey(),
    date: date("date").notNull(),
    employeeId: text("employee_id")
      .notNull()
      .references(() => employees.id, { onDelete: "cascade" }),
    area: text("area"),
    visits: integer("visits").notNull().default(0),
    productive: integer("productive").notNull().default(0),
    litres: numeric("litres", { precision: 12, scale: 2, mode: "number" }).notNull().default(0),
    km: numeric("km", { precision: 10, scale: 2, mode: "number" }).notNull().default(0),
    amountPaise: bigint("amount_paise", { mode: "number" }).notNull().default(0),
    outstandingPaise: bigint("outstanding_paise", { mode: "number" }).notNull().default(0),
    stoppageMin: integer("stoppage_min").notNull().default(0),
    /** Minutes spent with customers that day (the source's Activity "time given"). */
    timeGivenMin: integer("time_given_min").notNull().default(0),
    notes: text("notes"),
    /** Which figures were pre-filled, and from where. */
    prefill: jsonb("prefill").$type<Record<string, string>>().notNull().default({}),
    ...hrmsStamps(),
  },
  (t) => [uniqueIndex("hrms_kpi_day_key").on(t.employeeId, t.date)],
);

/** The performance review form for a period (spec §12.4, "LION form"). */
export const hrmsReviews = pgTable(
  "hrms_reviews",
  {
    id: text("id").primaryKey(),
    employeeId: text("employee_id")
      .notNull()
      .references(() => employees.id, { onDelete: "cascade" }),
    fromDate: date("from_date").notNull(),
    toDate: date("to_date").notNull(),
    issues: text("issues"),
    ideas: text("ideas"),
    nextPlan: text("next_plan"),
    actionForSir: text("action_for_sir"),
    pdfCode: text("pdf_code"),
    ...hrmsStamps(),
  },
  (t) => [uniqueIndex("hrms_reviews_period_key").on(t.employeeId, t.fromDate, t.toDate)],
);

/** A back-office calling row (spec §14.2). */
export const hrmsCalling = pgTable(
  "hrms_calling",
  {
    id: text("id").primaryKey(),
    customerId: text("customer_id")
      .notNull()
      .references(() => customers.id, { onDelete: "cascade" }),
    /** The caller. */
    employeeId: text("employee_id")
      .notNull()
      .references(() => employees.id, { onDelete: "cascade" }),
    date: date("date").notNull(),
    status: text("status").notNull().default(""),
    secondStatus: text("second_status"),
    note: text("note"),
    followUp: date("follow_up"),
    misses: integer("misses").notNull().default(0),
    ...hrmsStamps(),
  },
  (t) => [index("hrms_calling_emp_idx").on(t.employeeId, t.date), index("hrms_calling_customer_idx").on(t.customerId)],
);

/** A sales activity logged from the web (spec §14.3). */
export const hrmsActivities = pgTable(
  "hrms_activities",
  {
    id: text("id").primaryKey(),
    date: date("date").notNull(),
    employeeId: text("employee_id")
      .notNull()
      .references(() => employees.id, { onDelete: "cascade" }),
    customerId: text("customer_id").references(() => customers.id, { onDelete: "set null" }),
    customerName: text("customer_name"),
    note: text("note"),
    minutes: integer("minutes").notNull().default(0),
    mood: text("mood"),
    issue: text("issue"),
    reminder: date("reminder"),
    meetType: text("meet_type"),
    purpose: text("purpose"),
    area: text("area"),
    ...hrmsStamps(),
  },
  (t) => [index("hrms_activities_emp_idx").on(t.employeeId, t.date)],
);

/** A journey plan (spec §14.4). */
export const hrmsJourneys = pgTable(
  "hrms_journeys",
  {
    id: text("id").primaryKey(),
    employeeId: text("employee_id")
      .notNull()
      .references(() => employees.id, { onDelete: "cascade" }),
    startDate: date("start_date").notNull(),
    endDate: date("end_date").notNull(),
    location: text("location"),
    plan: text("plan"),
    customerIds: jsonb("customer_ids").$type<string[]>().notNull().default([]),
    remark: text("remark"),
    fileAttachmentId: text("file_attachment_id"),
    ...hrmsStamps(),
  },
  (t) => [index("hrms_journeys_emp_idx").on(t.employeeId, t.startDate)],
);

/** Asset stock-in (spec §15.1). */
export const hrmsAssetStock = pgTable(
  "hrms_asset_stock",
  {
    id: text("id").primaryKey(),
    code: text("code").notNull(),
    purchaseDate: date("purchase_date").notNull(),
    name: text("name").notNull(),
    /** Stationery · Equipment · Other. */
    category: text("category").notNull(),
    costPaise: bigint("cost_paise", { mode: "number" }).notNull().default(0),
    qty: integer("qty").notNull(),
    officeName: text("office_name"),
    description: text("description"),
    warrantyTill: date("warranty_till"),
    invoiceAttachmentId: text("invoice_attachment_id"),
    imageAttachmentId: text("image_attachment_id"),
    ...hrmsStamps(),
  },
  (t) => [uniqueIndex("hrms_asset_stock_code_key").on(t.code)],
);

/** An asset handed to somebody, and its return (spec §15.2). */
export const hrmsAssetAssignments = pgTable(
  "hrms_asset_assignments",
  {
    id: text("id").primaryKey(),
    stockId: text("stock_id")
      .notNull()
      .references(() => hrmsAssetStock.id, { onDelete: "cascade" }),
    employeeId: text("employee_id")
      .notNull()
      .references(() => employees.id, { onDelete: "cascade" }),
    fromName: text("from_name"),
    qty: integer("qty").notNull(),
    date: date("date").notNull(),
    responsibility: text("responsibility"),
    photo1Id: text("photo1_id"),
    photo2Id: text("photo2_id"),
    /** Assigned · Restored. */
    status: text("status").notNull().default("Assigned"),
    restoredOn: date("restored_on"),
    restoredBy: text("restored_by"),
    restoredQty: integer("restored_qty"),
    restoredRemark: text("restored_remark"),
    restoredPhotoId: text("restored_photo_id"),
    ...hrmsStamps(),
  },
  (t) => [index("hrms_asset_assignments_emp_idx").on(t.employeeId), index("hrms_asset_assignments_stock_idx").on(t.stockId)],
);

/** A help request (spec §16.1). */
export const hrmsHelp = pgTable(
  "hrms_help",
  {
    id: text("id").primaryKey(),
    date: date("date").notNull(),
    employeeId: text("employee_id")
      .notNull()
      .references(() => employees.id, { onDelete: "cascade" }),
    type: text("type").notNull(),
    inTime: text("in_time"),
    outTime: text("out_time"),
    text: text("text"),
    /** Pending · Approved. */
    status: text("status").notNull().default("Pending"),
    adminRemark: text("admin_remark"),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    decidedById: text("decided_by_id"),
    ...hrmsStamps(),
  },
  (t) => [index("hrms_help_emp_idx").on(t.employeeId, t.date)],
);

/** A grievance (spec §16.2). */
export const hrmsGrievances = pgTable(
  "hrms_grievances",
  {
    id: text("id").primaryKey(),
    no: integer("no").notNull(),
    date: date("date").notNull(),
    byEmployeeId: text("by_employee_id")
      .notNull()
      .references(() => employees.id, { onDelete: "cascade" }),
    /** "CEO", "HR", "Company", or a person's name. */
    toLabel: text("to_label").notNull(),
    toEmployeeId: text("to_employee_id"),
    issue: text("issue").notNull(),
    /** Pending · Solve. */
    status: text("status").notNull().default("Pending"),
    solution: text("solution"),
    solvedById: text("solved_by_id"),
    stars: integer("stars"),
    feedbackAt: timestamp("feedback_at", { withTimezone: true }),
    ...hrmsStamps(),
  },
  (t) => [uniqueIndex("hrms_grievances_no_key").on(t.no)],
);

/** A notification written in HRMS (spec §17.2); delivery is MahekOne's bell. */
export const hrmsNotifications = pgTable("hrms_notifications", {
  id: text("id").primaryKey(),
  fromEmployeeId: text("from_employee_id"),
  fromName: text("from_name").notNull(),
  /** Null for "All employees". */
  toEmployeeId: text("to_employee_id"),
  toLabel: text("to_label").notNull(),
  text: text("text").notNull(),
  /** The HRMS screen key the bell opens. */
  landing: text("landing"),
  /** Read by nothing since drizzle/0203: whether it was seen is the bell's own read mark. */
  seenAt: timestamp("seen_at", { withTimezone: true }),
  /** The `notifications` rows this announcement wrote, so an edit or a delete reaches what people were sent. */
  bellIds: jsonb("bell_ids").$type<string[]>().notNull().default([]),
  /** Exactly who was sent it. Empty on rows from before drizzle/0203, which are read by `toEmployeeId`. */
  recipientUserIds: jsonb("recipient_user_ids").$type<string[]>().notNull().default([]),
  /** Which screen sent it: `hrms` (Announcements) or `sales` (the Sales Dashboard's Send a notification). */
  source: text("source").notNull().default("hrms"),
  /** The bell's title. HRMS titles a bell with the sender; the Sales Dashboard asks for one. */
  title: text("title"),
  /**
   * A deleted announcement is kept, so the Admin Console's recycle bin can
   * bring it back. Its bells are withdrawn at delete exactly as before;
   * restoring sends it again to the same people.
   */
  deletedAt: timestamp("deleted_at", { withTimezone: true }),
  deletedById: text("deleted_by_id"),
  ...hrmsStamps(),
});

/** The editable value lists every HRMS form picks from (spec §3). */
export const hrmsRefLists = pgTable("hrms_ref_lists", {
  list: text("list").primaryKey(),
  values: jsonb("values").$type<string[]>().notNull().default([]),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  updatedById: text("updated_by_id"),
});

/** HRMS special powers granted to a person (PRD §5.3). */
export const hrmsUserPowers = pgTable(
  "hrms_user_powers",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    power: text("power").notNull(),
    grantedById: text("granted_by_id").references(() => users.id),
    grantedAt: timestamp("granted_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.power] })],
);

/** HRMS numbering series (employee codes, request numbers, serials), one row per series. */
export const hrmsSeries = pgTable("hrms_series", {
  key: text("key").primaryKey(),
  last: integer("last").notNull().default(0),
});

export type HrmsOffice = typeof hrmsOffices.$inferSelect;
export type HrmsAttendance = typeof hrmsAttendance.$inferSelect;
export type HrmsLeaveRequest = typeof hrmsLeaveRequests.$inferSelect;
export type HrmsSalary = typeof hrmsSalaries.$inferSelect;
export type HrmsAdvanceRequest = typeof hrmsAdvanceRequests.$inferSelect;
export type HrmsExit = typeof hrmsExits.$inferSelect;

/* ===========================================================================
 * HIRE — AI hiring and onboarding (docs: hire PRD + functional spec).
 *
 * Universal rules (spec §1.2) as they land in these tables:
 *  - Scores, decisions, overrides and transcripts are APPEND-ONLY. A
 *    correction is a new row whose predecessor carries `superseded_by_id`;
 *    nothing here has an edit path for a judgement (fixes D3).
 *  - Money is whole paise, with the currency stated beside it (fixes D11).
 *  - Aadhaar, PAN and bank numbers live in `hire_vault`, encrypted, and are
 *    referenced by id; the candidate record never holds one (fixes D2).
 *  - Every AI call is a `hire_ai_tasks` row: prompt version, model, tokens,
 *    latency, cost and the full structured output.
 *  - A candidate is their phone number plus an id, never their typed name
 *    (fixes D1).
 * ========================================================================= */

const hireStamps = () => ({
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  createdById: text("created_by_id"),
  updatedById: text("updated_by_id"),
});

/** One VERSION of a role blueprint. A published row is never updated again. */
export const hireBlueprints = pgTable(
  "hire_blueprints",
  {
    id: text("id").primaryKey(),
    /** Stable across versions — "sales-executive". */
    key: text("key").notNull(),
    version: integer("version").notNull(),
    status: text("status").notNull().default("draft"),
    title: text("title").notNull(),
    family: text("family").notNull(),
    department: text("department").notNull(),
    level: text("level").notNull().default("Executive"),
    employmentType: text("employment_type").notNull().default("Full time"),
    locations: jsonb("locations").$type<string[]>().notNull().default([]),
    headcount: integer("headcount").notNull().default(1),
    /** The JD or intake answers it was generated from. */
    descriptionSource: text("description_source"),
    aiGenerated: boolean("ai_generated").notNull().default(false),
    generationPromptVersion: text("generation_prompt_version"),
    parentId: text("parent_id"),
    definition: jsonb("definition").$type<import("@/lib/hire/blueprint-types").BlueprintDefinition>().notNull(),
    /** The rubric critic's findings, kept with the draft they were about. */
    critic: jsonb("critic").$type<{ where: string; kind: string; message: string; suggestion?: string }[]>(),
    retentionMonths: integer("retention_months").notNull().default(24),
    publishedAt: timestamp("published_at", { withTimezone: true }),
    publishedById: text("published_by_id").references(() => users.id),
    retiredAt: timestamp("retired_at", { withTimezone: true }),
    ...hireStamps(),
  },
  (t) => [
    uniqueIndex("hire_blueprints_key_version").on(t.key, t.version),
    check("hire_blueprints_status", sql`${t.status} in ('draft','published','retired')`),
  ],
);

/** What somebody IS inside Hire (spec §8) — recruiter, interviewer, … */
export const hireUserRoles = pgTable("hire_user_roles", {
  userId: text("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  role: text("role").notNull(),
  grantedById: text("granted_by_id").references(() => users.id),
  grantedAt: timestamp("granted_at", { withTimezone: true }).notNull().defaultNow(),
});

export const hireCandidates = pgTable(
  "hire_candidates",
  {
    id: text("id").primaryKey(),
    /** C-1042 — what people say out loud. */
    code: text("code").notNull(),
    /** E.164 — the natural identity key. */
    primaryPhone: text("primary_phone").notNull(),
    alternatePhone: text("alternate_phone"),
    email: text("email"),
    fullName: text("full_name").notNull(),
    preferredName: text("preferred_name"),
    nameVariants: jsonb("name_variants").$type<string[]>().notNull().default([]),
    /** For AGGREGATE fairness monitoring only. Never shown beside a score. */
    gender: text("gender"),
    ageBand: text("age_band"),
    location: text("location"),
    preferredLanguage: text("preferred_language").notNull().default("English"),
    source: text("source"),
    sourceDetail: text("source_detail"),
    referredBy: text("referred_by"),
    consentAt: timestamp("consent_at", { withTimezone: true }),
    /** "AI assists evaluation" was stated to them at application (PRD §9.1). */
    aiDisclosedAt: timestamp("ai_disclosed_at", { withTimezone: true }),
    doNotContact: boolean("do_not_contact").notNull().default(false),
    dncReason: text("dnc_reason"),
    talentPoolStatus: text("talent_pool_status").notNull().default("active"),
    preMigration: boolean("pre_migration").notNull().default(false),
    ...hireStamps(),
  },
  (t) => [
    uniqueIndex("hire_candidates_code").on(t.code),
    uniqueIndex("hire_candidates_phone").on(t.primaryPhone),
    check("hire_candidates_pool", sql`${t.talentPoolStatus} in ('active','silver_medallist','archived','withdrawn')`),
  ],
);

export const hireApplications = pgTable(
  "hire_applications",
  {
    id: text("id").primaryKey(),
    candidateId: text("candidate_id")
      .notNull()
      .references(() => hireCandidates.id),
    /** The VERSION row. Evaluated against it for the whole journey. */
    blueprintId: text("blueprint_id")
      .notNull()
      .references(() => hireBlueprints.id),
    appliedAt: timestamp("applied_at", { withTimezone: true }).notNull().defaultNow(),
    location: text("location"),
    stageKey: text("stage_key").notNull(),
    stageEnteredAt: timestamp("stage_entered_at", { withTimezone: true }).notNull().defaultNow(),
    status: text("status").notNull().default("in_progress"),
    holdReason: text("hold_reason"),
    recruiterId: text("recruiter_id").references(() => users.id),
    interviewerId: text("interviewer_id").references(() => users.id),
    hiringManagerId: text("hiring_manager_id").references(() => users.id),
    /** Latest AI recommendation, cached for the board; the source is hire_ai_tasks. */
    aiRecommendation: jsonb("ai_recommendation").$type<{ action: string; confidence: string; why: string; taskId?: string; at?: string }>(),
    rejectionReasonCode: text("rejection_reason_code"),
    rejectionStageKey: text("rejection_stage_key"),
    decisionReason: text("decision_reason"),
    reapplicationOfId: text("reapplication_of_id"),
    enteredVia: text("entered_via").notNull().default("hr"),
    /** A possible duplicate waiting on a person (never auto-merged). */
    duplicate: jsonb("duplicate").$type<{ candidateId: string; applicationId?: string; confidence: string; why: string; outcome?: string; coolingEnds?: string; status: "open" | "same" | "different" }>(),
    /** The latest gate override, drawn as a marker on the record. */
    override: jsonb("override").$type<{ by: string; byName: string; reason: string; at: string; into: string }>(),
    hiredAt: timestamp("hired_at", { withTimezone: true }),
    employeeUserId: text("employee_user_id").references(() => users.id),
    /** Hired is set at provisioning; this is when the last stage after it (assets, training) passed. */
    onboardingCompletedAt: timestamp("onboarding_completed_at", { withTimezone: true }),
    closedAt: timestamp("closed_at", { withTimezone: true }),
    ...hireStamps(),
  },
  (t) => [
    index("hire_applications_candidate").on(t.candidateId),
    index("hire_applications_blueprint").on(t.blueprintId),
    index("hire_applications_status").on(t.status),
    check(
      "hire_applications_status",
      sql`${t.status} in ('in_progress','on_hold','rejected','withdrawn','offer_declined','hired','archived')`,
    ),
  ],
);

/** One stage, run once (or again — the old run is superseded, never edited). */
export const hireStageExecutions = pgTable(
  "hire_stage_executions",
  {
    id: text("id").primaryKey(),
    applicationId: text("application_id")
      .notNull()
      .references(() => hireApplications.id),
    stageKey: text("stage_key").notNull(),
    status: text("status").notNull().default("not_started"),
    modality: text("modality"),
    scheduledAt: timestamp("scheduled_at", { withTimezone: true }),
    scheduledMinutes: integer("scheduled_minutes"),
    place: text("place"),
    startedAt: timestamp("started_at", { withTimezone: true }),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    conductedById: text("conducted_by_id").references(() => users.id),
    earned: doublePrecision("earned"),
    maxPoints: integer("max_points"),
    normalised: doublePrecision("normalised"),
    grace: integer("grace").notNull().default(0),
    graceReason: text("grace_reason"),
    finalScore: doublePrecision("final_score"),
    outcome: text("outcome").notNull().default("pending"),
    aiRecommendation: text("ai_recommendation"),
    aiConfidence: doublePrecision("ai_confidence"),
    aiReasoning: text("ai_reasoning"),
    entryWasGated: boolean("entry_was_gated").notNull().default(true),
    gateOverrideById: text("gate_override_by_id").references(() => users.id),
    gateOverrideReason: text("gate_override_reason"),
    /** Manual scoring because AI was unavailable — flagged for AI review later. */
    aiReviewPending: boolean("ai_review_pending").notNull().default(false),
    supersededById: text("superseded_by_id"),
    ...hireStamps(),
  },
  (t) => [
    index("hire_exec_app").on(t.applicationId, t.stageKey),
    index("hire_exec_sched").on(t.scheduledAt),
    check("hire_exec_status", sql`${t.status} in ('not_started','scheduled','in_progress','completed','skipped','failed')`),
    check("hire_exec_outcome", sql`${t.outcome} in ('pass','fail','pending','not_applicable')`),
  ],
);

export type HireEvidenceSpan = {
  verbatim: string;
  start: number;
  end: number;
  criterionKey: string | null;
  criterion: string;
  tier: string;
  points: number | null;
  source: string;
};

/** A scored answer. APPEND-ONLY — the current one has no `superseded_by_id`. */
export const hireAnswers = pgTable(
  "hire_answers",
  {
    id: text("id").primaryKey(),
    executionId: text("execution_id")
      .notNull()
      .references(() => hireStageExecutions.id),
    questionKey: text("question_key").notNull(),
    responseText: text("response_text"),
    selected: jsonb("selected").$type<string[]>(),
    calcInputs: jsonb("calc_inputs").$type<Record<string, number>>(),
    /** The score that COUNTS — null until a person confirms it. */
    score: doublePrecision("score"),
    maxPoints: integer("max_points").notNull(),
    scoredBy: text("scored_by"),
    aiScore: doublePrecision("ai_score"),
    aiReasoning: text("ai_reasoning"),
    aiConfidence: doublePrecision("ai_confidence"),
    aiFlags: jsonb("ai_flags").$type<string[]>().notNull().default([]),
    evidence: jsonb("evidence").$type<HireEvidenceSpan[]>().notNull().default([]),
    probeSuggestion: text("probe_suggestion"),
    aiTaskId: text("ai_task_id"),
    /** accepted | adjusted | scored_myself | manual | calculated | selected */
    humanAction: text("human_action"),
    overrideReason: text("override_reason"),
    confirmedById: text("confirmed_by_id").references(() => users.id),
    confirmedAt: timestamp("confirmed_at", { withTimezone: true }),
    notes: text("notes"),
    supersededById: text("superseded_by_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    createdById: text("created_by_id"),
  },
  (t) => [index("hire_answers_exec").on(t.executionId, t.questionKey)],
);

export const hireBriefingResponses = pgTable(
  "hire_briefing_responses",
  {
    id: text("id").primaryKey(),
    executionId: text("execution_id")
      .notNull()
      .references(() => hireStageExecutions.id),
    pointKey: text("point_key").notNull(),
    /** told | agree | disagree | will_try | unclear */
    response: text("response").notNull(),
    comment: text("comment"),
    recordedById: text("recorded_by_id").references(() => users.id),
    recordedAt: timestamp("recorded_at", { withTimezone: true }).notNull().defaultNow(),
    supersededById: text("superseded_by_id"),
  },
  (t) => [index("hire_briefing_exec").on(t.executionId)],
);

/** A named person committing a decision. Append-only; reasoning mandatory. */
export const hireDecisions = pgTable(
  "hire_decisions",
  {
    id: text("id").primaryKey(),
    applicationId: text("application_id")
      .notNull()
      .references(() => hireApplications.id),
    executionId: text("execution_id"),
    decisionPoint: text("decision_point").notNull(),
    decidedById: text("decided_by_id")
      .notNull()
      .references(() => users.id),
    decidedByRole: text("decided_by_role").notNull(),
    decidedAt: timestamp("decided_at", { withTimezone: true }).notNull().defaultNow(),
    decision: text("decision").notNull(),
    reasoning: text("reasoning").notNull(),
    reasonCode: text("reason_code"),
    aiRecommendation: jsonb("ai_recommendation").$type<{ action: string; confidence: string; why: string } | null>(),
    agreedWithAi: boolean("agreed_with_ai"),
    evidenceReviewed: jsonb("evidence_reviewed").$type<string[]>().notNull().default([]),
    supersededById: text("superseded_by_id"),
  },
  (t) => [
    index("hire_decisions_app").on(t.applicationId),
    check("hire_decisions_decision", sql`${t.decision} in ('advance','reject','hold','hire','revise_offer','resume','withdraw')`),
    check("hire_decisions_reasoning", sql`length(trim(${t.reasoning})) >= 20`),
  ],
);

/** A rejection PROPOSED by a rule, waiting for a named person (spec §6.2). */
export const hireRejectionProposals = pgTable(
  "hire_rejection_proposals",
  {
    id: text("id").primaryKey(),
    applicationId: text("application_id")
      .notNull()
      .references(() => hireApplications.id),
    stageKey: text("stage_key").notNull(),
    score: doublePrecision("score"),
    reasonCode: text("reason_code").notNull(),
    note: text("note"),
    proposedById: text("proposed_by_id").references(() => users.id),
    proposedAt: timestamp("proposed_at", { withTimezone: true }).notNull().defaultNow(),
    windowEndsAt: timestamp("window_ends_at", { withTimezone: true }).notNull(),
    status: text("status").notNull().default("open"),
    resolvedById: text("resolved_by_id").references(() => users.id),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    resolution: text("resolution"),
  },
  (t) => [
    index("hire_rejections_open").on(t.status),
    check("hire_rejections_status", sql`${t.status} in ('open','confirmed','dismissed')`),
  ],
);

export type HireSegment = {
  speaker: "interviewer" | "candidate" | "ai";
  name?: string;
  startMs: number;
  endMs: number;
  text: string;
  confidence?: number;
  language?: string;
  original?: string;
  questionKey?: string;
};

export type HireCopilotEvent = {
  at: string;
  kind: "suggestion" | "contradiction" | "coverage" | "time";
  text: string;
  why?: string;
  sources?: { text: string; source: string }[];
  action: "shown" | "used" | "dismissed";
};

/** An interview: human, phone, AI voice or async. The transcript is append-only. */
export const hireSessions = pgTable(
  "hire_sessions",
  {
    id: text("id").primaryKey(),
    executionId: text("execution_id")
      .notNull()
      .references(() => hireStageExecutions.id),
    modality: text("modality").notNull(),
    status: text("status").notNull().default("live"),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
    endedAt: timestamp("ended_at", { withTimezone: true }),
    recordingConsent: boolean("recording_consent").notNull().default(false),
    consentAt: timestamp("consent_at", { withTimezone: true }),
    aiDisclosed: boolean("ai_disclosed").notNull().default(false),
    language: text("language"),
    languages: jsonb("languages").$type<string[]>().notNull().default([]),
    segments: jsonb("segments").$type<HireSegment[]>().notNull().default([]),
    copilot: jsonb("copilot").$type<HireCopilotEvent[]>().notNull().default([]),
    audioFileId: text("audio_file_id"),
    candidateTalkRatio: doublePrecision("candidate_talk_ratio"),
    escalated: text("escalated"),
    interviewerIds: jsonb("interviewer_ids").$type<string[]>().notNull().default([]),
    ...hireStamps(),
  },
  (t) => [index("hire_sessions_exec").on(t.executionId), check("hire_sessions_status", sql`${t.status} in ('live','ended','abandoned')`)],
);

/** Files Hire holds: CVs, documents, recordings, letters. Read through /api/hire/files. */
export const hireFiles = pgTable(
  "hire_files",
  {
    id: text("id").primaryKey(),
    candidateId: text("candidate_id")
      .notNull()
      .references(() => hireCandidates.id),
    applicationId: text("application_id"),
    purpose: text("purpose").notNull(),
    filename: text("filename").notNull(),
    contentType: text("content_type").notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    storedRef: text("stored_ref").notNull(),
    uploadedById: text("uploaded_by_id"),
    uploadedAt: timestamp("uploaded_at", { withTimezone: true }).notNull().defaultNow(),
    removedAt: timestamp("removed_at", { withTimezone: true }),
  },
  (t) => [index("hire_files_candidate").on(t.candidateId)],
);

/** Encrypted identity and bank numbers (AES-256-GCM). Only `last4` is ever selected for a list. */
export const hireVault = pgTable("hire_vault", {
  id: text("id").primaryKey(),
  candidateId: text("candidate_id")
    .notNull()
    .references(() => hireCandidates.id),
  kind: text("kind").notNull(),
  ciphertext: text("ciphertext").notNull(),
  last4: text("last4").notNull(),
  createdById: text("created_by_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  purgedAt: timestamp("purged_at", { withTimezone: true }),
});

export const hireDocuments = pgTable(
  "hire_documents",
  {
    id: text("id").primaryKey(),
    applicationId: text("application_id")
      .notNull()
      .references(() => hireApplications.id),
    requirementKey: text("requirement_key").notNull(),
    fileId: text("file_id"),
    vaultId: text("vault_id"),
    /** Extracted fields, never containing an identity number (those go to the vault). */
    extraction: jsonb("extraction").$type<{ fields: { label: string; value: string; confidence: number }[]; signals: string[]; quality: string; aiTaskId?: string } | null>(),
    extractionConfidence: doublePrecision("extraction_confidence"),
    verificationStatus: text("verification_status").notNull().default("pending"),
    verificationNotes: text("verification_notes"),
    /** PRD §7: asked for, before anything came back. */
    requestedAt: timestamp("requested_at", { withTimezone: true }),
    requestedById: text("requested_by_id").references(() => users.id),
    verifiedById: text("verified_by_id").references(() => users.id),
    verifiedAt: timestamp("verified_at", { withTimezone: true }),
    supersededById: text("superseded_by_id"),
    ...hireStamps(),
  },
  (t) => [
    index("hire_documents_app").on(t.applicationId),
    check("hire_documents_status", sql`${t.verificationStatus} in ('requested','pending','verified','failed','manual_review','waived')`),
  ],
);

export type HireProfileField = { value: string; source: "ai" | "human"; confidence: number | null };
export type HireProfileData = {
  fields: Record<string, HireProfileField>;
  employers: { name: string; title: string; from: string; to: string; months: number | null }[];
  education: string[];
  skills: string[];
  languages: string[];
  gaps: { period: string; months: number; explanation?: string }[];
};

/** CV-extracted profile, human-correctable; corrections are kept, not overwritten. */
export const hireProfiles = pgTable("hire_profiles", {
  applicationId: text("application_id")
    .primaryKey()
    .references(() => hireApplications.id),
  data: jsonb("data").$type<HireProfileData>().notNull(),
  corrections: jsonb("corrections").$type<{ field: string; from: string; to: string; byId: string; byName: string; at: string }[]>().notNull().default([]),
  sourceFileId: text("source_file_id"),
  extractionConfidence: doublePrecision("extraction_confidence"),
  extractedAt: timestamp("extracted_at", { withTimezone: true }),
  aiTaskId: text("ai_task_id"),
  ...hireStamps(),
});

export const hireOffers = pgTable(
  "hire_offers",
  {
    id: text("id").primaryKey(),
    applicationId: text("application_id")
      .notNull()
      .references(() => hireApplications.id),
    status: text("status").notNull().default("draft"),
    grade: text("grade").notNull(),
    gradeLabel: text("grade_label").notNull(),
    basicPaise: bigint("basic_paise", { mode: "number" }).notNull(),
    currency: text("currency").notNull().default("INR"),
    incentive: text("incentive"),
    ctcPaise: bigint("ctc_paise", { mode: "number" }),
    /** The growth ladder as it stood — rendered from the blueprint, never typed. */
    growth: jsonb("growth").$type<import("@/lib/hire/blueprint-types").GrowthStep[]>().notNull().default([]),
    letter: text("letter"),
    growthConfirmation: text("growth_confirmation"),
    letterConfirmation: text("letter_confirmation"),
    backgroundCheck: text("background_check").notNull().default("needed"),
    courierStatus: text("courier_status").notNull().default("not_sent"),
    joiningDate: date("joining_date"),
    expiryDate: date("expiry_date"),
    issuedAt: timestamp("issued_at", { withTimezone: true }),
    issuedById: text("issued_by_id").references(() => users.id),
    respondedAt: timestamp("responded_at", { withTimezone: true }),
    response: text("response"),
    negotiatedFromId: text("negotiated_from_id"),
    supersededById: text("superseded_by_id"),
    /** PRD §6: whether this person earns an incentive at all. An accountant's offer says No. */
    incentiveApplicable: boolean("incentive_applicable").notNull().default(true),
    /** The plan VERSION the offer was made under — `hire_incentive_plans.id`, never updated. */
    incentivePlanId: text("incentive_plan_id"),
    /** Pay items beside the basic, in paise. */
    components: jsonb("components").$type<HireOfferComponent[]>().notNull().default([]),
    effectiveDate: date("effective_date"),
    /** The basic of the FIRST offer in a negotiation chain — what was proposed before anybody bargained. */
    proposedBasicPaise: bigint("proposed_basic_paise", { mode: "number" }),
    /** not_needed | pending | approved | refused — a negotiated figure past the line waits for an approver. */
    approvalStatus: text("approval_status").notNull().default("not_needed"),
    approvalRequestedAt: timestamp("approval_requested_at", { withTimezone: true }),
    approvalRequestedById: text("approval_requested_by_id").references(() => users.id),
    approvedById: text("approved_by_id").references(() => users.id),
    approvedAt: timestamp("approved_at", { withTimezone: true }),
    approvalNote: text("approval_note"),
    /** Why the figures changed, kept beside them. */
    changeReason: text("change_reason"),
    ...hireStamps(),
  },
  (t) => [
    index("hire_offers_app").on(t.applicationId),
    check("hire_offers_status", sql`${t.status} in ('draft','issued','accepted','declined','withdrawn')`),
    check("hire_offers_approval", sql`${t.approvalStatus} in ('not_needed','pending','approved','refused')`),
  ],
);

export type HireOfferComponent = { key: string; label: string; amountPaise: number; per: "month" | "year" | "one_time" };

/** One incentive slab: sales from `fromPaise` up to `toPaise` (null: no ceiling). */
export type HireIncentiveSlab = { fromPaise: number; toPaise: number | null; kind: "percent" | "fixed"; value: number };

/**
 * PRD §6 — incentive plans are configuration, never constants. One VERSION
 * per row, frozen once published, exactly like a blueprint: an offer points at
 * the version it was made under, and changing the slabs is a new version.
 */
export const hireIncentivePlans = pgTable(
  "hire_incentive_plans",
  {
    id: text("id").primaryKey(),
    key: text("key").notNull(),
    version: integer("version").notNull(),
    title: text("title").notNull(),
    /** draft | published | retired */
    status: text("status").notNull().default("draft"),
    designations: jsonb("designations").$type<string[]>().notNull().default([]),
    /** What the slabs are measured on, in words — "Monthly invoiced sales, net of returns". */
    basis: text("basis").notNull().default(""),
    /** whole: the whole month at the slab reached · marginal: each slab on the sales within it. */
    mode: text("mode").notNull().default("whole"),
    slabs: jsonb("slabs").$type<HireIncentiveSlab[]>().notNull().default([]),
    conditions: text("conditions").notNull().default(""),
    effectiveFrom: date("effective_from"),
    publishedAt: timestamp("published_at", { withTimezone: true }),
    publishedById: text("published_by_id").references(() => users.id),
    ...hireStamps(),
  },
  (t) => [
    uniqueIndex("hire_incentive_plans_key_version").on(t.key, t.version),
    check("hire_incentive_plans_status", sql`${t.status} in ('draft','published','retired')`),
    check("hire_incentive_plans_mode", sql`${t.mode} in ('whole','marginal')`),
  ],
);

/**
 * PRD §8 — the background check, on the APPLICATION (it lived on the offer as
 * one dropdown). Superseded, never edited: a change is a new row pointing back.
 * The remarks are vaulted; only `bgRemarks` opens them, with a PII audit line.
 */
export const hireBackgroundChecks = pgTable(
  "hire_background_checks",
  {
    id: text("id").primaryKey(),
    applicationId: text("application_id")
      .notNull()
      .references(() => hireApplications.id),
    required: boolean("required").notNull().default(true),
    /** not_started | in_progress | clear | concern | not_applicable */
    status: text("status").notNull().default("not_started"),
    method: text("method"),
    vendor: text("vendor"),
    initiatedOn: date("initiated_on"),
    completedOn: date("completed_on"),
    checkedById: text("checked_by_id").references(() => users.id),
    /** Vault entries holding the restricted remarks, oldest first. */
    remarkVaultIds: jsonb("remark_vault_ids").$type<string[]>().notNull().default([]),
    supersededById: text("superseded_by_id"),
    ...hireStamps(),
  },
  (t) => [
    index("hire_background_checks_app").on(t.applicationId),
    check("hire_background_checks_status", sql`${t.status} in ('not_started','in_progress','clear','concern','not_applicable')`),
  ],
);

/**
 * PRD §9 — an employment document template. One VERSION per row; the body is
 * text with {{placeholders}} filled from the accepted offer, so the figures
 * on a contract are the offer's and nothing is retyped.
 */
export const hireDocTemplates = pgTable(
  "hire_doc_templates",
  {
    id: text("id").primaryKey(),
    key: text("key").notNull(),
    version: integer("version").notNull(),
    title: text("title").notNull(),
    body: text("body").notNull(),
    /** draft | published | retired */
    status: text("status").notNull().default("draft"),
    publishedAt: timestamp("published_at", { withTimezone: true }),
    publishedById: text("published_by_id").references(() => users.id),
    ...hireStamps(),
  },
  (t) => [
    uniqueIndex("hire_doc_templates_key_version").on(t.key, t.version),
    check("hire_doc_templates_status", sql`${t.status} in ('draft','published','retired')`),
  ],
);

/**
 * PRD §9 — one employment document for one application, moving
 * prepared → approved → sent → signed → filed. Each step keeps who and when.
 * A recall supersedes the row; nothing is deleted.
 */
export const hireEmploymentDocs = pgTable(
  "hire_employment_docs",
  {
    id: text("id").primaryKey(),
    applicationId: text("application_id")
      .notNull()
      .references(() => hireApplications.id),
    docKey: text("doc_key").notNull(),
    label: text("label").notNull(),
    templateId: text("template_id").references(() => hireDocTemplates.id),
    templateVersion: integer("template_version"),
    /** The rendered text as prepared — what was approved and sent. */
    body: text("body").notNull().default(""),
    /** prepared | approved | sent | signed | filed */
    status: text("status").notNull().default("prepared"),
    hardCopy: boolean("hard_copy").notNull().default(false),
    preparedById: text("prepared_by_id").references(() => users.id),
    preparedAt: timestamp("prepared_at", { withTimezone: true }).notNull().defaultNow(),
    approvedById: text("approved_by_id").references(() => users.id),
    approvedAt: timestamp("approved_at", { withTimezone: true }),
    sentById: text("sent_by_id").references(() => users.id),
    sentAt: timestamp("sent_at", { withTimezone: true }),
    signedOn: date("signed_on"),
    signedRecordedById: text("signed_recorded_by_id").references(() => users.id),
    /** The signed scan, a `hire_files` row. */
    signedFileId: text("signed_file_id"),
    filedById: text("filed_by_id").references(() => users.id),
    filedAt: timestamp("filed_at", { withTimezone: true }),
    supersededById: text("superseded_by_id"),
    ...hireStamps(),
  },
  (t) => [
    index("hire_employment_docs_app").on(t.applicationId),
    check("hire_employment_docs_status", sql`${t.status} in ('prepared','approved','sent','signed','filed')`),
  ],
);

/** PRD §10 — one courier shipment, either way. Its status is its newest event. */
export const hireCourierShipments = pgTable(
  "hire_courier_shipments",
  {
    id: text("id").primaryKey(),
    applicationId: text("application_id")
      .notNull()
      .references(() => hireApplications.id),
    /** outbound: to the candidate · return: the signed copies coming back */
    direction: text("direction").notNull(),
    company: text("company"),
    trackingNo: text("tracking_no"),
    /** The employment documents in the envelope. */
    docKeys: jsonb("doc_keys").$type<string[]>().notNull().default([]),
    /** Cached from the newest event — the events are the record. */
    status: text("status").notNull(),
    dueOn: date("due_on"),
    ...hireStamps(),
  },
  (t) => [
    index("hire_courier_shipments_app").on(t.applicationId),
    check("hire_courier_shipments_direction", sql`${t.direction} in ('outbound','return')`),
  ],
);

/** Append-only: every status a shipment passed through, with who and when. */
export const hireCourierEvents = pgTable(
  "hire_courier_events",
  {
    id: text("id").primaryKey(),
    shipmentId: text("shipment_id")
      .notNull()
      .references(() => hireCourierShipments.id),
    /** to_be_sent | sent | delivered | awaited | return_sent | received | issue */
    status: text("status").notNull(),
    eventOn: date("event_on").notNull(),
    remarks: text("remarks"),
    byId: text("by_id").references(() => users.id),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("hire_courier_events_shipment").on(t.shipmentId, t.at),
    check("hire_courier_events_status", sql`${t.status} in ('to_be_sent','sent','delivered','awaited','return_sent','received','issue')`),
  ],
);

/**
 * PRD §11 — a company asset issued to a person. Append-only history: a
 * correction, return or replacement is a new row superseding the last, so
 * what was issued when is never overwritten.
 */
export const hireAssetIssues = pgTable(
  "hire_asset_issues",
  {
    id: text("id").primaryKey(),
    applicationId: text("application_id")
      .notNull()
      .references(() => hireApplications.id),
    assetKey: text("asset_key").notNull(),
    label: text("label").notNull(),
    applicable: boolean("applicable").notNull().default(true),
    /** Why it does not apply — said once, kept. */
    notApplicableReason: text("not_applicable_reason"),
    serial: text("serial"),
    issuedOn: date("issued_on"),
    issuedById: text("issued_by_id").references(() => users.id),
    acknowledgedAt: timestamp("acknowledged_at", { withTimezone: true }),
    /** in_app: the employee pressed I have it · signed_slip: a slip was uploaded */
    ackMethod: text("ack_method"),
    ackFileId: text("ack_file_id"),
    /** What the employee said was wrong, instead of acknowledging. */
    problem: text("problem"),
    returnedOn: date("returned_on"),
    supersededById: text("superseded_by_id"),
    ...hireStamps(),
  },
  (t) => [
    index("hire_asset_issues_app").on(t.applicationId),
    check("hire_asset_issues_ack", sql`${t.ackMethod} is null or ${t.ackMethod} in ('in_app','signed_slip')`),
  ],
);

/** One tickable thing in onboarding: an asset, a training topic, a setup step. */
export const hireOnboardingItems = pgTable(
  "hire_onboarding_items",
  {
    id: text("id").primaryKey(),
    applicationId: text("application_id")
      .notNull()
      .references(() => hireApplications.id),
    kind: text("kind").notNull(),
    groupKey: text("group_key").notNull(),
    itemKey: text("item_key").notNull(),
    done: boolean("done").notNull().default(false),
    serial: text("serial"),
    doneById: text("done_by_id").references(() => users.id),
    doneAt: timestamp("done_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("hire_onboarding_item").on(t.applicationId, t.kind, t.groupKey, t.itemKey),
    check("hire_onboarding_kind", sql`${t.kind} in ('asset','topic','setup','intro')`),
  ],
);

export const hireMessages = pgTable(
  "hire_messages",
  {
    id: text("id").primaryKey(),
    candidateId: text("candidate_id")
      .notNull()
      .references(() => hireCandidates.id),
    applicationId: text("application_id"),
    direction: text("direction").notNull(),
    channel: text("channel").notNull(),
    language: text("language").notNull().default("English"),
    subject: text("subject"),
    body: text("body").notNull(),
    aiDrafted: boolean("ai_drafted").notNull().default(false),
    aiTaskId: text("ai_task_id"),
    /** draft | sent | delivered | read | failed | logged */
    status: text("status").notNull().default("sent"),
    sentById: text("sent_by_id").references(() => users.id),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("hire_messages_candidate").on(t.candidateId, t.at)],
);

/** The AI task ledger (spec §2.11). Every model call, success or not. */
export const hireAiTasks = pgTable(
  "hire_ai_tasks",
  {
    id: text("id").primaryKey(),
    taskType: text("task_type").notNull(),
    promptVersion: text("prompt_version").notNull(),
    tier: text("tier").notNull(),
    modelId: text("model_id"),
    provider: text("provider").notNull().default("openai"),
    inputHash: text("input_hash"),
    inputTokens: integer("input_tokens"),
    output: jsonb("output"),
    outputTokens: integer("output_tokens"),
    latencyMs: integer("latency_ms"),
    costPaise: integer("cost_paise"),
    /** success | schema_violation | refused | timeout | error | evidence_invalid | prohibited | disabled | cached */
    status: text("status").notNull(),
    error: text("error"),
    retryCount: integer("retry_count").notNull().default(0),
    fallbackUsed: text("fallback_used"),
    triggeredById: text("triggered_by_id"),
    entityType: text("entity_type"),
    entityId: text("entity_id"),
    applicationId: text("application_id"),
    blueprintId: text("blueprint_id"),
    redactionApplied: boolean("redaction_applied").notNull().default(false),
    redactedFields: jsonb("redacted_fields").$type<string[]>().notNull().default([]),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("hire_ai_tasks_type_at").on(t.taskType, t.createdAt),
    index("hire_ai_tasks_app").on(t.applicationId),
    index("hire_ai_tasks_hash").on(t.taskType, t.inputHash),
  ],
);

/** AI outputs kept for a screen: summaries, consistency checks, briefs, rankings. */
export const hireAiOutputs = pgTable(
  "hire_ai_outputs",
  {
    id: text("id").primaryKey(),
    kind: text("kind").notNull(),
    applicationId: text("application_id"),
    blueprintId: text("blueprint_id"),
    content: jsonb("content").notNull(),
    aiTaskId: text("ai_task_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    createdById: text("created_by_id"),
  },
  (t) => [index("hire_ai_outputs_app_kind").on(t.applicationId, t.kind, t.createdAt)],
);

/** Append-only audit trail (spec §2.10). No edit path, no delete path. */
export const hireAudit = pgTable(
  "hire_audit",
  {
    id: text("id").primaryKey(),
    applicationId: text("application_id"),
    candidateId: text("candidate_id"),
    entityType: text("entity_type").notNull(),
    entityId: text("entity_id"),
    eventType: text("event_type").notNull(),
    summary: text("summary").notNull(),
    actorId: text("actor_id"),
    actorName: text("actor_name").notNull(),
    actorRole: text("actor_role"),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
    before: jsonb("before"),
    after: jsonb("after"),
    isPiiAccess: boolean("is_pii_access").notNull().default(false),
    piiFields: jsonb("pii_fields").$type<string[]>().notNull().default([]),
    aiTaskId: text("ai_task_id"),
  },
  (t) => [index("hire_audit_candidate").on(t.candidateId, t.at), index("hire_audit_at").on(t.at), index("hire_audit_actor").on(t.actorId, t.at)],
);

/** What became of a hire — for Quality and the success predictor. */
export const hireOutcomes = pgTable("hire_outcomes", {
  applicationId: text("application_id")
    .primaryKey()
    .references(() => hireApplications.id),
  leftAt: date("left_at"),
  firstTargetAt: date("first_target_at"),
  performanceScore: doublePrecision("performance_score"),
  managerSatisfaction: integer("manager_satisfaction"),
  ...hireStamps(),
});

export type HireBlueprint = typeof hireBlueprints.$inferSelect;
export type HireCandidate = typeof hireCandidates.$inferSelect;
export type HireApplication = typeof hireApplications.$inferSelect;
export type HireStageExecution = typeof hireStageExecutions.$inferSelect;
export type HireAnswer = typeof hireAnswers.$inferSelect;
export type HireSession = typeof hireSessions.$inferSelect;
export type HireOffer = typeof hireOffers.$inferSelect;
export type HireDocument = typeof hireDocuments.$inferSelect;
export type HireMessage = typeof hireMessages.$inferSelect;
export type HireAiTask = typeof hireAiTasks.$inferSelect;
export type HireIncentivePlan = typeof hireIncentivePlans.$inferSelect;
export type HireBackgroundCheck = typeof hireBackgroundChecks.$inferSelect;
export type HireDocTemplate = typeof hireDocTemplates.$inferSelect;
export type HireEmploymentDoc = typeof hireEmploymentDocs.$inferSelect;
export type HireCourierShipment = typeof hireCourierShipments.$inferSelect;
export type HireCourierEvent = typeof hireCourierEvents.$inferSelect;
export type HireAssetIssue = typeof hireAssetIssues.$inferSelect;

/* ---------------------------------------------------------------------------
 * TRAINING (Onboarding & Training PRD §12–18). Modules and tracks are
 * versioned documents, frozen when published; attempts are append-only and a
 * trigger refuses to change one once it is submitted — a correction is its
 * own row. A learner is a `users.id`, never a name. Hire authors it; the new
 * employee reads it at /learn.
 * ------------------------------------------------------------------------- */

export const trainingModules = pgTable(
  "training_modules",
  {
    id: text("id").primaryKey(),
    key: text("key").notNull().unique(),
    title: text("title").notNull(),
    category: text("category").notNull().default("other"),
    active: boolean("active").notNull().default(true),
    ...hireStamps(),
  },
);

export const trainingModuleVersions = pgTable(
  "training_module_versions",
  {
    id: text("id").primaryKey(),
    moduleId: text("module_id")
      .notNull()
      .references(() => trainingModules.id),
    version: integer("version").notNull(),
    /** draft | published | retired */
    status: text("status").notNull().default("draft"),
    definition: jsonb("definition").$type<import("@/lib/training/types").ModuleDefinition>().notNull(),
    publishedAt: timestamp("published_at", { withTimezone: true }),
    publishedById: text("published_by_id").references(() => users.id),
    ...hireStamps(),
  },
  (t) => [
    uniqueIndex("training_module_versions_key").on(t.moduleId, t.version),
    check("training_module_versions_status", sql`${t.status} in ('draft','published','retired')`),
  ],
);

export const trainingTracks = pgTable("training_tracks", {
  id: text("id").primaryKey(),
  key: text("key").notNull().unique(),
  title: text("title").notNull(),
  active: boolean("active").notNull().default(true),
  ...hireStamps(),
});

export const trainingTrackVersions = pgTable(
  "training_track_versions",
  {
    id: text("id").primaryKey(),
    trackId: text("track_id")
      .notNull()
      .references(() => trainingTracks.id),
    version: integer("version").notNull(),
    status: text("status").notNull().default("draft"),
    definition: jsonb("definition").$type<import("@/lib/training/types").TrackDefinition>().notNull(),
    publishedAt: timestamp("published_at", { withTimezone: true }),
    publishedById: text("published_by_id").references(() => users.id),
    ...hireStamps(),
  },
  (t) => [
    uniqueIndex("training_track_versions_key").on(t.trackId, t.version),
    check("training_track_versions_status", sql`${t.status} in ('draft','published','retired')`),
  ],
);

/** One person on one track version. */
export const trainingEnrollments = pgTable(
  "training_enrollments",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id),
    applicationId: text("application_id").references(() => hireApplications.id),
    trackVersionId: text("track_version_id")
      .notNull()
      .references(() => trainingTrackVersions.id),
    trainerId: text("trainer_id").references(() => users.id),
    assignedById: text("assigned_by_id").references(() => users.id),
    assignedAt: timestamp("assigned_at", { withTimezone: true }).notNull().defaultNow(),
    dueOn: date("due_on"),
    /** A cache of "every required module passed", set by the engine's answer — never typed. */
    completedAt: timestamp("completed_at", { withTimezone: true }),
    /** active | completed | withdrawn */
    status: text("status").notNull().default("active"),
  },
  (t) => [
    index("training_enrollments_user").on(t.userId),
    index("training_enrollments_app").on(t.applicationId),
    check("training_enrollments_status", sql`${t.status} in ('active','completed','withdrawn')`),
  ],
);

/** Append-only: studying, and a trainer's sign-off of the review after a fail. */
export const trainingEvents = pgTable(
  "training_events",
  {
    id: text("id").primaryKey(),
    enrollmentId: text("enrollment_id")
      .notNull()
      .references(() => trainingEnrollments.id),
    moduleKey: text("module_key").notNull(),
    /** studied | retraining_signed_off */
    kind: text("kind").notNull(),
    seconds: integer("seconds"),
    note: text("note"),
    actorId: text("actor_id").references(() => users.id),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("training_events_enrollment").on(t.enrollmentId, t.moduleKey, t.at),
    check("training_events_kind", sql`${t.kind} in ('studied','retraining_signed_off')`),
  ],
);

export type TrainingAttemptItem = { questionKey: string; optionOrder: string[] };
export type TrainingAnswer = { questionKey: string; optionKey: string | null; correct: boolean | null; at: string };

/**
 * One sitting of a module's test. The server draws the questions, keeps the
 * deadline and scores it; the browser is never sent a correct answer. Once
 * `submitted_at` is set a trigger refuses any change.
 */
export const trainingAttempts = pgTable(
  "training_attempts",
  {
    id: text("id").primaryKey(),
    enrollmentId: text("enrollment_id")
      .notNull()
      .references(() => trainingEnrollments.id),
    moduleKey: text("module_key").notNull(),
    moduleVersionId: text("module_version_id")
      .notNull()
      .references(() => trainingModuleVersions.id),
    attemptNo: integer("attempt_no").notNull(),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
    deadlineAt: timestamp("deadline_at", { withTimezone: true }),
    submittedAt: timestamp("submitted_at", { withTimezone: true }),
    items: jsonb("items").$type<TrainingAttemptItem[]>().notNull(),
    answers: jsonb("answers").$type<TrainingAnswer[]>().notNull().default([]),
    totalQuestions: integer("total_questions").notNull(),
    correctAnswers: integer("correct_answers"),
    scorePercent: doublePrecision("score_percent"),
    passMark: integer("pass_mark").notNull(),
    /** passed | failed, once submitted */
    result: text("result"),
    trainerId: text("trainer_id").references(() => users.id),
  },
  (t) => [
    uniqueIndex("training_attempts_no").on(t.enrollmentId, t.moduleKey, t.attemptNo),
    check("training_attempts_result", sql`${t.result} is null or ${t.result} in ('passed','failed')`),
  ],
);

/** The authorised correction of a submitted attempt (PRD §21). The attempt itself is never changed. */
export const trainingAttemptCorrections = pgTable("training_attempt_corrections", {
  id: text("id").primaryKey(),
  attemptId: text("attempt_id")
    .notNull()
    .references(() => trainingAttempts.id),
  scorePercent: doublePrecision("score_percent").notNull(),
  result: text("result").notNull(),
  reason: text("reason").notNull(),
  byId: text("by_id")
    .notNull()
    .references(() => users.id),
  at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
});

export type TrainingModule = typeof trainingModules.$inferSelect;
export type TrainingModuleVersion = typeof trainingModuleVersions.$inferSelect;
export type TrainingTrack = typeof trainingTracks.$inferSelect;
export type TrainingTrackVersion = typeof trainingTrackVersions.$inferSelect;
export type TrainingEnrollment = typeof trainingEnrollments.$inferSelect;
export type TrainingEvent = typeof trainingEvents.$inferSelect;
export type TrainingAttempt = typeof trainingAttempts.$inferSelect;

/* ---------------------------------------------------------------------------
 * VENDOR PAYOUTS — what Mahek owes its suppliers and the day it will be paid.
 *
 * Payments go out on the payment days (`payments.vendorPayoutDays`, Tuesday and
 * Friday by default, IST). `due_date` is when the money is OWED (purchase date
 * plus the supplier's credit days); `pay_on` is the payment day it is planned
 * for. A purchase payout is rebuilt from the ERP purchase register — one per
 * supplier per PR number, keyed `purchase_key` — and keeps a date a person
 * chose (`pay_on_decided_at`). A manual payout is anything else accounts pay.
 * Rules: `lib/engines/vendor-payouts.ts`. Data: `services/vendor-payout-service.ts`.
 * ------------------------------------------------------------------------- */
export const vendorPayouts = pgTable(
  "vendor_payouts",
  {
    id: text("id").primaryKey(),
    /** purchase | manual. */
    source: text("source").notNull(),
    /** `<supplier id>|<PR number>` — set exactly when source = purchase. */
    purchaseKey: text("purchase_key"),
    prNumber: integer("pr_number"),
    supplierId: text("supplier_id").references(() => erpSuppliers.id),
    /** The supplier's name as it stood, or whoever a manual payout is to. */
    payeeName: text("payee_name").notNull(),
    description: text("description"),
    /** The supplier's bill number(s), or a manual payout's reference. */
    reference: text("reference"),
    poId: text("po_id").references(() => erpPurchaseOrders.id),
    purchaseDate: date("purchase_date"),
    amountPaise: bigint("amount_paise", { mode: "number" }).notNull(),
    dueDate: date("due_date").notNull(),
    payOn: date("pay_on").notNull(),
    /** A person chose `pay_on`; the register sync leaves it alone from then on. */
    payOnDecidedAt: timestamp("pay_on_decided_at", { withTimezone: true }),
    /** open | on_hold | paid | cancelled. */
    status: text("status").notNull().default("open"),
    holdReason: text("hold_reason"),
    paidOn: date("paid_on"),
    paidAmountPaise: bigint("paid_amount_paise", { mode: "number" }),
    paymentMode: text("payment_mode"),
    paymentReference: text("payment_reference"),
    paidById: text("paid_by_id").references(() => users.id),
    cancelReason: text("cancel_reason"),
    notes: text("notes"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    createdById: text("created_by_id").references(() => users.id),
    updatedById: text("updated_by_id"),
  },
  (t) => [
    uniqueIndex("vendor_payouts_purchase_key").on(t.purchaseKey),
    index("vendor_payouts_pay_on_idx").on(t.status, t.payOn),
    check("vendor_payouts_source_check", sql`${t.source} in ('purchase', 'manual')`),
    check("vendor_payouts_status_check", sql`${t.status} in ('open', 'on_hold', 'paid', 'cancelled')`),
    check(
      "vendor_payouts_amount_check",
      sql`${t.amountPaise} >= 0 and (${t.paidAmountPaise} is null or ${t.paidAmountPaise} >= 0)`,
    ),
    check("vendor_payouts_purchase_key_check", sql`(${t.source} = 'purchase') = (${t.purchaseKey} is not null)`),
  ],
);

/** One invoice on a payout — a proforma, the tax invoice, a debit note — with the file it came as. */
export const vendorPayoutInvoices = pgTable(
  "vendor_payout_invoices",
  {
    id: text("id").primaryKey(),
    payoutId: text("payout_id")
      .notNull()
      .references(() => vendorPayouts.id, { onDelete: "cascade" }),
    /** "Proforma invoice", "Tax invoice", … or whatever somebody typed. */
    kind: text("kind").notNull(),
    invoiceNo: text("invoice_no"),
    invoiceDate: date("invoice_date"),
    amountPaise: bigint("amount_paise", { mode: "number" }),
    attachmentId: text("attachment_id").references(() => attachments.id),
    note: text("note"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    createdById: text("created_by_id").references(() => users.id),
  },
  (t) => [
    index("vendor_payout_invoices_payout_idx").on(t.payoutId),
    check("vendor_payout_invoices_amount_check", sql`${t.amountPaise} is null or ${t.amountPaise} >= 0`),
  ],
);

/* ===================================================== the factory floor app
 *
 * The phone app the mixing, filling, packing and dispatch teams work from
 * (`src/app/factory`). It is NOT a second stock system: every litre, can and
 * box it records is posted through the ERP's own save handlers, so stock is
 * still derived from `erp_sfg_lines`, `erp_fg_fills` and `erp_pack_lines`.
 * What these tables add is what the ERP never had — who was given the work,
 * who actually did it, why a machine stopped, and what the Production Head
 * still has to look at.
 * ========================================================================= */

/**
 * A person on the floor: which team they work in, what their badge says, and
 * the four-digit PIN they sign in with. The PIN is hashed like a password; a
 * badge is only a QR of a code, never a credential on its own — scanning one
 * still asks for the PIN.
 */
export const factoryStaff = pgTable(
  "factory_staff",
  {
    userId: text("user_id").primaryKey().references(() => users.id, { onDelete: "cascade" }),
    /** head | mixing | filling | packing | dispatch | qc | lots | reach */
    area: text("area").notNull(),
    /**
     * Every department they work in — `area` is the first of these, their
     * home department. A worker may do the jobs of any of them; the phone
     * switches between them.
     */
    areas: text("areas").array().notNull().default(sql`'{}'::text[]`),
    /** "Machine operator", "Helper" — the words under their name. */
    roleLabel: text("role_label"),
    badgeCode: text("badge_code").unique(),
    pinHash: text("pin_hash"),
    /**
     * Wrong PINs in a row. At `FACTORY_PIN_TRIES` the PIN stops working and
     * only an SMS code gets the person in; setting a new PIN clears it.
     */
    pinFailures: integer("pin_failures").notNull().default(0),
    /** en | hi | mr */
    lang: text("lang").notNull().default("en"),
    /** False until HR has confirmed the name and role (PRD §5.1). */
    hrConfirmed: boolean("hr_confirmed").notNull().default(true),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check("factory_staff_area_check", sql`${t.area} in ('head', 'mixing', 'filling', 'packing', 'dispatch', 'qc', 'lots', 'reach')`),
    check("factory_staff_areas_check", sql`${t.areas} <@ ARRAY['head','mixing','filling','packing','dispatch','qc','lots','reach']::text[] AND cardinality(${t.areas}) > 0 AND ${t.area} = ANY(${t.areas})`),
    check("factory_staff_lang_check", sql`${t.lang} in ('en', 'hi', 'mr')`),
  ],
);

/** The standing team of each process — what a new task starts with, and what the Production Head changes. */
export const factoryTeamDefaults = pgTable(
  "factory_team_defaults",
  {
    proc: text("proc").notNull(),
    /** owner | operator | helper | verifier */
    role: text("role").notNull(),
    userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  },
  (t) => [
    primaryKey({ name: "factory_team_defaults_pk", columns: [t.proc, t.role, t.userId] }),
    check("factory_team_defaults_proc_check", sql`${t.proc} in ('mixing', 'filling', 'packing', 'dispatch')`),
    check("factory_team_defaults_role_check", sql`${t.role} in ('owner', 'operator', 'helper', 'verifier')`),
  ],
);

/**
 * One piece of assigned work. `item` is what it makes, in the process's own
 * terms: a formulation id (mixing), `<finished good id>:<litres>` (filling) or
 * a boxed product id (packing). Dispatch names the ERP order instead.
 * `out` is what the floor reported once the ERP accepted it — a summary for
 * the dashboard; the ERP documents named in it are the truth.
 */
export const factoryTasks = pgTable(
  "factory_tasks",
  {
    id: text("id").primaryKey(),
    proc: text("proc").notNull(),
    godownId: text("godown_id").notNull().references(() => erpGodowns.id),
    workDate: date("work_date").notNull(),
    /** "HH:MM", Asia/Kolkata */
    due: text("due").notNull(),
    /** ready | done | cancelled — blocked and waiting-to-send are derived. */
    status: text("status").notNull().default("ready"),
    item: text("item"),
    /** Mixing batches — 0.5 to 10 in quarters, so a fraction (`MIX_BATCH_STEP`). */
    batches: doublePrecision("batches"),
    target: integer("target"),
    sfgLot: text("sfg_lot"),
    orderNo: text("order_no"),
    out: jsonb("out"),
    doneAt: timestamp("done_at", { withTimezone: true }),
    createdById: text("created_by_id").references(() => users.id),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("factory_tasks_day_idx").on(t.godownId, t.workDate),
    uniqueIndex("factory_tasks_order_key").on(t.orderNo).where(sql`${t.proc} = 'dispatch' and ${t.status} <> 'cancelled'`),
    check("factory_tasks_proc_check", sql`${t.proc} in ('mixing', 'filling', 'packing', 'dispatch')`),
    check("factory_tasks_status_check", sql`${t.status} in ('ready', 'done', 'cancelled')`),
  ],
);

/**
 * Who is on a job, by role — responsibility kept apart from participation
 * (PRD §5): one owner, one operator, any number of helpers, an optional
 * verifier. The person who pressed Send is `factory_submissions.user_id`,
 * never assumed to be any of these.
 */
export const factoryTaskMembers = pgTable(
  "factory_task_members",
  {
    taskId: text("task_id").notNull().references(() => factoryTasks.id, { onDelete: "cascade" }),
    userId: text("user_id").notNull().references(() => users.id),
    role: text("role").notNull(),
    assignedById: text("assigned_by_id").references(() => users.id),
    assignedAt: timestamp("assigned_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: "factory_task_members_pk", columns: [t.taskId, t.userId, t.role] }),
    check("factory_task_members_role_check", sql`${t.role} in ('owner', 'operator', 'helper', 'verifier')`),
  ],
);

/**
 * THE IDEMPOTENCY LEDGER. The phone mints `key` when a job is started and
 * sends it with every attempt; the first attempt claims the row and every
 * later one — a double tap, a retry after a dropped connection, the queue
 * draining after the app was killed — reads the stored result instead of
 * posting again. `progress` records each ERP document already written, so a
 * job that posts several (a packing count spanning two batches) resumes
 * rather than repeats.
 */
export const factorySubmissions = pgTable(
  "factory_submissions",
  {
    key: text("key").primaryKey(),
    taskId: text("task_id").notNull().references(() => factoryTasks.id),
    userId: text("user_id").notNull().references(() => users.id),
    payload: jsonb("payload").notNull(),
    /**
     * processing | done | failed | held. HELD is received but not in the ERP:
     * work sent from a phone's queue that the ERP refused (the stock moved
     * while the phone was offline, the job was closed meanwhile). The worker
     * is not handed an error for something that happened hours ago; the
     * Production Head is handed a review item to post or close.
     */
    status: text("status").notNull().default("processing"),
    progress: jsonb("progress").notNull().default([]),
    result: jsonb("result"),
    attempts: integer("attempts").notNull().default(1),
    /** When the phone saved it — differs from created_at for work sent from the queue. */
    savedAt: text("saved_at"),
    /** The build of the page that sent it — old phones keep sending for days after a deploy. */
    appBuild: text("app_build"),
    /** The payload's own shape version; `normalizeDraft` reads every one there has been. */
    schemaVersion: integer("schema_version").notNull().default(1),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
  },
  (t) => [
    index("factory_submissions_task_idx").on(t.taskId),
    check("factory_submissions_status_check", sql`${t.status} in ('processing', 'done', 'failed', 'held')`),
  ],
);

/**
 * A purchase requirement sent from the factory phone, by the key the phone
 * minted when it was started. The ERP has no idempotency of its own: a resend
 * after a dropped answer is answered from `result` rather than raising the
 * same requirement twice. `processing` holds the key while the first send runs.
 */
/**
 * One row per statement that wrote to a table the stock reads touch, added by
 * a trigger (`0269_erp_ledger_ticks.sql`) — never by the app. Its count and
 * highest id are the stamp `lib/erp/ledger-cache.ts` keeps a stock read under,
 * so a cached read is dropped the moment any committed write could have
 * changed it. Pruned nightly; pruning changes the stamp, which costs one
 * re-read and nothing else.
 */
export const erpLedgerTicks = pgTable("erp_ledger_ticks", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
  /** The table the write was to — so an order write does not throw away stock (`ledger-cache.ts`). Null on ticks from before 0289. */
  tbl: text("tbl"),
});

export const factoryRequirementSends = pgTable("factory_requirement_sends", {
  key: text("key").primaryKey(),
  userId: text("user_id").notNull().references(() => users.id),
  status: text("status").notNull().default("processing"),
  result: jsonb("result"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * EVERY FACTORY PHONE, AS IT LAST DESCRIBED ITSELF — the APK and the
 * over-the-air update it runs, the handset, its network, the work still
 * waiting on it and whether it may use the camera. Reported by the phone
 * every few minutes while somebody is signed in (`lib/factory/devices.ts`),
 * read by the Admin Console's Factory handsets page. `userId` is whoever was
 * signed in at the last report: a station phone is shared.
 */
export const factoryDevices = pgTable(
  "factory_devices",
  {
    /** Minted by the phone once and kept for the life of the install. */
    id: text("id").primaryKey(),
    userId: text("user_id").references(() => users.id, { onDelete: "set null" }),
    godownId: text("godown_id").references(() => erpGodowns.id),
    firstSeenAt: timestamp("first_seen_at", { withTimezone: true }).notNull().defaultNow(),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).notNull().defaultNow(),
    /** The APK's version — also the OTA runtime. */
    appVersion: text("app_version"),
    appBuild: text("app_build"),
    /** The over-the-air update it is running; null with `embedded` is the APK's own bundle. */
    updateId: text("update_id"),
    updateCreatedAt: timestamp("update_created_at", { withTimezone: true }),
    runtime: text("runtime"),
    channel: text("channel"),
    embedded: boolean("embedded"),
    os: text("os"),
    osVersion: text("os_version"),
    apiLevel: integer("api_level"),
    brand: text("brand"),
    manufacturer: text("manufacturer"),
    model: text("model"),
    /** wifi | cellular | none | … as the phone saw it. */
    network: text("network"),
    internet: boolean("internet"),
    /** Jobs waiting on the phone to be sent, and those the server held back. */
    queuePending: integer("queue_pending"),
    queueHeld: integer("queue_held"),
    queueOldestAt: timestamp("queue_oldest_at", { withTimezone: true }),
    /** granted | denied | undetermined */
    camera: text("camera"),
    /** "360x780" in layout points. */
    screen: text("screen"),
    /** Android's font size setting, as a percentage — large text breaks layouts. */
    fontScalePct: integer("font_scale_pct"),
    /** The phone's clock minus the server's at the report, in milliseconds. */
    clockSkewMs: integer("clock_skew_ms"),
    lang: text("lang"),
    /** Expo's push address for this install, for whoever is signed in on it now (`lib/factory/push.ts`). */
    pushToken: text("push_token"),
    /** The ticket of the last message sent to it: its receipt is the only place a dead address is reported. */
    pushTicket: text("push_ticket"),
  },
  (t) => [
    index("factory_devices_user_idx").on(t.userId),
    index("factory_devices_seen_idx").on(t.lastSeenAt),
    index("factory_devices_push_idx").on(t.userId).where(sql`${t.pushToken} is not null`),
  ],
);

/**
 * Every loading scan the server received from a phone, kept BEFORE it is
 * judged (`lib/factory/scan-batch.ts`). The id is the phone's own, so a resend
 * is answered from `result` instead of being judged twice, and a scan that
 * reached prod stays on record even when judging it threw. A log, never a
 * ledger: the box on the lorry is still the ERP's scan row.
 *
 * received → accepted | repeat | refused | error; `not_judged` is a scan that
 * came in behind a refusal, which the phone tells the loader to scan again.
 */
export const factoryScanEvents = pgTable(
  "factory_scan_events",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    godownId: text("godown_id").notNull().references(() => erpGodowns.id),
    lorryKey: text("lorry_key").notNull(),
    taskId: text("task_id"),
    code: text("code").notNull(),
    /** The half of a box-and-sticker pair this scan was judged with. */
    held: text("held"),
    /** The phone's clock when the label was read — what it said, not what is true. */
    scannedAt: timestamp("scanned_at", { withTimezone: true }),
    receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
    judgedAt: timestamp("judged_at", { withTimezone: true }),
    status: text("status").notNull().default("received"),
    result: jsonb("result"),
    error: text("error"),
    /** How long the server took to judge it. */
    judgeMs: integer("judge_ms"),
    /** How long the loader waited, label read to answer shown — the phone's measure, sent with its next batch. */
    waitMs: integer("wait_ms"),
    appBuild: text("app_build"),
    /** What the phone's own judgement said (`lorry-judge.ts`), sent beside the scan — shadow mode. */
    localResult: text("local_result"),
    localLine: text("local_line"),
    localWhy: text("local_why"),
    /** Microseconds the phone took to judge it. */
    localUs: integer("local_us"),
    /** When the loading pack the phone judged against was read on the server. */
    packAt: timestamp("pack_at", { withTimezone: true }),
    /** The line the server put an accepted box on. */
    serverLine: text("server_line"),
    /** Whether the two agreed; null where the phone could not judge. */
    agree: boolean("agree"),
  },
  (t) => [
    index("factory_scan_events_lorry_idx").on(t.godownId, t.lorryKey, t.receivedAt),
    index("factory_scan_events_open_idx").on(t.receivedAt).where(sql`${t.status} in ('received', 'error')`),
    index("factory_scan_events_disagree_idx").on(t.receivedAt).where(sql`${t.agree} = false`),
    check("factory_scan_events_status_check", sql`${t.status} in ('received', 'accepted', 'repeat', 'refused', 'not_judged', 'error')`),
  ],
);

/**
 * What the app could not accept on its own: output outside the limit, a lot
 * picked by photo, a correction asked for, a job saved with nobody helping, a
 * problem reported before starting. Closed with a decision AND a reason, and
 * never deleted.
 */
/**
 * 0410 — "I am at the godown but the phone says I'm not": a loader's ask from
 * the factory app's Reached transporter, with where the phone was. It waits on
 * Logistics → To transporter, which moves the pin there and marks the bills, or
 * marks them without moving it, or sets it aside. One open ask per transporter
 * per person: asking again replaces the position and the bills.
 */
export const factoryReachRequests = pgTable(
  "factory_reach_requests",
  {
    id: text("id").primaryKey(),
    /** The transporter as the bills name it (lower-cased key), and its master row where one exists. */
    transporterKey: text("transporter_key").notNull(),
    transporterName: text("transporter_name").notNull(),
    transporterId: text("transporter_id").references(() => erpTransporters.id, { onDelete: "set null" }),
    /** The godown the loader says they are at — not a foreign key, for the reason on `atTransportGodownId`. Null: one with no row yet. */
    godownId: text("godown_id"),
    transportIds: text("transport_ids").array().notNull(),
    lat: doublePrecision("lat").notNull(),
    lng: doublePrecision("lng").notNull(),
    accuracyM: doublePrecision("accuracy_m").notNull(),
    /** From the nearest pinned godown when there was one. */
    distanceM: integer("distance_m"),
    note: text("note"),
    /** open | done | dismissed. */
    status: text("status").notNull().default("open"),
    byId: text("by_id").notNull().references(() => users.id),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
    decidedById: text("decided_by_id").references(() => users.id),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    /** pin_and_mark | mark | dismiss. */
    decision: text("decision"),
  },
  (t) => [
    index("factory_reach_requests_open_idx").on(t.status, t.at),
    uniqueIndex("factory_reach_requests_one_open_key").on(t.transporterKey, t.byId).where(sql`${t.status} = 'open'`),
    check("factory_reach_requests_status_check", sql`${t.status} in ('open', 'done', 'dismissed')`),
  ],
);

export const factoryReviews = pgTable(
  "factory_reviews",
  {
    id: text("id").primaryKey(),
    /** tolerance | manual | correction | attribution | issue | unposted */
    kind: text("kind").notNull(),
    taskId: text("task_id").notNull().references(() => factoryTasks.id),
    title: text("title").notNull(),
    body: text("body").notNull(),
    meta: text("meta").notNull(),
    /** For a correction: the change asked for, applied only on approval. */
    change: jsonb("change"),
    status: text("status").notNull().default("open"),
    decision: text("decision"),
    reason: text("reason"),
    decidedById: text("decided_by_id").references(() => users.id),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    createdById: text("created_by_id").references(() => users.id),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("factory_reviews_open_idx").on(t.status),
    check("factory_reviews_kind_check", sql`${t.kind} in ('tolerance', 'manual', 'correction', 'attribution', 'issue', 'unposted')`),
    check("factory_reviews_status_check", sql`${t.status} in ('open', 'closed')`),
  ],
);

/** A machine stop, with its reason and minutes, as the team recorded it on the job. */
export const factoryDowntime = pgTable(
  "factory_downtime",
  {
    id: text("id").primaryKey(),
    taskId: text("task_id").notNull().references(() => factoryTasks.id),
    godownId: text("godown_id").notNull().references(() => erpGodowns.id),
    proc: text("proc").notNull(),
    reason: text("reason").notNull(),
    minutes: integer("minutes").notNull(),
    recordedById: text("recorded_by_id").references(() => users.id),
    recordedAt: timestamp("recorded_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("factory_downtime_at_idx").on(t.godownId, t.recordedAt), check("factory_downtime_minutes_check", sql`${t.minutes} > 0`)],
);

/* ---- ERP material returns (0258) ------------------------------------------
 * Financial documents adjust the ledger; physical transactions adjust stock.
 * A debit note and a credit note move no stock. A confirmed goods return
 * outward is an OUTFLOW of its raw-material lot (read by `rmLots`), and a
 * customer return sits in quarantine — on its own record, outside every
 * saleable stock — until QC disposes of it into the existing FG, SFG and
 * scrap ledgers or to waste.
 * ------------------------------------------------------------------------- */

/** A purchase return against one GRN lot of the purchase register. */
export const erpPurchaseReturns = pgTable(
  "erp_purchase_returns",
  {
    id: text("id").primaryKey(),
    returnNo: integer("return_no").notNull(),
    returnDate: date("return_date").notNull(),
    purchaseId: text("purchase_id")
      .notNull()
      .references(() => erpPurchases.id),
    supplierId: text("supplier_id")
      .notNull()
      .references(() => erpSuppliers.id),
    rawMaterialId: text("raw_material_id")
      .notNull()
      .references(() => erpRawMaterials.id),
    lotNo: text("lot_no").notNull(),
    prNumber: integer("pr_number").notNull(),
    /** In the lot's purchase unit (Kg | Litre | Pcs). */
    quantity: erpQty("quantity").notNull(),
    unit: text("unit").notNull(),
    /** The same quantity in the stock ledger's unit (litres or pieces). */
    stockQty: erpQty("stock_qty").notNull(),
    ratePaise: bigint("rate_paise", { mode: "number" }),
    gstBp: integer("gst_bp").notNull().default(1800),
    amountPaise: bigint("amount_paise", { mode: "number" }),
    taxPaise: bigint("tax_paise", { mode: "number" }),
    totalPaise: bigint("total_paise", { mode: "number" }),
    /** quality_defect | damaged | wrong_material | wrong_spec | other. */
    reasonCode: text("reason_code").notNull(),
    remarks: text("remarks"),
    /** pending | approved | rejected | cancelled. */
    status: text("status").notNull().default("pending"),
    /** Above `erp.returns.ownerApprovalPaise`: the owner approves it as well. */
    needsOwner: boolean("needs_owner").notNull().default(false),
    approvedById: text("approved_by_id").references(() => users.id),
    approvedAt: timestamp("approved_at", { withTimezone: true }),
    ownerApprovedById: text("owner_approved_by_id").references(() => users.id),
    ownerApprovedAt: timestamp("owner_approved_at", { withTimezone: true }),
    decisionNote: text("decision_note"),
    cancelReason: text("cancel_reason"),
    cancelledById: text("cancelled_by_id").references(() => users.id),
    cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    createdById: text("created_by_id").references(() => users.id),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("erp_purchase_returns_no_key").on(t.returnNo),
    index("erp_purchase_returns_lot_idx").on(t.purchaseId),
    check("erp_purchase_returns_qty_check", sql`${t.quantity} > 0 AND ${t.stockQty} > 0`),
    check("erp_purchase_returns_status_check", sql`${t.status} in ('pending', 'approved', 'rejected', 'cancelled')`),
    check("erp_purchase_returns_reason_check", sql`${t.reasonCode} in ('quality_defect', 'damaged', 'wrong_material', 'wrong_spec', 'other')`),
  ],
);

/** The debit note an approved purchase return generates. Moves no stock. */
export const erpDebitNotes = pgTable(
  "erp_debit_notes",
  {
    id: text("id").primaryKey(),
    noteNo: integer("note_no").notNull(),
    noteDate: date("note_date").notNull(),
    purchaseReturnId: text("purchase_return_id")
      .notNull()
      .references(() => erpPurchaseReturns.id),
    supplierId: text("supplier_id")
      .notNull()
      .references(() => erpSuppliers.id),
    purchaseId: text("purchase_id")
      .notNull()
      .references(() => erpPurchases.id),
    prNumber: integer("pr_number").notNull(),
    /** The supplier's bill (the purchase invoice) the lot came on. */
    billNumber: text("bill_number"),
    lotNo: text("lot_no").notNull(),
    rawMaterialId: text("raw_material_id")
      .notNull()
      .references(() => erpRawMaterials.id),
    quantity: erpQty("quantity").notNull(),
    unit: text("unit").notNull(),
    ratePaise: bigint("rate_paise", { mode: "number" }).notNull(),
    gstBp: integer("gst_bp").notNull(),
    amountPaise: bigint("amount_paise", { mode: "number" }).notNull(),
    taxPaise: bigint("tax_paise", { mode: "number" }).notNull(),
    totalPaise: bigint("total_paise", { mode: "number" }).notNull(),
    reasonCode: text("reason_code").notNull(),
    /** issued | cancelled. */
    status: text("status").notNull().default("issued"),
    cancelReason: text("cancel_reason"),
    cancelledById: text("cancelled_by_id").references(() => users.id),
    cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    createdById: text("created_by_id").references(() => users.id),
  },
  (t) => [
    uniqueIndex("erp_debit_notes_no_key").on(t.noteNo),
    uniqueIndex("erp_debit_notes_live_key").on(t.purchaseReturnId).where(sql`${t.status} = 'issued'`),
    check("erp_debit_notes_status_check", sql`${t.status} in ('issued', 'cancelled')`),
    check("erp_debit_notes_total_check", sql`${t.totalPaise} > 0`),
  ],
);

/** The physical return to the vendor. Stock leaves only when it is CONFIRMED. */
export const erpReturnOutwards = pgTable(
  "erp_return_outwards",
  {
    id: text("id").primaryKey(),
    outwardNo: integer("outward_no").notNull(),
    purchaseReturnId: text("purchase_return_id")
      .notNull()
      .references(() => erpPurchaseReturns.id),
    supplierId: text("supplier_id")
      .notNull()
      .references(() => erpSuppliers.id),
    rawMaterialId: text("raw_material_id")
      .notNull()
      .references(() => erpRawMaterials.id),
    lotNo: text("lot_no").notNull(),
    godownId: text("godown_id")
      .notNull()
      .references(() => erpGodowns.id),
    quantity: erpQty("quantity").notNull(),
    unit: text("unit").notNull(),
    stockQty: erpQty("stock_qty").notNull(),
    packing: text("packing"),
    transporter: text("transporter"),
    vehicleNo: text("vehicle_no"),
    lrNo: text("lr_no"),
    dispatchDate: date("dispatch_date").notNull(),
    note: text("note"),
    /** draft | confirmed | cancelled. */
    status: text("status").notNull().default("draft"),
    confirmedById: text("confirmed_by_id").references(() => users.id),
    confirmedAt: timestamp("confirmed_at", { withTimezone: true }),
    cancelReason: text("cancel_reason"),
    cancelledById: text("cancelled_by_id").references(() => users.id),
    cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    createdById: text("created_by_id").references(() => users.id),
  },
  (t) => [
    uniqueIndex("erp_return_outwards_no_key").on(t.outwardNo),
    uniqueIndex("erp_return_outwards_live_key").on(t.purchaseReturnId).where(sql`${t.status} <> 'cancelled'`),
    index("erp_return_outwards_lot_idx").on(t.lotNo, t.godownId),
    check("erp_return_outwards_status_check", sql`${t.status} in ('draft', 'confirmed', 'cancelled')`),
    check("erp_return_outwards_qty_check", sql`${t.stockQty} > 0`),
  ],
);

/** A customer's return against one dispatched order line and the lot that went on it. */
export const erpCustomerReturns = pgTable(
  "erp_customer_returns",
  {
    id: text("id").primaryKey(),
    returnNo: integer("return_no").notNull(),
    returnDate: date("return_date").notNull(),
    customerId: text("customer_id")
      .notNull()
      .references(() => customers.id),
    orderId: text("order_id")
      .notNull()
      .references(() => erpOrders.id),
    /**
     * The allocation the lot left on. Null for a line that went out with no lot
     * allocated (Taken Order history, stock dispatched before batch codes): the
     * lot is then the batch read off the returned cans' label.
     */
    batchCodeId: text("batch_code_id").references(() => erpBatchCodes.id),
    skuId: text("sku_id")
      .notNull()
      .references(() => products.id),
    finishedGoodId: text("finished_good_id").references(() => finishedGoods.id),
    /** fg (cans) | pack (boxes) — the unit the lot was allocated in. */
    lotFrom: text("lot_from").notNull(),
    lotCode: text("lot_code").notNull(),
    quantity: erpQty("quantity").notNull(),
    /** Cans | Boxes. */
    unit: text("unit").notNull(),
    litres: erpQty("litres").notNull(),
    ratePaise: bigint("rate_paise", { mode: "number" }),
    discountBp: integer("discount_bp"),
    gstBp: integer("gst_bp").notNull().default(1800),
    totalPaise: bigint("total_paise", { mode: "number" }),
    reasonCode: text("reason_code").notNull(),
    customerRemarks: text("customer_remarks"),
    transporter: text("transporter"),
    vehicleNo: text("vehicle_no"),
    lrNo: text("lr_no"),
    /** open | rejected | cancelled — the stage is derived from what was received and decided. */
    status: text("status").notNull().default("open"),
    receivedQty: erpQty("received_qty"),
    receivedGodownId: text("received_godown_id").references(() => erpGodowns.id),
    receivedById: text("received_by_id").references(() => users.id),
    receivedAt: timestamp("received_at", { withTimezone: true }),
    needsOwner: boolean("needs_owner").notNull().default(false),
    approvedById: text("approved_by_id").references(() => users.id),
    approvedAt: timestamp("approved_at", { withTimezone: true }),
    ownerApprovedById: text("owner_approved_by_id").references(() => users.id),
    ownerApprovedAt: timestamp("owner_approved_at", { withTimezone: true }),
    /** The complaint that carries the credit note to Accounts. */
    complaintId: text("complaint_id").references(() => complaints.id),
    decisionNote: text("decision_note"),
    cancelReason: text("cancel_reason"),
    cancelledById: text("cancelled_by_id").references(() => users.id),
    cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    createdById: text("created_by_id").references(() => users.id),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("erp_customer_returns_no_key").on(t.returnNo),
    index("erp_customer_returns_order_idx").on(t.orderId),
    index("erp_customer_returns_lot_idx").on(t.lotFrom, t.lotCode),
    check("erp_customer_returns_qty_check", sql`${t.quantity} > 0`),
    check("erp_customer_returns_received_check", sql`${t.receivedQty} is null or (${t.receivedQty} > 0 and ${t.receivedQty} <= ${t.quantity})`),
    check("erp_customer_returns_status_check", sql`${t.status} in ('open', 'rejected', 'cancelled')`),
    check("erp_customer_returns_lot_check", sql`${t.lotFrom} in ('fg', 'pack')`),
    check("erp_customer_returns_reason_check", sql`${t.reasonCode} in ('quality_defect', 'damaged', 'wrong_product', 'wrong_spec', 'excess', 'other')`),
  ],
);

/** QC's decision on part (or all) of a customer return. Reversed, never deleted. */
export const erpReturnDispositions = pgTable(
  "erp_return_dispositions",
  {
    id: text("id").primaryKey(),
    customerReturnId: text("customer_return_id")
      .notNull()
      .references(() => erpCustomerReturns.id),
    /** reuse | rework | scrap | waste. */
    kind: text("kind").notNull(),
    /** In the return's unit (cans or boxes). */
    quantity: erpQty("quantity").notNull(),
    litres: erpQty("litres").notNull(),
    godownId: text("godown_id").references(() => erpGodowns.id),
    scrapKg: erpQty("scrap_kg"),
    scrapEntryId: text("scrap_entry_id").references(() => erpScrapEntries.id),
    note: text("note"),
    /** active | reversed. */
    status: text("status").notNull().default("active"),
    decidedById: text("decided_by_id").references(() => users.id),
    decidedAt: timestamp("decided_at", { withTimezone: true }).notNull().defaultNow(),
    reverseReason: text("reverse_reason"),
    reversedById: text("reversed_by_id").references(() => users.id),
    reversedAt: timestamp("reversed_at", { withTimezone: true }),
  },
  (t) => [
    index("erp_return_dispositions_return_idx").on(t.customerReturnId),
    check("erp_return_dispositions_kind_check", sql`${t.kind} in ('reuse', 'rework', 'scrap', 'waste')`),
    check("erp_return_dispositions_status_check", sql`${t.status} in ('active', 'reversed')`),
    check("erp_return_dispositions_qty_check", sql`${t.quantity} > 0`),
  ],
);

/** Returned liquid reworked through the existing SFG process. Completing it posts its own SFG lot. */
export const erpReworkOrders = pgTable(
  "erp_rework_orders",
  {
    id: text("id").primaryKey(),
    reworkNo: integer("rework_no").notNull(),
    dispositionId: text("disposition_id")
      .notNull()
      .references(() => erpReturnDispositions.id),
    customerReturnId: text("customer_return_id")
      .notNull()
      .references(() => erpCustomerReturns.id),
    formulationId: text("formulation_id")
      .notNull()
      .references(() => productFormulations.id),
    godownId: text("godown_id")
      .notNull()
      .references(() => erpGodowns.id),
    inputLitres: erpQty("input_litres").notNull(),
    outputLitres: erpQty("output_litres"),
    lossLitres: erpQty("loss_litres"),
    sfgLotCode: text("sfg_lot_code").notNull(),
    operator: text("operator"),
    reworkDate: date("rework_date"),
    note: text("note"),
    /** open | completed | cancelled. */
    status: text("status").notNull().default("open"),
    completedById: text("completed_by_id").references(() => users.id),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    cancelReason: text("cancel_reason"),
    cancelledById: text("cancelled_by_id").references(() => users.id),
    cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    createdById: text("created_by_id").references(() => users.id),
  },
  (t) => [
    uniqueIndex("erp_rework_orders_no_key").on(t.reworkNo),
    uniqueIndex("erp_rework_orders_lot_key").on(t.sfgLotCode),
    check("erp_rework_orders_status_check", sql`${t.status} in ('open', 'completed', 'cancelled')`),
    check("erp_rework_orders_output_check", sql`${t.outputLitres} is null or (${t.outputLitres} >= 0 and ${t.outputLitres} <= ${t.inputLitres})`),
  ],
);

/** Returned material that can be neither reused nor sold as scrap, and its disposal. */
export const erpWasteDisposals = pgTable(
  "erp_waste_disposals",
  {
    id: text("id").primaryKey(),
    wasteNo: integer("waste_no").notNull(),
    dispositionId: text("disposition_id")
      .notNull()
      .references(() => erpReturnDispositions.id),
    customerReturnId: text("customer_return_id")
      .notNull()
      .references(() => erpCustomerReturns.id),
    litres: erpQty("litres").notNull(),
    reason: text("reason").notNull(),
    /** pending | disposed | cancelled. */
    status: text("status").notNull().default("pending"),
    disposalDate: date("disposal_date"),
    method: text("method"),
    responsible: text("responsible"),
    agency: text("agency"),
    costPaise: bigint("cost_paise", { mode: "number" }),
    note: text("note"),
    disposedById: text("disposed_by_id").references(() => users.id),
    disposedAt: timestamp("disposed_at", { withTimezone: true }),
    cancelReason: text("cancel_reason"),
    cancelledById: text("cancelled_by_id").references(() => users.id),
    cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    createdById: text("created_by_id").references(() => users.id),
  },
  (t) => [
    uniqueIndex("erp_waste_disposals_no_key").on(t.wasteNo),
    check("erp_waste_disposals_status_check", sql`${t.status} in ('pending', 'disposed', 'cancelled')`),
    check("erp_waste_disposals_cost_check", sql`${t.costPaise} is null or ${t.costPaise} >= 0`),
  ],
);

/* ---------------------------------------------------------------------------
 * THE WEBSITE CMS (migration 0267).
 *
 * `website_content` holds every editable piece of mahekindia.com. Two copies
 * of each: `data`, the working copy the editor shows and a preview renders, and
 * `published_data`, the snapshot the public site reads — written only by a
 * publish. `version` counts saves; `published_version` is the save that went
 * live, so "unpublished changes" is a comparison of two integers.
 *
 * Read `lib/website-cms/` for the rules. The schema only enforces what cannot
 * be allowed to drift: a row is `published` exactly when it has a snapshot.
 * ------------------------------------------------------------------------- */

export const websiteContentStateEnum = pgEnum("website_content_state", ["draft", "published", "archived"]);

export const websiteContent = pgTable(
  "website_content",
  {
    id: text("id").primaryKey(),
    /** `product`, `industry`, `gallery`, `job`, `testimonial`, `milestone`, `page`, `seo`, `navigation`, `settings`. */
    kind: text("kind").notNull(),
    /** Identity inside the kind: a product's web address, a page key, a path for SEO, `site` for the one-row kinds. */
    slug: text("slug").notNull(),
    sort: integer("sort").notNull().default(0),
    state: websiteContentStateEnum("state").notNull().default("draft"),
    /** The working copy. Shape per kind is `lib/website-cms/kinds.ts`. */
    data: jsonb("data").$type<Record<string, unknown>>().notNull(),
    /** What is live. Non-null exactly when `state = 'published'`. */
    publishedData: jsonb("published_data").$type<Record<string, unknown>>(),
    version: integer("version").notNull().default(1),
    publishedVersion: integer("published_version"),
    /** The position this row has on the LIVE site. Copied from `sort` when its list is published, so reordering in the editor changes nothing live until then. */
    publishedSort: integer("published_sort"),
    publishedAt: timestamp("published_at", { withTimezone: true }),
    publishedById: text("published_by_id").references(() => users.id),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    createdById: text("created_by_id").references(() => users.id),
    updatedById: text("updated_by_id").references(() => users.id),
  },
  (t) => [
    uniqueIndex("website_content_kind_slug_key").on(t.kind, t.slug),
    index("website_content_kind_state_sort_idx").on(t.kind, t.state, t.sort),
    check(
      "website_content_live_has_snapshot",
      sql`(${t.state} = 'published') = (${t.publishedData} is not null)`,
    ),
  ],
);

export const websiteMedia = pgTable(
  "website_media",
  {
    id: text("id").primaryKey(),
    /** `upload` — bytes in the file store, served at `/cms-media/<id>/<filename>`; `site` — a file already inside the website's own image. */
    source: text("source").notNull(),
    filename: text("filename").notNull(),
    contentType: text("content_type").notNull(),
    sizeBytes: integer("size_bytes").notNull().default(0),
    contentHash: text("content_hash"),
    storedRef: text("stored_ref"),
    sitePath: text("site_path"),
    alt: text("alt").notNull().default(""),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    uploadedById: text("uploaded_by_id").references(() => users.id),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    deletedById: text("deleted_by_id").references(() => users.id),
  },
  (t) => [
    uniqueIndex("website_media_site_path_key").on(t.sitePath).where(sql`${t.sitePath} is not null`),
    index("website_media_created_idx").on(t.createdAt),
    check("website_media_source_check", sql`${t.source} in ('upload', 'site')`),
    check(
      "website_media_where_check",
      sql`(${t.source} = 'upload' and ${t.storedRef} is not null) or (${t.source} = 'site' and ${t.sitePath} is not null)`,
    ),
  ],
);

export const websitePublishLog = pgTable(
  "website_publish_log",
  {
    id: text("id").primaryKey(),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
    actorId: text("actor_id").references(() => users.id),
    /** `save`, `publish`, `unpublish`, `archive`, `restore`, `discard`, `delete`, `reorder`, `import`, `refresh`, `media-upload`, `media-delete`. */
    action: text("action").notNull(),
    kind: text("kind"),
    slug: text("slug"),
    contentId: text("content_id"),
    ok: boolean("ok").notNull().default(true),
    detail: text("detail"),
  },
  (t) => [index("website_publish_log_at_idx").on(t.at)],
);

/* ---------------------------------------------------------------------------
 * THE WEBSITE REVIEW WORKFLOW — see drizzle/0274_website_review_workflow.sql and
 * lib/website-cms/review-status.ts, which states the allowed values once. Text
 * columns with CHECK constraints rather than enums, for the reason the
 * migration gives.
 * ------------------------------------------------------------------------- */

export const websiteAssignment = pgTable(
  "website_assignment",
  {
    id: text("id").primaryKey(),
    employeeId: text("employee_id").notNull().references(() => users.id),
    /** A content kind, or `media`. */
    kind: text("kind").notNull(),
    /** Null = every item of the kind — also the only scope that covers an item not yet created. */
    contentId: text("content_id").references(() => websiteContent.id, { onDelete: "cascade" }),
    scopeNote: text("scope_note"),
    assignedById: text("assigned_by_id").notNull().references(() => users.id),
    assignedAt: timestamp("assigned_at", { withTimezone: true }).notNull().defaultNow(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    revokedById: text("revoked_by_id").references(() => users.id),
  },
  (t) => [
    uniqueIndex("website_assignment_active_key")
      .on(t.employeeId, t.kind, sql`coalesce(${t.contentId}, '')`)
      .where(sql`${t.revokedAt} is null`),
    index("website_assignment_employee_idx").on(t.employeeId),
    index("website_assignment_content_idx").on(t.contentId),
    check(
      "website_assignment_kind_check",
      sql`${t.kind} in ('product', 'industry', 'gallery', 'job', 'testimonial', 'milestone', 'page', 'seo', 'navigation', 'settings', 'media')`,
    ),
    check("website_assignment_revoked_pair", sql`(${t.revokedAt} is null) = (${t.revokedById} is null)`),
  ],
);

export const websiteChangeRequest = pgTable(
  "website_change_request",
  {
    id: text("id").primaryKey(),
    submitterId: text("submitter_id").notNull().references(() => users.id),
    /** `submitted`, `approved`, `rejected`, `revoked`, `expired`, `stale`, `published`, `withdrawn`. */
    status: text("status").notNull().default("submitted"),
    submittedAt: timestamp("submitted_at", { withTimezone: true }).notNull().defaultNow(),
    note: text("note"),
    reviewerId: text("reviewer_id").references(() => users.id),
    reviewedAt: timestamp("reviewed_at", { withTimezone: true }),
    rejectReason: text("reject_reason"),
    approvedAt: timestamp("approved_at", { withTimezone: true }),
    approvalExpiresAt: timestamp("approval_expires_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    revokedById: text("revoked_by_id").references(() => users.id),
    publishedAt: timestamp("published_at", { withTimezone: true }),
    publishedById: text("published_by_id").references(() => users.id),
    resubmissionOf: text("resubmission_of").references((): AnyPgColumn => websiteChangeRequest.id),
  },
  (t) => [
    index("website_change_request_status_idx").on(t.status, t.submittedAt),
    index("website_change_request_submitter_idx").on(t.submitterId, t.submittedAt),
    check(
      "website_change_request_status_check",
      sql`${t.status} in ('submitted', 'approved', 'rejected', 'revoked', 'expired', 'stale', 'published', 'withdrawn')`,
    ),
    check("website_change_request_not_self_reviewed", sql`${t.reviewerId} is null or ${t.reviewerId} <> ${t.submitterId}`),
    check(
      "website_change_request_reject_has_reason",
      sql`${t.status} <> 'rejected' or length(btrim(coalesce(${t.rejectReason}, ''))) > 0`,
    ),
    check(
      "website_change_request_approved_has_expiry",
      sql`${t.status} <> 'approved' or (${t.reviewerId} is not null and ${t.approvedAt} is not null and ${t.approvalExpiresAt} is not null)`,
    ),
    check(
      "website_change_request_published_has_stamp",
      sql`${t.status} <> 'published' or (${t.publishedAt} is not null and ${t.publishedById} is not null)`,
    ),
  ],
);

export const websiteChangeItem = pgTable(
  "website_change_item",
  {
    id: text("id").primaryKey(),
    requestId: text("request_id").notNull().references(() => websiteChangeRequest.id, { onDelete: "cascade" }),
    /** No foreign key: a request is history and outlives a draft that was later deleted. */
    contentId: text("content_id").notNull(),
    kind: text("kind").notNull(),
    slug: text("slug").notNull(),
    /** `add` (not live when submitted) or `edit`. There is no `remove` in v1. */
    action: text("action").notNull(),
    baseVersion: integer("base_version"),
    /** What was live when it was submitted. Null for an `add`. */
    baseData: jsonb("base_data").$type<Record<string, unknown>>(),
    /** The exact working copy at submission. */
    proposedData: jsonb("proposed_data").$type<Record<string, unknown>>().notNull(),
    /** sha256 of the stable-key-sorted JSON of `proposedData`. */
    proposedHash: text("proposed_hash").notNull(),
    submittedVersion: integer("submitted_version").notNull(),
    mediaBefore: jsonb("media_before").$type<string[]>().notNull().default(sql`'[]'::jsonb`),
    mediaAfter: jsonb("media_after").$type<string[]>().notNull().default(sql`'[]'::jsonb`),
    /** `contentId` while the request is open, else null — what the unique index below hangs on. */
    openContentId: text("open_content_id"),
  },
  (t) => [
    uniqueIndex("website_change_item_open_key").on(t.openContentId).where(sql`${t.openContentId} is not null`),
    uniqueIndex("website_change_item_request_content_key").on(t.requestId, t.contentId),
    index("website_change_item_content_idx").on(t.contentId),
    check("website_change_item_action_check", sql`${t.action} in ('add', 'edit')`),
    check(
      "website_change_item_kind_check",
      sql`${t.kind} in ('product', 'industry', 'gallery', 'job', 'testimonial', 'milestone', 'page', 'seo', 'navigation', 'settings')`,
    ),
    check("website_change_item_hash_check", sql`length(${t.proposedHash}) = 64`),
    check("website_change_item_add_has_no_base", sql`(${t.action} = 'add') = (${t.baseData} is null)`),
  ],
);

export const websiteReviewSetting = pgTable(
  "website_review_setting",
  {
    /** Always `site`. */
    id: text("id").primaryKey(),
    enforceAssignments: boolean("enforce_assignments").notNull().default(false),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    updatedById: text("updated_by_id").references(() => users.id),
  },
  (t) => [check("website_review_setting_single_row", sql`${t.id} = 'site'`)],
);

export type WebsiteAssignmentRow = typeof websiteAssignment.$inferSelect;
export type WebsiteChangeRequestRow = typeof websiteChangeRequest.$inferSelect;
export type WebsiteChangeItemRow = typeof websiteChangeItem.$inferSelect;

export type WebsiteContentRow = typeof websiteContent.$inferSelect;
export type WebsiteMediaRow = typeof websiteMedia.$inferSelect;
export type WebsitePublishLogRow = typeof websitePublishLog.$inferSelect;

/* ---------------------------------------------------------------------------
 * THE QUOTATION MANAGER (ERP → Purchase → Quotation manager).
 *
 * The purchase desk's rate sheet, rebuilt as a grid: a ROW is one quotation —
 * a date and a party — and a COLUMN is one thing quoted for (pack, material,
 * brand), or a text column such as the broker. Both are rows of their own so
 * a person adds, renames, reorders and removes them from the screen; nothing
 * about the sheet's shape is in code. A cell is one value and, like the sheet,
 * a colour: `po` (PO made in Tally and mailed), `cancel` (PO / order
 * cancelled), `pickup` (material picked up by the transporter).
 *
 * A removed column is ARCHIVED, never dropped, so its cells come back with it;
 * a removed row is marked deleted for the same reason.
 * ------------------------------------------------------------------------- */
export const erpQuoteColumns = pgTable(
  "erp_quote_columns",
  {
    id: text("id").primaryKey(),
    position: integer("position").notNull(),
    /** The three header lines, top to bottom: pack, material, brand. */
    pack: text("pack").notNull().default(""),
    name: text("name").notNull().default(""),
    brand: text("brand").notNull().default(""),
    /** `rate` (a number, right-aligned) or `text`. */
    kind: text("kind").notNull().default("rate"),
    rawMaterialId: text("raw_material_id").references(() => erpRawMaterials.id),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("erp_quote_columns_position_idx").on(t.position),
    check("erp_quote_columns_kind_check", sql`${t.kind} in ('rate', 'text')`),
  ],
);

export const erpQuoteRows = pgTable(
  "erp_quote_rows",
  {
    id: text("id").primaryKey(),
    quoteDate: date("quote_date", { mode: "string" }).notNull(),
    /** The order rows were entered in: rows pasted together share a timestamp, never this. */
    seq: bigserial("seq", { mode: "number" }).notNull(),
    party: text("party").notNull().default(""),
    /** The purchase party the typed name matches, where one does exactly. */
    supplierId: text("supplier_id").references(() => erpSuppliers.id),
    /** The colour on the date and party cells: `po`, `cancel`, `pickup` or null. */
    status: text("status"),
    createdById: text("created_by_id").references(() => users.id),
    updatedById: text("updated_by_id").references(() => users.id),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (t) => [
    index("erp_quote_rows_date_idx").on(t.quoteDate),
    check("erp_quote_rows_status_check", sql`${t.status} is null or ${t.status} in ('po', 'cancel', 'pickup')`),
  ],
);

export const erpQuoteCells = pgTable(
  "erp_quote_cells",
  {
    rowId: text("row_id").notNull().references(() => erpQuoteRows.id, { onDelete: "cascade" }),
    columnId: text("column_id").notNull().references(() => erpQuoteColumns.id, { onDelete: "cascade" }),
    value: text("value").notNull().default(""),
    /** `ready` (grey: a manager chose this rate to buy), `po` (yellow: bought), `cancel` or `pickup`. */
    status: text("status"),
    /** The purchase, written by Purchase it: how many drums and the PO number. */
    drums: integer("drums"),
    poNo: text("po_no"),
    poById: text("po_by_id").references(() => users.id),
    poAt: timestamp("po_at", { withTimezone: true }),
    readyById: text("ready_by_id").references(() => users.id),
    readyAt: timestamp("ready_at", { withTimezone: true }),
    updatedById: text("updated_by_id").references(() => users.id),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.rowId, t.columnId] }),
    check("erp_quote_cells_status_check", sql`${t.status} is null or ${t.status} in ('ready', 'po', 'cancel', 'pickup')`),
  ],
);

export type ErpQuoteColumn = typeof erpQuoteColumns.$inferSelect;
export type ErpQuoteRow = typeof erpQuoteRows.$inferSelect;

/* ---------------------------------------------------------------------------
 * UNDER PROCESS — the Production Head's daily production plan.
 *
 * One plan per day (`plan_date` is unique); its lines are what the floor is
 * asked to make, fill and pack; every print is kept with a snapshot of the
 * lines as printed, which is how the next print knows what to underline. The
 * product's name and code are COPIED onto the line, so a past plan prints as
 * it was after a rename. Nothing here moves stock — SFG batches, FG filling
 * and packing batches remain where work is recorded.
 * ------------------------------------------------------------------------- */
export const erpProductionPlans = pgTable(
  "erp_production_plans",
  {
    id: text("id").primaryKey(),
    planNo: integer("plan_no").notNull(),
    planDate: date("plan_date").notNull(),
    /** Whose stock "current available" is read at: the creator's working godown. */
    godownId: text("godown_id").references(() => erpGodowns.id, { onDelete: "set null" }),
    createdById: text("created_by_id").references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedById: text("updated_by_id").references(() => users.id, { onDelete: "set null" }),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("erp_production_plans_no_key").on(t.planNo), uniqueIndex("erp_production_plans_date_key").on(t.planDate)],
);

export const erpProductionPlanLines = pgTable(
  "erp_production_plan_lines",
  {
    id: text("id").primaryKey(),
    planId: text("plan_id")
      .notNull()
      .references(() => erpProductionPlans.id, { onDelete: "cascade" }),
    /** `sfg` (a formulation), `loose` (a finished good), `packing` (a boxed SKU). */
    category: text("category").notNull(),
    /** The formulation, finished good or SKU id — null only where the product has since gone. */
    itemId: text("item_id"),
    productName: text("product_name").notNull(),
    productCode: text("product_code"),
    size: text("size"),
    quantity: doublePrecision("quantity").notNull(),
    unit: text("unit").notNull(),
    remarks: text("remarks"),
    /** `manual` (typed by the Production Head) or `order` (an Under Process order line, written by the sync). */
    source: text("source").notNull().default("manual"),
    /** For an order line: `category:item`, what the sync finds it by. */
    sourceKey: text("source_key"),
    /** For an order line: the order numbers behind it, "4023, 4027". */
    orderRefs: text("order_refs"),
    /** A base (SFG) line started ahead for orders not approved yet. */
    forExpected: boolean("for_expected").notNull().default(false),
    sort: integer("sort").notNull().default(0),
    createdById: text("created_by_id").references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedById: text("updated_by_id").references(() => users.id, { onDelete: "set null" }),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    /** Deleted, never removed: a deleted line already handed out is listed once on the next print. */
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    deletedById: text("deleted_by_id").references(() => users.id, { onDelete: "set null" }),
  },
  (t) => [
    index("erp_production_plan_lines_plan_idx").on(t.planId),
    check("erp_production_plan_lines_category_check", sql`${t.category} in ('sfg', 'loose', 'packing')`),
    check("erp_production_plan_lines_quantity_check", sql`${t.quantity} > 0`),
    uniqueIndex("erp_production_plan_lines_order_key").on(t.planId, t.sourceKey).where(sql`${t.source} = 'order'`),
  ],
);

/** One row per print: which print of the day, and the lines exactly as printed. */
export const erpProductionPlanPrints = pgTable(
  "erp_production_plan_prints",
  {
    id: text("id").primaryKey(),
    planId: text("plan_id")
      .notNull()
      .references(() => erpProductionPlans.id, { onDelete: "cascade" }),
    printNo: integer("print_no").notNull(),
    printedById: text("printed_by_id").references(() => users.id, { onDelete: "set null" }),
    printedAt: timestamp("printed_at", { withTimezone: true }).notNull().defaultNow(),
    lines: jsonb("lines").$type<PlanSnapshotLine[]>().notNull(),
    /** The "Expected · not approved yet" box as printed; null on a print before it existed. */
    expected: jsonb("expected").$type<PlanSnapshotExpected[]>(),
  },
  (t) => [uniqueIndex("erp_production_plan_prints_no_key").on(t.planId, t.printNo)],
);

export type PlanSnapshotLine = {
  id: string;
  category: string;
  productName: string;
  productCode: string | null;
  size: string | null;
  quantity: number;
  unit: string;
  remarks: string | null;
  /** The order numbers behind a line the orders put there; absent on a typed one. */
  orderRefs?: string | null;
  /** A base line made ahead for expected orders; absent on every other line. */
  forExpected?: boolean;
};

export type PlanSnapshotExpected = { productName: string; quantity: number; unit: string; mrp: number; accounts: number };

/* ---------------------------------------------------------------------------
 * TASKS — the central task app, and each app's "My tasks".
 *
 * A task belongs to ONE person (`assignee_id`) and names the app its work
 * happens in (`app`, an app id or `tasks` for a personal one), so the same row
 * shows in the Tasks app and in that app's own My tasks screen. Rules are pure
 * in lib/tasks/rules.ts; reads and writes in lib/tasks/service.ts.
 *
 * CLOSING IS AN ASSERTION WITH EVIDENCE. `closed_at`, `closed_by_id` and
 * `close_remark` are written together, in the close itself, and a check
 * constraint holds the three to the status — a task cannot read Done without
 * the remark somebody wrote when they closed it. Screenshots are attachments
 * with parent `task`; `proof_required` is the creator's decision that at least
 * one must be there, checked in `closeTask`.
 *
 * A TRANSFER IS A REQUEST UNTIL SOMEBODY ACCEPTS IT. The task stays with its
 * assignee while a `task_transfers` row is pending; one pending row per task,
 * held by a partial unique index. A manager over both people moves it straight
 * away, which is a row written already decided (`moved`).
 * ------------------------------------------------------------------------- */

export type TaskChecklistItem = { text: string; done: boolean };

/** One "give this to several people" — each of them gets their own `tasks` row. */
export const taskBatches = pgTable(
  "task_batches",
  {
    id: text("id").primaryKey(),
    title: text("title").notNull(),
    app: text("app").notNull(),
    givenById: text("given_by_id")
      .notNull()
      .references(() => users.id),
    /** Who it went to, in words — "Everybody in your team", "4 people". */
    audience: text("audience").notNull(),
    /** The include/exclude rules it was given by (lib/tasks/audience.ts), where it was. */
    rules: jsonb("rules"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("task_batches_given_by_idx").on(t.givenById, t.createdAt.desc())],
);

/**
 * A ROUTINE IS A TASK THAT COMES BACK. It belongs to one person and writes an
 * ordinary `tasks` row on each day it falls due — daily or weekly on the
 * weekdays it names, monthly on a day of the month with an optional day it
 * must be done by. The rule is pure in lib/tasks/routines.ts.
 *
 * Changing a routine changes the days still to come; a task it already wrote
 * is that day's work and keeps the words it was written with.
 */
export const taskRoutines = pgTable(
  "task_routines",
  {
    id: text("id").primaryKey(),
    title: text("title").notNull(),
    note: text("note"),
    app: text("app").notNull().default("tasks"),
    /** The one person it is for — null where `audience` decides instead. */
    assigneeId: text("assignee_id").references(() => users.id),
    /**
     * Include/exclude rules (lib/tasks/audience.ts), re-read on every day the
     * routine runs: a routine for "every Telecaller" reaches whoever is one
     * that day. Null for a routine that belongs to one person.
     */
    audience: jsonb("audience"),
    createdById: text("created_by_id")
      .notNull()
      .references(() => users.id),
    priority: text("priority").notNull().default("normal"),
    proofRequired: boolean("proof_required").notNull().default(false),
    remarkRequired: boolean("remark_required").notNull().default(true),
    checklist: jsonb("checklist").$type<TaskChecklistItem[]>().notNull().default([]),
    /** daily · weekly · monthly. */
    frequency: text("frequency").notNull(),
    /** 0 = Sunday … 6 = Saturday — the days a daily or weekly routine runs. Empty for monthly. */
    weekdays: jsonb("weekdays").$type<number[]>().notNull().default([]),
    /** Monthly: the day it appears — the 31st lands on a short month's last day. */
    dayOfMonth: integer("day_of_month"),
    /** Monthly: the day it is due by; the same day where empty. */
    completeByDay: integer("complete_by_day"),
    /** "HH:MM" — when the work should start; the task's own time is `due_time`. */
    startTime: text("start_time"),
    dueTime: text("due_time"),
    /** Paused routines write nothing; their past tasks stay. */
    active: boolean("active").notNull().default(true),
    /** Nothing is written for a day before this one. */
    startsOn: date("starts_on").notNull(),
    /** Where an imported routine came from (`task-emp:433`) — what keeps an import from adding it twice. */
    source: text("source"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("task_routines_assignee_idx").on(t.assigneeId, t.active),
    uniqueIndex("task_routines_source_key").on(t.source).where(sql`source is not null`),
    check("task_routines_frequency", sql`${t.frequency} in ('daily','weekly','monthly')`),
    check("task_routines_priority", sql`${t.priority} in ('urgent','high','normal','low')`),
    check("task_routines_for_someone", sql`${t.assigneeId} is not null or ${t.audience} is not null`),
    check(
      "task_routines_times",
      sql`(${t.startTime} is null or ${t.startTime} ~ '^[0-2][0-9]:[0-5][0-9]$') and (${t.dueTime} is null or ${t.dueTime} ~ '^[0-2][0-9]:[0-5][0-9]$')`,
    ),
    check(
      "task_routines_days",
      sql`case when ${t.frequency} = 'monthly' then ${t.dayOfMonth} between 1 and 31 and (${t.completeByDay} is null or (${t.completeByDay} > ${t.dayOfMonth} and ${t.completeByDay} <= 31)) else jsonb_array_length(${t.weekdays}) > 0 and ${t.dayOfMonth} is null and ${t.completeByDay} is null end`,
    ),
  ],
);

export const tasks = pgTable(
  "tasks",
  {
    id: text("id").primaryKey(),
    title: text("title").notNull(),
    note: text("note"),
    /** An app id (`crm`, `accounts`…) or `tasks` for one that belongs to no app. */
    app: text("app").notNull().default("tasks"),
    /** The customer or lead it is about, where there is one. */
    customerId: text("customer_id").references(() => customers.id, { onDelete: "set null" }),
    assigneeId: text("assignee_id")
      .notNull()
      .references(() => users.id),
    createdById: text("created_by_id")
      .notNull()
      .references(() => users.id),
    batchId: text("batch_id").references(() => taskBatches.id, { onDelete: "set null" }),
    status: text("status").notNull().default("todo"),
    priority: text("priority").notNull().default("normal"),
    dueDate: date("due_date").notNull(),
    /** "HH:MM", on the 24-hour clock, where a time was set. */
    dueTime: text("due_time"),
    /** The creator's decision that closing needs a screenshot. Remarks are always needed. */
    proofRequired: boolean("proof_required").notNull().default(false),
    /** Whether closing needs a written remark — the creator's choice, like the screenshot. */
    remarkRequired: boolean("remark_required").notNull().default(true),
    checklist: jsonb("checklist").$type<TaskChecklistItem[]>().notNull().default([]),
    closedAt: timestamp("closed_at", { withTimezone: true }),
    closedById: text("closed_by_id").references(() => users.id),
    closeRemark: text("close_remark"),
    /** The routine that wrote this task, and the day it was written for — one task per routine per day. */
    routineId: text("routine_id").references(() => taskRoutines.id, { onDelete: "set null" }),
    routineDay: date("routine_day"),
    /**
     * An AUTOMATIC task: the rule that raised it (lib/tasks/automations.ts)
     * and the record it is about, as that rule keys it. The rule keeps it in
     * step and closes it — closed_by_id null — when the record no longer
     * needs anybody.
     */
    autoRule: text("auto_rule"),
    autoKey: text("auto_key"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("tasks_auto_key").on(t.autoRule, t.autoKey).where(sql`auto_rule is not null`),
    uniqueIndex("tasks_routine_person_day_key").on(t.routineId, t.assigneeId, t.routineDay).where(sql`routine_id is not null`),
    index("tasks_assignee_idx").on(t.assigneeId, t.status, t.dueDate),
    index("tasks_created_by_idx").on(t.createdById),
    index("tasks_routine_open_due_idx").on(t.dueDate).where(sql`routine_id is not null and status <> 'done' and status <> 'missed'`),
    index("tasks_open_assignee_due_idx").on(t.assigneeId, t.dueDate).where(sql`status <> 'done'`),
    index("tasks_done_assignee_closed_idx").on(t.assigneeId, t.closedAt.desc()).where(sql`status = 'done'`),
    index("tasks_created_by_created_idx").on(t.createdById, t.createdAt.desc()),
    // tasks_title_trgm_idx (gin, gin_trgm_ops) lives in 0323_tasks_scale.sql: Drizzle cannot express an operator class.
    index("tasks_batch_idx").on(t.batchId),
    index("tasks_customer_idx").on(t.customerId),
    check("tasks_status", sql`${t.status} in ('todo','doing','waiting','done','missed')`),
    check("tasks_priority", sql`${t.priority} in ('urgent','high','normal','low')`),
    check("tasks_due_time", sql`${t.dueTime} is null or ${t.dueTime} ~ '^[0-2][0-9]:[0-5][0-9]$'`),
    check(
      "tasks_closed_with_remark",
      sql`(${t.status} in ('done','missed')) = (${t.closedAt} is not null) and (${t.status} <> 'done' or (${t.closeRemark} is not null and (${t.closedById} is not null or ${t.autoRule} is not null))) and (${t.status} <> 'missed' or (${t.routineId} is not null and ${t.closedById} is null and ${t.closeRemark} is not null))`,
    ),
  ],
);

/**
 * Whether each automatic-task rule is on. No row is the rule's own default
 * (lib/tasks/automations.ts), so a rule added in code needs no migration.
 */
export const taskAutomations = pgTable("task_automations", {
  rule: text("rule").primaryKey(),
  enabled: boolean("enabled").notNull(),
  updatedById: text("updated_by_id").references(() => users.id),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * Tasks permissions granted to a person (lib/tasks/permissions.ts). A Tasks
 * administrator holds every one without a row; the org chart is the baseline
 * these widen.
 */
export const taskUserPowers = pgTable(
  "task_user_powers",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    power: text("power").notNull(),
    grantedById: text("granted_by_id").references(() => users.id),
    grantedAt: timestamp("granted_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ name: "task_user_powers_pk", columns: [t.userId, t.power] })],
);

/** What happened to a task, in order — append-only, the task's Activity tab. */
export const taskEvents = pgTable(
  "task_events",
  {
    id: text("id").primaryKey(),
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    /** Null where MahekOne did it, not a person. */
    actorId: text("actor_id").references(() => users.id),
    kind: text("kind").notNull(),
    body: text("body"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("task_events_task_idx").on(t.taskId, t.createdAt)],
);

export const taskTransfers = pgTable(
  "task_transfers",
  {
    id: text("id").primaryKey(),
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    fromId: text("from_id")
      .notNull()
      .references(() => users.id),
    toId: text("to_id")
      .notNull()
      .references(() => users.id),
    /** Who asked — the assignee, or a manager moving it. */
    requestedById: text("requested_by_id")
      .notNull()
      .references(() => users.id),
    reason: text("reason"),
    status: text("status").notNull().default("pending"),
    decidedById: text("decided_by_id").references(() => users.id),
    decisionNote: text("decision_note"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("task_transfers_one_pending").on(t.taskId).where(sql`status = 'pending'`),
    index("task_transfers_to_idx").on(t.toId, t.status),
    index("task_transfers_from_idx").on(t.fromId, t.status),
    index("task_transfers_requested_by_idx").on(t.requestedById, t.status),
    check("task_transfers_status", sql`${t.status} in ('pending','accepted','rejected','withdrawn','moved')`),
    check("task_transfers_rejection_says_why", sql`${t.status} <> 'rejected' or ${t.decisionNote} is not null`),
    check("task_transfers_not_to_self", sql`${t.fromId} <> ${t.toId}`),
  ],
);

/**
 * A COVER: one person's work handed to others for a span of days, for any
 * reason — leave (linked to an HRMS request, whose dates it then follows),
 * training, travel, a project. A manager sets it. While it runs, the work
 * goes where its rules and per-task picks say, and the rest to the main
 * cover; when it ends, what is unfinished goes back (or stays, as chosen).
 * Rules are pure in lib/tasks/covers.ts; reads and the start/end in
 * lib/tasks/cover-service.ts; writes in lib/actions/task-covers.ts.
 */
export const taskCovers = pgTable(
  "task_covers",
  {
    id: text("id").primaryKey(),
    awayId: text("away_id")
      .notNull()
      .references(() => users.id),
    createdById: text("created_by_id")
      .notNull()
      .references(() => users.id),
    /** leave · sick · training · travel · project · role_change · other */
    reason: text("reason").notNull(),
    /** Words of its own — what "other" is, or anything else worth saying. */
    reasonNote: text("reason_note"),
    /** A line for the people covering. */
    note: text("note"),
    /** The HRMS leave it follows, where it is for one. */
    hrmsLeaveId: text("hrms_leave_id").references(() => hrmsLeaveRequests.id, { onDelete: "set null" }),
    startsOn: date("starts_on").notNull(),
    /** Null: until somebody ends it. */
    endsOn: date("ends_on"),
    mainCoverId: text("main_cover_id")
      .notNull()
      .references(() => users.id),
    moveLate: boolean("move_late").notNull().default(true),
    redirectNew: boolean("redirect_new").notNull().default(true),
    followAuto: boolean("follow_auto").notNull().default(true),
    tellManager: boolean("tell_manager").notNull().default(true),
    /** back · keep · ask — what happens to what is unfinished when it ends. */
    onEnd: text("on_end").notNull().default("back"),
    /** scheduled · active · ended · cancelled */
    status: text("status").notNull().default("scheduled"),
    startedAt: timestamp("started_at", { withTimezone: true }),
    endedAt: timestamp("ended_at", { withTimezone: true }),
    endedById: text("ended_by_id").references(() => users.id),
    endNote: text("end_note"),
    /** For `ask`: set once somebody has decided, after it ended. */
    settledAt: timestamp("settled_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("task_covers_away_idx").on(t.awayId, t.status),
    index("task_covers_live_idx").on(t.status, t.startsOn).where(sql`status in ('scheduled','active')`),
    index("task_covers_leave_idx").on(t.hrmsLeaveId),
    check("task_covers_reason", sql`${t.reason} in ('leave','sick','training','travel','project','role_change','other')`),
    check("task_covers_status", sql`${t.status} in ('scheduled','active','ended','cancelled')`),
    check("task_covers_on_end", sql`${t.onEnd} in ('back','keep','ask')`),
    check("task_covers_dates", sql`${t.endsOn} is null or ${t.endsOn} >= ${t.startsOn}`),
    check("task_covers_not_self", sql`${t.awayId} <> ${t.mainCoverId}`),
  ],
);

/**
 * A cover's rules, applied in `position` order before the main cover: every
 * task of an app, about a customer, from a routine, or of a kind goes to
 * `to_id` — null keeps it with the person who is away.
 */
export const taskCoverRules = pgTable(
  "task_cover_rules",
  {
    id: text("id").primaryKey(),
    coverId: text("cover_id")
      .notNull()
      .references(() => taskCovers.id, { onDelete: "cascade" }),
    position: integer("position").notNull(),
    /** app · customer · routine · kind */
    kind: text("kind").notNull(),
    value: text("value").notNull(),
    toId: text("to_id").references(() => users.id),
  },
  (t) => [index("task_cover_rules_cover_idx").on(t.coverId, t.position), check("task_cover_rules_kind", sql`${t.kind} in ('app','customer','routine','kind')`)],
);

/**
 * One task's (or one routine's) own destination under a cover — the
 * task-by-task step. A pick beats every rule. Null `to_id` keeps it with the
 * person who is away.
 */
export const taskCoverPicks = pgTable(
  "task_cover_picks",
  {
    coverId: text("cover_id")
      .notNull()
      .references(() => taskCovers.id, { onDelete: "cascade" }),
    /** task · routine */
    refKind: text("ref_kind").notNull(),
    refId: text("ref_id").notNull(),
    toId: text("to_id").references(() => users.id),
  },
  (t) => [primaryKey({ name: "task_cover_picks_pk", columns: [t.coverId, t.refKind, t.refId] }), check("task_cover_picks_kind", sql`${t.refKind} in ('task','routine')`)],
);

/**
 * Every task a cover moved, and what became of it. A move is LIVE until it
 * is settled — sent back, kept, done by the cover, or moved on by somebody
 * else — and one task has at most one live move, which is what the task's
 * "Covering Rakesh" mark and its return are read from.
 */
export const taskCoverMoves = pgTable(
  "task_cover_moves",
  {
    id: text("id").primaryKey(),
    coverId: text("cover_id")
      .notNull()
      .references(() => taskCovers.id, { onDelete: "cascade" }),
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    fromId: text("from_id")
      .notNull()
      .references(() => users.id),
    toId: text("to_id")
      .notNull()
      .references(() => users.id),
    /** main · rule · pick · new · routine · auto — why it went where it did. */
    why: text("why").notNull(),
    movedAt: timestamp("moved_at", { withTimezone: true }).notNull().defaultNow(),
    settledAt: timestamp("settled_at", { withTimezone: true }),
    /** returned · kept · done · moved_on · cancelled */
    outcome: text("outcome"),
    /** When the cover's manager was told it went late — once. */
    lateToldAt: timestamp("late_told_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("task_cover_moves_live_key").on(t.taskId).where(sql`settled_at is null`),
    index("task_cover_moves_cover_idx").on(t.coverId),
    index("task_cover_moves_to_idx").on(t.toId).where(sql`settled_at is null`),
    check("task_cover_moves_why", sql`${t.why} in ('main','rule','pick','new','routine','auto')`),
    check("task_cover_moves_settled", sql`(${t.settledAt} is null) = (${t.outcome} is null)`),
  ],
);

/* ---------------------------------------------------------------- STUDIO */
/*
 * The Studio: a personalised festival or promotional poster for a lead or a
 * customer, drawn by the renderer in lib/studio/renderer from an approved
 * design. See the STUDIO section of AGENTS.md.
 *
 * A POSTER IS STORED AS ITS RECIPE, never as its pixels. A design version is
 * immutable once published, and the recipe carries everything else the
 * drawing read — the recipient as it stood, the sender's name, the wording,
 * the language — so the same row draws the same picture next year, and the
 * database does not grow by a megabyte every time somebody wishes a shop a
 * happy Diwali.
 */

/** What the poster said about the recipient when it was made. A snapshot, so a later CRM edit cannot redraw an old poster. */
export type StudioRecipientSnapshot = {
  contact: string | null;
  company: string;
  city: string;
  state: string;
  product: { id: string; code: string; name: string } | null;
};

/** Poster-only edits: what somebody typed for this one poster. Never written back to the record. */
export type StudioPersonal = { name?: string; company?: string; message?: string; phone?: string; product?: string };

export const studioBatches = pgTable(
  "studio_batches",
  {
    id: text("id").primaryKey(),
    createdById: text("created_by_id")
      .notNull()
      .references(() => users.id),
    audience: text("audience").notNull(),
    templateId: text("template_id").notNull(),
    templateVersion: text("template_version").notNull(),
    templateName: text("template_name").notNull(),
    language: text("language").notNull(),
    variantId: text("variant_id"),
    showProduct: boolean("show_product").notNull().default(true),
    /** How many recipients were asked for. Posters made are the rows pointing here. */
    requested: integer("requested").notNull(),
    /** The recipients that could not be made into a poster, each with the reason said in words. */
    skipped: jsonb("skipped").$type<{ customerId: string; name: string; reason: string }[]>().notNull().default([]),
    /** Cancelled by its maker (0366): its unshared posters left the lists; shared ones stayed. */
    cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
    cancelledById: text("cancelled_by_id").references(() => users.id),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("studio_batches_created_by_idx").on(t.createdById, t.createdAt),
    check("studio_batches_audience", sql`${t.audience} in ('lead','customer')`),
  ],
);

export const studioPosters = pgTable(
  "studio_posters",
  {
    id: text("id").primaryKey(),
    createdById: text("created_by_id")
      .notNull()
      .references(() => users.id),
    /** The lead or customer it was made for. Null once that record is gone; the snapshot still draws it. */
    customerId: text("customer_id").references(() => customers.id, { onDelete: "set null" }),
    /** Which wording and designs it was offered from — a lead and a customer are greeted differently. */
    audience: text("audience").notNull(),
    recipient: jsonb("recipient").$type<StudioRecipientSnapshot>().notNull(),
    /** The sender's poster name as it stood. */
    senderName: text("sender_name"),
    templateId: text("template_id").notNull(),
    templateVersion: text("template_version").notNull(),
    templateName: text("template_name").notNull(),
    occasion: text("occasion").notNull(),
    language: text("language").notNull(),
    variantId: text("variant_id"),
    wordingLabel: text("wording_label"),
    showProduct: boolean("show_product").notNull().default(true),
    personal: jsonb("personal").$type<StudioPersonal>().notNull().default({}),
    batchId: text("batch_id").references(() => studioBatches.id, { onDelete: "cascade" }),
    shareCount: integer("share_count").notNull().default(0),
    lastSharedAt: timestamp("last_shared_at", { withTimezone: true }),
    /** Taken off somebody's list. The row stays, because a share already recorded against it is a fact. */
    removedAt: timestamp("removed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("studio_posters_created_by_idx").on(t.createdById, t.createdAt),
    index("studio_posters_customer_idx").on(t.customerId, t.createdAt),
    index("studio_posters_batch_idx").on(t.batchId),
    check("studio_posters_audience", sql`${t.audience} in ('lead','customer')`),
  ],
);

export const studioPosterShares = pgTable(
  "studio_poster_shares",
  {
    id: text("id").primaryKey(),
    posterId: text("poster_id")
      .notNull()
      .references(() => studioPosters.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id),
    /** download — saved to the device; whatsapp — a chat opened with the image to attach; device — the phone's own share sheet. */
    channel: text("channel").notNull(),
    format: text("format"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("studio_poster_shares_poster_idx").on(t.posterId, t.createdAt),
    index("studio_poster_shares_user_idx").on(t.userId, t.createdAt),
    check("studio_poster_shares_channel", sql`${t.channel} in ('download','whatsapp','device')`),
  ],
);

/**
 * A design somebody UPLOADED: their own artwork with the fields placed on it.
 * A draft is private to whoever made it; approving publishes it to everybody
 * holding the Studio, and an approved design is never edited again — a
 * change is a new design, so a poster made from it draws the same for ever.
 * The artwork lives in file storage; this row holds references to it.
 */
export const studioDesigns = pgTable(
  "studio_designs",
  {
    /** custom-<name>-<random>, the template id the renderer knows it by. */
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    status: text("status").notNull().default("draft"),
    canvas: text("canvas").notNull(),
    /** The placement as the editor holds it (lib/studio/domain/template-upload.ts). */
    placement: jsonb("placement").notNull(),
    /** Written once, at approval: the template.json and copy.json the renderer reads. */
    manifest: jsonb("manifest"),
    copy: jsonb("copy"),
    version: text("version").notNull().default("1.0.0"),
    backgroundRef: text("background_ref").notNull(),
    previewRef: text("preview_ref"),
    sourceSha256: text("source_sha256").notNull(),
    createdById: text("created_by_id")
      .notNull()
      .references(() => users.id),
    approvedById: text("approved_by_id").references(() => users.id),
    approvedAt: timestamp("approved_at", { withTimezone: true }),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
    /** Who archived it: the uploader may restore only what they archived themselves. */
    archivedById: text("archived_by_id").references(() => users.id),
    /** The ORIGINAL uploaded file, kept beside the normalised background. Null for a design uploaded before originals were kept. */
    sourceRef: text("source_ref"),
    sourceFormat: text("source_format"),
    /** Set on a DRAFT that is a new version of this published design; publishing moves that design to its next version. */
    revisesId: text("revises_id").references((): AnyPgColumn => studioDesigns.id, { onDelete: "set null" }),
    /** On such a draft: the exact version of that design it was created from. Publishing is refused if the design has moved on since. */
    revisesVersion: text("revises_version"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("studio_designs_revises_idx").on(t.revisesId),
    /** One open new version per design per person, held by the database so two requests at once cannot make two. */
    uniqueIndex("studio_designs_one_open_revision").on(t.revisesId, t.createdById).where(sql`${t.status} = 'draft'`),
    index("studio_designs_created_by_idx").on(t.createdById, t.updatedAt),
    index("studio_designs_status_idx").on(t.status),
    check("studio_designs_status", sql`${t.status} in ('draft','approved','archived')`),
    check("studio_designs_approved_has_manifest", sql`${t.status} = 'draft' or (${t.manifest} is not null and ${t.previewRef} is not null and ${t.approvedAt} is not null)`),
  ],
);

/**
 * Every SUPERSEDED version of a design, whole, so a poster made from 1.0.0 draws
 * the same after the design moves to 1.0.1. The current version stays on
 * studio_designs.
 */
export const studioDesignVersions = pgTable(
  "studio_design_versions",
  {
    designId: text("design_id")
      .notNull()
      .references(() => studioDesigns.id, { onDelete: "cascade" }),
    version: text("version").notNull(),
    manifest: jsonb("manifest").notNull(),
    copy: jsonb("copy"),
    placement: jsonb("placement").notNull(),
    backgroundRef: text("background_ref").notNull(),
    previewRef: text("preview_ref").notNull(),
    sourceRef: text("source_ref"),
    sourceFormat: text("source_format"),
    publishedById: text("published_by_id").references(() => users.id),
    publishedAt: timestamp("published_at", { withTimezone: true }),
    supersededById: text("superseded_by_id").references(() => users.id),
    supersededAt: timestamp("superseded_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.designId, t.version] })],
);

/** A birthday or anniversary somebody wants reminded of — shared by everybody holding the Studio. */
export const studioPeopleDates = pgTable(
  "studio_people_dates",
  {
    id: text("id").primaryKey(),
    kind: text("kind").notNull(),
    personName: text("person_name").notNull(),
    company: text("company"),
    /** "YYYY-MM-DD" where the year is known, "--MM-DD" where it is not. */
    date: text("date").notNull(),
    note: text("note"),
    leadDays: integer("lead_days").notNull().default(3),
    customerId: text("customer_id").references(() => customers.id, { onDelete: "set null" }),
    version: integer("version").notNull().default(1),
    createdById: text("created_by_id")
      .notNull()
      .references(() => users.id),
    updatedById: text("updated_by_id")
      .notNull()
      .references(() => users.id),
    deletedById: text("deleted_by_id").references(() => users.id),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("studio_people_dates_live_idx").on(t.deletedAt),
    check("studio_people_dates_kind", sql`${t.kind} in ('birthday','anniversary')`),
    check("studio_people_dates_lead_days", sql`${t.leadDays} in (1,3,7)`),
  ],
);

/** What one person has read or dismissed among the Studio's reminders. */
export const studioReminderState = pgTable("studio_reminder_state", {
  userId: text("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  state: jsonb("state").$type<{ read: Record<string, string>; dismissed: Record<string, string> }>().notNull().default({ read: {}, dismissed: {} }),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export type StudioPoster = typeof studioPosters.$inferSelect;
export type StudioDesign = typeof studioDesigns.$inferSelect;
export type StudioPeopleDate = typeof studioPeopleDates.$inferSelect;

/**
 * UPLOAD & BULK FORWARD: a finished poster, forwarded unchanged. The picture
 * is stored once (file storage); each recipient is a row somebody works
 * through. MahekOne sends nothing — `status` is only what a person said.
 */
export const studioForwards = pgTable(
  "studio_forwards",
  {
    id: text("id").primaryKey(),
    createdById: text("created_by_id")
      .notNull()
      .references(() => users.id),
    title: text("title").notNull(),
    sourceRef: text("source_ref").notNull(),
    format: text("format").notNull(),
    sha256: text("sha256").notNull(),
    width: integer("width").notNull(),
    height: integer("height").notNull(),
    caption: text("caption").notNull().default(""),
    status: text("status").notNull().default("draft"),
    startedAt: timestamp("started_at", { withTimezone: true }),
    /** Set with status `cancelled` (0366): the list stops; every recipient keeps its status. */
    cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
    /**
     * `forward` — the picture goes as it is, with the caption (the original workflow, and every row before 0407).
     * `product_share` — it goes as the approved WhatsApp template that shares a product: the picture in its header,
     * the customer's name and `product_name` in its fixed body. No caption is sent; the template's text is Meta's.
     */
    kind: text("kind").notNull().default("forward"),
    /** The catalogue product a product share is about. Null for a plain forward, or once the product row is gone. */
    productId: text("product_id").references(() => products.id, { onDelete: "set null" }),
    /** The product name as it was sent — the history keeps it however the catalogue is renamed later. */
    productName: text("product_name"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("studio_forwards_created_by_idx").on(t.createdById, t.createdAt),
    index("studio_forwards_sha_idx").on(t.sha256),
    check("studio_forwards_status", sql`${t.status} in ('draft','started','cancelled')`),
    check("studio_forwards_format", sql`${t.format} in ('png','jpeg','webp')`),
    check("studio_forwards_kind", sql`${t.kind} in ('forward','product_share')`),
    check("studio_forwards_product_named", sql`${t.kind} <> 'product_share' or ${t.productName} is not null`),
  ],
);

export const studioForwardRecipients = pgTable(
  "studio_forward_recipients",
  {
    id: text("id").primaryKey(),
    forwardId: text("forward_id")
      .notNull()
      .references(() => studioForwards.id, { onDelete: "cascade" }),
    customerId: text("customer_id").references(() => customers.id, { onDelete: "set null" }),
    company: text("company").notNull(),
    place: text("place").notNull().default(""),
    /** pending — not touched; opened — the chat was opened; sent — the person says they sent it; skipped — deliberately not. */
    status: text("status").notNull().default("pending"),
    openedAt: timestamp("opened_at", { withTimezone: true }),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    decidedById: text("decided_by_id").references(() => users.id),
    note: text("note"),
  },
  (t) => [
    uniqueIndex("studio_forward_recipients_one").on(t.forwardId, t.customerId),
    index("studio_forward_recipients_customer_idx").on(t.customerId),
    check("studio_forward_recipients_status", sql`${t.status} in ('pending','opened','sent','skipped')`),
  ],
);

/**
 * The Studio's WhatsApp Inbox: what Kapso says about the company number, kept
 * so the screen opens without a round trip. A conversation is Kapso's own id;
 * a message is one row per WhatsApp message id, however many webhooks or
 * refreshes report it. `phone_key` is the last ten digits, the key a CRM
 * customer's phone is matched on at read time — nothing about the match is
 * stored, so a corrected CRM phone corrects the name at once.
 */
export const studioWaConversations = pgTable(
  "studio_wa_conversations",
  {
    /** Kapso's conversation id. */
    id: text("id").primaryKey(),
    phoneNumberId: text("phone_number_id").notNull(),
    phone: text("phone"),
    phoneKey: text("phone_key"),
    contactName: text("contact_name"),
    lastMessageText: text("last_message_text"),
    lastMessageAt: timestamp("last_message_at", { withTimezone: true }),
    /** The customer's last message — the start of WhatsApp's 24-hour window. */
    lastInboundAt: timestamp("last_inbound_at", { withTimezone: true }),
    /** Inbound messages nobody has opened. Shared: the inbox belongs to everybody holding it. */
    unread: integer("unread").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("studio_wa_conversations_recent_idx").on(t.phoneNumberId, t.lastMessageAt.desc()),
    index("studio_wa_conversations_phone_key_idx").on(t.phoneKey),
  ],
);

export const studioWaMessages = pgTable(
  "studio_wa_messages",
  {
    id: text("id").primaryKey(),
    conversationId: text("conversation_id")
      .notNull()
      .references(() => studioWaConversations.id, { onDelete: "cascade" }),
    /** WhatsApp's message id. A message being sent holds `pending:<client key>` until Kapso answers. */
    wamid: text("wamid").notNull(),
    direction: text("direction").notNull(),
    type: text("type").notNull().default("text"),
    body: text("body"),
    caption: text("caption"),
    hasMedia: boolean("has_media").notNull().default(false),
    mediaType: text("media_type"),
    mediaUrl: text("media_url"),
    /** Outbound only: pending, sent, delivered, read, failed — exactly what Kapso reported. */
    status: text("status"),
    errorCode: text("error_code"),
    errorText: text("error_text"),
    /** cloud_api, business_app (written on the phone) or history_sync. */
    origin: text("origin"),
    /** Who pressed Send in the Studio, and the poster they attached. Null for anything written elsewhere. */
    sentById: text("sent_by_id").references(() => users.id),
    posterId: text("poster_id").references(() => studioPosters.id, { onDelete: "set null" }),
    /** The browser's own key for one press of Send, so a double click is one message. */
    clientKey: text("client_key"),
    at: timestamp("at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("studio_wa_messages_wamid_key").on(t.wamid),
    uniqueIndex("studio_wa_messages_client_key").on(t.clientKey),
    index("studio_wa_messages_thread_idx").on(t.conversationId, t.at),
    check("studio_wa_messages_direction", sql`${t.direction} in ('inbound','outbound')`),
    check("studio_wa_messages_status", sql`${t.status} is null or ${t.status} in ('pending','sent','delivered','read','failed')`),
  ],
);

/** Every webhook delivery Kapso made, by its idempotency key, so a retry is recognised and does nothing twice. */
export const studioWaEvents = pgTable("studio_wa_events", {
  key: text("key").primaryKey(),
  event: text("event").notNull(),
  receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
});

/** A STOP from a number on no customer record; a record's own STOP is `customers.whatsapp_dnd`. Lifted, never deleted. */
export const studioWaStops = pgTable("studio_wa_stops", {
  /** The number's last ten digits. */
  phoneKey: text("phone_key").primaryKey(),
  word: text("word").notNull(),
  stoppedAt: timestamp("stopped_at", { withTimezone: true }).notNull().defaultNow(),
  liftedAt: timestamp("lifted_at", { withTimezone: true }),
  liftedById: text("lifted_by_id").references(() => users.id, { onDelete: "set null" }),
});

/* ===========================================================================
 * LOCKER — the company's licences, policies, contracts, subscriptions and
 * company records, each with an end date somebody owns; and the vault of
 * passwords and keys that run them. Rules in lib/locker/engine.ts (pure);
 * reads in lib/locker/service.ts; writes in lib/actions/locker.ts.
 *
 * Status is DERIVED from the end date, the type's renewal lead and grace, and
 * nothing else — `stage` holds only the states a person sets (a renewal under
 * way, applied, replaced, cancelled…), never "expired", so no row can say a
 * licence is live after its end date has passed.
 * ========================================================================= */

/** The companies in the group. An asset belongs to exactly one. */
export const lockerEntities = pgTable("locker_entities", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  gstin: text("gstin"),
  isPrimary: boolean("is_primary").notNull().default(false),
  active: boolean("active").notNull().default(true),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

/** Offices, plants, godowns and depots. `hazardous` marks a site that stores solvents. */
export const lockerSites = pgTable("locker_sites", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  kind: text("kind").notNull().default("office"),
  state: text("state").notNull().default(""),
  hazardous: boolean("hazardous").notNull().default(false),
  entityId: text("entity_id").references(() => lockerEntities.id),
  active: boolean("active").notNull().default(true),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [check("locker_sites_kind", sql`${t.kind} in ('office','factory','godown','depot')`)]);

/**
 * What a kind of asset is: how long it lasts, how early it must be renewed,
 * how long a grace it has, how important it usually is and who issues it.
 * Seeded with Mahek's catalogue; an admin adds more on Admin › Types.
 */
export const lockerAssetTypes = pgTable("locker_asset_types", {
  code: text("code").primaryKey(),
  name: text("name").notNull(),
  category: text("category").notNull(),
  /** document · subscription · perpetual · term_contract */
  model: text("model").notNull(),
  validityMonths: integer("validity_months").notNull().default(0),
  leadDays: integer("lead_days").notNull().default(0),
  graceDays: integer("grace_days").notNull().default(0),
  criticality: integer("criticality").notNull().default(2),
  authority: text("authority").notNull().default(""),
  typicalCostPaise: bigint("typical_cost_paise", { mode: "number" }).notNull().default(0),
  /** What has to happen to renew one, in order. */
  steps: jsonb("steps").$type<string[]>().notNull().default([]),
  /** What stops if it runs out — said on the asset and on the dashboard. */
  consequence: text("consequence"),
  /** Extra fields an admin added for this type: [{ key, label }]. */
  fields: jsonb("fields").$type<{ key: string; label: string; required?: boolean; hint?: string }[]>().notNull().default([]),
  /** Seeded with the product; an admin may edit it but it is never deleted. */
  system: boolean("system").notNull().default(false),
  active: boolean("active").notNull().default(true),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  check("locker_asset_types_model", sql`${t.model} in ('document','subscription','perpetual','term_contract')`),
  check("locker_asset_types_crit", sql`${t.criticality} between 1 and 4`),
]);

/** How a recurring charge is paid. Never the card number: the last four and the expiry. */
export const lockerPaymentMethods = pgTable("locker_payment_methods", {
  id: text("id").primaryKey(),
  label: text("label").notNull(),
  kind: text("kind").notNull().default("Credit card"),
  last4: text("last4").notNull().default(""),
  expiresOn: date("expires_on"),
  /** In whose name: the label, and the only record of a holder who is not on the staff. */
  holder: text("holder").notNull().default(""),
  /** The holder by account, where they are staff: what offboarding asks. */
  holderUserId: text("holder_user_id").references(() => users.id, { onDelete: "set null" }),
  bank: text("bank").notNull().default(""),
  /** A card in somebody's own name paying a company bill — a risk, said as one. */
  personal: boolean("personal").notNull().default(false),
  active: boolean("active").notNull().default(true),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const lockerAssets = pgTable("locker_assets", {
  id: text("id").primaryKey(),
  /** LCK-<CAT>-0001, numbered per category; never reused. */
  code: text("code").notNull().unique(),
  title: text("title").notNull(),
  typeCode: text("type_code").notNull().references(() => lockerAssetTypes.code),
  category: text("category").notNull(),
  /** 1 low · 2 medium · 3 high · 4 business critical. Starts at the type's. */
  criticality: integer("criticality").notNull(),
  entityId: text("entity_id").references(() => lockerEntities.id),
  siteId: text("site_id").references(() => lockerSites.id),
  /** The day it runs out (document), renews (subscription) or the term ends (contract). Null for lifetime. */
  endDate: date("end_date"),
  issuedOn: date("issued_on"),
  /** Only what a person sets; null means "read it off the dates". See engine.ts `statusOf`. */
  stage: text("stage"),
  ownerId: text("owner_id").references(() => users.id),
  backupId: text("backup_id").references(() => users.id),
  approverId: text("approver_id").references(() => users.id),
  /** Who actually does the renewal work, where that is not the owner. */
  executorId: text("executor_id").references(() => users.id),
  department: text("department").notNull().default(""),
  externalContact: text("external_contact"),
  docNo: text("doc_no").notNull().default(""),
  provider: text("provider").notNull().default(""),
  amountPaise: bigint("amount_paise", { mode: "number" }).notNull().default(0),
  billingCycle: text("billing_cycle").notNull().default(""),
  paymentMethodId: text("payment_method_id").references(() => lockerPaymentMethods.id),
  autoRenew: boolean("auto_renew").notNull().default(false),
  seats: integer("seats").notNull().default(0),
  noticeDays: integer("notice_days").notNull().default(0),
  conditions: text("conditions"),
  physicalLocation: text("physical_location"),
  custodianId: text("custodian_id").references(() => users.id),
  /** The type's extra fields, by key. */
  extra: jsonb("extra").$type<Record<string, string>>().notNull().default({}),
  tags: jsonb("tags").$type<string[]>().notNull().default([]),
  /** The asset this one replaced, when a renewal brought a new document. */
  replacesId: text("replaces_id"),
  archivedAt: timestamp("archived_at", { withTimezone: true }),
  archivedReason: text("archived_reason"),
  lastCheckedAt: timestamp("last_checked_at", { withTimezone: true }),
  lastCheckedById: text("last_checked_by_id").references(() => users.id),
  createdById: text("created_by_id").references(() => users.id),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  index("locker_assets_end_idx").on(t.endDate),
  index("locker_assets_owner_idx").on(t.ownerId),
  index("locker_assets_cat_idx").on(t.category),
  check("locker_assets_crit", sql`${t.criticality} between 1 and 4`),
  check("locker_assets_stage", sql`${t.stage} is null or ${t.stage} in ('renewal_in_progress','renewal_filed','awaiting_document','superseded','cancelled','lost','suspended','disputed','draft')`),
]);

/** One renewal of one asset, from "not started" to "complete". */
export const lockerRenewals = pgTable("locker_renewals", {
  id: text("id").primaryKey(),
  assetId: text("asset_id").notNull().references(() => lockerAssets.id),
  /** 0 Not started … 8 Complete — RENEWAL_STEPS in engine.ts. */
  step: integer("step").notNull().default(1),
  /** The type's steps, ticked: [{ text, done, by, at }]. Copied at start so a later edit to the type does not rewrite it. */
  checklist: jsonb("checklist").$type<{ text: string; done: boolean; by?: string; at?: string }[]>().notNull().default([]),
  assignedToId: text("assigned_to_id").references(() => users.id),
  appliedOn: date("applied_on"),
  ackNo: text("ack_no"),
  costPaise: bigint("cost_paise", { mode: "number" }).notNull().default(0),
  newEndDate: date("new_end_date"),
  newDocNo: text("new_doc_no"),
  notes: text("notes"),
  startedById: text("started_by_id").references(() => users.id),
  startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
  completedAt: timestamp("completed_at", { withTimezone: true }),
  completedById: text("completed_by_id").references(() => users.id),
  /** Abandoned before it completed (0369): kept, with who and why. A cancelled task is not open. */
  cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
  cancelledById: text("cancelled_by_id").references(() => users.id),
  cancelReason: text("cancel_reason"),
}, (t) => [
  index("locker_renewals_asset_idx").on(t.assetId),
  uniqueIndex("locker_renewals_one_open").on(t.assetId).where(sql`${t.completedAt} is null and ${t.cancelledAt} is null`),
]);

/** Reminder schedules, one per importance: offsets in days from the action day. */
export const lockerReminderSchedules = pgTable("locker_reminder_schedules", {
  criticality: integer("criticality").primaryKey(),
  offsets: jsonb("offsets").$type<number[]>().notNull(),
  updatedById: text("updated_by_id").references(() => users.id),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/** A reminder that was sent, so the nightly pass never sends one twice. */
export const lockerRemindersSent = pgTable("locker_reminders_sent", {
  id: text("id").primaryKey(),
  assetId: text("asset_id").notNull().references(() => lockerAssets.id),
  endDate: date("end_date"),
  offset: integer("offset").notNull(),
  sentTo: jsonb("sent_to").$type<string[]>().notNull().default([]),
  sentAt: timestamp("sent_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [uniqueIndex("locker_reminders_sent_once").on(t.assetId, t.endDate, t.offset)]);

/* ---------------------------------------------------------------- the vault */

/** An account other logins sign in THROUGH: a Google mailbox, a GitHub org, a cloud service account. */
export const lockerIdentities = pgTable("locker_identities", {
  id: text("id").primaryKey(),
  email: text("email").notNull(),
  provider: text("provider").notNull(),
  /** organisational · shared · personal · service */
  kind: text("kind").notNull().default("organisational"),
  /** The company can recover it without one person. False for somebody's own Gmail. */
  controlled: boolean("controlled").notNull().default(true),
  mfa: boolean("mfa").notNull().default(false),
  recovery: boolean("recovery").notNull().default(false),
  /** Who controls a personal account: the label, and the only record of somebody not on the staff. */
  controlledByName: text("controlled_by_name"),
  /** That person by account, where they are staff: what offboarding asks. */
  controlledById: text("controlled_by_id").references(() => users.id, { onDelete: "set null" }),
  ownerId: text("owner_id").references(() => users.id),
  active: boolean("active").notNull().default(true),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [uniqueIndex("locker_identities_email").on(t.email, t.provider)]);

export const lockerCredentials = pgTable("locker_credentials", {
  id: text("id").primaryKey(),
  title: text("title").notNull(),
  /** Web login · API key · Banking · Government portal · SSH key · Database · Wi-Fi · Device admin · Email inbox · Payment card portal */
  kind: text("kind").notNull(),
  /** standard · sensitive · restricted — decides who may reveal and what it costs. */
  tier: text("tier").notNull().default("standard"),
  provider: text("provider").notNull().default(""),
  url: text("url").notNull().default(""),
  username: text("username").notNull().default(""),
  env: text("env").notNull().default("Production"),
  /** direct · federated_sso · api_key · ssh_key · shared_secret */
  auth: text("auth").notNull().default("direct"),
  viaIdentityId: text("via_identity_id").references(() => lockerIdentities.id),
  /** The sign-in account is the only way in — lose it and this is lost. */
  sole: boolean("sole").notNull().default(false),
  /** The mailbox this login IS, for an "Email inbox". */
  identityId: text("identity_id").references(() => lockerIdentities.id),
  assetId: text("asset_id").references(() => lockerAssets.id),
  ownerId: text("owner_id").references(() => users.id),
  backupOwnerId: text("backup_owner_id").references(() => users.id),
  mfa: boolean("mfa").notNull().default(false),
  /** totp · sms · email · hardware_key · app_push · none */
  mfaMethod: text("mfa_method").notNull().default("none"),
  recoveryEmail: text("recovery_email").notNull().default(""),
  accessLevel: text("access_level").notNull().default(""),
  /** The exact people (beyond the vault module) who may reveal a RESTRICTED login. Empty means nobody but by break-glass. */
  revealers: jsonb("revealers").$type<string[]>().notNull().default([]),
  lastVerifiedAt: timestamp("last_verified_at", { withTimezone: true }),
  /** Days between changes; null reads the tier's default from settings. */
  rotateEveryDays: integer("rotate_every_days"),
  lastRotatedAt: timestamp("last_rotated_at", { withTimezone: true }),
  notes: text("notes"),
  active: boolean("active").notNull().default(true),
  createdById: text("created_by_id").references(() => users.id),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  check("locker_credentials_tier", sql`${t.tier} in ('standard','sensitive','restricted')`),
  index("locker_credentials_via_idx").on(t.viaIdentityId),
]);

/**
 * Every value a credential's field has held. The current one has `retired_at`
 * null; a change retires it rather than overwriting, so "previous values" can
 * be revealed (with a reason) after a rotation goes wrong. Ciphertext only —
 * AES-256-GCM, key in the environment (lib/locker/crypto.ts). `hint` is the
 * last two characters, which is what every list shows.
 */
export const lockerSecrets = pgTable("locker_secrets", {
  id: text("id").primaryKey(),
  credentialId: text("credential_id").notNull().references(() => lockerCredentials.id),
  field: text("field").notNull(),
  /** AES-256-GCM under this value's OWN data key: iv:tag:data, base64. */
  ciphertext: text("ciphertext").notNull(),
  /** The data key, itself wrapped (AES-256-GCM) by the key-encryption key named by `kek_version`. */
  wrappedDek: text("wrapped_dek").notNull(),
  kekVersion: integer("kek_version").notNull().default(1),
  hint: text("hint").notNull().default(""),
  /** sha256 of the value, keyed — finds the same password used twice without decrypting anything. */
  fingerprint: text("fingerprint").notNull().default(""),
  createdById: text("created_by_id").references(() => users.id),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  retiredAt: timestamp("retired_at", { withTimezone: true }),
}, (t) => [
  index("locker_secrets_cred_idx").on(t.credentialId, t.field),
  uniqueIndex("locker_secrets_one_current").on(t.credentialId, t.field).where(sql`${t.retiredAt} is null`),
]);

/** What else depends on a sign-in account: a login signing in through it, its recovery email, its billing owner. */
export const lockerLinks = pgTable("locker_links", {
  id: text("id").primaryKey(),
  credentialId: text("credential_id").notNull().references(() => lockerCredentials.id),
  identityId: text("identity_id").notNull().references(() => lockerIdentities.id),
  /** Shared sign-in · Recovery email · Billing owner */
  kind: text("kind").notNull(),
  sole: boolean("sole").notNull().default(false),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [uniqueIndex("locker_links_once").on(t.credentialId, t.identityId, t.kind)]);

/**
 * Every reveal, and every ASK for one. A restricted secret is revealed only
 * once somebody else approves; the row is the request, the decision and the
 * reveal, so the reveal history on a login reads straight off it.
 */
export const lockerReveals = pgTable("locker_reveals", {
  id: text("id").primaryKey(),
  credentialId: text("credential_id").notNull().references(() => lockerCredentials.id),
  secretId: text("secret_id").references(() => lockerSecrets.id),
  field: text("field").notNull(),
  previous: boolean("previous").notNull().default(false),
  userId: text("user_id").notNull().references(() => users.id),
  reason: text("reason").notNull(),
  /** waiting · approved · declined · revealed · expired · emergency */
  state: text("state").notNull(),
  decidedById: text("decided_by_id").references(() => users.id),
  decidedAt: timestamp("decided_at", { withTimezone: true }),
  decisionNote: text("decision_note"),
  revealedAt: timestamp("revealed_at", { withTimezone: true }),
  /** Until when an approval may be spent. */
  expiresAt: timestamp("expires_at", { withTimezone: true }),
  breakglassId: text("breakglass_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  index("locker_reveals_cred_idx").on(t.credentialId, t.createdAt),
  index("locker_reveals_state_idx").on(t.state),
]);

/** Emergency access: a time-boxed window over named secrets, approved by a second person, visible to everyone. */
export const lockerBreakglass = pgTable("locker_breakglass", {
  id: text("id").primaryKey(),
  startedById: text("started_by_id").notNull().references(() => users.id),
  reason: text("reason").notNull(),
  scope: jsonb("scope").$type<string[]>().notNull().default([]),
  minutes: integer("minutes").notNull().default(60),
  /** awaiting · active · ended · declined */
  state: text("state").notNull().default("awaiting"),
  approvedById: text("approved_by_id").references(() => users.id),
  startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
  activeFrom: timestamp("active_from", { withTimezone: true }),
  activeUntil: timestamp("active_until", { withTimezone: true }),
  endedAt: timestamp("ended_at", { withTimezone: true }),
  endedById: text("ended_by_id").references(() => users.id),
  reviewNote: text("review_note"),
});

/** A quarterly access review: each row a person's grant, kept or removed by a named reviewer. */
export const lockerReviewItems = pgTable("locker_review_items", {
  id: text("id").primaryKey(),
  period: text("period").notNull(),
  userId: text("user_id").notNull().references(() => users.id),
  moduleKey: text("module_key").notNull(),
  /** keep · remove · null (not reviewed yet) */
  decision: text("decision"),
  decidedById: text("decided_by_id").references(() => users.id),
  decidedAt: timestamp("decided_at", { withTimezone: true }),
}, (t) => [uniqueIndex("locker_review_items_once").on(t.period, t.userId, t.moduleKey)]);

/** Offboarding: what a leaver owned and held, and what was done with each. */
export const lockerOffboarding = pgTable("locker_offboarding", {
  id: text("id").primaryKey(),
  userId: text("user_id").notNull().references(() => users.id),
  startedById: text("started_by_id").notNull().references(() => users.id),
  /** [{ kind, id, title, action, done, to }] — reassign an asset, change a password, take back an account. */
  items: jsonb("items").$type<{ kind: string; id: string; title: string; action: string; done: boolean; to?: string | null }[]>().notNull().default([]),
  startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
  completedAt: timestamp("completed_at", { withTimezone: true }),
});

/** The Locker's Security settings (Admin › Security): one row, edited on that screen. Defaults in lib/locker/settings.ts. */
export const lockerSettings = pgTable("locker_settings", {
  id: text("id").primaryKey().default("locker"),
  values: jsonb("values").$type<Record<string, unknown>>().notNull().default({}),
  updatedById: text("updated_by_id").references(() => users.id),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * THE LOCKER'S OWN AUDIT: append-only and hash-chained. Every row carries the
 * hash of the one before, so a removed or altered row breaks the chain and
 * `verifyAuditChain` says where. A trigger refuses UPDATE and DELETE at every
 * privilege the app connects with. Never a secret value — that a field
 * changed, not what to.
 */
export const lockerAudit = pgTable("locker_audit", {
  seq: bigint("seq", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
  at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
  actorId: text("actor_id").references(() => users.id),
  actorName: text("actor_name").notNull().default(""),
  /** locker.asset.created, locker.secret.revealed, … (audit-labels.ts) */
  action: text("action").notNull(),
  entityType: text("entity_type").notNull().default(""),
  entityId: text("entity_id").notNull().default(""),
  entityTitle: text("entity_title").notNull().default(""),
  /** The sentence the Audit screen shows. */
  summary: text("summary").notNull(),
  reason: text("reason"),
  approvedById: text("approved_by_id").references(() => users.id),
  detail: jsonb("detail").$type<Record<string, unknown>>().notNull().default({}),
  security: boolean("security").notNull().default(false),
  ip: text("ip"),
  userAgent: text("user_agent"),
  prevHash: text("prev_hash").notNull(),
  hash: text("hash").notNull(),
}, (t) => [
  index("locker_audit_entity_idx").on(t.entityType, t.entityId),
  index("locker_audit_actor_idx").on(t.actorId, t.at),
]);

/* ---------------------------------------------------------------------------
 * THE ACCOUNTS DEADLINE (0342). One row per thing that went past its working-
 * hours deadline on the ledger desk — written once, resolved when it is
 * decided. `lib/engines/accounts-sla.ts` is the clock; the service writes.
 * ------------------------------------------------------------------------- */
export const accountsSlaBreaches = pgTable(
  "accounts_sla_breaches",
  {
    id: text("id").primaryKey(),
    /** order · payment · credit_note · order_change · to (`SLA_KINDS`). */
    kind: text("kind").notNull(),
    recordId: text("record_id").notNull(),
    waitingSince: timestamp("waiting_since", { withTimezone: true }).notNull(),
    dueAt: timestamp("due_at", { withTimezone: true }).notNull(),
    detectedAt: timestamp("detected_at", { withTimezone: true }).notNull().defaultNow(),
    adminsNotifiedAt: timestamp("admins_notified_at", { withTimezone: true }),
    escalations: integer("escalations").notNull().default(0),
    lastEscalatedAt: timestamp("last_escalated_at", { withTimezone: true }),
    acknowledgedById: text("acknowledged_by_id").references(() => users.id, { onDelete: "set null" }),
    acknowledgedAt: timestamp("acknowledged_at", { withTimezone: true }),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("accounts_sla_breaches_record_key").on(t.kind, t.recordId)],
);

/** Append-only: the accounts team's reasons (with a reminder) and the admins' nudges. */
export const accountsSlaRemarks = pgTable(
  "accounts_sla_remarks",
  {
    id: text("id").primaryKey(),
    breachId: text("breach_id")
      .notNull()
      .references(() => accountsSlaBreaches.id, { onDelete: "cascade" }),
    authorId: text("author_id")
      .notNull()
      .references(() => users.id),
    /** accounts · admin */
    side: text("side").notNull(),
    body: text("body").notNull(),
    remindAt: timestamp("remind_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("accounts_sla_remarks_breach_idx").on(t.breachId, t.createdAt)],
);

/* ------------------------------------------------------- integration usage */

/**
 * Requests MahekOne made to each outside service, a row per service per day
 * (Asia/Kolkata). Counted from Node's own network diagnostics channel in
 * `lib/integration-usage.ts`, so every call is counted whichever library
 * made it. A count of requests, never a rupee figure: no provider's price
 * is known here, and a guessed one would be read as the bill.
 */
export const integrationUsage = pgTable(
  "integration_usage",
  {
    provider: text("provider").notNull(),
    day: date("day").notNull(),
    calls: integer("calls").notNull().default(0),
    failures: integer("failures").notNull().default(0),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.provider, t.day] })],
);

/**
 * Wati's API calls a day, by what they were for — the monthly quota's ledger.
 * `integration_usage` counts every request to Wati as one figure; this splits
 * it by purpose, so background reads can be capped without touching sends.
 * See `lib/engines/wati-budget.ts`.
 */
export const watiUsage = pgTable(
  "wati_usage",
  {
    day: date("day").notNull(),
    purpose: text("purpose").notNull(),
    calls: integer("calls").notNull().default(0),
    failures: integer("failures").notNull().default(0),
    /** Of the failures, the ones Wati refused for speed or quota (429). */
    refused: integer("refused").notNull().default(0),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.day, t.purpose] })],
);

/**
 * THE STUDIO TIMELINE: one permanent row per recipient per act. Append-only — nothing updates or deletes one. Every
 * name is a SNAPSHOT (content, sender, recipient) so the row reads the same after a poster is changed or removed, a
 * lead is renamed or an employee leaves; the ids beside them are for linking while the record still exists.
 *
 * `action` says what a PERSON or the system did and is never a delivery claim: chat_opened / marked_sent / downloaded
 * are user-marked; kapso_handed means Kapso accepted the message. What the PROVIDER confirmed — sent, delivered, read,
 * failed — is not copied here: it is read from `studio_wa_messages` through `wa_message_id`, so it can only ever be
 * what Kapso reported and cannot drift from it.
 */
export const studioActivities = pgTable(
  "studio_activities",
  {
    id: text("id").primaryKey(),
    occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull().defaultNow(),
    kind: text("kind").notNull(),
    contentName: text("content_name").notNull(),
    contentRefType: text("content_ref_type"),
    contentRefId: text("content_ref_id"),
    caption: text("caption"),
    senderId: text("sender_id").references(() => users.id, { onDelete: "set null" }),
    senderName: text("sender_name").notNull(),
    customerId: text("customer_id").references(() => customers.id, { onDelete: "set null" }),
    recipientName: text("recipient_name").notNull(),
    mode: text("mode").notNull(),
    channel: text("channel").notNull(),
    action: text("action").notNull(),
    reason: text("reason"),
    /** studio_wa_messages.id for a Kapso send. Deliberately not a foreign key: this row outlives the message. */
    waMessageId: text("wa_message_id"),
    /** What it was part of: the forward or bulk run, so one bulk send can be read together while every recipient keeps a row of their own. */
    batchRef: text("batch_ref"),
  },
  (t) => [
    index("studio_activities_customer_idx").on(t.customerId, t.occurredAt),
    index("studio_activities_sender_idx").on(t.senderId, t.occurredAt),
    index("studio_activities_at_idx").on(t.occurredAt),
    index("studio_activities_wa_idx").on(t.waMessageId),
    check("studio_activities_kind", sql`${t.kind} in ('poster','brochure','price_list','video','image','product_info','message')`),
    check("studio_activities_mode", sql`${t.mode} in ('individual','bulk','inbox','forward_manual')`),
    check("studio_activities_channel", sql`${t.channel} in ('kapso','whatsapp_chat','download','device','studio')`),
    check("studio_activities_action", sql`${t.action} in ('kapso_handed','not_sent','chat_opened','marked_sent','marked_skipped','marked_undone','downloaded','shared_device','batch_generated','zip_downloaded','zip_downloaded_batch')`),
  ],
);
export type StudioActivity = typeof studioActivities.$inferSelect;

/* ------------------------------------------------------------------- Tally */
/*
 * TALLY. TallyPrime on the office PCs is reached over Tailscale and read
 * every half hour while the PCs are on (docs/agents/tally.md); the one write
 * is a Sales voucher when Accounts confirm a bill (`tally_bill_writes`). The
 * read tables are Tally's own word, kept apart from `bills` and `customers`:
 * nothing here writes to the ledger, and nothing in the ledger is derived from
 * here. They exist so Accounts can see Tally and compare it with MahekOne.
 */

/** One attempt to read Tally — including the ones that found every PC off. */
export const tallySyncRuns = pgTable(
  "tally_sync_runs",
  {
    id: text("id").primaryKey(),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    /** Which PC answered, as host:port. Null when none did. */
    host: text("host"),
    company: text("company"),
    ok: boolean("ok"),
    /** Every PC was off or Tally was closed: not a failure, and said apart from one. */
    offline: boolean("offline").notNull().default(false),
    error: text("error"),
    ledgers: integer("ledgers").notNull().default(0),
    vouchers: integer("vouchers").notNull().default(0),
    added: integer("added").notNull().default(0),
    changed: integer("changed").notNull().default(0),
    removed: integer("removed").notNull().default(0),
    /** How long Tally took to answer, both reports together. */
    tallyMs: integer("tally_ms"),
    /** Sales bills of the last `tally.einvoiceDays` read in full for their e-invoice and e-way bill numbers. */
    einvoices: integer("einvoices").notNull().default(0),
    /**
     * Why that part of the read failed, or what it could not find. Apart from
     * `error`: the main read stands whatever happens to this one, so a failure
     * here never makes the run fail.
     */
    einvoiceError: text("einvoice_error"),
  },
  (t) => [index("tally_sync_runs_started_idx").on(t.startedAt.desc())],
);
export type TallySyncRun = typeof tallySyncRuns.$inferSelect;

/** A Tally ledger as Tally last said it. */
export const tallyLedgers = pgTable(
  "tally_ledgers",
  {
    /** Tally's GUID — survives a rename, unlike the name. */
    guid: text("guid").notNull(),
    /**
     * The Tally company this came from — Tally starts a new one each financial
     * year ("… (from 1-Apr-27)"), and a voucher missing from one company's read
     * must not be marked removed because another company was the one open.
     */
    company: text("company").notNull(),
    name: text("name").notNull(),
    parent: text("parent"),
    primaryGroup: text("primary_group"),
    /** Paise, SIGNED: positive is a debit balance (a debtor owes us), negative a credit. */
    openingPaise: bigint("opening_paise", { mode: "number" }).notNull().default(0),
    closingPaise: bigint("closing_paise", { mode: "number" }).notNull().default(0),
    gstin: text("gstin"),
    phone: text("phone"),
    alterId: bigint("alter_id", { mode: "number" }),
    /** Hash of what was read, so an unchanged ledger costs no write. */
    hash: text("hash").notNull(),
    /** No longer in Tally (deleted or merged there). Cleared if it comes back. */
    removedAt: timestamp("removed_at", { withTimezone: true }),
    firstSeenAt: timestamp("first_seen_at", { withTimezone: true }).notNull().defaultNow(),
    changedAt: timestamp("changed_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.company, t.guid] }), index("tally_ledgers_company_group_idx").on(t.company, t.primaryGroup), index("tally_ledgers_name_idx").on(t.name)],
);
export type TallyLedger = typeof tallyLedgers.$inferSelect;

/** A Tally voucher's header as Tally last said it. Lines are not read. */
export const tallyVouchers = pgTable(
  "tally_vouchers",
  {
    guid: text("guid").notNull(),
    /**
     * The Tally company this came from — Tally starts a new one each financial
     * year ("… (from 1-Apr-27)"), and a voucher missing from one company's read
     * must not be marked removed because another company was the one open.
     */
    company: text("company").notNull(),
    voucherDate: date("voucher_date").notNull(),
    voucherType: text("voucher_type").notNull(),
    voucherNumber: text("voucher_number"),
    party: text("party"),
    /** Paise, unsigned: the voucher's value as Tally shows it. */
    amountPaise: bigint("amount_paise", { mode: "number" }).notNull().default(0),
    cancelled: boolean("cancelled").notNull().default(false),
    /** Tally's optional (memorandum) vouchers — not in the books. */
    optional: boolean("optional").notNull().default(false),
    alterId: bigint("alter_id", { mode: "number" }),
    hash: text("hash").notNull(),
    removedAt: timestamp("removed_at", { withTimezone: true }),
    firstSeenAt: timestamp("first_seen_at", { withTimezone: true }).notNull().defaultNow(),
    changedAt: timestamp("changed_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.company, t.guid] }),
    index("tally_vouchers_type_date_idx").on(t.company, t.voucherType, t.voucherDate.desc()),
    index("tally_vouchers_number_idx").on(t.voucherNumber),
    index("tally_vouchers_date_idx").on(t.company, t.voucherDate.desc()),
  ],
);
export type TallyVoucher = typeof tallyVouchers.$inferSelect;

/**
 * THE E-INVOICE AND E-WAY BILL OF A TALLY SALES BILL, as Tally last said them
 * (docs/agents/tally.md, "E-invoice and e-way bill, read back"). Accounts make
 * them in Tally after the bill; every read asks for the last few days' sales
 * bills in full and keeps what it finds here, keyed like `tally_vouchers`.
 * Never derived into anything: shown beside the bill.
 */
export const tallyEinvoices = pgTable(
  "tally_einvoices",
  {
    company: text("company").notNull(),
    guid: text("guid").notNull(),
    voucherNumber: text("voucher_number"),
    voucherDate: date("voucher_date"),
    irn: text("irn"),
    ackNo: text("ack_no"),
    ackDate: date("ack_date"),
    /** Tally marked the IRN cancelled. */
    irnCancelled: boolean("irn_cancelled").notNull().default(false),
    ewayBillNo: text("eway_bill_no"),
    ewayBillDate: date("eway_bill_date"),
    hash: text("hash").notNull(),
    firstSeenAt: timestamp("first_seen_at", { withTimezone: true }).notNull().defaultNow(),
    changedAt: timestamp("changed_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.company, t.guid] }), index("tally_einvoices_number_idx").on(t.voucherNumber)],
);
export type TallyEinvoice = typeof tallyEinvoices.$inferSelect;

/**
 * A Tally stock item as Tally last said it — read with the ledgers so a
 * product can be linked to the exact name a Sales voucher must carry
 * (docs/agents/tally.md, "Creating the bill in Tally").
 */
export const tallyStockItems = pgTable(
  "tally_stock_items",
  {
    guid: text("guid").notNull(),
    company: text("company").notNull(),
    name: text("name").notNull(),
    parent: text("parent"),
    /** The unit a voucher line is counted in ("Can"), and the box it packs into. */
    baseUnit: text("base_unit"),
    altUnit: text("alt_unit"),
    /** Base units per alternate unit: 6 for "6 Can = 1 Box". */
    perAltUnit: doublePrecision("per_alt_unit"),
    alterId: bigint("alter_id", { mode: "number" }),
    hash: text("hash").notNull(),
    removedAt: timestamp("removed_at", { withTimezone: true }),
    firstSeenAt: timestamp("first_seen_at", { withTimezone: true }).notNull().defaultNow(),
    changedAt: timestamp("changed_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.company, t.guid] }), index("tally_stock_items_name_idx").on(t.name)],
);
export type TallyStockItem = typeof tallyStockItems.$inferSelect;

/**
 * WHICH TALLY STOCK ITEM A PRODUCT IS. Set once by Accounts (or found by an
 * exact name) and used by every voucher MahekOne creates. A name, because a
 * Sales voucher names its items — but kept here, beside the product's id,
 * rather than compared on the product's own name every time.
 */
export const tallyItemLinks = pgTable("tally_item_links", {
  productId: text("product_id")
    .primaryKey()
    .references(() => products.id, { onDelete: "cascade" }),
  itemName: text("item_name").notNull(),
  /** Null when it was an exact name match nobody had to choose. */
  linkedById: text("linked_by_id").references(() => users.id),
  linkedAt: timestamp("linked_at", { withTimezone: true }).notNull().defaultNow(),
});

/** WHICH TALLY LEDGER A CUSTOMER IS billed to — by GSTIN when exactly one ledger carries it, else chosen by Accounts. */
export const tallyPartyLinks = pgTable("tally_party_links", {
  customerId: text("customer_id")
    .primaryKey()
    .references(() => customers.id, { onDelete: "cascade" }),
  ledgerName: text("ledger_name").notNull(),
  linkedById: text("linked_by_id").references(() => users.id),
  linkedAt: timestamp("linked_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * EVERY SALES VOUCHER MAHEKONE SENT TO TALLY, and what became of it. Written
 * BEFORE the voucher is sent, so a send that timed out — Tally may or may not
 * have made it — is on record and the next Confirm looks for it in Tally
 * instead of making a second bill.
 *
 * `sending` → `created` (Tally said so) → `recorded` (the bill is here too).
 * `failed`: Tally refused it, nothing was made. `unknown`: no answer, look in
 * Tally. `unrecorded`: made in Tally but the bill could not be saved here —
 * the one a person must act on.
 */
export const tallyBillWrites = pgTable(
  "tally_bill_writes",
  {
    id: text("id").primaryKey(),
    requestIds: text("request_ids").array().notNull(),
    orderNos: integer("order_nos").array().notNull(),
    company: text("company").notNull(),
    host: text("host").notNull(),
    voucherNumber: text("voucher_number").notNull(),
    voucherDate: date("voucher_date").notNull(),
    totalPaise: bigint("total_paise", { mode: "number" }).notNull(),
    status: text("status").notNull(),
    /** What was sent and what Tally answered, for whoever has to look. */
    request: text("request").notNull(),
    response: text("response"),
    error: text("error"),
    createdById: text("created_by_id")
      .notNull()
      .references(() => users.id),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
  },
  (t) => [index("tally_bill_writes_status_idx").on(t.status, t.createdAt.desc()), /* One number, one voucher — except one Tally refused, whose number is free again. */
    uniqueIndex("tally_bill_writes_number_idx").on(t.company, t.voucherNumber).where(sql`status <> 'failed'`)],
);
export type TallyBillWrite = typeof tallyBillWrites.$inferSelect;

/* ===========================================================================
 * MEETINGS — notes, transcripts and files read by AI into a summary, the
 * decisions, the action items and SUGGESTED TASKS. A suggestion is never a
 * task: it waits in Tasks › Suggested until somebody allowed to adds it,
 * edits it or dismisses it, and the task it becomes keeps the meeting and the
 * line it came from. Rules in lib/meetings/rules.ts (pure), reads in
 * lib/meetings/service.ts, writes in lib/actions/meetings.ts, the reading
 * itself in lib/meetings/reader.ts. See docs/agents/meetings.md.
 * ========================================================================= */

export const meetings = pgTable(
  "meetings",
  {
    id: text("id").primaryKey(),
    /** MTG-0001 — from `meeting_ref_seq`, never reused. */
    ref: text("ref").notNull(),
    title: text("title").notNull(),
    /** What kind of meeting (lib/meetings/rules.ts MEETING_KINDS). */
    kind: text("kind").notNull().default("internal"),
    heldOn: date("held_on").notNull(),
    /** The person typed the title or the date when logging it, so AI keeps it rather than its own reading. */
    titleGiven: boolean("title_given").notNull().default(false),
    dateGiven: boolean("date_given").notNull().default(false),
    /** "HH:MM", 24-hour, where known. */
    startsAt: text("starts_at"),
    durationMin: integer("duration_min"),
    place: text("place"),
    /** Where the words came from: pasted, an uploaded file, or a link's text. */
    sourceKind: text("source_kind").notNull(),
    sourceName: text("source_name"),
    sourceUrl: text("source_url"),
    /** Every word the meeting was read from, as it arrived. */
    rawText: text("raw_text").notNull().default(""),
    /** reading → read, or failed. Whether it needs review is DERIVED from its suggestions. */
    aiState: text("ai_state").notNull().default("reading"),
    /** How far the reading has got (lib/meetings/rules.ts READ_STAGES), for the dialog's progress. */
    aiStage: smallint("ai_stage").notNull().default(0),
    aiError: text("ai_error"),
    aiProvider: text("ai_provider"),
    aiModel: text("ai_model"),
    aiMs: integer("ai_ms"),
    readAt: timestamp("read_at", { withTimezone: true }),
    summary: text("summary"),
    decisions: jsonb("decisions").$type<string[]>().notNull().default([]),
    risks: jsonb("risks").$type<string[]>().notNull().default([]),
    questions: jsonb("questions").$type<string[]>().notNull().default([]),
    topics: jsonb("topics").$type<string[]>().notNull().default([]),
    createdById: text("created_by_id").notNull().references(() => users.id),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("meetings_ref_key").on(t.ref),
    index("meetings_held_idx").on(t.heldOn.desc()),
    check("meetings_source_kind", sql`${t.sourceKind} in ('paste','upload','link')`),
    check("meetings_ai_state", sql`${t.aiState} in ('reading','read','failed')`),
    check("meetings_starts_at", sql`${t.startsAt} is null or ${t.startsAt} ~ '^[0-2][0-9]:[0-5][0-9]$'`),
  ],
);
export type Meeting = typeof meetings.$inferSelect;

/** Who was there: a name as the meeting said it, and the account it is, where the directory is sure. */
export const meetingPeople = pgTable(
  "meeting_people",
  {
    id: text("id").primaryKey(),
    meetingId: text("meeting_id").notNull().references(() => meetings.id, { onDelete: "cascade" }),
    seq: smallint("seq").notNull(),
    name: text("name").notNull(),
    userId: text("user_id").references(() => users.id, { onDelete: "set null" }),
    /** What they did there, in a word or two ("Chair", "Accounts"). */
    role: text("role"),
  },
  (t) => [index("meeting_people_meeting_idx").on(t.meetingId, t.seq), index("meeting_people_user_idx").on(t.userId)],
);

/** The meeting's words, one line each — a speaker's turn, or a paragraph of notes. */
export const meetingLines = pgTable(
  "meeting_lines",
  {
    meetingId: text("meeting_id").notNull().references(() => meetings.id, { onDelete: "cascade" }),
    seq: integer("seq").notNull(),
    /** "00:14:32" or "10:05" as written, where the line carried one. */
    at: text("at"),
    speaker: text("speaker"),
    body: text("body").notNull(),
  },
  (t) => [primaryKey({ columns: [t.meetingId, t.seq] })],
);

/** What the meeting said somebody would do — the record, whether or not it became a suggestion. */
export const meetingActions = pgTable(
  "meeting_actions",
  {
    id: text("id").primaryKey(),
    meetingId: text("meeting_id").notNull().references(() => meetings.id, { onDelete: "cascade" }),
    seq: smallint("seq").notNull(),
    body: text("body").notNull(),
    whoName: text("who_name"),
    userId: text("user_id").references(() => users.id, { onDelete: "set null" }),
    lineSeq: integer("line_seq"),
  },
  (t) => [index("meeting_actions_meeting_idx").on(t.meetingId, t.seq)],
);

/**
 * A task AI thinks the meeting gave somebody. Pending until a person decides:
 * added (and then `task_id` is the task it became), or dismissed.
 */
export const meetingSuggestions = pgTable(
  "meeting_suggestions",
  {
    id: text("id").primaryKey(),
    meetingId: text("meeting_id").notNull().references(() => meetings.id, { onDelete: "cascade" }),
    seq: smallint("seq").notNull(),
    title: text("title").notNull(),
    note: text("note"),
    /** Who it is for, where the directory is sure of the name; null until somebody picks. */
    assigneeId: text("assignee_id").references(() => users.id, { onDelete: "set null" }),
    /** The name as the meeting said it. */
    assigneeName: text("assignee_name"),
    /** The app the task is filed under (lib/tasks/rules.ts TASK_FILE_APPS). */
    app: text("app").notNull().default("tasks"),
    priority: text("priority").notNull().default("normal"),
    dueDate: date("due_date").notNull(),
    dueTime: text("due_time"),
    /** The words it came from, and the line they are on. */
    quote: text("quote"),
    lineSeq: integer("line_seq"),
    confidence: text("confidence").notNull().default("medium"),
    status: text("status").notNull().default("pending"),
    taskId: text("task_id").references(() => tasks.id, { onDelete: "set null" }),
    decidedById: text("decided_by_id").references(() => users.id),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    /** Somebody changed what AI wrote before deciding. */
    edited: boolean("edited").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("meeting_suggestions_meeting_idx").on(t.meetingId, t.seq),
    index("meeting_suggestions_pending_idx").on(t.dueDate).where(sql`status = 'pending'`),
    index("meeting_suggestions_assignee_idx").on(t.assigneeId, t.status),
    check("meeting_suggestions_status", sql`${t.status} in ('pending','added','dismissed')`),
    check("meeting_suggestions_priority", sql`${t.priority} in ('urgent','high','normal','low')`),
    check("meeting_suggestions_confidence", sql`${t.confidence} in ('high','medium','low')`),
    check("meeting_suggestions_due_time", sql`${t.dueTime} is null or ${t.dueTime} ~ '^[0-2][0-9]:[0-5][0-9]$'`),
    check("meeting_suggestions_decided", sql`(${t.status} = 'pending') = (${t.decidedAt} is null)`),
  ],
);
export type MeetingSuggestion = typeof meetingSuggestions.$inferSelect;

/** A file the meeting was read from. Text files keep their text here; a PDF, image or document is also stored as an attachment. */
export const meetingFiles = pgTable(
  "meeting_files",
  {
    id: text("id").primaryKey(),
    meetingId: text("meeting_id").notNull().references(() => meetings.id, { onDelete: "cascade" }),
    filename: text("filename").notNull(),
    contentType: text("content_type").notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    attachmentId: text("attachment_id").references(() => attachments.id, { onDelete: "set null" }),
    text: text("text"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("meeting_files_meeting_idx").on(t.meetingId)],
);

/**
 * Why a customer is not ordering, for one sales month — the Customer note on the
 * CRM Top customers tab. Append-only: a change is a new row.
 */
export const customerSalesNotes = pgTable(
  "customer_sales_notes",
  {
    id: text("id").primaryKey(),
    customerId: text("customer_id")
      .notNull()
      .references(() => customers.id, { onDelete: "cascade" }),
    /** `YYYY-MM`, the sales month the reason explains. */
    month: text("month").notNull(),
    reason: text("reason").notNull(),
    details: text("details"),
    createdById: text("created_by_id").references(() => users.id, { onDelete: "set null" }),
    /** Kept on the row so history stays readable after somebody leaves. */
    createdByName: text("created_by_name").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("customer_sales_notes_customer_idx").on(t.customerId, t.month, t.createdAt)],
);

/* ---------------------------------------------------------------------------
 * ASK AI CONVERSATIONS, kept so a person can reopen what they asked.
 *
 * One row per conversation in one app's drawer (`app`: crm, sales, erp,
 * admin). `turns` is what was asked and what came back — the answer's words,
 * its tables and charts and the links it gave — written by the server as the
 * answer finishes, never by the browser. An old answer is a picture of the
 * book on the day it was asked: the drawer says when, and offers to ask again.
 * Kept for `askHistory.days` after the last question; only its owner reads it,
 * and only while the app is still on their account.
 * ------------------------------------------------------------------------- */
export const askConversations = pgTable(
  "ask_conversations",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    app: text("app").notNull(),
    /** The first question, shortened — what the list shows. */
    title: text("title").notNull(),
    turns: jsonb("turns").notNull().default(sql`'[]'::jsonb`),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("ask_conversations_user_app_idx").on(t.userId, t.app, t.updatedAt)],
);

/* ---------------------------------------------------------- server errors */

/**
 * Every server error a screen showed a code for — "Quote this when you report
 * it" — kept so the code can be looked up after the container that raised it
 * is gone. Written by `onRequestError` in `src/instrumentation.ts` through
 * `lib/server-errors.ts`; what is kept (and what is scrubbed) is decided in
 * `lib/engines/server-error-shape.ts`. Read on Admin Console → Server errors.
 * Pruned nightly after `errors.retentionDays`.
 */
export const serverErrors = pgTable(
  "server_errors",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    /** The code a person was shown. A browser error has none. */
    digest: text("digest"),
    occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull().defaultNow(),
    /** server or browser. */
    origin: text("origin").notNull().default("server"),
    /** The fault it is one occurrence of — `fingerprintOf` in engines/error-autofix.ts. */
    fingerprint: text("fingerprint"),
    problemId: bigint("problem_id", { mode: "number" }),
    userAgent: text("user_agent"),
    method: text("method"),
    path: text("path"),
    /** The route file, e.g. /admin/releases or /crm/customers/[id]. */
    routePath: text("route_path"),
    /** render, route, action or proxy. */
    routeType: text("route_type"),
    renderSource: text("render_source"),
    userId: text("user_id").references(() => users.id, { onDelete: "set null" }),
    name: text("name"),
    message: text("message"),
    stack: text("stack"),
    cause: text("cause"),
    /** The deployment (git sha) that raised it. */
    build: text("build"),
  },
  (t) => [
    index("server_errors_digest_idx").on(t.digest),
    index("server_errors_occurred_idx").on(t.occurredAt),
    index("server_errors_problem_idx").on(t.problemId, t.occurredAt),
  ],
);

/**
 * ONE FAULT, however many times and to however many people it happened, and
 * the road from its first sighting to its fix being live: read (by rule or by
 * Claude), sent to GitHub, a fix written by Claude and merged by a person,
 * live in the serving build, quiet long enough to call resolved — or back
 * again. The rules are `engines/error-autofix.ts`; the writes
 * `services/error-autofix-service.ts`. Admin Console → Server errors.
 */
export const errorProblems = pgTable(
  "error_problems",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    fingerprint: text("fingerprint").notNull(),
    origin: text("origin").notNull().default("server"),
    title: text("title").notNull(),
    routePath: text("route_path"),
    firstSeenAt: timestamp("first_seen_at", { withTimezone: true }).notNull().defaultNow(),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).notNull().defaultNow(),
    occurrences: integer("occurrences").notNull().default(0),
    firstBuild: text("first_build"),
    lastBuild: text("last_build"),
    /** An ErrorKind. Null until read. */
    kind: text("kind"),
    /** A person chose the kind; the model never answers it again. */
    kindById: text("kind_by_id").references(() => users.id, { onDelete: "set null" }),
    /** The model's reading (`errorReadSchema`). */
    read: jsonb("read"),
    readModel: text("read_model"),
    readAt: timestamp("read_at", { withTimezone: true }),
    /** Held while one process works on it, so two wakes do not both act. */
    claimedAt: timestamp("claimed_at", { withTimezone: true }),
    protected: boolean("protected").notNull().default(false),
    issueNumber: integer("issue_number"),
    issueUrl: text("issue_url"),
    issueOpenedAt: timestamp("issue_opened_at", { withTimezone: true }),
    aiFixRequestedAt: timestamp("ai_fix_requested_at", { withTimezone: true }),
    /** How many times Claude has been asked. */
    attempts: integer("attempts").notNull().default(0),
    prNumber: integer("pr_number"),
    prUrl: text("pr_url"),
    /** When this pull request was first seen. */
    prSeenAt: timestamp("pr_seen_at", { withTimezone: true }),
    prState: text("pr_state"),
    prMergedSha: text("pr_merged_sha"),
    liveBuild: text("live_build"),
    liveAt: timestamp("live_at", { withTimezone: true }),
    /** The builds it was seen on before the fix — an old tab on one of them proves nothing. */
    buildsBeforeFix: jsonb("builds_before_fix").notNull().default([]),
    /** Pull requests whose fix went live and did not hold — never taken for the fix again. */
    failedPrs: jsonb("failed_prs").notNull().default([]),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    regressedAt: timestamp("regressed_at", { withTimezone: true }),
    rebuiltAt: timestamp("rebuilt_at", { withTimezone: true }),
    notifiedAt: timestamp("notified_at", { withTimezone: true }),
    mutedAt: timestamp("muted_at", { withTimezone: true }),
    mutedById: text("muted_by_id").references(() => users.id, { onDelete: "set null" }),
    checkedAt: timestamp("checked_at", { withTimezone: true }),
    /** The last thing the road did or decided, in words, for the console. */
    lastStep: text("last_step"),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("error_problems_fingerprint_key").on(t.fingerprint),
    index("error_problems_last_seen_idx").on(t.lastSeenAt),
    check(
      "error_problems_kind_check",
      sql`${t.kind} is null or ${t.kind} in ('code_bug','stale_data','outside_service','server_strain','stale_tab','bad_input','noise')`,
    ),
    check("error_problems_pr_state_check", sql`${t.prState} is null or ${t.prState} in ('open','merged','closed')`),
  ],
);

/**
 * A negotiation on a lead. Repeatable and append-only: each row is one
 * conversation about price and terms, before or after a sample, or with none.
 */
export const leadNegotiations = pgTable(
  "lead_negotiations",
  {
    id: text("id").primaryKey(),
    customerId: text("customer_id")
      .notNull()
      .references(() => customers.id, { onDelete: "cascade" }),
    product: text("product").notNull(),
    offeredPricePaise: bigint("offered_price_paise", { mode: "number" }).notNull(),
    requestedCredit: text("requested_credit"),
    deliveryDiscussion: text("delivery_discussion"),
    objections: text("objections"),
    outcome: text("outcome").notNull(),
    nextFollowUp: date("next_follow_up"),
    createdById: text("created_by_id").references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("lead_negotiations_customer_idx").on(t.customerId, t.createdAt)],
);
