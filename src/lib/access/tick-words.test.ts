import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { legacyFromScreens } from "./legacy-from-screens";
import { emptyGrant, normaliseGrant, setEdit, setModule, setPosition } from "./permission-rules";
import { moduleShape } from "./screen-permissions";
import { fullHr, stillHidden, tickWords } from "./tick-words";
import { HRMS_POWERS } from "../hrms/powers";
import { HRMS_SCREENS } from "../hrms/registry";
import { HRMS_SCREEN_POWERS, powersAt, ticksOpenHr, type HrmsTicks } from "../hrms/screen-ticks";

const SHAPE = moduleShape("hrms");
const ticks = (position: HrmsTicks["position"], x: Record<string, [boolean, boolean]>): HrmsTicks => ({ position, screens: new Map(Object.entries(x).map(([k, [edit, del]]) => [k, { edit, delete: del }])) });

describe("HRMS ticks", () => {
  test("a screen's own Edit opens HR's lists on it, and Access alone does not for an employee or a manager", () => {
    for (const s of ["onboarding", "tours", "offices", "settings", "assetStock", "expensePolicy"]) {
      assert.equal(ticksOpenHr(s, ticks("manager", { [s]: [false, false] })), false, s);
      assert.equal(ticksOpenHr(s, ticks("manager", { [s]: [true, false] })), true, s);
      assert.ok(HRMS_SCREENS.some((x) => x.key === s) && HRMS_SCREEN_POWERS[s]?.edit?.length, s);
    }
  });
  test("Everyone reads HR's lists, but never Pay's, nor what opening would let them change", () => {
    assert.equal(ticksOpenHr("offices", ticks("everyone", { offices: [false, false] })), true);
    for (const s of ["payroll", "settings", "tours"]) assert.equal(ticksOpenHr(s, ticks("everyone", { [s]: [false, false] })), false, s);
    assert.equal(ticksOpenHr("payroll", ticks("everyone", { payroll: [true, true] })), false, "Pay answers to its own powers");
  });
  test("a screen's power is held on that screen and its tabs, and nowhere else", () => {
    const t = ticks("manager", { assetStock: [true, false], employees: [false, false] });
    assert.deepEqual(powersAt("assignments", t), ["hr"]);
    assert.deepEqual(powersAt("employees", t), []);
    assert.deepEqual(powersAt("assetStock", null), []);
  });
  test("full HR access is every screen and every power but paying, advances and approving payroll", () => {
    const g = fullHr(SHAPE);
    assert.deepEqual(normaliseGrant(g, SHAPE), g);
    const held = legacyFromScreens("hrms", g);
    assert.deepEqual(HRMS_POWERS.filter((p) => !held.powers!.includes(p)), ["payApprove", "pay", "advance"]);
    for (const s of SHAPE.flatMap((m) => m.screens)) assert.equal(stillHidden("hrms", s, g), null, s);
    /* The migration that gave it to today's HR people writes the same thing. */
    const sql = readFileSync("drizzle/0482_ticks_that_work.sql", "utf8");
    const lists = [...sql.matchAll(/ARRAY\[([^\]]+)\]/g)].map((m) => m[1].split(",").map((x) => x.trim().replaceAll("'", "")).sort());
    assert.deepEqual(lists[0], SHAPE.flatMap((m) => m.screens).map((s) => s.replace("hrms.", "")).sort());
    assert.deepEqual(lists[1], [...held.powers!].sort());
  });
  test("the dialog says what a given screen still hides", () => {
    let g = setPosition(SHAPE.reduce((acc, m) => setModule(acc, SHAPE, m.module, true), emptyGrant()), "manager");
    assert.match(stillHidden("hrms", "hrms.offices", g)!, /tick Edit/);
    assert.match(stillHidden("hrms", "hrms.leave", g)!, /Balances/);
    g = setEdit(g, SHAPE, "hrms.offices", true);
    assert.equal(stillHidden("hrms", "hrms.offices", g), null);
  });
});

test("a tick is offered where it gives something, and the words come from the checks", () => {
  assert.deepEqual(tickWords("accounts", "accounts.expenses"), { edit: ["Match payments to expenses and check claims"], delete: ["Set expense categories and spending limits, and approve expenses over a limit"] });
  assert.deepEqual(tickWords("accounts", "accounts.bills"), { edit: [], delete: [] });
  assert.ok(tickWords("founder", "founder.expenses").edit.length && tickWords("erp", "erp.stock").delete.length);
});
