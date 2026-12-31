import type { Position } from "../access/permission-rules";
import type { HrmsPower } from "./powers";
import { HRMS_SCREENS, hrmsPlace, type HrmsScreen } from "./registry";

/* ---------------------------------------------------------------------------
 * WHAT A TICK ON AN HRMS SCREEN DOES ON THAT SCREEN (31 December 2026).
 *
 * Most of HRMS's HR lists opened for one level, "HR team", and Manage access
 * has no such choice: its Everyone was stored as a manager. So an HR person
 * given every screen, Edit and all, still had no Settings, and Onboarding,
 * Tours, Offices and Stock came only with a tick on another screen (People).
 *
 * Now the screen's own tick answers: Edit opens HR's lists on it, and carries
 * there, AND ONLY THERE, the power its actions ask for (`atScreen` in
 * `access.ts`). Everyone opens them to read. PAY IS THE EXCEPTION: a salary is
 * shown by Pay's own powers and by nothing here, and approving a payroll stays
 * the Owner's.
 *
 * Pure and client-safe: Manage access says the same thing from this table.
 * ------------------------------------------------------------------------- */

export type HrmsTicks = { position: Position; screens: ReadonlyMap<string, { edit: boolean; delete: boolean }> };

export const HRMS_SCREEN_POWERS: Readonly<Record<string, { edit?: readonly HrmsPower[]; delete?: readonly HrmsPower[] }>> = {
  employees: { delete: ["admin"] },
  onboarding: { edit: ["hr"] },
  attendance: { delete: ["admin"] },
  leave: { edit: ["hr"], delete: ["admin"] },
  tours: { edit: ["hr"] },
  expensePolicy: { edit: ["hr"] },
  kpi: { edit: ["hr", "perfAdmin"], delete: ["admin"] },
  documents: { edit: ["hr"], delete: ["admin"] },
  assetStock: { edit: ["hr"], delete: ["admin"] },
  notifications: { edit: ["hr"], delete: ["admin"] },
  help: { delete: ["admin"] },
  policies: { edit: ["hr"] },
  settings: { edit: ["admin"] },
  offices: { edit: ["hr"], delete: ["admin"] },
};

/** Opening one of these is changing it, or shows pay: Everyone alone does not open HR's part of it. */
const NEEDS_EDIT: ReadonlySet<string> = new Set(["tours", "expensePolicy", "settings"]);

/** Do the ticks open this screen's HR-only lists? */
export function ticksOpenHr(screen: string, t: HrmsTicks | null): boolean {
  if (!t || screen === "payroll") return false;
  const held = t.screens.get(screen);
  if (!held) return false;
  return held.edit || (t.position === "everyone" && !NEEDS_EDIT.has(screen));
}

/** The powers a screen's ticks carry while standing on it, or on one of its tabs. */
export function powersAt(key: string, t: HrmsTicks | null): HrmsPower[] {
  const screen = hrmsPlace(key)?.screen.key;
  const held = screen ? t?.screens.get(screen) : undefined;
  const p = screen ? HRMS_SCREEN_POWERS[screen] : undefined;
  if (!held || !p) return [];
  return [...(held.edit ? (p.edit ?? []) : []), ...(held.delete ? (p.delete ?? []) : [])];
}

/** The lists on a screen that are HR's, by name; the whole screen is one when it is gated itself. */
export function hrOnly(sc: HrmsScreen): { whole: boolean; tabs: string[] } {
  return { whole: sc.min === "admin", tabs: sc.min === "admin" ? [] : (sc.views ?? []).filter((v) => v.min === "admin").map((v) => v.label) };
}

export const hrmsScreenOf = (moduleKey: string): HrmsScreen | undefined => HRMS_SCREENS.find((s) => `hrms.${s.key}` === moduleKey);
