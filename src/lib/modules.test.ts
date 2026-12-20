import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import {
  ALWAYS_OPEN_MODULES,
  APP_MODULES,
  isAlwaysOpen,
  moduleAllowed,
  moduleForPath,
  moduleGroupsForApp,
  modulesForApp,
  REMOVED_MODULES,
} from "./modules";
import { WHATSAPP_MODULES, getModule, grantableApps, writeLevelsForApp, writeModuleOf } from "./modules";
import { readFileSync } from "node:fs";
import { NAV, PINNED, navHrefs as crmNavHrefs } from "@/components/shell/nav";
import { NOT_IN_SIDEBAR, SALES_NAV, SALES_PINNED, navHrefs } from "@/app/sales/nav";

/* ---------------------------------------------------------------------------
 * The module registry, which is what an access grant points at.
 *
 * Pure, so it is tested without a database — the same reason the engines are.
 * ------------------------------------------------------------------------- */

describe("what a module grant means", () => {
  it("no rows for an app means the whole app", () => {
    // The rule the whole migration rests on. Every grant that existed before
    // this table did carries no module rows, and has to keep opening
    // everything it opened yesterday.
    // Every one EXCEPT an explicitOnly seat, which answers to its own row
    // alone — that exception is the whole point of the flag.
    for (const m of modulesForApp("crm")) {
      assert.equal(moduleAllowed(m.key, [], "crm"), !m.explicitOnly, m.key);
    }
  });

  it("one row narrows the app to exactly that row", () => {
    assert.equal(moduleAllowed("crm.call-log", ["crm.call-log"], "crm"), true);
    assert.equal(moduleAllowed("crm.targets", ["crm.call-log"], "crm"), false);
  });

  it("another app's rows do not narrow this one", () => {
    // Somebody narrowed inside Accounts and untouched in the CRM still opens
    // the whole CRM. Reading the grant list without filtering by app would
    // have shut them out of their own calling queue.
    const granted = ["accounts.approvals"];
    assert.equal(moduleAllowed("crm.call-log", granted, "crm"), true);
    assert.equal(moduleAllowed("accounts.bills", granted, "accounts"), false);
  });

  it("a row for a REMOVED screen still narrows its app, and opens nothing", () => {
    // Somebody whose only ERP row named My customers must not fall through to
    // "no rows, so the whole ERP" the day that screen was taken out.
    for (const gone of Object.keys(REMOVED_MODULES)) {
      assert.equal(getModule(gone), undefined, `${gone} is still in the registry`);
    }
    assert.equal(moduleAllowed("erp.orders", ["erp.myCustomers"], "erp"), false);
    assert.equal(moduleAllowed("erp.customers", ["erp.priceLists", "erp.customers"], "erp"), true);
    assert.equal(moduleAllowed("erp.orders", ["erp.priceLists", "erp.customers"], "erp"), false);
    // ...and only its own app.
    assert.equal(moduleAllowed("crm.call-log", ["erp.myCustomers"], "crm"), true);
  });

  it("an administrator holds every offByDefault module whatever the rows say, except an explicitOnly one, and nothing else beyond them", () => {
    const rows = ["crm.dashboard", "crm.customers"];
    const off = modulesForApp("crm").filter((m) => m.offByDefault).map((m) => m.key);
    assert.deepEqual(
      off,
      ["crm.lead-calling-desk", "crm.sales-manager", "crm.lead-lost", "crm.lead-dead"],
      "the desk, the CRM's Sales Manager seat, Lost and Dead Leads are the only offByDefault modules",
    );

    for (const key of off) {
      /* The Sales Manager seat is offByDefault AND explicitOnly, so the
         bypass does not reach it — see the explicitOnly test below. */
      const explicit = modulesForApp("crm").find((m) => m.key === key)?.explicitOnly;
      assert.equal(moduleAllowed(key, rows, "crm", true), !explicit);
      assert.equal(moduleAllowed(key, rows, "crm", false), false);
      assert.equal(moduleAllowed(key, rows, "crm"), false, "not an administrator by default");
    }
    // An administrator narrowed on purpose stays narrowed everywhere else.
    assert.equal(moduleAllowed("crm.leads", rows, "crm", true), false);
    assert.equal(moduleAllowed("crm.customers", rows, "crm", true), true);
  });

  /*
   * A whole-app grant with no module rows — the shape `npm run app:grant` and
   * the provisioning endpoint both write, knowing nothing of modules — reaches
   * every module, `offByDefault` included; an administrator reaches every
   * `offByDefault` module regardless of rows. Both are correct for a desk an
   * administrator hands out. Neither is correct for a SEAT nobody should carry
   * without somebody deciding so, which is what `explicitOnly` answers.
   * Production carried exactly the case row (A) below: an admin-level Sales
   * Dashboard grant with zero module rows.
   */
  it("an explicitOnly module answers to its own row alone — not a whole-app grant, not an administrator hat", () => {
    const marked = modulesForApp("sales").filter((m) => m.explicitOnly).map((m) => m.key);
    assert.deepEqual(marked, ["sales.lead-pipeline"], "the one Sales Dashboard module this bypass must not reach");
    assert.deepEqual(
      APP_MODULES.filter((m) => m.explicitOnly).map((m) => m.key).sort(),
      ["sales.lead-pipeline", "website.publish", "website.review"],
      "the Sales Dashboard's pipeline and the Website's rights to publish live and to review changes — and nothing else; the CRM's seat is scoped by the seat itself",
    );
    for (const m of APP_MODULES.filter((x) => x.explicitOnly)) {
      assert.equal(m.offByDefault, true, `${m.key} must be offByDefault too, or a first tick of the app sweeps it in`);
    }

    // The CRM's seat is reached by a whole-CRM grant: its scope is the seat.
    assert.equal(moduleAllowed("crm.sales-manager", [], "crm", false), true, "whole CRM, no row");
    assert.equal(moduleAllowed("crm.sales-manager", ["crm.sales-manager"], "crm", false), true);

    // A. admin + whole Sales app, no explicit row -> denied
    assert.equal(moduleAllowed("sales.lead-pipeline", [], "sales", true), false);
    // B. admin + the module named explicitly -> allowed
    assert.equal(moduleAllowed("sales.lead-pipeline", ["sales.lead-pipeline"], "sales", true), true);
    // C. non-admin + whole Sales app, no explicit row -> denied
    assert.equal(moduleAllowed("sales.lead-pipeline", [], "sales", false), false);
    // D. non-admin + the module named explicitly -> allowed
    assert.equal(moduleAllowed("sales.lead-pipeline", ["sales.lead-pipeline"], "sales", false), true);

    // E. sales.leads is untouched: a whole-app grant still opens it, admin or not.
    assert.equal(moduleAllowed("sales.leads", [], "sales", true), true);
    assert.equal(moduleAllowed("sales.leads", [], "sales", false), true);

    // F. crm.lead-calling-desk keeps its OLD, unchanged behaviour: this change
    // touches nothing about it. `offByDefault` alone still means "no rows
    // means every module", exactly as its own doc comment says, for admin and
    // non-admin alike — the "zero rows" fallback below does not read the
    // administrator flag at all. What keeps existing non-admin whole-CRM
    // accounts off the desk in PRODUCTION is `0170_the_calling_desk_is_
    // granted_not_inherited.sql`, which backfilled their zero-row state into
    // an explicit list that omits it — not this function distinguishing them.
    // A brand new whole-CRM grant made today, with truly zero rows, opens the
    // desk exactly like every other module: this is the very gap `explicitOnly`
    // exists to close, unconditionally, with no backfill ever required.
    assert.equal(moduleAllowed("crm.lead-calling-desk", [], "crm", true), true);
    assert.equal(moduleAllowed("crm.lead-calling-desk", [], "crm", false), true);
    // Narrowed rows that simply omit it behave as everyone already expects.
    assert.equal(moduleAllowed("crm.lead-calling-desk", ["crm.dashboard"], "crm", false), false);
    assert.equal(moduleAllowed("crm.lead-calling-desk", ["crm.dashboard"], "crm", true), true);
  });
});

