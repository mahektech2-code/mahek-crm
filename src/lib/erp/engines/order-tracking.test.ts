import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  buildJourney,
  customerHolds,
  customerProductName,
  daysTaken,
  deliveredDay,
  deliveryRecord,
  deriveSteps,
  withDeliveryDays,
  holdRefusal,
  isConfirmed,
  itemsLine,
  preparationNow,
  productRows,
  statusCard,
  type StatusCardFacts,
  sentenceFor,
  stepForStage,
  trackMessage,
  trackTemplateFor,
  type LineFacts,
  type TransportFacts,
} from "./order-tracking";

const line = (over: Partial<LineFacts> = {}): LineFacts => ({
  status: "Under Process",
  orderCheck: "Verified",
  orderCheckedAt: "2026-10-28T09:30:00.000Z",
  partyStatus: null,
  createdAt: "2026-10-28T08:00:00.000Z",
  updatedAt: "2026-10-28T09:30:00.000Z",
  billed: false,
  billedAt: null,
  invoiceCheck: null,
  invoiceCheckedAt: null,
  dispatched: false,
  dispatchedAt: null,
  ...over,
});

const road = (over: Partial<TransportFacts> = {}): TransportFacts => ({
  stage: "Dispatched",
  atTransportAt: null,
  lrAttachedAt: null,
  delivered: false,
  deliveredAt: null,
  events: [{ kind: "opened", stage: "Dispatched", at: "2026-10-31T12:40:00.000Z" }],
  ...over,
});

describe("which steps are true", () => {
  test("nothing is shown before the back office verifies, nor while a new customer waits on Accounts", () => {
    assert.equal(deriveSteps({ lines: [line({ orderCheck: "Pending" })], transports: [] }).size, 0);
    assert.equal(deriveSteps({ lines: [line({ partyStatus: "Pending" })], transports: [] }).size, 0);
    assert.equal(isConfirmed([]), false);
  });

  test("verified is confirmed and handed to production, at the verification's own time", () => {
    const s = deriveSteps({ lines: [line(), line()], transports: [] });
    assert.deepEqual([...s.keys()], ["confirmed", "preparing"]);
    assert.equal(s.get("confirmed"), "2026-10-28T09:30:00.000Z");
  });

  test("an order approved by Accounts after verification is confirmed at the approval", () => {
    const s = deriveSteps({ lines: [line({ partyStatus: "Approved By Admin", updatedAt: "2026-10-29T05:00:00.000Z" })], transports: [] });
    assert.equal(s.get("confirmed"), "2026-10-29T05:00:00.000Z");
  });

  test("ready needs every live line ready", () => {
    assert.equal(deriveSteps({ lines: [line({ status: "Ready" }), line()], transports: [] }).has("ready"), false);
    assert.equal(deriveSteps({ lines: [line({ status: "Ready" }), line({ status: "Ready" })], transports: [] }).has("ready"), true);
  });

  test("a billed invoice is shown only once approved — never while rejected", () => {
    const billed = (check: string) => line({ status: "Ready", billed: true, invoiceCheck: check, invoiceCheckedAt: "2026-10-31T07:00:00.000Z" });
    assert.equal(deriveSteps({ lines: [billed("Pending")], transports: [] }).has("invoice"), false);
    assert.equal(deriveSteps({ lines: [billed("Rejected")], transports: [] }).has("invoice"), false);
    assert.equal(deriveSteps({ lines: [billed("Approved")], transports: [] }).get("invoice"), "2026-10-31T07:00:00.000Z");
  });

  test("the road: transporter and transit are implied by anything later; the optional two only when reported", () => {
    const gone = line({ status: "Ready", billed: true, invoiceCheck: "Approved", dispatched: true, dispatchedAt: "2026-10-31T12:40:00.000Z" });
    const delivered = road({
      stage: "Close - Received to Party",
      delivered: true,
      deliveredAt: "2026-11-05T12:00:00.000Z",
      lrAttachedAt: "2026-11-01T06:35:00.000Z",
      events: [
        { kind: "opened", stage: "Dispatched", at: "2026-10-31T12:40:00.000Z" },
        { kind: "lr", stage: "In Transit", at: "2026-11-01T06:35:00.000Z" },
        { kind: "delivered", stage: "Close - Received to Party", at: "2026-11-05T12:00:00.000Z" },
      ],
    });
    const s = deriveSteps({ lines: [gone], transports: [delivered] });
    assert.ok(s.has("at_transport"), "the transporter must have had them");
    assert.equal(s.get("at_transport"), "2026-11-01T06:35:00.000Z", "implied at the next thing that happened, not now");
    assert.equal(s.get("in_transit"), "2026-11-01T06:35:00.000Z");
    assert.equal(s.has("at_destination"), false, "never ticked because a later step was");
    assert.equal(s.has("out_for_delivery"), false);
    assert.equal(s.get("delivered"), "2026-11-05T12:00:00.000Z");
    assert.equal(s.get("lr"), "2026-11-01T06:35:00.000Z");
  });

  test("delivered needs every consignment closed", () => {
    const gone = line({ status: "Ready", billed: true, invoiceCheck: "Approved", dispatched: true, dispatchedAt: "2026-10-31T12:40:00.000Z" });
    const s = deriveSteps({ lines: [gone], transports: [road({ stage: "Close - Received to Party", delivered: true, deliveredAt: "2026-11-05T12:00:00.000Z" }), road()] });
    assert.equal(s.has("delivered"), false);
  });

  test("the logistics words become the customer's steps", () => {
    assert.equal(stepForStage("On the way to Destination area"), "in_transit");
    assert.equal(stepForStage("Out for Delivery"), "out_for_delivery");
    assert.equal(stepForStage("Reached Destination Area"), "at_destination");
    assert.equal(stepForStage("Dispatched"), null);
  });
});

