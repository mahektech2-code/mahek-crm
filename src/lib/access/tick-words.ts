import type { AppId } from "../apps";
import { CAPABILITIES } from "../capability-matrix";
import { CAPABILITY_LABELS } from "../capability-labels";
import { ERP_POWER_LABEL, type ErpPower } from "../erp/powers";
import { HRMS_POWER_LABEL, type HrmsPower } from "../hrms/powers";
import { HRMS_SCREEN_POWERS, hrOnly, hrmsScreenOf, ticksOpenHr } from "../hrms/screen-ticks";
import { writeLevelsForApp } from "../modules";
import { TASK_POWER_LABEL, type TaskPower } from "../tasks/permissions";
import { ACTION_OWNERS, type Owner } from "./action-owners";
import { emptyGrant, setAccess, setDelete, setEdit, setModule, setPosition, type AppGrantDraft, type ModuleShape } from "./permission-rules";
import { ERP_POWER_OWNERS, HRMS_POWER_OWNERS, TASK_POWER_OWNERS } from "./power-owners";

/* ---------------------------------------------------------------------------
 * WHAT EACH TICK IN MANAGE ACCESS GIVES, IN WORDS — read off the same tables
 * the checks read, never typed beside the box. A tick that gives nothing is
 * not offered: an administrator who ticks Edit and sees no change has been
 * told something untrue about what somebody can do.
 * ------------------------------------------------------------------------- */

export type TickWords = { edit: string[]; delete: string[] };

const HR_WORDS: Partial<Record<HrmsPower, string>> = { hr: "Add and change what HR keeps here", perfAdmin: "Everyone’s performance", admin: "Delete records here" };

const cache = new Map<string, TickWords>();

export function tickWords(app: AppId, screen: string): TickWords {
  const known = cache.get(screen);
  if (known) return known;
  const out = { edit: new Set<string>(), delete: new Set<string>() };
  const add = (owners: readonly Owner[] | undefined, label: string) => {
    for (const o of owners ?? [])
      if (o.screen === screen && o.tick !== "access") out[o.tick].add(o.position === "everyone" ? `${label} (at Everyone)` : label);
  };
  for (const c of CAPABILITIES) add(ACTION_OWNERS[c][app], CAPABILITY_LABELS[c]);
  if (writeLevelsForApp(app).has(screen)) out.edit.add("Reply and send");
  if (app === "erp") {
    /* Every ERP page checks both ticks on every act (`erp/action-ticks.ts`). */
    out.edit.add("Change what is there");
    out.delete.add("Cancel, void and delete");
    for (const [p, owners] of Object.entries(ERP_POWER_OWNERS)) add(owners, ERP_POWER_LABEL[p as ErpPower].label);
  }
  if (app === "tasks") for (const [p, owners] of Object.entries(TASK_POWER_OWNERS)) add(owners, TASK_POWER_LABEL[p as TaskPower].label);
  if (app === "hrms") {
    for (const [p, owners] of Object.entries(HRMS_POWER_OWNERS)) add(owners, HRMS_POWER_LABEL[p as HrmsPower].label);
    const sc = hrmsScreenOf(screen);
    const own = sc ? HRMS_SCREEN_POWERS[sc.key] : undefined;
    if (sc?.key === "settings") out.edit.add("Open and change HRMS settings");
    else {
      for (const p of own?.edit ?? []) out.edit.add(HR_WORDS[p] ?? HRMS_POWER_LABEL[p].label);
      for (const p of own?.delete ?? []) out.delete.add(HR_WORDS[p] ?? HRMS_POWER_LABEL[p].label);
    }
  }
  const words = { edit: [...out.edit], delete: [...out.delete] };
  cache.set(screen, words);
  return words;
}

/** Work on a screen that answers to a tick on ANOTHER one: said on the row, or giving the screen looks like giving the work. */
const ELSEWHERE: Readonly<Record<string, string>> = {
  "accounts.tally": "Entering receipts and settling suppliers need Edit on Payments to confirm.",
};
export const comesFrom = (screen: string): string | null => ELSEWHERE[screen] ?? null;

/** Why a tick is not offered. */
export function noTick(app: AppId, screen: string, tick: "Edit" | "Delete"): string {
  if (ELSEWHERE[screen]) return `${tick} adds nothing here. ${ELSEWHERE[screen]}`;
  if (app === "sales") return `${tick} adds nothing here. Decisions on this screen come with the Manager position.`;
  return `${tick} adds nothing here. What is done on this screen comes with Access, or with the roles set inside the app.`;
}

/**
 * What a held HRMS screen is still hiding from this person, or null. Giving
 * Access to a screen HR alone opens looked like giving it, and was not.
 */
export function stillHidden(app: AppId, screen: string, g: AppGrantDraft): string | null {
  const sc = app === "hrms" ? hrmsScreenOf(screen) : undefined;
  if (!sc || !g.screens.has(screen)) return null;
  const { whole, tabs } = hrOnly(sc);
  if (!whole && !tabs.length) return null;
  const ticks = { position: g.position, screens: new Map([...g.screens].map(([k, t]) => [k.replace(/^hrms\./, ""), t])) };
  if (ticksOpenHr(sc.key, ticks)) return null;
  if (g.screens.get(screen)?.edit) return null;
  return whole ? "Does not open yet: tick Edit" : `Hidden until Edit: ${tabs.join(", ")}`;
}

/**
 * FULL HR ACCESS, in one press: everybody's records, every HRMS screen with
 * Edit and Delete, and Edit on Pay. Delete on Pay (paying salaries, giving
 * advances, approving payroll) is left to be ticked by hand: whoever prepares
 * a payroll must not be the one who approves it.
 */
export function fullHr(shape: readonly ModuleShape[]): AppGrantDraft {
  let g = setPosition(emptyGrant(), "everyone");
  for (const m of shape) {
    g = setModule(g, shape, m.module, true);
    for (const s of m.screens) g = setEdit(setAccess(g, shape, s, true), shape, s, true);
    for (const s of m.screens) if (s !== "hrms.payroll") g = setDelete(g, shape, s, true);
  }
  return g;
}
