import { test } from "node:test";
import assert from "node:assert/strict";
import { AT_TRANSPORT_STUCK_DAYS, attachRefusal, deliversDirect, directWho, pendingOf, callDue, cleanCities, cleanPlace, freightWord, isPaidFreight, lrRowHasAnything, lrUploadName, customerMessage, dueWord, MAX_CITIES_PER_UPDATE, packagesOf, phaseOf, plateIn, rankForLr, routeSentence, runningLate, customerExpectedDay, trackingLink, waLink, watiParams, type MessageFacts } from "./logistics";
import { freightKey, priceFreightTerm } from "./logistics";
import { lineEligibility, staleShares } from "./freight-bill";
import { freightRecoveredPaise } from "./sales";

test("the phase is the stage and the LR together, never stored", () => {
  assert.equal(phaseOf({ lrNo: null, materialStage: "Dispatched" }), "toTransport");
  assert.equal(phaseOf({ lrNo: null, materialStage: "At transport" }), "lrPending");
  assert.equal(phaseOf({ lrNo: "", materialStage: "In Transit" }), "lrPending", "a stage moved with no LR still waits for the LR");
  assert.equal(phaseOf({ lrNo: "LR1", materialStage: "Dispatched" }), "onRoad");
  assert.equal(phaseOf({ lrNo: null, materialStage: "Close - Received to Party" }), "delivered");
});

test("due words are the floor's words", () => {
  assert.equal(dueWord("2026-10-10", "2026-10-10")?.word, "Today");
  assert.equal(dueWord("2026-10-11", "2026-10-10")?.word, "Tomorrow");
  assert.equal(dueWord("2026-10-08", "2026-10-10")?.word, "Late by 2 days");
  assert.equal(dueWord("2026-10-08", "2026-10-10")?.tone, "danger");
  assert.equal(dueWord(null, "2026-10-10"), null);
});

test("a call is due on its day and never after delivery; late is past the expected day or the limit", () => {
  assert.ok(callDue({ reminderDate: "2026-10-10", materialStage: "In Transit" }, "2026-10-10"));
  assert.ok(!callDue({ reminderDate: "2026-10-10", materialStage: "Close - Received to Party" }, "2026-10-12"));
  assert.ok(runningLate({ expectedOn: "2026-10-09", stage: "In Transit" }, "2026-10-10"));
  assert.ok(!runningLate({ expectedOn: "2026-10-10", stage: "In Transit" }, "2026-10-10"), "not on the expected day itself");
  assert.ok(!runningLate({ expectedOn: null, stage: "In Transit" }, "2026-10-10"), "never late beside a blank expected day, however long it has been out");
  assert.ok(!runningLate({ expectedOn: "2026-10-01", stage: "Close - Received to Party" }, "2026-10-10"));
});

test("an LR suggests the bills it most likely carries, and attaches none", () => {
  const ranked = rankForLr({ transporter: "VRL Logistics", packages: 12, destination: "Pune" }, [
    { id: "a", transporter: "Shree Transport", packages: 12, area: "Nagpur", party: "Om Paints", atTransport: true },
    { id: "b", transporter: "VRL", packages: 12, area: "Pune", party: "Shree Paints", atTransport: true },
    { id: "c", transporter: "VRL Logistics", packages: 3, area: "Pune", party: "Sai Hardware", atTransport: false },
  ]);
  assert.equal(ranked[0].id, "b");
  assert.deepEqual(ranked[0].reasons, ["same transporter", "destination matches", "12 boxes", "at the transporter"]);
  assert.equal(ranked[ranked.length - 1].id, "a");
});