describe("the journey the page draws", () => {
  test("current is the furthest step; the transport steps fold until dispatch", () => {
    const v = buildJourney(
      [
        { step: "confirmed", at: "2026-10-28T09:30:00.000Z" },
        { step: "preparing", at: "2026-10-28T09:30:00.000Z" },
      ],
      [],
    );
    assert.equal(v.current, "preparing");
    assert.equal(v.currentLabel, "Preparing Your Order");
    assert.equal(v.folded, true);
    const pending = v.entries.filter((e) => e.type === "step" && e.state === "pending").map((e) => (e.type === "step" ? e.step : ""));
    assert.deepEqual(pending, ["ready", "invoice", "dispatched"]);
  });

  test("a hold and its resolution sit in the history by time; an open hold is the notice", () => {
    const hold = { kind: "hold" as const, reason: "material_shortage", customerText: "Waiting for materials.", raisedAt: "2026-10-29T05:10:00.000Z", nextUpdateOn: "2026-10-31", revisedDeliveryOn: null, resolvedAt: null, resolutionText: null };
    const open = buildJourney([{ step: "confirmed", at: "2026-10-28T09:30:00.000Z" }, { step: "preparing", at: "2026-10-28T09:30:00.000Z" }], [hold], (c) => (c === "material_shortage" ? "Material shortage" : c));
    assert.equal(open.openHold?.reason, "material_shortage");
    assert.ok(open.entries.some((e) => e.type === "hold" && e.label === "Order On Hold · Material shortage"));
    const closed = buildJourney([{ step: "confirmed", at: "2026-10-28T09:30:00.000Z" }], [{ ...hold, resolvedAt: "2026-10-30T03:45:00.000Z", resolutionText: "Materials received." }]);
    assert.equal(closed.openHold, null);
    const kinds = closed.entries.filter((e) => e.type !== "step").map((e) => e.type);
    assert.deepEqual(kinds, ["hold", "resolved"]);
    assert.equal(closed.lastUpdated, "2026-10-30T03:45:00.000Z");
  });

  test("an internal hold never reaches the customer's page", () => {
    const hold = { kind: "hold" as const, reason: "capacity", customerText: "Taking longer.", raisedAt: "2026-10-29T05:10:00.000Z", nextUpdateOn: null, revisedDeliveryOn: null, resolvedAt: null, resolutionText: null, customerVisible: false };
    const v = buildJourney([{ step: "confirmed", at: "2026-10-28T09:30:00.000Z" }], [hold]);
    assert.equal(v.openHold, null);
    assert.ok(v.entries.every((e) => e.type === "step"));
    assert.equal(v.lastUpdated, "2026-10-28T09:30:00.000Z");
    assert.equal(customerHolds([hold, { ...hold, customerVisible: true }, { ...hold, customerVisible: undefined }]).length, 2);
  });

  test("delivered: nothing pending, and unreported optional steps are said in a line", () => {
    const v = buildJourney(
      ["confirmed", "preparing", "ready", "invoice", "dispatched", "at_transport", "in_transit", "delivered"].map((s, i) => ({ step: s as never, at: `2026-11-0${i + 1}T06:00:00.000Z` })),
      [],
    );
    assert.equal(v.current, "delivered");
    assert.deepEqual(v.unreported, ["at_destination", "out_for_delivery"]);
    assert.ok(v.entries.every((e) => e.type !== "step" || e.state === "done"));
  });

  test("nothing recorded (verification undone) is said, not drawn as a step", () => {
    const v = buildJourney([], []);
    assert.equal(v.current, null);
    assert.equal(v.currentLabel, "Order received — being checked");
  });
});

