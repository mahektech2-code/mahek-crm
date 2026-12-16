import "server-only";
import { and, eq, inArray } from "drizzle-orm";
import { db } from "@/db";
import { employees, hrmsAdvanceRequests } from "@/db/schema";
import { getConfig } from "@/lib/config/store";
import { advanceOpen, advanceVerdict, type AdvanceVerdict } from "../engines/advance";
import { advanceTotals } from "../screens/pay";
import { today } from "../server";

/* ---------------------------------------------------------------------------
 * Where one person stands on salary advances: their limit, what they owe,
 * what they have asked for that is still waiting, and so what is left. ONE
 * reading, used by the request form, HR's queue, My HR and the handset, so
 * the four cannot tell the same person different numbers.
 * ------------------------------------------------------------------------- */

export type AdvanceStanding = {
  joined: string | null;
  /** Salary + conveyance + other, as HR holds it today: the month's gross before attendance. */
  monthlyPaise: number | null;
  owedPaise: number;
  pendingPaise: number;
  maxMonths: number;
  verdict: AdvanceVerdict;
};

export async function advanceStanding(employeeId: string, opts: { amountPaise?: number; exceptRequestId?: string } = {}): Promise<AdvanceStanding | null> {
  const [e] = await db
    .select({ joined: employees.dateOfJoining, net: employees.netSalaryPaise, conv: employees.conveyancePaise, other: employees.otherSalaryPaise })
    .from(employees)
    .where(eq(employees.id, employeeId));
  if (!e) return null;
  const [cfg, totals, open] = await Promise.all([
    getConfig(),
    advanceTotals([employeeId]),
    db
      .select({ id: hrmsAdvanceRequests.id, amount: hrmsAdvanceRequests.amountPaise, status: hrmsAdvanceRequests.status })
      .from(hrmsAdvanceRequests)
      .where(and(eq(hrmsAdvanceRequests.employeeId, employeeId), inArray(hrmsAdvanceRequests.status, ["Requested", "Verified", "Approved"]))),
  ]);
  const monthlyPaise = e.net == null ? null : e.net + (e.conv ?? 0) + (e.other ?? 0);
  const owedPaise = Math.max(0, (totals.given.get(employeeId) ?? 0) - (totals.deducted.get(employeeId) ?? 0));
  const pendingPaise = open.filter((r) => r.id !== opts.exceptRequestId && advanceOpen(r.status)).reduce((a, r) => a + r.amount, 0);
  const verdict = advanceVerdict({
    joined: e.joined,
    on: today(),
    monthlyPaise,
    owedPaise,
    pendingPaise,
    amountPaise: opts.amountPaise ?? 0,
    tiers: cfg["hrms.advance.capTiers"],
  });
  return { joined: e.joined, monthlyPaise, owedPaise, pendingPaise, maxMonths: cfg["hrms.advance.maxMonths"], verdict };
}
