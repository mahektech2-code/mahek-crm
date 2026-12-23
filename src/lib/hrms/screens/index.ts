import "server-only";
import type { HrmsScreenModule } from "../server";
import { ATTENDANCE_SCREENS } from "./attendance";
import { LEAVE_SCREENS } from "./leave";
import { PAY_SCREENS } from "./pay";
import { PERF_SCREENS } from "./perf";
import { PEOPLE_SCREENS } from "./people";
import { MISC_SCREENS } from "./misc";
import { WORKDAY_SCREENS } from "./workday";
import { advanceRequests } from "./advance-requests";
import { exits } from "./exits";
import { payrollRuns } from "./payroll-runs";
import { statutory } from "./statutory";
import { salaryStructure } from "./salary-structure";
import { exitQuestions, resignations } from "./resignations";
import { bonusAwards, bonusCycles } from "./bonus";
import { salesImports } from "./sales-import";
import { scorecardAppeals, scorecards } from "./scorecard";

/* ---------------------------------------------------------------------------
 * Every HRMS list screen's server module, by screen key. A registry key with
 * no module here is drawn by its own page (home, settings, org) or not built.
 * ------------------------------------------------------------------------- */

const ALL: HrmsScreenModule[] = [
  ...ATTENDANCE_SCREENS,
  ...LEAVE_SCREENS,
  ...PAY_SCREENS,
  ...PERF_SCREENS,
  ...PEOPLE_SCREENS,
  ...MISC_SCREENS,
  ...WORKDAY_SCREENS,
  advanceRequests,
  exits,
  payrollRuns,
  statutory,
  salaryStructure,
  resignations,
  exitQuestions,
  bonusCycles,
  bonusAwards,
  salesImports,
  scorecards,
  scorecardAppeals,
];

const BY_KEY = new Map(ALL.map((m) => [m.key, m]));

export function hrmsScreenModule(key: string): HrmsScreenModule | undefined {
  return BY_KEY.get(key);
}