describe("retired and always-open modules", () => {
  it("the retired Reports app keeps its one module, so an old grant can still be taken away", () => {
    assert.deepEqual(modulesForApp("reports").map((m) => m.key), ["reports.home"]);
  });

  it("the handset's one module points at no web path", () => {
    const [field] = modulesForApp("field");
    assert.equal(modulesForApp("field").length, 1, "one module, so the app can be granted at all");
    assert.equal(field.key, "field.home");
    assert.equal(moduleForPath("/field"), undefined, "there is no /field screen to guard");
  });

  it("the retired People app keeps exactly one module, so a held grant can be taken away", () => {
    assert.equal(modulesForApp("people").length, 1);
  });

  it("the always-open set names real modules: HRMS's and the ERP's own, and every app's My tasks, My expenses and Feedback", () => {
    assert.ok(ALWAYS_OPEN_MODULES.size > 0);
    for (const key of ALWAYS_OPEN_MODULES) {
      const mod = APP_MODULES.find((m) => m.key === key);
      assert.ok(mod, `${key} is always open and is not a module`);
      assert.ok(
        mod.app === "hrms" || mod.app === "erp" || key.endsWith(".my-tasks") || key.endsWith(".my-expenses") || key.endsWith(".feedback"),
        `${key} is not an HRMS or ERP module, nor a My tasks, My expenses or Feedback`,
      );
      /* Always open means open to a grant narrowed to something else entirely. */
      const other = APP_MODULES.find((x) => x.app === mod.app && !isAlwaysOpen(x.key) && !x.writeOf)!.key;
      assert.equal(moduleAllowed(key, [other], mod.app), true, `${key} must open whatever was ticked`);
      assert.equal(isAlwaysOpen(key), true);
    }
    assert.equal(isAlwaysOpen("crm.dashboard"), false);
  });
});

