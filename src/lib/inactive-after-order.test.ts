import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { evaluateInactivity } from "./engines/inactivity";

/* ---------------------------------------------------------------------------
 * FB-8: AN ORDER ON THE 3RD, STILL "INACTIVE" ON THE 9TH.
 *
 * `customers.status` is a cache. The engine reads it off `last_order_date`
 * correctly — an order un-marks the customer — but only `recomputeInactivity`
 * writes it, and the only order path that called it was a telecaller saving a
 * call. An order that arrived through the sheet, the ERP or an approval moved
 * the date and left the badge saying Inactive until the nightly got round to
 * it, so the record told a telecaller to chase somebody who had just bought.
 *
 * The engine half pins the case as reported. The wiring half reads
 * `recompute.ts` as text, because the bug was never in the rule: it was a
 * writer of the date that did not ask the rule again.
 * ------------------------------------------------------------------------- */

const C = {
  "inactive.cycleMultiplier": 2,
  "health.atRiskCycleMultiplier": 1.25,
  "health.lostCycleMultiplier": 4,
};

describe("FB-8 — a recent order is not an inactive customer", () => {
  it("a 7-day buyer marked inactive, who ordered on the 3rd, is active on the 9th", () => {
    const r = evaluateInactivity(
      {
        status: "inactive",
        lastOrderDate: "2026-09-03",
        cycleDays: 7,
        cycleIsDefault: false,
        avgOrderValue: 100_000,
      },
      "2026-09-09",
      C,
    );
    assert.equal(r.inactive, false);
    assert.equal(r.daysSinceLastOrder, 6);
  });
});

const here = dirname(fileURLToPath(import.meta.url));
const recompute = readFileSync(join(here, "recompute.ts"), "utf8");

/** The text of one exported function, up to the next top-level declaration. */
function body(name: string): string {
  const start = recompute.indexOf(`export async function ${name}(`);
  assert.ok(start >= 0, `${name} is not in recompute.ts`);
  const rest = recompute.slice(start + 1);
  const end = rest.search(/\n(export |async function |function |const |type )/);
  return end < 0 ? rest : rest.slice(0, end);
}

describe("every writer of last_order_date re-evaluates inactivity", () => {
  for (const name of ["recomputeBuyingCycle", "recomputeAllBuyingCycles"]) {
    it(name, () => {
      assert.match(
        body(name),
        /await recomputeInactivity\(/,
        `${name} moves last_order_date but leaves customers.status to the nightly`,
      );
    });
  }
});
