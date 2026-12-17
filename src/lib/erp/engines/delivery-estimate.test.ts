import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { CITY_ALIASES, cityKey, dispatchDay, estimateDelivery, suspiciousDates, type PastDelivery } from "./delivery-estimate";
import { addDays } from "./logistics";

const cfg = { sample: 10, maxDays: 15 };
const ship = { partyId: "kgn", transporter: "Great India Roadways", city: "Kendrapara", dispatchedOn: "2026-12-17" };
/** A past delivery that took `days` and arrived on `on`. */
const past = (days: number, on = "2026-12-01", over: Partial<PastDelivery> = {}): PastDelivery => ({
  partyId: "kgn", transporter: "Great India Roadways", city: "Kendrapara", dispatchedOn: addDays(on, -days), deliveredOn: on, viaLr: true, ...over,
});

test("the expected day is dispatch plus the average, rounded up from the unrounded figure", () => {
  const of = (days: number[]) => estimateDelivery(ship, days.map((d) => past(d)), cfg);
  assert.deepEqual(of([5]), { avgDays: 5, expectedOn: "2026-12-22" });
  assert.equal(of([6, 6, 6, 6, 7])?.expectedOn, "2026-12-24");
  assert.equal(of([8, 8, 8, 8, 7])?.expectedOn, "2026-12-25");
  assert.equal(of([6, 6, 6, 6, 6, 6, 6, 6, 6, 6])?.expectedOn, "2026-12-23");
});

test("only the newest ten are averaged", () => {
  const history = [...Array.from({ length: 10 }, () => past(4, "2026-12-10")), ...Array.from({ length: 10 }, () => past(12, "2026-11-10"))];
  assert.equal(estimateDelivery(ship, history, cfg)?.avgDays, 4);
});

test("over fifteen days is ignored, fifteen itself counts, and the next older delivery takes its place", () => {
  assert.equal(estimateDelivery(ship, [past(60), past(5)], cfg)?.avgDays, 5);
  assert.equal(estimateDelivery(ship, [past(15)], cfg)?.avgDays, 15);
  assert.equal(estimateDelivery(ship, [past(16)], cfg), null);
  assert.equal(estimateDelivery(ship, [past(60, "2026-12-10"), past(3, "2026-12-09"), past(5, "2026-12-08")], { sample: 2, maxDays: 15 })?.avgDays, 4);
});

test("shop and transporter first, then city and transporter, then the shop by anybody", () => {
  const both = past(3);
  const city = past(6, "2026-12-01", { partyId: "other" });
  const shop = past(9, "2026-12-01", { transporter: "Mishra Transport" });
  assert.equal(estimateDelivery(ship, [shop, city, both], cfg)?.avgDays, 3);
  assert.equal(estimateDelivery(ship, [shop, city], cfg)?.avgDays, 6);
  assert.equal(estimateDelivery(ship, [shop], cfg)?.avgDays, 9);
  assert.equal(estimateDelivery(ship, [past(4, "2026-12-01", { partyId: "other", city: "Raipur" })], cfg), null);
});

test("transporter and city match whatever the capitals and punctuation", () => {
  assert.equal(estimateDelivery(ship, [past(6, "2026-12-01", { partyId: "other", transporter: "GREAT INDIA  ROADWAYS", city: "KENDRAPARA." })], cfg)?.avgDays, 6);
});

test("a blank city or transporter matches no other blank", () => {
  assert.equal(estimateDelivery({ ...ship, partyId: "new", city: null }, [past(6, "2026-12-01", { partyId: "other", city: null })], cfg), null);
  assert.equal(estimateDelivery({ ...ship, partyId: "new", transporter: null }, [past(6, "2026-12-01", { partyId: "other", transporter: null })], cfg), null);
});

