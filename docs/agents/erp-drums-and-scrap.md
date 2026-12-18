# Empty drums and scrap

<!-- Moved verbatim out of AGENTS.md so it loads only when needed. Read AGENTS.md first. -->

**A DRUM IS REGISTERED WHEN IT IS EMPTY, OFF ITS EXISTING GRN LABEL.** The GRN
is not redesigned and never edited: production scans the drum's lot label
(the purchase register's `lot_no`, or its id) once the material is used up,
weighs the empty drum, and `recordEmptyDrum` (`lib/erp/drums.ts`) writes an
`erp_empty_drums` row that COPIES the GRN, supplier, material, lot and the
declared empty weight (`erp_inward.empty_drum_weight`). From then on the
record carries the link, so a label that tears or falls off in the yard costs
nothing. The rules are pure in `engines/drums.ts`; the screens are
`screens/scrap.ts`; the phone's Empty drum entry is two factory ops,
`drumLookup` and `emptyDrum`, and the `drum` route in both factory apps. Who
on the floor sees it is `erp.drums.factoryDepartments` plus every supervisor.

**OWNERSHIP IS READ, NEVER GUESSED.** `erp_inward.drum_ownership` (the GRN
line's "Drums belong to", chosen by the receiver and compulsory on a chemical line; `naked` = came loose, no drums, never falls back to the supplier) wins over
`erp_suppliers.drum_ownership` ("Their drums are"); null on both is a drum in
`review`, which the Production Head classifies with a sentence. A lot whose
owner a person decided under the first version of this module
(`erp_purchases.drum_ownership`, carried by `0257` with every drum, sale and
receipt 0256 recorded) wins over both. Changing an
already-classified drum's owner is an `erp_drum_adjustments` row of kind
`ownership`, approved by somebody else holding `scrapApprove`.

**A LOT'S DRUMS ARE LISTED FROM THE GRN, NOT ONLY ONCE EMPTIED (Nov 2026).**
Until then a drum appeared nowhere until production scanned it empty. In
production that meant 6 of 663 drums since tracking began were ever recorded,
Mahek stock held only opening stock, and the module read as broken.
`drumsInUse` (`lib/erp/drums.ts`) reads each Chemical lot's drum count less its
non-cancelled records, with the owner resolved by `ownershipOf(pOwn ?? iOwn,
sOwn)` — the scan's own rule — and unknown left unknown. It is READ, never
stored: no `erp_empty_drums` row exists until the scan, so FIFO, sales and
returns are untouched and a full drum can never be sold or returned. Each tab
draws its owner's: Mahek stock the `mahek` lots, Supplier returnable and
Pending by supplier the `returnable` ones (`returnableInUse`), Needs review the
unknown ones, All drums every one, as "In use – not yet emptied" (flag
`drumInUse`, row id `inuse:<purchase>:<n>`, whose one action is Record empty,
prefilled with the lot). Lots received before `erp.drums.inUseFrom` (default
2026-10-11, the day `0257` shipped) are left out — every older GRN would
otherwise read as drums still in the building. In Nov 2026 no supplier carried
"Their drums are", so most lots land on Needs review until somebody sets it.

**ONE RECORD PER DRUM OF A LOT.** A label names a lot and a lot brings
`drums` drums, so each emptied drum takes the next `seq` of its lot under an
advisory lock, held at the database by a partial unique index on
`(purchase_id, seq)`; a fifth drum off a four-drum lot is refused with the four
already recorded. A second drum of the same lot within
`erp.drums.sameLotMinutes` is saved only after the person says it is a
different drum. A GRN with no drum count cannot be checked, so its drums go to
review. The phone's `DRM-…` key is `client_key`: a resend answers from the
first save. The weight must sit between `erp.drums.minEmptyKg` and
`maxEmptyKg` unless a `scrapApprove` holder writes why it is right.

**MAHEK'S DRUMS AND A SUPPLIER'S NEVER MIX.** Status is the stock: `available`
is Mahek's scrap, `returnable` a supplier's drum waiting to go back. A scrap
sale draws only `available` drums and a returnable outward only that
supplier's `returnable` ones, both BY QUANTITY and OLDEST FIRST (`fifoPick`,
over a pool selected `for update`). The allocation is stored on the drums
(`scrap_sale_id`, `return_id`) for traceability; it does not claim anybody
checked those physical drums. A returnable drum named in a sale is refused
with "This drum goes back to its supplier. Use Return drums instead."
whatever button sent it. Nothing holds a balance: every stock figure is a
count of records, and every change is a row in `erp_drum_events`, which a
trigger makes append-only.

**A SCRAP SALE IS A RECEIVABLE, AND ONLY THE ACCOUNTANT CLEARS IT.** What is
owed is the sale less its live `erp_scrap_allocations`, read and never stored.
Money arrives as an `erp_cash_receipts` row on Petty Cash/Bank → Receipts
(`scrapAccounts`) and is matched to one or more sales; `allocateReceipt` locks
both rows and refuses more than the receipt has left or the sale owes. A wrong
match is voided with a reason, never deleted. Production cannot mark a sale
paid. `ref_kind = 'none'` is a sale with no external invoice: it carries NO
reference — a check constraint refuses one — and is traced by its `sale_no`.

**NON-DRUM SCRAP IS A BATCH, NOT A RECORD PER BAG.** Plastic, cardboard and
the rest of the `scrapCategory` reference list are `erp_scrap_entries` by
category, unit and godown, and a sale is refused above recorded less sold.

**CORRECTIONS ARE SOMEBODY ELSE'S.** Opening stock (drums here before
MahekOne, with no GRN — `source = 'opening'`, the one kind of drum the link
check allows), write-offs and owner changes are asked for by one person and
approved by another holding `scrapApprove`, an ERP administrator excepted.
Weight corrections, cancelled entries, cancelled sales (only with nothing
matched) and cancelled outwards need `scrapApprove` and a reason, and keep the
original in the drum's history.

