import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { db } from "@/db";
import { employees } from "@/db/schema";
import { authenticate } from "@/lib/services/mbos-service";
import { myHr, setMyNominee } from "@/lib/hrms/services/my-hr";
import { hrmsAudit } from "@/lib/hrms/server";
import type { HrmsContext } from "@/lib/hrms/access";
import { advanceRequests, askForAdvance } from "@/lib/hrms/screens/advance-requests";
import { ownRecordContext } from "@/lib/hrms/services/handset-context";

/* ---------------------------------------------------------------------------
 * MY HR on the handset (Dec 2026): the same answer the HRMS home draws for an
 * employee — today, leave left, the last payslip, the salary advance and
 * what they have asked for — and the one thing the handset asks of it, a
 * salary advance.
 *
 * IT TAKES NO EMPLOYEE. The person is whoever the device token belongs to,
 * through the account's link to the employee record, so nobody reads a
 * colleague's payslip by changing a parameter. Not synced: it is read while
 * the screen is open, and the phone keeps the last answer for no signal.
 * ------------------------------------------------------------------------- */

export const dynamic = "force-dynamic";

const unlinked = () =>
  NextResponse.json(
    { ok: false, code: "no_employee", error: "Your account is not linked to an employee record yet. Ask HR to link it." },
    { status: 409 },
  );

export async function GET(request: Request) {
  const auth = await authenticate(request);
  if (!auth.ok) return NextResponse.json({ ok: false, code: auth.code, error: auth.error }, { status: auth.status });
  const employeeId = auth.principal.user.employeeId;
  if (!employeeId) return unlinked();
  try {
    const me = await myHr(employeeId);
    if (!me) return unlinked();
    return NextResponse.json({ ok: true, me });
  } catch (e) {
    console.error("My HR failed:", e instanceof Error ? e.message : e);
    return NextResponse.json({ ok: false, error: "MahekOne could not read your HR record just now. Try again in a moment." }, { status: 500 });
  }
}

/** Ask for a salary advance: `{ amount: "15000", months: "3", reason: "…" }`, rupees as typed. */
export async function POST(request: Request) {
  const auth = await authenticate(request);
  if (!auth.ok) return NextResponse.json({ ok: false, code: auth.code, error: auth.error }, { status: auth.status });
  const user = auth.principal.user;
  if (!user.employeeId) return unlinked();
  const [e] = await db.select({ id: employees.id, name: employees.name }).from(employees).where(eq(employees.id, user.employeeId));
  if (!e) return unlinked();
  const body = (await request.json().catch(() => null)) as { amount?: unknown; months?: unknown; reason?: unknown } | null;
  const res = await askForAdvance(
    { user, employee: e as never, level: "associate" },
    { amount: String(body?.amount ?? ""), months: String(body?.months ?? ""), reason: String(body?.reason ?? "") },
  );
  if (!res.ok) {
    const f = res.fieldErrors?.[0];
    return NextResponse.json({ ok: false, error: f?.message ?? res.error, field: f?.field }, { status: 422 });
  }
  return NextResponse.json({ ok: true, message: res.message ?? "Sent" });
}

/** His nominee: `{ name, relation, mobile }`. The one part of his record he fills in himself. */
export async function PUT(request: Request) {
  const auth = await authenticate(request);
  if (!auth.ok) return NextResponse.json({ ok: false, code: auth.code, error: auth.error }, { status: auth.status });
  const user = auth.principal.user;
  if (!user.employeeId) return unlinked();
  const body = (await request.json().catch(() => null)) as { name?: string; relation?: string; mobile?: string } | null;
  const res = await setMyNominee(user.employeeId, body ?? {});
  if (!res.ok) return NextResponse.json(res, { status: 422 });
  await hrmsAudit({ user, level: "associate" } as HrmsContext, "hrms.employee.editSelf", "employees", user.employeeId, null, { nominee: body?.name, from: "handset" });
  return NextResponse.json({ ok: true, message: "Nominee saved" });
}

/** Withdraw his own advance request: `?advance=<id>`. Only while HR or management still has it. */
export async function DELETE(request: Request) {
  const auth = await authenticate(request);
  if (!auth.ok) return NextResponse.json({ ok: false, code: auth.code, error: auth.error }, { status: auth.status });
  const user = auth.principal.user;
  const [e] = user.employeeId ? await db.select().from(employees).where(eq(employees.id, user.employeeId)) : [];
  if (!e) return unlinked();
  const id = new URL(request.url).searchParams.get("advance") ?? "";
  const withdraw = advanceRequests.actions?.withdraw;
  if (!id || !withdraw) return NextResponse.json({ ok: false, error: "Which request?" }, { status: 400 });
  const res = await withdraw(ownRecordContext(user, e, ["advanceRequests"]), id, {});
  if (!res.ok) return NextResponse.json({ ok: false, error: res.error }, { status: 422 });
  return NextResponse.json({ ok: true, message: "Request cancelled" });
}
