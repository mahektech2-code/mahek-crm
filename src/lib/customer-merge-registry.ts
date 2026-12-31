/* ---------------------------------------------------------------------------
 * EVERY PLACE A CUSTOMER ID LIVES, AND WHAT A MERGE DOES ABOUT IT.
 *
 * Pure data, no I/O, so the introspection test can read it and so a new table
 * that points at `customers` cannot slip past: the test lists every foreign key
 * to `customers.id` in the live schema, plus every column named like a
 * customer id, and demands each be here — moved, kept-on-clash, or exempt WITH
 * A REASON. A table added tomorrow that is on none of them fails the build.
 *
 * Three rules, and which one a table gets is written down rather than guessed:
 *
 *   move    every row of the losing customer is repointed at the survivor. No
 *           unique key involves the column, so nothing can clash.
 *   unique  a unique key involves the column. A loser row that WOULD clash with
 *           one the survivor already holds is NOT moved and NOT deleted: it
 *           stays on the losing row (which is kept, hidden), is counted in the
 *           merge record, and the survivor's row stands. `keys` are the other
 *           columns of the key; `when` narrows it for a partial index (the
 *           clash only exists where both rows satisfy it). `cache` marks a
 *           derived row that is rebuilt from the bills, so the loser's copy is
 *           dropped instead of left behind.
 *   exempt  not a reference the merge may rewrite: history that names an id as
 *           it was, or the merge's own bookkeeping.
 * ------------------------------------------------------------------------- */

export type MergeMove = { table: string; column: string; rule: "move" };
export type MergeUnique = {
  table: string;
  column: string;
  rule: "unique";
  /** The other columns of the unique key (empty: one row per customer). */
  keys: string[];
  /** SQL predicate on the row (unqualified columns) for a PARTIAL unique index. */
  when?: string;
  /** A derived cache row: the survivor's stands and the loser's copy is dropped. */
  cache?: boolean;
  /** What the clash rule is, in words, for the screen and the report. */
  clash: string;
};
export type MergeSpecial =
  | { table: string; column: string; rule: "contacts" }
  | { table: string; column: string; rule: "jsonb" };
export type MergeExempt = { table: string; column: string; rule: "exempt"; reason: string };
export type MergeSpec = MergeMove | MergeUnique | MergeSpecial | MergeExempt;

const move = (table: string, column = "customer_id"): MergeMove => ({ table, column, rule: "move" });
const unique = (
  table: string,
  column: string,
  clash: string,
  more: { keys?: string[]; when?: string; cache?: boolean } = {},
): MergeUnique => ({ table, column, rule: "unique", keys: more.keys ?? [], when: more.when, cache: more.cache, clash });
const exempt = (table: string, column: string, reason: string): MergeExempt => ({ table, column, rule: "exempt", reason });

