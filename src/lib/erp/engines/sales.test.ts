import { test } from "node:test";
import assert from "node:assert/strict";
import {
  addDaysIso,
  allocationState,
  allocationTarget,
  billFigures,
  boxQuantity,
  daysBetween,
  labelCount,
  costedRate,
  lotCosting,
  margin,
  monthId,
  orderType,
  standingInstructions,
  targetReached,
  readyStockCheck,
} from "./sales";

test("a line's type comes from the SKU's box type", () => {
  assert.equal(orderType("Empty Drum"), "Drum");
  assert.equal(orderType(null), "Can");
  assert.equal(orderType("Empty Box 5 Liter"), "Box");
  assert.equal(orderType("5-ply carton"), "Box");
});

test("boxes must come out whole, and a loose SKU has none", () => {
  assert.deepEqual(boxQuantity(24, 6, false), { boxes: 4, valid: true });
  assert.equal(boxQuantity(25, 6, false).valid, false);
  assert.deepEqual(boxQuantity(25, 1, true), { boxes: 0, valid: true });
  assert.deepEqual(boxQuantity(25, 1, false), { boxes: 25, valid: true }, "a boxed SKU of one can a box is one box a can, never 0");
  assert.deepEqual(boxQuantity(25, 0, false), { boxes: 0, valid: true }, "no box size recorded is not guessed");
  assert.equal(labelCount("Box", 4, 24), 4);
  assert.equal(labelCount("Can", 0, 25), 25);
});

test("allocation is done when it matches the target exactly, in boxes for a boxed SKU", () => {
  assert.equal(allocationTarget(true, 4, 24), 4);
  assert.equal(allocationState(4, 4), "Done");
  assert.equal(allocationState(4, 3), "Add More Quantity");
  assert.equal(allocationState(4, 5), "Remove Some Quantity");
});

test("the bill: rate on cans, or litres for a drum; discount off; GST on amount less discount plus transport", () => {
  const can = billFigures({ type: "Can", qtyCans: 10, litresPerCan: 5, ratePaise: 50000, discountBp: 1000, transportCostPaise: 20000, gstBp: 1800 });
  assert.equal(can.amountPaise, 500000);
  assert.equal(can.discountedPaise, 50000);
  assert.equal(can.finalPaise, Math.round((500000 - 50000 + 20000) * 1.18));
  assert.equal(can.company, "Mahek Marketing India");
  const drum = billFigures({ type: "Drum", qtyCans: 2, litresPerCan: 210, ratePaise: 12000, discountBp: 0, transportCostPaise: 0, gstBp: 0 });
  assert.equal(drum.amountPaise, 420 * 12000);
  assert.equal(drum.company, "Mylac");
  assert.equal(billFigures({ type: "Can", qtyCans: 1, litresPerCan: 1, ratePaise: null, discountBp: 0, transportCostPaise: 0, gstBp: 1800 }).finalPaise, null);
});

test("costing averages the allocated lots, and a margin needs it", () => {
  assert.equal(lotCosting({ type: "Can", qtyCans: 10, litres: 50, costs: [30000, 40000], extraPaise: 5000 }), 355000);
  assert.equal(lotCosting({ type: "Can", qtyCans: 10, litres: 50, costs: [30000, null], extraPaise: 0 }), null);
  /* FB-14: a lot rated at zero or below is not costed — never "₹0" and a margin of the whole sale. */
  assert.equal(lotCosting({ type: "Can", qtyCans: 10, litres: 50, costs: [0], extraPaise: 5000 }), null);
  assert.equal(lotCosting({ type: "Can", qtyCans: 10, litres: 50, costs: [30000, -500], extraPaise: 0 }), null);
  assert.equal(costedRate(0), null);
  assert.equal(costedRate(-1), null);
  assert.equal(costedRate(4200), 4200);
  assert.equal(margin({ amountPaise: 500000, discountedPaise: 50000, costingPaise: 355000, creditNotePaise: 10000 }), 85000);
});

test("dates: month id, fulfil days, due date", () => {
  assert.equal(monthId("2026-08-31"), "Aug2026");
  assert.equal(daysBetween("2026-08-28", "2026-09-02"), 5);
  assert.equal(addDaysIso("2026-09-20", 30), "2026-10-20");
});

test("standing instructions and the target flag (A-20)", () => {
  assert.equal(standingInstructions({ instructions: "Call first", deliveryType: "Door Delivery", paymentType: "Paid", weightType: null }), "Call first - Door Delivery - Paid - ");
  assert.equal(standingInstructions({ instructions: null, deliveryType: "Godown Delivery", paymentType: "to_pay", weightType: null }), " - Godown Delivery - To Pay - ", "the stored code is shown in words");
  assert.equal(standingInstructions({ instructions: null, deliveryType: null, paymentType: null, weightType: null }), "");
  assert.equal(targetReached(100, 100), true);
  assert.equal(targetReached(100, null), false);
  assert.equal(targetReached(100, 0), false);
});

test("Ready needs the stock on the shelf, net of lines already Ready", () => {
  const free = new Map([["sku1|g1", 5]]);
  const ready = new Map([["sku1|g1", 2]]);
  const [a, b, c] = readyStockCheck(
    [
      { id: "a", key: "sku1|g1", need: 2 },
      { id: "b", key: "sku1|g1", need: 2 },
      { id: "c", key: "sku2|g1", need: 1 },
    ],
    free,
    ready,
  );
  assert.deepEqual([a.ok, a.free], [true, 3]);
  assert.deepEqual([b.ok, b.free], [false, 1]);
  assert.deepEqual([c.ok, c.free], [false, 0]);
  assert.equal(readyStockCheck([{ id: "z", key: "x", need: 0 }], new Map(), new Map())[0].ok, true);
});
