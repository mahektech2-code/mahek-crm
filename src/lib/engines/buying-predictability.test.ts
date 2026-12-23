import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { buyingPredictability, fromGaps, labelForVariation } from "./buying-predictability";

const cfg = {
  "buyingPredictability.minOrders": 4,
  "buyingPredictability.predictableMaxPct": 25,
  "buyingPredictability.variableMaxPct": 50,
  "buyingCycle.lookbackOrders": 12,
};

/** Dates from a start and a list of gaps. */
function datesFrom(gaps: number[]): string[] {
  let t = Date.UTC(2026, 0, 1);
  const out = [new Date(t).toISOString().slice(0, 10)];
  for (const g of gaps) {
    t += g * 86_400_000;
    out.push(new Date(t).toISOString().slice(0, 10));
  }
  return out;
}

describe("buying predictability", () => {
  it("the requirement's example: gaps 5, 40, 10, 65 are Unpredictable", () => {
    const r = fromGaps([5, 40, 10, 65], cfg);
    assert.equal(r.label, "unpredictable");
    assert.ok((r.variationPct ?? 0) > 50);
  });

  it("gaps 19, 21, 20, 18, 22, 20, 21 are Predictable", () => {
    assert.equal(fromGaps([19, 21, 20, 18, 22, 20, 21], cfg).label, "predictable");
    assert.equal(buyingPredictability(datesFrom([19, 21, 20, 18, 22, 20, 21]), cfg).label, "predictable");
  });

  it("the bands are inclusive at the top: 25% is Predictable, 50% is Variable", () => {
    assert.equal(labelForVariation(25, cfg), "predictable");
    assert.equal(labelForVariation(25.1, cfg), "variable");
    assert.equal(labelForVariation(50, cfg), "variable");
    assert.equal(labelForVariation(50.1, cfg), "unpredictable");
  });

  it("a middling spread is Variable", () => {
    // mean 30, sd ~9.4 -> ~31%
    assert.equal(fromGaps([20, 40, 30, 20, 40], cfg).label, "variable");
  });

  it("fewer than the minimum orders gives NO label, not a guess", () => {
    const r = buyingPredictability(datesFrom([20, 20]), cfg); // 3 orders
    assert.equal(r.label, null);
    assert.equal(r.variationPct, null);
  });

  it("four orders is enough", () => {
    assert.equal(buyingPredictability(datesFrom([20, 21, 20]), cfg).label, "predictable");
  });

  it("same-day orders merge, and too few real gaps gives no label", () => {
    const d = ["2026-01-01", "2026-01-01", "2026-01-01", "2026-02-01"];
    assert.equal(buyingPredictability(d, cfg).label, null);
  });

  it("the thresholds are configuration", () => {
    const strict = { ...cfg, "buyingPredictability.predictableMaxPct": 1, "buyingPredictability.variableMaxPct": 2 };
    assert.equal(fromGaps([19, 21, 20, 18, 22], strict).label, "unpredictable");
  });
});