describe("holds", () => {
  test("a reason from the right list, and a sentence the customer can read", () => {
    assert.equal(holdRefusal({ kind: "hold", reason: "transporter_delay", customerText: "x".repeat(20) }, "2026-10-29")?.field, "reason");
    assert.equal(holdRefusal({ kind: "hold", reason: "other", customerText: "short" }, "2026-10-29")?.message, "Write the reason the customer will read");
    assert.equal(holdRefusal({ kind: "hold", reason: "payment_pending", customerText: "Waiting for your payment.", nextUpdateOn: "2026-10-01" }, "2026-10-29")?.field, "nextUpdateOn");
    assert.equal(holdRefusal({ kind: "delay", reason: "route_delay", customerText: "Road closed near Nagpur." }, "2026-10-29"), null);
  });

  test("admins may reword a reason's sentence; an unset one keeps the shipped words", () => {
    assert.match(sentenceFor("payment_pending", {}), /payment confirmation is pending/);
    assert.equal(sentenceFor("payment_pending", { payment_pending: "On hold until we receive payment." }), "On hold until we receive payment.");
    assert.equal(sentenceFor("other", {}), "");
  });
});

describe("products and the message", () => {
  test("one row per line, never added across units, in cans or drums with the size beside", () => {
    const rows = productRows([
      { name: "Nano Thinner - 5 Liter (6 Can/Box)", goodName: "Nano Thinner - 5 Liter", qtyCans: 12, litresPerCan: 5, cansPerBox: 6, boxed: true, drum: false },
      { name: "PU Thinner - 210 Liter (Drum)", goodName: null, qtyCans: 1, litresPerCan: 210, cansPerBox: 1, boxed: false, drum: true },
    ]);
    assert.deepEqual(rows[0], { name: "Nano Thinner", qty: 12, unit: "Cans", pack: "5 L can · 2 boxes", measure: "60 Litre" });
    assert.deepEqual(rows[1], { name: "PU Thinner", qty: 1, unit: "Drum", pack: "210 L drum", measure: "210 Litre" });
    assert.equal(customerProductName("Hardener"), "Hardener");
  });

  test("the confirmation names the order, its date, each product and the link", () => {
    const body = trackMessage("confirmed", {
      party: "Shree Paints",
      orderNo: 1863,
      orderDate: "2026-10-28",
      products: [{ name: "PU Thinner", qty: 4, unit: "Cans", pack: "5 L can", measure: "20 Litre" }],
      trackUrl: "https://one.mahekindia.com/t/abc",
      signature: "Mahek Marketing India",
    });
    assert.match(body, /Your order has been confirmed by Mahek Marketing India\./);
    assert.match(body, /Order Number: 1863/);
    assert.match(body, /Order Date: 28 Oct 2026/);
    assert.match(body, /• PU Thinner \(5 L can\) — 4 Cans/);
    assert.match(body, /Track your order: https:\/\/one\.mahekindia\.com\/t\/abc/);
  });
});

describe("the last mile: delivered to the door, or collected (0296)", () => {
  const upTo = (steps: string[]) => steps.map((s, i) => ({ step: s as never, at: `2026-11-0${i + 1}T06:00:00.000Z` }));
  const journey = ["confirmed", "preparing", "ready", "invoice", "dispatched", "at_transport", "in_transit", "at_destination"];

  test("ready for pickup is read off its stage, and only once reported", () => {
    assert.equal(stepForStage("Ready for Pickup"), "ready_for_pickup");
    const facts = { lines: [line({ status: "Ready", billed: true, dispatched: true, dispatchedAt: "2026-10-31T12:40:00.000Z", invoiceCheck: "Approved", invoiceCheckedAt: "2026-10-31T10:00:00.000Z" })] };
    const at = deriveSteps({ ...facts, transports: [road({ stage: "Reached Destination Area", events: [{ kind: "stage", stage: "Reached Destination Area", at: "2026-11-03T06:00:00.000Z" }] })] });
    assert.ok(!at.has("ready_for_pickup"));
    const ready = deriveSteps({ ...facts, transports: [road({ stage: "Ready for Pickup", events: [{ kind: "stage", stage: "Ready for Pickup", at: "2026-11-04T06:00:00.000Z" }] })] });
    assert.equal(ready.get("ready_for_pickup"), "2026-11-04T06:00:00.000Z");
    assert.ok(!ready.has("out_for_delivery"), "collecting is not going out for delivery");
  });

  test("at destination, out for delivery is what is waited on — never pickup", () => {
    const v = buildJourney(upTo(journey), []);
    const pending = v.entries.filter((e) => e.type === "step" && e.state === "pending").map((e) => (e.type === "step" ? e.step : ""));
    assert.deepEqual(pending, ["out_for_delivery", "delivered"]);
  });

  test("ready for pickup is the current step, and out for delivery is no longer waited on", () => {
    const v = buildJourney(upTo([...journey, "ready_for_pickup"]), []);
    assert.equal(v.current, "ready_for_pickup");
    assert.equal(v.currentLabel, "Ready for Pickup");
    const pending = v.entries.filter((e) => e.type === "step" && e.state === "pending").map((e) => (e.type === "step" ? e.step : ""));
    assert.deepEqual(pending, ["delivered"]);
  });

  test("delivered after a pickup: out for delivery is not named as unreported", () => {
    const v = buildJourney(upTo([...journey, "ready_for_pickup", "delivered"]), []);
    assert.deepEqual(v.unreported, []);
    const door = buildJourney(upTo([...journey, "out_for_delivery", "delivered"]), []);
    assert.deepEqual(door.unreported, [], "pickup is an alternative, never missing");
  });
});

