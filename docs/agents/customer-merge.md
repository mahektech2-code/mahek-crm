# Customer merge (Admin only)

<!-- Moved verbatim out of AGENTS.md so it loads only when needed. Read AGENTS.md first. -->

**Two records of ONE real customer are joined by an Admin, never by a rule.** A matching GSTIN, name or number
only puts a pair on `/crm/leads/intake/duplicates`; the Admin opens `/crm/customers/merge?a=&b=` (from that screen,
or "Merge duplicate" on the customer record, Admin only), sees both records, their history counts (calls, visits,
orders, bills, payments, receipts, complaints, timeline…), where they disagree (Direct/Third-party, status,
salesperson, telecaller, back office, Sales Manager, distributor, lead stage) and each side's billed / received /
outstanding, picks the survivor, gives a reason and TYPES `MERGE <loser's customer code>`. The Admin check
(`user.role === "admin"`) is in `customer-merge-service.ts`, on both the preview and the merge, because an action is a URL.

**One transaction, and the loser is kept.** `mergeCustomers` locks both rows (fixed order), writes `customer_merges`
(before-snapshot of both rows, what moved, what clashed, the totals), repoints every reference, hides the loser
(`deleted_at` + `merged_into_id`; it is NOT in the trash and cannot be restored), writes `customer_aliases(old_id →
survivor)`, tombstones the loser on every handset, writes an audit row and a `customer_merged` timeline entry. A
lead that now holds invoiced orders converts by the ordinary rule. The totals are checked INSIDE the transaction
(billed, paid, order value, confirmed receipts: survivor after = both before) and the merge rolls back if they differ;
outstanding is then rebuilt from the bills, never added.

**`lib/customer-merge-registry.ts` lists every column that holds a customer id** and the rule for it: `move`,
`unique` (the survivor's row stands; the loser's clashing row stays on the hidden loser and is counted in the merge
record; derived caches are dropped), `contacts`, `jsonb`, or `exempt` with a reason. The integration test reads the
live catalogue (every FK to `customers`, every `*customer_id(s)` column, the jsonb id lists) and FAILS if a new table
is on none of them: add it there when you add a reference to `customers`.

**Aliases are followed where an id arrives from outside:** the CRM, Accounts and lead record routes redirect an old id
to the survivor; `ingestSyncBatch` rewrites the customer fields of a pushed item (`followAliases`) so an old handset
naming the loser loses nothing; the sheet projection resolves a merged party's code to the survivor and leaves the
losing row alone. NOT followed (stated, not hidden): the handset pull (the loser is tombstoned and the survivor re-sent
instead), Tally party links (one per customer: the survivor's stands), and the duplicate check at creation (the
loser's phone/GSTIN are no longer matched).

**A merge never changes classification silently**: when one is Direct and the other Third-party the Admin must choose;
a Dead record on either side needs a ticked warning; a trashed or already-merged record is refused. There is no
un-merge; the snapshot in `customer_merges.before_snapshot` and the `moved` / `clashes` counts are enough to do one by hand.