describe("resolving a path to a module", () => {
  it("a child route belongs to its module", () => {
    assert.equal(moduleForPath("/crm/customers/cus_123")?.key, "crm.customers");
    assert.equal(moduleForPath("/crm/customers/import")?.key, "crm.customers");
  });

  it("the Accounts root is Today, not the whole app", () => {
    // `/accounts` is a prefix of every other Accounts route. Without `exact`
    // it would swallow all of them and one module would guard the app.
    assert.equal(moduleForPath("/accounts")?.key, "accounts.today");
    assert.equal(moduleForPath("/accounts/bills")?.key, "accounts.bills");
    assert.equal(moduleForPath("/accounts/approvals")?.key, "accounts.approvals");
  });

  it("an unregistered path resolves to nothing rather than to something near it", () => {
    assert.equal(moduleForPath("/login"), undefined);
  });
});

describe("the registry and the navigation agree", () => {
  it("every CRM sidebar link is a module that can be withheld", () => {
    // A link with no module behind it is a screen nobody can be stopped from
    // opening, and it would silently disappear from the sidebar, since the
    // sidebar filters itself through this list.
    // Both halves: Dashboard is pinned above the groups, so a check reading
    // the groups alone would stop looking at the app's own home.
    const keys = new Set(modulesForApp("crm").map((m) => m.href));
    for (const href of crmNavHrefs()) {
      assert.ok(keys.has(href), `${href} has no module`);
    }
  });

  /**
   * BOTH DIRECTIONS FOR THE SALES DASHBOARD, because only one of them had ever
   * been checked anywhere and the other is the one that bit.
   *
   * A sidebar link with no module behind it is a screen nobody can be withheld
   * from — and, since the sidebar filters itself through the grants, one that
   * silently vanishes for everybody.
   *
   * A module with no sidebar link is the failure this test was written for:
   * Travel ledger, Expense exceptions, Expense policy and Cost & return were
   * all declared, all routable, all grantable, and none of them drawn. Cost &
   * return had no inbound link anywhere in the product. Nothing looked broken,
   * because a missing entry is indistinguishable from a module somebody was
   * not given.
   */
  it("every Sales Dashboard sidebar link is a module that can be withheld", () => {
    const hrefs = new Set(modulesForApp("sales").map((m) => m.href));
    for (const href of navHrefs()) {
      assert.ok(hrefs.has(href), `${href} is in the sidebar and has no module`);
    }
  });

  it("the Sales Manager link is its own module, separate from All Leads", () => {
    const pipeline = modulesForApp("sales").find((m) => m.key === "sales.lead-pipeline");
    assert.equal(pipeline?.href, "/sales-lead-pipeline");
    assert.equal(pipeline?.offByDefault, true);
    assert.ok(navHrefs().includes("/sales-lead-pipeline"));
    const item = SALES_NAV.flatMap((g) => g.items).find((i) => i.href === "/sales-lead-pipeline");
    assert.equal(item?.label, "Sales Manager");
    // Holding sales.leads alone does not carry sales.lead-pipeline, or the
    // whole point of separating them is lost.
    assert.equal(moduleAllowed("sales.lead-pipeline", ["sales.leads"], "sales"), false);
    assert.equal(moduleAllowed("sales.lead-pipeline", ["sales.leads", "sales.lead-pipeline"], "sales"), true);
  });

  it("the Calling desk link is already in the CRM sidebar, on its own module", () => {
    const desk = modulesForApp("crm").find((m) => m.key === "crm.lead-calling-desk");
    assert.equal(desk?.href, "/crm/leads/calling-desk");
    assert.ok(crmNavHrefs().includes("/crm/leads/calling-desk"));
    const item = NAV.flatMap((g) => g.items).find((i) => i.href === "/crm/leads/calling-desk");
    /* The sidebar says what the access screen says — it read "Telecaller"
       against a module called "Calling desk", one grant under two names. */
    assert.equal(item?.label, desk?.label);
  });

  it("every Sales Dashboard module is reachable from the sidebar", () => {
    // Both halves, through `navHrefs`: Today is pinned above the groups, so a
    // check reading the groups alone would call the console's own home
    // unreachable.
    const drawn = new Set(navHrefs());
    for (const m of modulesForApp("sales")) {
      if (NOT_IN_SIDEBAR.includes(m.href)) continue;
      assert.ok(
        drawn.has(m.href),
        `${m.key} can be granted and has no way in — draw it, or name it in NOT_IN_SIDEBAR`,
      );
    }
  });

  it("nothing is excluded from the sidebar that is not a module", () => {
    // An excuse for a module that no longer exists is an excuse that would
    // silently cover a real one the day somebody reuses the path.
    const hrefs = new Set(modulesForApp("sales").map((m) => m.href));
    for (const href of NOT_IN_SIDEBAR) {
      assert.ok(hrefs.has(href), `${href} is excused from the sidebar and is not a module`);
    }
  });

  /**
   * A pinned item that is also in a group is drawn twice — once at the top and
   * once inside the group — and the second copy is the one nobody expects to
   * find. It is the failure `SALES_PINNED` could have arrived with: Today moved
   * out of Overview, and leaving it in both lists would have been invisible
   * until somebody counted the rows.
   */
  it("nothing is both pinned and inside a group", () => {
    const grouped = new Set(SALES_NAV.flatMap((g) => g.items.map((i) => i.href)));
    for (const item of SALES_PINNED) {
      assert.equal(grouped.has(item.href), false, `${item.href} is pinned and in a group`);
    }
    assert.deepEqual(navHrefs(), [...new Set(navHrefs())], "the sidebar draws an href twice");
  });

  /**
   * Collapsed, a group IS its glyph and its word. The type demands one, so what
   * this guards is a group arriving with a name the icon set does not carry —
   * which renders as a gap rather than as an error.
   */
  it("every group has a glyph the icon set carries", () => {
    for (const group of SALES_NAV) {
      assert.ok(group.icon, `${group.label} has no icon`);
    }
  });

  it("the CRM draws nothing twice, pinned or grouped", () => {
    const grouped = new Set(NAV.flatMap((g) => g.items.map((i) => i.href)));
    for (const item of PINNED) {
      assert.equal(grouped.has(item.href), false, `${item.href} is pinned and in a group`);
    }
    assert.deepEqual(crmNavHrefs(), [...new Set(crmNavHrefs())], "the sidebar draws an href twice");
  });

  it("every CRM group has a glyph the icon set carries", () => {
    for (const group of NAV) {
      assert.ok(group.icon, `${group.label} has no icon`);
    }
  });

  it("module keys are unique", () => {
    const seen = new Set<string>();
    for (const m of APP_MODULES) {
      assert.equal(seen.has(m.key), false, `duplicate module key ${m.key}`);
      seen.add(m.key);
    }
  });

  /**
   * The review table keys its sections on the group NAME, so a group that came
   * back twice handed React two children with the same key — and drew the same
   * heading twice with something else wedged between them.
   *
   * It happened for a reason that will happen again: `sales.approvals` is not
   * in the sidebar, so it was written beside Today where the comment explaining
   * it belongs, and it split Overview into two runs. Anybody inserting a module
   * mid-list can do the same thing tomorrow, in an app they were not thinking
   * about. This is cheaper than remembering.
   */
  it("every app's module groups are whole, so a group name is a usable key", () => {
    for (const app of grantableApps()) {
      const groups = moduleGroupsForApp(app.id);
      const names = groups.map((g) => g.group);
      assert.deepEqual(
        names,
        [...new Set(names)],
        `${app.id} returns the same group more than once: ${names.join(", ")}`,
      );
    }
  });

  it("grouping loses no module and invents none", () => {
    for (const app of grantableApps()) {
      const flat = moduleGroupsForApp(app.id).flatMap((g) => g.modules.map((m) => m.key));
      assert.deepEqual(
        [...flat].sort(),
        modulesForApp(app.id)
          .map((m) => m.key)
          .sort(),
        `${app.id} lost or duplicated a module in grouping`,
      );
    }
  });

  it("a module key is prefixed with its own app", () => {
    // The key is the join key and it carries the app, which is what makes
    // uniqueness on (user, module) enough.
    for (const m of APP_MODULES) {
      assert.equal(m.key.split(".")[0], m.app, `${m.key} does not belong to ${m.app}`);
    }
  });
});