describe("which Wati template each message goes as", () => {
  test("a kind with its own template uses it, never the shared one", () => {
    assert.equal(trackTemplateFor("confirmed", { confirmed: "order_confirmed_v1" }, "order_update"), "order_confirmed_v1");
  });
  test("a confirmation template never carries another kind of message", () => {
    assert.equal(trackTemplateFor("dispatched", { confirmed: "order_confirmed_v1" }, ""), "");
    assert.equal(trackTemplateFor("hold", { confirmed: "order_confirmed_v1" }, null), "");
  });
  test("a kind left out falls back to the shared template", () => {
    assert.equal(trackTemplateFor("invoice", { confirmed: "order_confirmed_v1" }, " order_update "), "order_update");
  });
  test("a blank entry is no entry", () => {
    assert.equal(trackTemplateFor("confirmed", { confirmed: "  " }, "order_update"), "order_update");
    assert.equal(trackTemplateFor("confirmed", null, undefined), "");
  });
});

describe("the items a template prints", () => {
  const row = (name: string, pack: string | null) => ({ name, pack, qty: 6, unit: "Cans", measure: null });
  test("two sizes of one product can be told apart", () => {
    assert.equal(itemsLine([row("Nano Thinner", "5 L can"), row("Nano Thinner", "20 L can")]), "Nano Thinner (5 L can) — 6 Cans; Nano Thinner (20 L can) — 6 Cans");
    assert.equal(itemsLine([row("Wood Primer", null)]), "Wood Primer — 6 Cans");
  });
  test("a long order is cut to fit and says how many are left", () => {
    const line = itemsLine(Array.from({ length: 40 }, (_, i) => row(`Product ${i + 1}`, "20 L can")));
    const shown = line.split("; ").length - 1;
    assert.ok(line.length < 520);
    assert.ok(line.endsWith(`; and ${40 - shown} more`));
  });
});

describe("preparing, or scheduled for preparation", () => {
  const at = (over: Partial<Parameters<typeof preparationNow>[0]> = {}) => preparationNow({ scheduled: false, workingDay: true, hour: 12, from: 10, until: 19, ...over });

  test("10 AM to before 7 PM on a working day, and never for an order left for later", () => {
    assert.deepEqual([9, 10, 18, 19].map((hour) => at({ hour })), ["scheduled", "preparing", "preparing", "scheduled"]);
    assert.equal(at({ workingDay: false }), "scheduled");
    assert.equal(at({ scheduled: true }), "scheduled");
  });

  test("preparing waits for the MRP check", () => {
    assert.deepEqual([...deriveSteps({ lines: [line({ productionCheck: "Pending" })], transports: [] }).keys()], ["confirmed"]);
    assert.equal(deriveSteps({ lines: [line({ productionCheck: "Cleared", productionCheckedAt: "2026-10-29T06:00:00.000Z" })], transports: [] }).get("preparing"), "2026-10-29T06:00:00.000Z");
  });

  test("the one preparation step is relabelled, not doubled", () => {
    const v = buildJourney([{ step: "confirmed", at: "2026-10-28T09:30:00.000Z" }, { step: "preparing", at: "2026-10-28T09:30:00.000Z" }], [], (c) => c, { scheduledNow: true });
    assert.equal(v.currentLabel, "Scheduled for Preparation");
    assert.equal(v.entries.filter((e) => e.type === "step" && e.step === "preparing").length, 1);
  });
});