export const MERGE_REGISTRY: MergeSpec[] = [
  /* ---- history and money: every row moves, nothing clashes ---- */
  move("bills"),
  move("orders"),
  move("orders", "delivery_customer_id"),
  move("order_change_requests"),
  move("payment_receipts"),
  move("payments"),
  move("calls"),
  move("call_ai_drafts"),
  move("call_opportunities"),
  move("complaints"),
  move("reminders"),
  move("follow_up_attempts"),
  move("timeline_events"),
  move("customer_am_changes"),
  move("customer_sales_notes"),
  move("wa_messages"),
  move("wa_replies"),
  move("whatsapp_dnd_events"),
  move("third_party_activities"),
  move("third_party_activities", "distributor_customer_id"),
  move("enquiries"),
  move("tasks"),
  move("price_overrides"),
  move("price_requests"),
  move("cost_calculation_versions"),
  move("hrms_activities"),
  move("hrms_calling"),
  move("studio_activities"),
  move("studio_people_dates"),
  move("studio_posters"),
  /* ---- the handset's records ---- */
  move("mbos_visits"),
  move("mbos_journey_stops"),
  move("mbos_samples"),
  move("mbos_tasks"),
  move("mbos_travel_legs"),
  move("mbos_documents"),
  move("mbos_competitor_records"),
  move("mbos_internal_notes"),
  move("mbos_lead_validations"),
  move("mbos_held_items"),
  move("sample_feedback"),
  /* ---- the lead's own story: moved as written, never edited ---- */
  move("lead_stage_transitions"),
  move("lead_negotiations"),
  move("lead_trash_events"),
  move("lead_verification_corrections"),
  /* ---- the ERP ---- */
  move("erp_orders", "billing_customer_id"),
  move("erp_orders", "delivery_customer_id"),
  move("erp_order_intakes", "billing_customer_id"),
  move("erp_order_intakes", "delivery_customer_id"),
  move("erp_transports", "billing_customer_id"),
  move("erp_transport_messages"),
  move("erp_order_ratings"),
  move("erp_requests"),
  move("erp_money_txns"),
  move("erp_order_inbox"),
  move("erp_customer_returns"),
  move("invoice_corrections"),
  move("invoice_corrections", "customer_id_after"),
  /* ---- the sheets: so a re-read keeps matching the survivor ---- */
  move("sheet_order_rows", "matched_customer_id"),
  move("sheet_taken_order_rows", "matched_customer_id"),
  move("sheet_field_activity_rows", "matched_customer_id"),
  move("sheet_customer_master_rows", "matched_customer_id"),
  move("sheet_customer_master_rows", "projected_customer_id"),
  move("field_customer_pins", "matched_customer_id"),
  move("field_activity_customer_decisions"),
  /* ---- rows with a unique key ---- */
  { table: "customer_contacts", column: "customer_id", rule: "contacts" },
  unique(
    "customer_distributors",
    "customer_id",
    "One distributor per shop: the survivor's stands. The loser's link stays on the losing record.",
  ),
  unique(
    "customer_distributors",
    "distributor_customer_id",
    "A shop already linked to the survivor keeps that link; the duplicate link stays on the losing record.",
    { keys: ["customer_id"] },
  ),
  move("distributor_salesmen", "distributor_customer_id"),
  unique("lead_dead_requests", "customer_id", "Only one pending Dead request per lead: the survivor's stands, the loser's stays on the losing record.", {
    when: "state = 'pending'",
  }),
  unique("customer_status_requests", "customer_id", "Only one pending request of a kind per customer: the survivor's stands, the loser's stays on the losing record.", {
    keys: ["kind"],
    when: "status = 'pending'",
  }),
  unique("distributor_profiles", "customer_id", "One profile per distributor: the survivor's stands."),
  unique("focus_customers", "customer_id", "One focus entry per customer: the survivor's stands."),
  unique("monthly_targets", "customer_id", "A month the survivor already has a target for keeps it; the loser's figure for it stays on the losing record.", {
    keys: ["year", "month"],
  }),
  unique("customer_brand_targets", "customer_id", "A brand line the survivor already has a litre target for keeps it; the loser's stays on the losing record.", {
    keys: ["year", "month", "brand_id"],
  }),
  unique("customer_health_snapshots", "customer_id", "A period the survivor already has a snapshot for keeps it.", { keys: ["period"] }),
  unique("top_customer_report_rows", "customer_id", "A report the survivor already appears in keeps its row.", { keys: ["report_id"] }),
  unique("studio_forward_recipients", "customer_id", "A forward the survivor is already a recipient of keeps that row.", { keys: ["forward_id"] }),
  unique("erp_customer_profiles", "customer_id", "One ERP profile per customer: the survivor's stands."),
  unique("tally_party_links", "customer_id", "One Tally party per customer: the survivor's link stands."),
  unique("customer_place_lookups", "customer_id", "One place lookup per customer: the survivor's stands.", { cache: true }),
  unique("follow_up_states", "customer_id", "Derived from the bills and rebuilt for the survivor; the loser's copy is dropped.", { cache: true }),
  unique("inactive_watch_items", "customer_id", "Derived and rebuilt for the survivor; the loser's copy is dropped.", { cache: true }),
  unique("queue_snapshots", "customer_id", "A day's snapshot the survivor already has keeps it.", { keys: ["day", "user_id"] }),
  /* ---- jsonb lists that hold ids ---- */
  { table: "hrms_journeys", column: "customer_ids", rule: "jsonb" },
  { table: "price_lists", column: "pending_moves", rule: "jsonb" },
  /* ---- exempt: not references a merge may rewrite ---- */
  exempt("customer_merges", "survivor_id", "The merge record itself."),
  exempt("customer_merges", "loser_id", "The merge record itself."),
  exempt("customer_aliases", "old_id", "The alias is how the old id keeps resolving."),
  exempt("customer_aliases", "survivor_id", "The alias is how the old id keeps resolving."),
  exempt("audit_log", "entity_id", "History names the id as it was when it happened."),
  exempt("sync_conflicts", "entity_id", "History names the id as it was when it happened."),
  exempt("mbos_sync_receipts", "entity_id", "The idempotency ledger: a replayed key must find its own receipt."),
  exempt("mbos_activity_locations", "entity_id", "Where an activity was done, keyed by the record it was done on."),
  exempt("mbos_deletions", "entity_id", "The loser's tombstone is written by the merge itself."),
];

/** Every handled or exempt `table.column`, for the introspection test. */
export function mergeCoverage(): Map<string, MergeSpec> {
  return new Map(MERGE_REGISTRY.map((s) => [`${s.table}.${s.column}`, s]));
}