A pending correction is WITHDRAWN by whoever asked for it
(`withdrawDrumAdjustment`, status `withdrawn` since 0367): kept on the list,
nothing about the drums moves, and it can no longer be approved.

## Stock from consumption (0433, 0434)

**NOTHING BELOW APPLIES UNTIL THE GO-LIVE COUNT IS LOADED** (Corrections →
"Go-live drum count", once, by a `scrapApprove` holder). The yard count
replaces every empty drum recorded before it (kept, marked adjusted), and each
lot notes in `erp_drum_lot_baselines` how many of its drums were already empty.

**The per-drum records are still the one ledger.** `syncDrumStock`
(`lib/erp/drum-stock.ts`) runs before drum reads and writes only the
difference: a lot gets a `consumption` record for each whole drum's share that
SFG batches have used (`engines/drum-ledger.ts`, rounded down), and loses an
unweighed, unsold one if the consumption is corrected. Weighing puts the weight
on such a record and adds no stock.

**A NAKED LINE FILLS MAHEK'S OWN DRUMS** (`erp_inward.naked_drums`, never
`drums`): the same records go `filled` inside the GRN's transaction, refused
when short, and come back as the lot is used. A Naked line from before go-live
is inside the count; give it its drum count so those drums return when used.

**ONE PERSON CORRECTS.** A `scrapApprove` holder's write-off, opening or owner
change applies as it is saved.

Drum Type (plastic | ms) is compulsory on a chemical GRN line.

**AN EXCESS SUPPLIER RETURN SENDS MAHEK'S OWN** of the chosen type and godown
(`lent_to_supplier_id`), and the same number of that supplier's later emptied
drums becomes Mahek's (`reclaimed_from_supplier_id`, `reclaimLent`).
Cancelling the return undoes both.

**SALES AFTER THE COUNT** name a Tally Bill or Delivery Challan with its date
(or wait as a `draft`, which moves nothing), sell Plastic and Metal drums
apart, and need no stock for weight scrap; Chemical Scrap still does. Cash on a
sale (`recordScrapCash`) writes receipt, Petty Cash entry and match at once.

**THREE SCREENS, TEN TABS** (0437): `drumWeight` (entry, tare variation,
weight history), `emptyDrums` (Mahek stock, supplier ledger, needs review,
master) and `scrapSales` (new sale, pending payments, history). The older
lists sit behind a tab as `alt`/`more` links. GRN-wise tabs are
`screens/drum-tabs.ts`. A drum weighed before consumption empties it is
`weighed`: kept, not stock, and the first to become stock.

**EMPTY DRUMS BOUGHT** (a `Drum` material on a GRN, with its Drum Type) join
Mahek stock as `purchase` records; reducing or voiding the purchase takes unsold
ones out.
