# Tally (TallyPrime: read, and ONE write)

<!-- Read AGENTS.md first. Loaded only when needed. -->

**MahekOne READS TallyPrime, and writes exactly one thing to it: a Sales
voucher, when Accounts confirm a bill** (below, "Creating the bill in Tally",
December 2026 — until then it never wrote at all). Every other request in
`lib/tally/xml.ts` is an Export; `xml.test.ts` fails on an Import there, and
`sales-voucher.test.ts` fails if any file but `lib/tally/sales-voucher.ts`
holds an Import request. What is read lands in tables of its own —
`tally_sync_runs`, `tally_ledgers`, `tally_vouchers`, `tally_stock_items` —
and nothing in `bills`, `customers` or outstanding is derived from them.
Accounts → Tally shows where Tally and MahekOne disagree; deciding which is
right is a person's job.

**How the droplet reaches it.** Tally runs on two office PCs, `tallyserver`
and `desktop-5t9qgoo`, on the company Tailscale network with the droplet
(`mahekone-droplet`, installed 2 December 2026, key expiry off on all three).
Tally's XML server listens on port 9000 of each. The app container reaches
the Tailscale addresses through the host with no extra configuration — the
droplet was joined with `--accept-dns=false`, so use addresses, not MagicDNS
names. The addresses are the `tally.hosts` setting, tried in order.

**The two PCs are ONE set of books.** The company's data folder is
`E:\TallyPrime\Tally Data\100003` on Tallyserver; the desktop opens it as
`\\TALLYSERVER\Tally Data\100003`. Verified the same ledger for ledger and
voucher for voucher on 2 December 2026. So the second PC is a standby, not a
second source, and nothing is summed across them.

**The PCs are on from about 10am to 5:30pm, and Tally is read only then.**
The half-hourly cycle (`sheet-sync.sh cycle` → `?mode=tally-sync`, at :07 and
:37 past each hour India time) calls the job round the clock, but outside
`tally.readFrom`–`tally.readUntil` (10:00–17:30) it returns at once, asks no
PC and records no run — a night of "PCs off" rows said nothing (the window is
`lib/tally/window.ts`, pure). With 17:30 the first read is 10:07 and the last
17:07. Read Tally now — any run a person started — is not held to the window.
A blank or unreadable time means read round the clock, never read never.
Inside the window, a run that finds every PC off records itself `offline` —
not a failure — and the next run that finds one reads the WHOLE year again, so
nothing entered meanwhile is missed. `tally.expectedByHour` (noon) is when the
Admin Console turns red if nothing was read today.

**Why a TDL report and not Tally's collections.** Asked for its Voucher
collection, Tally sends every field of every voucher whatever FETCH or
NATIVEMETHOD says: 30 MB and eleven seconds for one year, with Tally's screen
frozen for the person typing while it answers. A report that names its own
fields sends 1.6 MB in under two seconds, ledgers in a third of a second. That
is what makes a full read every half hour affordable — and a full read is the
only way to see a DELETION in Tally (an AlterID cursor sees edits only).
Unchanged rows are hash-compared and cost no write; a row gone from Tally is
marked `removed_at`, never deleted, and brought back if it reappears.

**Guards that exist because the failure is silent.**
- An empty voucher list from a company that had a book is refused (Tally
  mid-load), rather than marking the year removed.
- Rows are keyed `(company, guid)`. Tally starts a new company each financial
  year and keeps GUIDs across the split; with two companies open, the read is
  pinned (`SVCURRENTCOMPANY`) to `tally.company`, or the newest books.
- Balances come back unsigned (`$$NumValue`) with the side apart
  (`$$IsDebit`): stored signed, positive = debit (a debtor owes us).
- Party names carry stray `&#13;&#10;` and Tally emits `&#4;`, which no XML
  parser accepts — so `decodeTallyText` is a decoder of its own.

**Matching bills is by NUMBER, normalised.** Mahek's bill numbers are Tally's
(`MMI/26-27/1119`). A multi-line order became bills `…/1119/1`, `/2` here and
is summed back onto `…/1119`. Padding is not a difference: Tally writes
`MMI/26-27/1982`, some bills here say `MMI/26-27/001982` — before that rule,
seven identical bills showed as missing on each side. Only series Tally itself
uses are expected there; a bill before the company's books start is last
year's. First run on the real book: 2,100 of 2,177 sales match.

