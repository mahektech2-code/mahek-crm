import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { HRMS_ALWAYS_OPEN, HRMS_RETIRED_SLUGS, HRMS_SCREENS, HRMS_TABS, hrmsLink, hrmsPlace } from "./registry";
import { modulesForApp, moduleForPath } from "../modules";

/* The HRMS's screens are its modules and its old screens are tabs. These pin
   that the sidebar, the guard, the Access screen and the migration that moved
   the grants cannot disagree. */

test("every screen is exactly one module, and no tab is a module", () => {
  const hrms = modulesForApp("hrms").map((m) => m.key).sort();
  assert.deepEqual(hrms, HRMS_SCREENS.map((s) => `hrms.${s.key}`).sort());
});

test("keys, slugs and tab keys are unique, and a tab is on one screen only", () => {
  const keys = HRMS_TABS.map((x) => x.tab.key);
  assert.equal(new Set(keys).size, keys.length);
  const slugs = HRMS_SCREENS.map((s) => s.slug);
  assert.equal(new Set(slugs).size, slugs.length);
  for (const k of HRMS_ALWAYS_OPEN) assert.ok(HRMS_SCREENS.some((s) => s.key === k));
  /* A screen with tabs opens on the tab that carries its own key, so a grant
     and the first thing it shows are the same thing. */
  /* Except Performance: its grant is still `kpi`, the daily sales entries it
     opened on were taken out in the simplification (Nov 2026), and a grant
     key is never renamed. */
  for (const s of HRMS_SCREENS) if (s.views && s.key !== "kpi") assert.equal(s.views[0].key, s.key, `${s.key} must open on its own tab`);
});

test("a link to a tab lands on its screen with the tab named, and a first tab needs no name", () => {
  assert.equal(hrmsLink("approvals"), "/hrms/leave?view=approvals");
  assert.equal(hrmsLink("leave"), "/hrms/leave");
  assert.equal(hrmsLink("payroll", { open: "x" }), "/hrms/pay?open=x");
  assert.equal(hrmsLink("home"), "/hrms");
  assert.equal(hrmsLink("nothing"), "/hrms");
  assert.equal(hrmsPlace("refLists")?.screen.key, "settings");
});

test("every screen's URL belongs to its own module, and check-in does not swallow them", () => {
  assert.equal(moduleForPath("/hrms")?.key, "hrms.home");
  for (const s of HRMS_SCREENS.filter((x) => x.slug)) assert.equal(moduleForPath(`/hrms/${s.slug}`)?.key, `hrms.${s.key}`);
});

test("every retired URL names a list that exists, and no retired URL is a live screen's", () => {
  const live = new Set(HRMS_SCREENS.map((s) => s.slug));
  for (const [slug, key] of Object.entries(HRMS_RETIRED_SLUGS)) {
    assert.ok(hrmsPlace(key), `${slug} redirects to ${key}, which is not a list`);
    assert.ok(!live.has(slug), `${slug} is retired and live`);
  }
});

test("the grant migration moves every tab that used to be a screen onto the screen it is a tab of", () => {
  const sql = readFileSync("drizzle/0201_hrms_screens_merged.sql", "utf8");
  const pairs = new Map([...sql.matchAll(/\('hrms\.(\w+)', 'hrms\.(\w+)'\)/g)].map((m) => [m[1], m[2]]));
  /* The lists the simplification took out (Nov 2026) were moved by 0201 and
     their rows deleted by 0328; every list still here that 0201 moved is on
     the screen 0201 moved it to. */
  const removed = new Set(["checklist", "todos", "buddy", "templates", "salesPerf", "customers", "calling", "activity", "journey"]);
  const tabs = HRMS_TABS.filter((x) => x.tab.key !== x.screen.key);
  for (const [tab, screen] of pairs) {
    if (removed.has(tab)) continue;
    const here = HRMS_TABS.find((x) => x.tab.key === tab);
    assert.ok(here, `${tab} was moved by 0201 and is gone without being recorded as removed`);
    assert.equal(here.screen.key, screen, `${tab} must stay on ${screen}`);
  }
  /* A tab that was never a screen is new, and says so. */
  const fresh = tabs.filter((x) => !pairs.has(x.tab.key)).map((x) => x.tab.key);
  assert.deepEqual(fresh, ["exits", "resignations", "exitQuestions", "register", "myAttendance", "teamToday", "workdayClaims", "payrollRuns", "statutory", "salaryStructure", "bonusCycles", "bonusAwards", "advanceDesk", "advanceRequests", "salesImports", "scorecards", "scorecardAppeals", "attendanceRules", "officeTimings", "roles"]);
});

test("the simplification's migration removes exactly the screens that were taken out", () => {
  const sql = readFileSync("drizzle/0328_hrms_simplified.sql", "utf8");
  const gone = [...sql.matchAll(/'hrms\.(\w+)'/g)].map((m) => m[1]).sort();
  assert.deepEqual(gone, ["checklist", "customers", "myTasks"]);
  for (const k of gone) assert.ok(!HRMS_SCREENS.some((s) => s.key === k), `${k} is still a screen`);
});

test("the plain-words migration renames exactly what values.ts says was renamed", async () => {
  const { RENAMED } = await import("./values");
  const sql = readFileSync("drizzle/0202_hrms_plain_values.sql", "utf8");
  const updates = [...sql.matchAll(/UPDATE "(\w+)" SET "(\w+)" = '([^']+)' WHERE "\w+" = '([^']+)';/g)].map((m) => `${m[1]}.${m[2]}: ${m[4]} → ${m[3]}`);
  assert.deepEqual(updates.sort(), RENAMED.map((r) => `${r.table}.${r.column}: ${r.from} → ${r.to}`).sort());
});

test("every renamed value names a table and column that exist", async () => {
  process.env.DATABASE_URL ??= "postgres://unused@127.0.0.1:1/unused";
  const { RENAMED } = await import("./values");
  const schema = await import("@/db/schema");
  const { getTableConfig, PgTable } = await import("drizzle-orm/pg-core");
  const { is } = await import("drizzle-orm");
  const tables = new Map<string, string[]>();
  for (const v of Object.values(schema)) if (is(v, PgTable)) { const c = getTableConfig(v); tables.set(c.name, c.columns.map((x) => x.name)); }
  for (const r of RENAMED) assert.ok(tables.get(r.table)?.includes(r.column), `${r.table}.${r.column} does not exist`);
});
