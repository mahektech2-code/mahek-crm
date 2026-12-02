# Tally (TallyPrime, read-only)

<!-- Read AGENTS.md first. Loaded only when needed. -->

**MahekOne READS TallyPrime and never writes to it.** Every request in
`lib/tally/xml.ts` is an Export; `xml.test.ts` fails on anything else. What is
read lands in three tables of its own — `tally_sync_runs`, `tally_ledgers`,
`tally_vouchers` — and nothing in `bills`, `customers` or outstanding is
derived from them. Accounts → Tally shows where Tally and MahekOne disagree;
deciding which is right is a person's job.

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
`actions/tally.ts` (Read now — platform administrators), Admin → Tally
(the PCs, live; every read), Accounts → Tally (`accounts.tally`: Bills,
Debtors, Vouchers). Settings: Accounts → Payments → Tally.

**Testing against the real Tally from a laptop.** Tunnel through the droplet,
`ssh -L 19000:100.113.96.54:9000 deploy@<droplet>`, set `tally.hosts` to
`127.0.0.1:19000` in the local database, and `npm run jobs -- tally-sync`
(outside office hours, blank `tally.readFrom` first: a terminal run is held
to the window like the cycle).
