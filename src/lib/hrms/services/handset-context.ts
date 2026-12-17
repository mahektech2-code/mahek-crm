import "server-only";
import type { User } from "@/db/schema";
import type { employees } from "@/db/schema";
import type { HrmsContext } from "../access";

/**
 * The person on a handset as HRMS sees them acting on their OWN record: an
 * associate with no powers and no team. The handset routes under
 * `/api/mbos/my-hr` use it to call HRMS's own handlers (raise a help
 * request, withdraw an advance request), so a phone gets exactly the rules
 * the web does and nothing wider. Never for acting on anybody else.
 */
export function ownRecordContext(user: User, e: typeof employees.$inferSelect, screens: string[]): HrmsContext {
  return {
    user,
    level: "associate",
    administrator: false,
    powers: new Set(),
    granted: new Set(),
    screens: new Set(screens),
    employee: { id: e.id, code: e.employeeCode, name: e.name, office: e.officeName, position: e.position, positionType: e.department, reportsTo: e.reportsTo, status: e.status },
    isHead: false,
    team: new Set(),
    platformAdmin: false,
    flags: { ot: false, qr: false },
  };
}