test("the consignee and our invoice number on an LR pick its bill out of one transporter's pile", () => {
  const pile = [
    { id: "saif", transporter: "New Bombay Tarapur", packages: 1, area: "Bhiwandi", party: "SAIF TRADERS", billNo: "MMI/26-27/1919", atTransport: true },
    { id: "colour", transporter: "New Bombay Tarapur", packages: 26, area: "Thane", party: "COLOUR CAMP", billNo: "MMI/26-27/1918", atTransport: true },
    { id: "dinesh", transporter: "New Bombay Tarapur", packages: 37, area: "Harda", party: "Dinesh Hardware", billNo: "MMI/26-27/1925", atTransport: true },
  ];
  const byParty = rankForLr({ transporter: "New Bombay Tarapur", packages: null, destination: null, partyHint: "Dinesh Hardware" }, pile);
  assert.equal(byParty[0].id, "dinesh");
  assert.ok(byParty[0].reasons.includes("same party"));
  assert.ok(byParty[0].score - byParty[1].score >= 6, "another shop named on the LR counts against a bill");
  const byBill = rankForLr({ transporter: null, packages: null, destination: null, billHint: "1918" }, pile);
  assert.equal(byBill[0].id, "colour");
  assert.equal(byBill[0].reasons[0], "same bill no.");
  /* "Hardware" alone could be anybody, so it decides nothing. */
  const generic = rankForLr({ transporter: null, packages: null, destination: null, partyHint: "Hardware Stores" }, pile);
  assert.ok(generic.every((r) => r.score === generic[0].score));
  /* Some LRs name the buyer rather than the shop the goods go to. */
  const buyer = rankForLr({ transporter: null, packages: null, destination: null, partyHint: "Om Distributors" }, [
    { id: "x", transporter: null, packages: null, area: null, party: "Sai Paints", billingParty: "Om Distributors", atTransport: false },
    { id: "y", transporter: null, packages: null, area: null, party: "Ravi Paints", atTransport: false },
  ]);
  assert.equal(buyer[0].id, "x");
});

test("one LR is one party; a bill under another LR or delivered cannot be attached", () => {
  const b = (id: string, party: string, lrId: string | null = null, stage = "At transport") => ({ id, orderNo: Number(id.slice(1)), deliveryPartyId: party, lrId, materialStage: stage });
  assert.equal(attachRefusal([b("o1", "p1"), b("o2", "p1")], "lr1"), null);
  assert.match(attachRefusal([b("o1", "p1"), b("o2", "p2")], "lr1")!, /different parties/);
  /* One bill delivered to two shops is one LR; two bills to two shops are not. */
  assert.equal(attachRefusal([{ ...b("o1", "p1"), bill: "d|B/1905" }, { ...b("o2", "p2"), bill: "d|B/1905" }], "lr1"), null);
  assert.match(attachRefusal([{ ...b("o1", "p1"), bill: "d|B/1905" }, { ...b("o2", "p2"), bill: "d|B/1906" }], "lr1")!, /different parties/);
  assert.match(attachRefusal([{ ...b("o1", "p1"), bill: "d|B/1905" }, { ...b("o2", "p2"), bill: null }], "lr1")!, /different parties/);
  assert.match(attachRefusal([b("o1", "p1", "lr9")], "lr1")!, /already under another LR/);
  assert.equal(attachRefusal([b("o1", "p1", "lr1")], "lr1"), null, "re-attaching to its own LR is fine");
  assert.match(attachRefusal([b("o1", "p1", null, "Close - Received to Party")], "lr1")!, /reached the party/);
  assert.match(attachRefusal([], "lr1")!, /Tick/);
});

const facts: MessageFacts = {
  party: "Shree Paints",
  bills: ["MMI/26-27/1", "MMI/26-27/2"],
  lrNo: "LR-7781",
  lrDate: "2026-10-09",
  transporter: "VRL",
  packages: 12,
  stage: "In Transit",
  expectedOn: "2026-10-14",
  trackUrl: "https://one.example/track/abc",
  signature: "Mahek Marketing India",
};

test("the customer is told only what is on the record", () => {
  const lr = customerMessage("lr", facts);
  assert.match(lr, /bills MMI\/26-27\/1 and MMI\/26-27\/2 have been booked with VRL/);
  assert.match(lr, /LR no LR-7781 dated Fri 9 Oct · 12 boxes\./);
  assert.match(lr, /Expected delivery: Wed 14 Oct\./);
  assert.match(lr, /Track it: https:\/\/one.example\/track\/abc/);
  const bare = customerMessage("lr", { ...facts, packages: null, expectedOn: null, trackUrl: null });
  assert.doesNotMatch(bare, /box|Expected|Track/, "nothing nobody entered is guessed");
  assert.match(customerMessage("stage", { ...facts, stage: "Reached Destination Area" }), /has reached your area/);
  assert.match(customerMessage("issue", { ...facts, issue: "Delayed", issueNote: "lorry broke down" }), /is delayed — lorry broke down/);
  const done = customerMessage("delivered", { ...facts, deliveredOn: "2026-10-13", receivedBy: "Ramesh" });
  assert.match(done, /delivered on Tue 13 Oct, received by Ramesh/);
  assert.doesNotMatch(done, /Track it/);
});