test("only deliveries completed before the shipment left are history", () => {
  assert.equal(estimateDelivery(ship, [past(5, "2026-12-17")], cfg), null);
  assert.equal(estimateDelivery(ship, [past(5, "2026-12-20")], cfg), null);
});

test("missing dates and a delivery before its dispatch are excluded; no dispatch day, no estimate", () => {
  assert.equal(estimateDelivery(ship, [past(5, "2026-12-01", { dispatchedOn: null }), past(5, "2026-12-01", { deliveredOn: null }), past(-2)], cfg), null);
  assert.equal(estimateDelivery({ ...ship, dispatchedOn: null }, [past(5)], cfg), null);
});

test("the day it left is the LR date, or the bill date only where no LR is coming", () => {
  assert.equal(dispatchDay({ lrId: "l", lrDate: "2026-12-10", billDate: "2026-12-08", noLrExpected: false }), "2026-12-10");
  assert.equal(dispatchDay({ lrId: "l", lrDate: null, billDate: "2026-12-08", noLrExpected: false }), null);
  assert.equal(dispatchDay({ lrId: null, lrDate: null, billDate: "2026-12-08", noLrExpected: true }), "2026-12-08");
  assert.equal(dispatchDay({ lrId: null, lrDate: null, billDate: "2026-12-08", noLrExpected: false }), null);
});

test("a transporter's LR delivered on its own LR date is not history; our own vehicle's same-day delivery is", () => {
  assert.equal(estimateDelivery(ship, [past(0)], cfg), null);
  assert.equal(estimateDelivery(ship, [past(0), past(6)], cfg)?.avgDays, 6);
  assert.equal(estimateDelivery(ship, [past(1)], cfg)?.avgDays, 1);
  assert.deepEqual(estimateDelivery(ship, [past(0, "2026-12-01", { viaLr: false })], cfg), { avgDays: 0, expectedOn: "2026-12-17" });
});

test("Baleshwar and Balasore are one town, by an alias the curated list already holds", () => {
  assert.equal(cityKey("BALESHWAR"), cityKey("Balasore"));
  assert.equal(estimateDelivery({ ...ship, partyId: "new", city: "Balasore" }, [past(6, "2026-12-01", { partyId: "other", city: "Baleshwar" })], cfg)?.avgDays, 6);
  const curated = readFileSync("scripts/build-india-towns.ts", "utf8").toLowerCase();
  for (const [from, to] of Object.entries(CITY_ALIASES)) assert.ok(curated.includes(`|${from}|${to}`), `${from} -> ${to} is not in the curated list`);
});

test("nothing is matched by similarity", () => {
  for (const near of ["Baleswar", "Balasor", "Balasore Road", "Bhadrak"]) assert.notEqual(cityKey(near), cityKey("Balasore"), near);
  assert.notEqual(cityKey("Vijayapura"), cityKey("Bijapur"));
});

test("suspicious dates are flagged, and the 15-day rule is untouched by the flag", () => {
  const f = (lrDate: string | null, deliveredOn: string, invoiceDate: string | null = null) => suspiciousDates({ lrId: "l", lrDate, invoiceDate, deliveredOn }, 15);
  assert.equal(f(null, "2026-12-10"), "No LR date");
  assert.match(f("2026-12-12", "2026-12-10")!, /before the LR date/);
  assert.match(f("2026-12-10", "2026-12-10")!, /on the LR date/);
  assert.match(f("2026-11-01", "2026-12-10")!, /^39 days/);
  assert.match(f("2026-12-05", "2026-12-10", "2026-12-08")!, /before the invoice/);
  assert.equal(f("2026-12-05", "2026-12-10", "2026-12-04"), null);
  assert.equal(f("2026-11-25", "2026-12-10"), null, "exactly 15 days is neither flagged nor excluded");
  assert.equal(suspiciousDates({ lrId: null, lrDate: null, invoiceDate: null, deliveredOn: "2026-12-10" }, 15), null, "our own vehicle has no LR date to doubt");
});