**Debtors are linked through bills, never by name.** A Tally ledger is a name;
a customer is an id (AGENTS.md, "a person is an id"). `linkParties` takes, for
each Tally party, the customer most of its matched bills belong to, and leaves
a tie unlinked. MahekOne's outstanding never nets credit off, so a Tally
credit balance compares as nothing owed.

**Where it lives.** `lib/tally/xml.ts` (pure: requests and parsing),
`lib/engines/tally-compare.ts` (pure: the comparison),
`services/tally-sync-service.ts` (the read and the store),
`services/tally-read-service.ts` (what the screens show),
`actions/tally.ts` (Read now — platform administrators; Sync now on Accounts
→ Tally — `payment.record`, beside the half-hourly read and never instead of it), Admin → Tally
(the PCs, live; every read), Accounts → Tally (`accounts.tally`: Bills,
Debtors, Vouchers, Money in and out, What ledgers are for). Settings: Accounts → Payments → Tally.

**Testing against the real Tally from a laptop.** Tunnel through the droplet,
`ssh -L 19000:100.113.96.54:9000 deploy@<droplet>`, set `tally.hosts` to
`127.0.0.1:19000` in the local database, and `npm run jobs -- tally-sync`
(outside office hours, blank `tally.readFrom` first: a terminal run is held
to the window like the cycle).

## Money in and out (December 2026)

**Why.** The expense work needs to know what actually left the bank and the
cash box, and for what. A voucher HEADER cannot say: on about half of Mahek's
payments Tally's "party" is the bank itself. So the ledger LINES of every
voucher that touches a bank or cash ledger are read into `tally_voucher_lines`
(signed, debit positive; the others are passed over and not kept).

**Only what changed is asked for.** `voucherLinesRequest` takes an AlterID, and
`tally_companies.lines_alter_id` is the highest one read. Everything is read
again when the set of bank and cash ledgers changes (`money_key` — an account
added later has old vouchers that were skipped) or when Tally's highest AlterID
falls below the cursor (a backup restored). Deletions still come from the full
header read: a line counts only while its voucher stands, so every read of the
lines joins `tally_vouchers` and leaves out removed, cancelled and optional.
A failure is `tally_companies.lines_error`, shown on the screen; it never fails
the run and never moves the cursor. A Tally that does not know the bank fields
is asked again without them: the money arrives, the UTR and clearing date do
not.

**The proof is on the screen.** Each account shows Tally's closing balance
against its opening plus every line read. Anything but "add up" means lines are
missing. Balances are shown only to `payment.confirm`.

**Two companies.** `tally.otherCompanies` (MELODY MARKETING) names companies
read beside the main one whenever a PC has them open. They write no
`tally_sync_runs` row, because the newest good run names the main company to
every other screen. And `pickCompany` never returns one of them while
`tally.company` is blank: before that, a PC with only Melody open was read as
the main book, and **Create bill would have put a Mahek bill into Melody's**.

**What a ledger is for.** `lib/tally/ledger-map.ts` (pure) suggests a kind, and
for an expense one of the subcategories in `expense_subcategories`, from
the ledger's group and name. What the name does not say is left unsorted, never
put under Miscellaneous. A person's answer is `tally_ledger_roles`, kept by
GUID so a rename in Tally does not lose it, and it wins over the suggestion
for every movement, past and future. Confirming needs `payment.record`.

**A transfer between our own accounts is not spending.** It shows on both
accounts and is counted once in the totals; a bank charge on the same voucher
is money out. Nothing here makes an expense, a payment or an allocation.

## Creating the bill in Tally (December 2026)

**Why.** Accounts made each bill in Tally by hand and typed its number into
MahekOne. Nothing checked the number against Tally, so a bill could be
"billed" here that Tally never had: MMI/26-27/2198 was confirmed at 13:23 on
5 December 2026 and was still missing from Tally an hour later. The user
decided MahekOne makes the voucher itself.