test("wati params, wa.me links, tracking links and packages", () => {
  const p = watiParams("lr", facts, customerMessage("lr", facts));
  assert.equal(p.lr_no, "LR-7781");
  assert.equal(p.boxes, "12");
  assert.doesNotMatch(p.message, /\n/);
  assert.equal(waLink("98765 00001", "hi"), "https://wa.me/919876500001?text=hi");
  assert.equal(waLink("123", "hi"), null);
  assert.equal(trackingLink("https://vrl.example/t?lr={lr}", "LR 1"), "https://vrl.example/t?lr=LR%201");
  assert.equal(trackingLink("javascript:alert(1)", "x"), null);
  assert.equal(packagesOf([{ qtyCans: 13, cansPerBox: 6, boxed: true }, { qtyCans: 4, cansPerBox: null, boxed: false }]), 7);
});

test("no upload field is required: any one detail makes a row an LR, and an empty row is skipped", () => {
  assert.equal(lrRowHasAnything({}), false);
  assert.equal(lrRowHasAnything({ lrNo: "  ", note: "" }), false);
  assert.equal(lrRowHasAnything({ fileId: "f1" }), true, "a photo alone is enough");
  assert.equal(lrRowHasAnything({ transporter: "VRL" }), true);
  assert.equal(lrRowHasAnything({ packages: 0 }), true, "zero boxes is still something typed");
  assert.equal(lrUploadName("7781"), "LR 7781");
  assert.equal(lrUploadName(null), "LR (number not typed)");
});

test("paid freight is read however it was stored", () => {
  for (const v of ["paid", "Paid", " PAID "]) assert.ok(isPaidFreight(v), v);
  for (const v of ["to_pay", "To Pay", "TO-PAY", "TBB", "", null]) assert.ok(!isPaidFreight(v), String(v));
  assert.equal(freightWord("paid"), "Paid");
  assert.equal(freightWord("to_pay"), "To Pay");
  assert.equal(freightWord("To Pay"), "To Pay");
  assert.equal(freightWord("Courier"), "Courier", "anything else is shown as stored");
  assert.equal(freightWord(null), null);
});

test("cities reached: a place and a day each, never in the future or before the goods left, oldest first (0296)", () => {
  const ok = cleanCities(
    [
      { city: "  indore ", on: "2026-10-30" },
      { city: "Nashik", on: "2026-10-29" },
      { city: "", on: "" },
      { city: "Indore", on: "2026-10-30" },
    ],
    "2026-10-30",
    "2026-10-28",
  );
  assert.ok(ok.ok);
  assert.deepEqual(ok.ok && ok.cities, [
    { city: "Nashik", on: "2026-10-29" },
    { city: "indore", on: "2026-10-30" },
  ]);
  assert.match((cleanCities([{ city: "Pune", on: "2026-10-31" }], "2026-10-30", null) as { error: string }).error, /future/);
  assert.match((cleanCities([{ city: "Pune", on: "2026-10-20" }], "2026-10-30", "2026-10-28") as { error: string }).error, /left on/);
  assert.match((cleanCities([{ city: "", on: "2026-10-30" }], "2026-10-30", null) as { error: string }).error, /Name the city/);
  assert.match((cleanCities([{ city: "Pune", on: "" }], "2026-10-30", null) as { error: string }).error, /day it reached Pune/);
  const many = Array.from({ length: MAX_CITIES_PER_UPDATE + 1 }, (_, i) => ({ city: `Town ${i}`, on: "2026-10-30" }));
  assert.ok(!cleanCities(many, "2026-10-30", null).ok);
  assert.equal(cleanPlace("   "), null);
  assert.equal(cleanPlace("  Bhiwandi   booking  office "), "Bhiwandi booking office");
});