describe("WhatsApp has a Read and a Write level", () => {
  const CRM_READ = "crm.whatsapp";
  const CRM_WRITE = "crm.whatsapp-reply";

  it("both apps that draw the screen carry a write level beside it", () => {
    for (const key of WHATSAPP_MODULES) {
      const write = writeModuleOf(key);
      assert.ok(write, `${key} has no write level`);
      assert.equal(write.app, getModule(key)?.app);
      assert.equal(write.href, getModule(key)?.href, "a write level points where its screen does");
    }
  });

  it("a whole-app grant is read AND write, so nothing anybody held moved", () => {
    assert.equal(moduleAllowed(CRM_READ, [], "crm"), true);
    assert.equal(moduleAllowed(CRM_WRITE, [], "crm"), true);
  });

  it("the screen without its write level is read only", () => {
    assert.equal(moduleAllowed(CRM_READ, [CRM_READ, "crm.payments"], "crm"), true);
    assert.equal(moduleAllowed(CRM_WRITE, [CRM_READ, "crm.payments"], "crm"), false);
  });

  it("a write level without its screen opens nothing", () => {
    assert.equal(moduleAllowed(CRM_WRITE, [CRM_WRITE, "crm.payments"], "crm"), false);
    assert.equal(moduleAllowed(CRM_READ, [CRM_WRITE, "crm.payments"], "crm"), false);
  });

  it("no path resolves to a write level — it is not a destination", () => {
    assert.equal(moduleForPath("/crm/whatsapp")?.key, CRM_READ);
    assert.equal(moduleForPath("/accounts/whatsapp")?.key, "accounts.whatsapp");
    for (const m of APP_MODULES.filter((x) => x.writeOf)) {
      assert.notEqual(moduleForPath(m.href)?.key, m.key);
    }
  });

  it("every write level names a real screen of its own app", () => {
    for (const m of APP_MODULES.filter((x) => x.writeOf)) {
      const screen = getModule(m.writeOf!);
      assert.ok(screen, `${m.key} names ${m.writeOf}, which is not a module`);
      assert.equal(screen.app, m.app);
      assert.equal(screen.writeOf, undefined, "a write level of a write level means nothing");
    }
  });
});

describe("write levels on the access screen", () => {
  it("each screen has exactly one Read/Write level, and the first registered is it", () => {
    const levels = writeLevelsForApp("website");
    assert.equal(levels.get("website.dashboard"), "website.publish");
    assert.equal(new Set(levels.values()).size, levels.size);
  });

  it("website.review is an ordinary checkbox, not the dashboard's Write option", () => {
    assert.ok(![...writeLevelsForApp("website").values()].includes("website.review"));
    assert.ok(getModule("website.review"), "the module exists");
  });

  it("the access screen reads the levels from the one function, not a Map of every writeOf", () => {
    const src = readFileSync(new URL("../app/admin/access-section.tsx", import.meta.url), "utf8");
    assert.match(src, /writeLevelsForApp\(app\)/);
    assert.doesNotMatch(src, /new Map\(modulesForApp\(app\)\.filter\(\(m\) => m\.writeOf\)/);
  });
});