**The switch is `tally.createBills`, ON by default** (Settings → Accounts →
Tally). On, Confirm on Accounts → Bills to make in Tally creates the voucher
and nobody types a number. Off, everything is as before: make it in Tally,
type the number. It shipped off (0390) so the first write to the office book
could be watched; the user turned the default on on 7 December 2026, and
`0393_tally_create_bills_on` moved the seeded `false` on deployments already
carrying it — matching `updated_by_id is null`, so a value somebody chose on
the Settings screen is left alone. Because the default is on and the suites
truncate `app_settings`, an integration test that types a bill number pins it
off first: `billIt` and `typedBillNumbers()` in `erp/test-bill.ts` OVERWRITE
the row with `false` (inserting only if absent was the first try, and failed
CI on #1312: a row is already there by then). A test wanting Tally creation
sets it after.

**The order is the point: Tally first, then the bill here.** `confirmBills`
→ `confirmInTally` asks every rule Bill it asks (`billRefusal`) BEFORE
anything is sent, then `createBillInTally` sends the voucher, and only on
Tally's `CREATED 1` does `doBill` record the bill with the number Tally took.
If `doBill` then refuses, the write is marked `unrecorded` and the refusal
names the voucher now standing in Tally alone — the one case a person must
fix (cancel it in Tally, or record it).

**The decisions the user made (5 December 2026):**
- **The app picks the number**: one past the highest in the series among
  Tally's live vouchers (read just before sending), every `erp_orders.tally_bill_no`
  and every write not `failed`. A number confirmed here that never reached
  Tally is still taken. The series is `tally.billNumberFormat`, `MMI/{fy}/`,
  so April starts at 1. One send at a time across the app
  (`pg_advisory_xact_lock`), because "one past the highest" picked twice is
  two bills with one number.
- **Unlinked names are refused, never created.** A voucher names stock items
  and a party ledger exactly. `tally_item_links` (product → item) and
  `tally_party_links` (customer → ledger) hold them. A product whose name is
  exactly one Tally item's, or a customer with exactly one debtor ledger
  carrying its GSTIN, is linked on the spot (nobody had a choice); anything
  else shows in the Confirm dialog with suggestions and a Link box. An item
  must count in Can — a line here is cans.
- **E-invoice (IRN) and e-way bill stay in Tally**, done by Accounts after.
- **Tally off means nothing is billed — by Create.** That decision stood for
  three days. On 7 December 2026 the user decided billing must never stop on
  the connection: Confirm now offers BOTH ways on every bill (below, "Two
  ways to confirm"). A bill mixing GST and no-GST lines is still refused
  either way.

**The voucher is the office's own shape** (read off MMI/26-27/2197): Item
Invoice, voucher type Sales, each line a stock item at a rate per Can with
its discount, from `tally.godown` / `tally.batch` into `tally.salesLedger`,
then CGST + SGST (same state, by GSTIN's first two digits against
`tally.companyStateCode`, else the profile state) or IGST, then
`tally.roundOffLedger`, the party with a New Ref bill allocation, transporter,
destination and terms in the dispatch details, "MahekOne order N" as the
narration. Transport on a line needs `tally.freightLedger`, else refused.

**GST is worked the way Tally works it**: on each rate's taxable total, half
to CGST and half to SGST, each rounded — not summed from MahekOne's
line-by-line GST (`billFigures`), which differs by a paisa now and then
(2197: ₹6,771.52 vs ₹6,771.51). So the rounded total can, rarely, be a rupee
off MahekOne's own figure for the same order — inside
`tally.amountTolerancePaise`, so the comparison does not flag it.

**`tally_bill_writes` is written BEFORE the send**, outside the lock's
transaction, so a send that never came back is on record. Statuses:
`sending` → `created` → `recorded`; `failed` (Tally refused — its number is
free again, the unique index skips failed rows); `unknown` (no answer: Tally
may or may not have made it); `unrecorded`. A request with a write in
`sending`, `unknown`, `created` or `unrecorded` is never sent a second
voucher: the next Confirm reads Tally's list first, and if that number is
there it records THAT voucher (an unrecorded one is recorded once whatever
refused it is fixed); if it is not, the old send made nothing — it becomes
`failed` and a fresh voucher is made. Accounts → Tally lists every write
still unfinished, in red.

**Where it lives.** `lib/tally/sales-voucher.ts` (pure: number, place of
supply, the XML, Tally's answer), `services/tally-bill-service.ts` (links,
the send, the write log), `confirmInTally` / `tallyBillPreview` in
`erp/screens/sales.ts`, the Confirm dialog in
`app/accounts/tally-bills/bills-screen.tsx`. The end-to-end test runs Confirm
against a fake Tally on a local port (`erp-sales.test.ts`) — no test ever
writes to the office book.

## Two ways to confirm (7 December 2026)

**Why.** With Create on by default, a Tally PC switched off or a name not yet
linked stopped billing outright. The user asked for both ways on every bill
"so that work will not get stuck even if the connection is not working". The
design was agreed on a canvas first (Accounts → Bills: auto or manual Tally
bill — flow).

**The dialog has two tabs**: Create in Tally (`mode: "tally"`, the voucher
path above) and Made it in Tally myself (`mode: "hand"`: type its number and
date, attach the PDF). `tally.createBills` no longer switches anything off:
it is the tab Confirm OPENS on. `openingTab` (pure, `lib/tally/manual-bill.ts`)
opens the hand tab anyway when the bill is Mylac, Tally was offline on its last
read, or a name is not linked — with that reason pre-picked. Stale (a failed or
old read) still opens on Create: Create asks Tally itself, and on "could not be
reached" the dialog flips to the hand tab with everything typed kept.

**By hand, where Create was the default, a reason is required** (`HAND_REASONS`:
not reachable, name not linked, already made in Tally, other + words). It is
stored on `erp_bill_requests.hand_reason` beside `made_in` (`tally` | `hand`,
0394) and audited as `erp.order.billByHand`. With the default off no reason is
asked. A Mylac bill's reason is "Mylac bill" without asking.

**Checks a typed number gets, beyond Bill it's own** (`confirmBills`):
a bare number ("2204", "002204") becomes this series' (`spellTypedNumber`); a
date after today is refused; and `handNumberRefusal` refuses (a) ANY number on
a bill whose own send is unfinished — it may have made this very bill — and
(b) a number an unfinished send for another bill holds.

**An unanswered send locks the bill on both tabs.** The preview's `openSend`
makes the dialog show Check Tally instead of tabs (`opening.tab === "settle"`).
`checkTallyBill` reads Tally's list and settles it without ever making a
voucher: there → recorded under that number; not there → the send `failed`,
both ways open. When Tally still can't be asked, `answerTallyBill` takes the
person's own look at the office PC — "it IS there" records it, "it is NOT"
frees the number — written on the send with their name and audited as
`erp.order.answerTallySend`. A wrong "not there" shows up on Accounts → Tally
as a voucher with no bill here.

**The reach chip** on the list and the dialog is `tallyReachNow`: the newest
`tally_sync_runs` row — good and within `tally.onlineWithinMinutes` (45) is
online, every PC off is offline, anything else "last read at". A hint only.

## Billed today, e-invoices read back, managers-only by hand (7 December 2026)

The three pieces the two-ways design left for later.

**Billed today** — Accounts → Bills to make in Tally has two views,
`To make` and `?view=billed` (`billed-today.tsx`). Every request confirmed in
today's working-day window (`dayBoundaryWindow`, never a hand-made offset),
read by `billedRequestsBetween` in `lib/erp/screens/sales.ts`: orders billed
together are ONE row (they share the number), its total rounded once for the
whole invoice. Each row says how it was made (`made_in`, `hand_reason`), who
confirmed it and when, and `tallyStanding` (pure, `lib/tally/billed-today.ts`):
a live sales voucher under its number (`matchKey`) for the same total within
`tally.amountTolerancePaise` is **In Tally**; another total is **Total
differs** by how much; none is **Not seen yet** — and **Not in Tally** (red)
only once `tally.seenWithinMinutes` (120) has passed AND a read has happened
since it was confirmed. Tally being off is not the bill's fault, so without a
read since, it waits however long.

**E-invoice and e-way bill, read back.** Each good read then asks for the
sales bills of the last `tally.einvoiceDays` (10; 0 stops it) as the Voucher
COLLECTION, every field (`einvoiceVouchersRequest`, still an Export). Not a
named-field report: a field whose method this Tally release does not know can
fail the whole report, and the e-invoice methods have moved between releases.
A week or two of sales bills is small, so the 30 MB problem above does not
apply. `parseEinvoices` finds the numbers by SHAPE under whatever tags this
release uses — the 64-hex value under an IRN tag, the long number under ACKNO,
its date under ACKDATE, the 12-digit number under an e-way bill tag
(EWAYBILLDETAILS.LIST's BILLNUMBER, or an EWAYBILLNO of its own) — and keeps
them in `tally_einvoices` (0396), keyed `(company, guid)` like the vouchers,
never deleted for falling out of the window. **Not yet confirmed against the
real office Tally** — the tag names were written from TallyPrime's export
format, and the parser tolerates the variants. The first reads will say: when
sales bills come back and none carries a number, the run's `einvoice_error`
lists the e-invoice tags it DID see (Admin → Tally, under each read), which is
what to fix the parser from. The e-invoice read never fails the run: its error
is `einvoice_error`, the main read is already stored.

**Managers-only by hand** — `tally.handBillsWhileOnline`: `everyone` (default)
or `managers`. With `managers`, recording a bill made by hand is the Accounts
manager's (`payment.confirm`, the decisions that are that level's alone)
whenever Create in Tally could have made it. Anybody still may for a Mylac
bill, a name not linked, a bill "Already made in Tally" (refusing that would
make it twice), or when Tally is not answering. That last is asked of Tally
LIVE (`probeTallyHosts`, 3 seconds), never of the last read: a read 40 minutes
old says nothing about a Create that just failed, and the whole point of the
hand tab is that billing never stops. Pure rule: `handWhileOnlineRefusal` in
`manual-bill.ts`; the preview's `handLimited` tells the clerk up front.

## Receipts (24 December 2026)

Accounts → Tally → Receipts sets each Tally receipt from a customer beside the
payment entered here (`engines/tally-receipts.ts`, pure;
`tally-receipts-service.ts`). A party is a customer through the bills both
sides hold, never by its name. Statuses: not entered here, amount differs, on
another customer, only in MahekOne, match. A receipt entered here in parts is
one receipt. It starts at `tally.receiptsFrom`: earlier payments came from the
sheet, which kept them another way.

**NOTHING IS ENTERED UNTIL A PERSON PRESSES THE BUTTON.** Enter it fills the
payment from Tally and saves it through the ordinary receipt path, confirmed,
and remembers which Tally receipt it came from (`entered_for`), so it is never
offered twice. Correct it is the ordinary edit: the old entry is reversed with
a reason. "Leave it as it is" / "Not ours to enter" needs a reason, is kept in
`tally_receipt_reviews`, and Look again takes it back.

**100 TIMES TOO BIG COMES FIRST.** A payment typed without its decimal point is
exactly 100 times Tally's; the dialog offers what was typed with its point back.

**Debtors are compared per company on that company's own bills.** M/ bills
belong to MELODY MARKETING, MMI/ to MAHEK. Comparing a customer's whole
outstanding with one company's ledger made both look wrong.

## Supplier payments (24 December 2026, reworked 28 December)

What is still to pay on purchase bills comes to what Tally says we owe that
supplier. Every read of Tally ends in `settleAllSuppliers`
(`tally.settleSuppliers`, on by default); a person does one supplier with
Match to Tally on Accounts → Tally → Supplier payments. The rules are
`engines/tally-suppliers.ts`, in this order: a bill from before Tally's books
that it did not open owing is paid; a payment of exactly a bill's amount, on
or after its date, paid that bill; of the rest the NEWEST are what is owed,
the last in part. Payments left over are laid on the settled bills oldest
first, only to say what paid them.

- **Payments are rows** (`vendor_payout_payments`); the paid columns on
  `vendor_payouts` are their cache, rebuilt by `restatePayout`. Nothing else
  writes them. An open payout with a paid amount is part paid. A row is voided,
  never deleted.
- **`tally` rows are derived**, for the company they came from: worked out
  again each read and replaced only when the answer changed. A person's rows,
  and last year's company's, are never touched. A payment recorded here and
  also in Tally (same money within a week) counts once.
- **Left alone:** a bill bought since Tally's last purchase bill from them (not
  typed there yet), and one a person kept back (`tally_skip`, also set when
  Tally's payment is undone on Cash flow).
- A supplier is linked by two or more purchase bills with the same number AND
  amount, by one GSTIN, or by hand (`tally_supplier_links`). An unlinked one is
  never settled. Any difference left is said on the screen, not forced away.

Until 28 December a person ticked each bill and only exact amounts counted, so
lump and part payments left paid bills outstanding.

## Invoices corrected in MahekOne (December 2026)

An administrator's correction or cancellation is not written to Tally. It waits
on Accounts › Tally › Corrected invoices until a read agrees; see
`invoice-corrections.md`.

## Credit notes (Add CN)

Accounts → Credit notes. A clerk raises a credit note across bills and SKUs
(`credit-note-raise-service.ts`); nothing moves. Approving it (the Delete tick
on that screen, `creditnote.issue`) sends one **Credit Note** accounting
voucher to Tally (`lib/tally/credit-note-voucher.ts`, Create only), and only
after Tally says CREATED is the Adjustment receipt written under Tally's
number. A send with no answer is looked for in Tally before anything is sent
again. Cancelling in MahekOne leaves the voucher in Tally; it is cancelled
there by hand.

Before the first real one: set the credit note ledger
(`tally.creditNoteLedger`, blank sends nothing), check the voucher type and
number series, and have the accountant confirm the GST treatment. Amounts
include GST; the voucher books the tax back to the CGST/SGST (or IGST)
ledgers at each line's rate (18% where the order states no net figure).
