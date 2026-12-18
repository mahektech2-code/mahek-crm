# Customer order tracking: implementation plan

Status: built on branch `feat/order-tracking-enhancement`. Written 18 Dec 2026 against `origin/main` (commit a2469445).
Build on a fresh branch from `main`; `feat/reopen-lost-leads` is far behind.

## Decisions taken

| Question | Decision |
|---|---|
| Tracking link | One link per order; the page behind it updates (as today) |
| Waiting for the MRP check | Page shows "Order Confirmed" |
| Releasing a production hold | Goes to Under Process (as today) |
| Holds from the Orders screen | Customer keeps seeing them |
| MRP hold wording | Fixed text per reason, no tick, no editing |
| 7 PM / 10 AM | Page changes only, no repeat WhatsApp |
| WhatsApp templates | Unchanged |
| Holidays | Company-wide holidays plus the working-week setting |
| Mixed orders | "Order Ready" only when the whole order is ready |
| Moving Scheduled to Under Process | Button on a new "Scheduled" tab of MRP Check |
| Orders already cleared | Count as Under Process |
| Rest of section 19 | On hold |

## Confirm before or during the build

1. **MRP hold WhatsApp.** The MRP check's Hold sends no WhatsApp today (`holdOrder` never calls `tellHold`). The prompt's section 6 asks for one at once. This plan changes the page only. Adding the send is small, but needs a hold template set in settings, else there is nothing to send with.
2. **Scheduled orders and the production plan.** This plan leaves them off the day's production plan until they are moved to Under Process.
3. **MRP holds that are internal today** stay internal. Only new holds show to customers.

## Phase 1: Last Updated and LR order

No dependency on the other phases.

- Migration: `erp_transport_events.recorded_at` (timestamptz). Add it without a default, then set `default now()`, so old rows stay empty rather than getting a false time.
- `buildJourney` (`src/lib/erp/engines/order-tracking.ts`): `lastUpdated` also considers shared transport events (`recorded_at`, falling back to `at`). Today it counts only milestones and holds.
- Timeline order: sort steps in journey order, not by time, so a late LR upload stays above In Transit. Holds still slot in by time.

## Phase 2: Under Process or Scheduled

- Migration: `erp_orders.production_mode`, `under_process` or `scheduled`, not null, default `under_process` (this covers orders already cleared). `status` stays as it is.
- MRP board (`src/app/erp/mrp-check/mrp-board.tsx`): replace the checkbox with two radios, neither preselected. Clear stays disabled until one is picked.
- `mrpActions` and `clear` (`src/lib/erp/screens/order-hub.ts`): the list prompt's "OK" dropdown becomes the same two choices; the handler refuses anything else.
- `releaseOrderHold`: set `under_process` when releasing a production hold.
- New "Scheduled" tab with "Move to Under Process", for the Production Head only, audited.
- `src/lib/erp/production-plan.ts`: leave scheduled lines off the plan (see confirm 2). Check the Orders screen's Production list and show a "Scheduled" mark there.

## Phase 3: What the customer sees

**Status rules** (pure, in the tracking engine; computed each time the page is opened, so no new scheduled jobs):

| Situation | Customer sees |
|---|---|
| Confirmed, MRP check pending | Order Confirmed |
| Cleared as Scheduled | Scheduled for Preparation |
| Under Process, working day, 10:00 to before 19:00 IST | Preparing Your Order |
| Under Process, any other time | Scheduled for Preparation |
| Every line ready | Order Ready |
| On hold | Order on Hold |
| Later stages | As today; real progress always wins |

- The 10:00 and 19:00 hours become settings in `src/lib/config/registry.ts`.
- `readOrders` must also read the production check and mode. `deriveSteps` records "preparing" when production clears, not when accounts approve. Scheduled and Preparing are one timeline row with two labels.
- **MRP hold:** always visible to the customer, with the five sentences from section 6 of the prompt and the order number filled in. Remove the "Tell the customer" tick and the text box. Staff remarks stay private.
- **Expected date and delay:** from In Transit on, show the typed date, else the calculated one, even once past. From the next day add "Delivery Delayed: N days". Show a revised date only where a delay hold carries one. After delivery show the actual date. Leave `customerExpectedDay` alone, because Logistics messages use it.

## Phase 4: Page layout (`src/app/t/[token]/page.tsx`)

- **Header:** logo from `public/brand/mahek-logo.png`, company name larger than the order number, customer and order date. Bill number only once the invoice step is reached, and never on the delivery party's link.
- **Status card** below the header: icon, heading, description, hold reason, expected date, delay. Reuse the icons in `components/shell/icons.tsx`; draw any missing ones in the same style. "Near Destination" is a card state only, not a new timeline step.
- **Transport block** below the card: Transporter, LR No., Reached, Going To; 2×2 on a phone; then Last Updated. Hide empty fields, and hide the block if all are empty. It replaces the "On the way" card.
- **Timeline:** same dots. In Transit shows the cities reached and where it is going.
- Products and documents unchanged. Existing colours only.

The Update LR wordings from section 15 become the page's descriptions. The Update LR screen, follow-up dates and WhatsApp sending stay as they are.

## Tests

- `engines/order-tracking.test.ts`: 09:59, 10:00, 18:59, 19:00, Sunday, holiday; hold; ready; late LR order; Last Updated from a city update; delay on the expected day and the day after.
- `engines/order-hub.test.ts` and `erp-order-tracking.test.ts`: clear needs a choice; move to Under Process; release; MRP hold visible with fixed text; no bill number on the delivery link.
- Run the full suite once after the last change, then check the page at phone and desktop width.

## Release

1. Phase 1.
2. Phases 2, 3 and 4 together, so the new choice and what the customer sees arrive at the same time.
3. Tell the Production Head about the two choices and the Scheduled tab before it goes live.

The approved screenshots were never attached, so the layout follows the written description and the existing design.