describe("the journey's order and its last update", () => {
  test("an LR uploaded late still sits above In Transit, and a city report moves Last Updated", () => {
    const v = buildJourney(
      [
        { step: "dispatched", at: "2026-11-01T06:00:00.000Z" },
        { step: "in_transit", at: "2026-11-02T06:00:00.000Z" },
        { step: "lr", at: "2026-11-05T06:00:00.000Z" },
      ],
      [],
      (c) => c,
      { updates: ["2026-11-09T08:00:00.000Z"] },
    );
    assert.deepEqual(v.entries.filter((e) => e.type === "step" && e.state !== "pending").map((e) => (e.type === "step" ? e.step : "")), ["dispatched", "lr", "in_transit"]);
    assert.equal(v.lastUpdated, "2026-11-09T08:00:00.000Z");
  });
});

describe("the status card", () => {
  const facts = (over: Partial<StatusCardFacts> = {}): StatusCardFacts => ({
    current: "in_transit",
    hold: null,
    scheduledNow: false,
    ownVehicle: false,
    stage: "In Transit",
    reached: { city: "Mangoli", on: "2026-12-17" },
    goingTo: "Puri",
    firstExpectedOn: null,
    expectedOn: "2026-12-21",
    revisedOn: null,
    deliveredOn: null,
    receivedBy: null,
    today: "2026-12-21",
    ...over,
  });

  test("says where the goods are, leaving out what nobody recorded", () => {
    assert.equal(statusCard(facts()).text, "Your shipment has reached Mangoli on 17 Dec 2026 and is on its way to Puri.");
    assert.equal(statusCard(facts({ goingTo: null })).text, "Your shipment has reached Mangoli on 17 Dec 2026 and is on its way.");
    assert.match(statusCard(facts({ reached: null })).text, /has departed/);
    assert.equal(statusCard(facts({ stage: "On the way to Destination area" })).heading, "Near Destination");
  });

  test("a delay starts the day after, counts from the first date, and keeps it beside a revised one", () => {
    assert.equal(statusCard(facts()).delayedDays, 0);
    assert.equal(statusCard(facts({ today: "2026-12-23" })).delayedDays, 2);
    const revised = statusCard(facts({ firstExpectedOn: "2026-12-21", expectedOn: "2026-12-26", today: "2026-12-22" }));
    assert.deepEqual([revised.expectedOn, revised.revisedOn, revised.delayedDays], ["2026-12-21", "2026-12-26", 1]);
    assert.equal(statusCard(facts({ current: "delivered", deliveredOn: "2026-12-24", today: "2026-12-30" })).delayedDays, 0);
  });

  test("no date before In Transit, nor while held", () => {
    assert.equal(statusCard(facts({ current: "at_transport" })).expectedOn, null);
    const held = statusCard(facts({ current: "preparing", hold: { kind: "hold", text: "On hold." } }));
    assert.deepEqual([held.heading, held.expectedOn], ["Order on Hold", null]);
  });
});

describe("the delivery record", () => {
  test("calendar days, Sundays included: the 15th to the 22nd is 7", () => {
    assert.equal(deliveryRecord("2026-12-15", "2026-12-22").days, 7);
    assert.equal(deliveryRecord("2026-12-29", "2027-01-02").days, 4);
    assert.deepEqual([0, 1, 7].map(daysTaken), ["Same day", "1 day", "7 days"]);
  });

  test("no count without a delivery day, or with one before the order", () => {
    assert.deepEqual(deliveryRecord("2026-12-15", null), { receivedOn: "2026-12-15", deliveredOn: null, days: null });
    assert.equal(deliveryRecord("2026-12-15", "2026-12-14").days, null);
  });

  test("a split order arrives with its last shipment, and not at all while one has no day", () => {
    assert.equal(deliveredDay(["2026-12-22", "2026-12-18"]), "2026-12-22");
    assert.equal(deliveredDay(["2026-12-22", null]), null);
    assert.equal(deliveredDay([]), null);
  });

  test("the Delivered row takes the day, never the time it was typed", () => {
    const entries = buildJourney([{ step: "delivered", at: "2026-12-25T10:00:00.000Z" }], []).entries;
    const [first, last] = withDeliveryDays(entries, "2026-12-22", "2026-12-15");
    assert.deepEqual([first.type, first.at, "day" in first && first.day], ["received", null, "2026-12-15"]);
    assert.deepEqual([last.at, "day" in last && last.day], [null, "2026-12-22"]);
    assert.equal(withDeliveryDays(entries, null, null).length, entries.length, "no received row unless the whole order arrived");
  });
});