test("the route line says only what was reported, and a ready-for-pickup message says where to collect (0296)", () => {
  assert.equal(routeSentence({ stage: "In Transit", dispatchedFrom: "Bhiwandi", city: "Bhiwandi", cityOn: null, destination: "Indore" }), "Dispatched from Bhiwandi · going to Indore.");
  assert.equal(routeSentence({ stage: "In Transit", dispatchedFrom: "Bhiwandi", city: "Nashik", cityOn: "2026-10-29", destination: "Indore" }), "Reached Nashik on Thu 29 Oct · going to Indore.");
  assert.equal(routeSentence({ stage: "Reached Destination Area", city: "Indore", cityOn: "2026-10-30", destination: "Indore" }), "Reached Indore on Fri 30 Oct.");
  assert.equal(routeSentence({ stage: "In Transit" }), null);
  const f: MessageFacts = { party: "ADYESH", bills: ["MMI/26-27/1868"], lrNo: "956149749", lrDate: null, transporter: "Kerala Roadways", packages: null, stage: "Ready for Pickup", expectedOn: null, trackUrl: null, signature: "Mahek", pickupPoint: "Kerala Roadways, Vadakara office", pickupContact: "Suresh 98xxxxxx" };
  const body = customerMessage("stage", f);
  assert.match(body, /ready for you to collect from Kerala Roadways/);
  assert.match(body, /Collect it from: Kerala Roadways, Vadakara office \(Suresh 98xxxxxx\)/);
});

test("a bill is pending for one reason: the missing LR, the days at the transporter, the LR still to come, or the missing signed copy", () => {
  const today = "2026-11-02";
  const base = { ownVehicle: false, lrId: null, signedCopyId: null, phase: "lrPending" as const, billDate: "2026-10-31", atTransportAt: null };
  assert.deepEqual(pendingOf(base, today, 4), { kind: "awaitingLr", days: 2 }, "two days out and not late: listed, as still waiting");
  assert.deepEqual(pendingOf({ ...base, phase: "toTransport", billDate: today }, today, 4), { kind: "awaitingLr", days: 0 }, "dispatched today is pending from today");
  assert.deepEqual(pendingOf({ ...base, billDate: "2026-10-27" }, today, 4), { kind: "noLr", days: 6 });
  assert.deepEqual(pendingOf({ ...base, atTransportAt: "2026-10-31T09:00:00.000Z" }, today, 4), { kind: "atTransport", days: AT_TRANSPORT_STUCK_DAYS });
  assert.deepEqual(pendingOf({ ...base, atTransportAt: "2026-11-01T09:00:00.000Z" }, today, 4), { kind: "awaitingLr", days: 2 }, "one day at the transporter is not stuck yet");
  assert.deepEqual(pendingOf({ ...base, billDate: "2026-10-20", atTransportAt: "2026-10-31T09:00:00.000Z" }, today, 4), { kind: "noLr", days: 13 }, "the older reason wins");
  // 00:30 IST on 1 Nov is 19:00 UTC on 31 Oct: the hand-over is dated 1 Nov, so it is not stuck yet.
  assert.deepEqual(pendingOf({ ...base, atTransportAt: "2026-10-31T19:00:00.000Z" }, today, 4), { kind: "awaitingLr", days: 2 }, "a hand-over after midnight IST is dated in IST, not UTC");
  assert.equal(pendingOf({ ...base, billDate: "2026-10-20", lrId: "elr1" }, today, 4), null, "it has its LR");
  assert.equal(pendingOf({ ...base, billDate: "2026-10-20", phase: "delivered" }, today, 4), null, "delivered is never pending");
  const own = { ...base, ownVehicle: true, phase: "onRoad" as const, billDate: "2026-10-25" };
  assert.deepEqual(pendingOf(own, today, 4), { kind: "signedCopy", days: 8 });
  assert.equal(pendingOf({ ...own, signedCopyId: "elr2" }, today, 4), null);
});

test("a vehicle registration typed as a transporter is read back as the plate", () => {
  assert.equal(plateIn("MH04NB7322"), "MH04NB7322");
  assert.equal(plateIn("MH-04 NB-7322 Sunil"), "MH04NB7322");
  assert.equal(plateIn("mh-04 nb-7322 Mukesh"), "MH04NB7322");
  assert.equal(plateIn("MH20GZ7144 PORTAL"), "MH20GZ7144");
  assert.equal(plateIn("MH05FJ5889"), "MH05FJ5889");
  assert.equal(plateIn("MH4 AB 1234"), "MH04AB1234");
  for (const company of ["Portal", '"Name - Tempo"', "Harsh Trasnport", "DELHI RAJASTHAN TRANSPORT COMPANY LIMITED", "HRL  Cargo ( HARSH TRANSPORT )", "Mahek Vehicle", "", null])
    assert.equal(plateIn(company), null, String(company));
});

test("a tempo marked to deliver direct travels like our own vehicle and keeps its own name", () => {
  const direct = new Set(['"name - tempo"']);
  assert.equal(deliversDirect("Mahek Vehicle"), true, "our own vehicle needs no mark");
  assert.equal(deliversDirect(' "Name - Tempo" ', direct), true);
  assert.equal(deliversDirect("Harsh Trasnport", direct), false);
  assert.equal(deliversDirect('"Name - Tempo"'), false, "unmarked, a tempo waits for its LR like anybody");
  assert.equal(phaseOf({ lrNo: null, materialStage: "At transport", transporter: '"Name - Tempo"', direct: true }), "onRoad", "no LR to wait for");
  assert.equal(phaseOf({ lrNo: null, materialStage: "At transport", transporter: '"Name - Tempo"' }), "lrPending");
  assert.equal(directWho("Mahek Vehicle"), "Mahek Vehicle");
  assert.equal(directWho('"Name - Tempo"'), "Name - Tempo", "never drawn as Mahek Vehicle, and without the typed quotes");
});

/* "Paid by customer": we pay the transporter and bill the same freight to the shop. */

test("paid by customer is our transporter bill to pay, and buys at To Pay rates", () => {
  for (const v of ["paid_by_customer", "Paid by customer", " PAID-BY-CUSTOMER "]) {
    assert.equal(freightKey(v), "paid_by_customer", v);
    assert.equal(freightWord(v), "Paid by customer", v);
    assert.ok(isPaidFreight(v), v);
    assert.equal(priceFreightTerm(v), "to_pay", v);
    assert.deepEqual(lineEligibility({ freightTerm: v, litres: 100, takenBy: null }), { ok: true });
    assert.deepEqual(staleShares([{ orderId: "a", litres: 100 }], new Map([["a", { orderId: "a", litres: 100, freightTerm: v, gone: false }]])), []);
  }
  assert.equal(priceFreightTerm("paid"), "paid");
  assert.equal(priceFreightTerm("to_pay"), "to_pay");
  assert.equal(priceFreightTerm("TBB"), null);
  assert.equal(priceFreightTerm(null), null);
});

test("freight a paid-by-customer line was charged is not our expense", () => {
  const r = (freightTerm: string | null, chargedPaise: number | null, sharePaise: number | null, otherPaise: number | null = null) =>
    freightRecoveredPaise({ freightTerm, chargedPaise, sharePaise, otherPaise });
  assert.equal(r("paid_by_customer", 200_000, 200_000), 200_000);
  assert.equal(r("paid_by_customer", 150_000, 200_000), 200_000, "the transport bill never counts, whatever was charged");
  assert.equal(r("paid_by_customer", 0, 200_000), 200_000);
  assert.equal(r("paid_by_customer", 200_000, null), 0, "no transport bill entered yet");
  assert.equal(r("paid_by_customer", 250_000, 200_000, 80_000), 250_000, "other extras only up to what the charge has left");
  assert.equal(r("paid_by_customer", 0, 200_000, 80_000), 200_000);
  assert.equal(r("paid", 200_000, 200_000), 0);
  assert.equal(r("to_pay", 200_000, 200_000), 0);
  assert.equal(r(null, 200_000, 200_000), 0);
});

test("the customer is told the calculated day only while it is still true to say", () => {
  const told = (o: Partial<Parameters<typeof customerExpectedDay>[0]>) => customerExpectedDay({ typed: null, calculated: "2026-12-24", issue: null, stage: "In Transit", ...o }, "2026-12-17");
  assert.equal(told({}), "2026-12-24");
  assert.equal(told({ calculated: "2026-12-17" }), "2026-12-17", "today is still a day to say");
  assert.equal(told({ calculated: "2026-12-16" }), null, "never a day that has passed");
  assert.equal(told({ issue: "Delayed" }), null, "never while a problem is open");
  assert.equal(told({ stage: "Ready for Pickup" }), null, "it is waiting to be collected");
  assert.equal(told({ calculated: null }), null, "no history, no date");
  assert.equal(told({ stage: "Out for Delivery" }), null, "it arrives today, so next week's average is not said");
  assert.equal(told({ stage: "Close - Received to Party" }), null);
  assert.equal(told({ typed: "2026-12-30" }), "2026-12-30", "a day a person entered is told as before");
  assert.equal(told({ typed: "2026-12-17", stage: "Out for Delivery" }), "2026-12-17", "delivering today, entered by a person");
  assert.equal(told({ typed: "2026-12-12" }), null, "an entered day that has passed is not told, and the average does not replace it");
});
