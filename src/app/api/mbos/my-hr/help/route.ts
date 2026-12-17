import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { db } from "@/db";
import { employees } from "@/db/schema";
import { authenticate } from "@/lib/services/mbos-service";
import { hrmsScreenModule } from "@/lib/hrms/screens";
import { HELP } from "@/lib/hrms/values";
import { ownRecordContext } from "@/lib/hrms/services/handset-context";

/* ---------------------------------------------------------------------------
 * TALK TO HR from the handset (Dec 2026): `{ text }` becomes an HRMS help
 * request of the kind "Other", raised through the Help screen's own handler,
 * so it reaches whoever resolves help requests and the person's managers
 * exactly as one raised on the web does, and its reply lands in the bell.
 * The person is the device token's, never a parameter.
 * ------------------------------------------------------------------------- */

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  const auth = await authenticate(request);
  if (!auth.ok) return NextResponse.json({ ok: false, code: auth.code, error: auth.error }, { status: auth.status });
  const user = auth.principal.user;
  const [e] = user.employeeId ? await db.select().from(employees).where(eq(employees.id, user.employeeId)) : [];
  if (!e) return NextResponse.json({ ok: false, code: "no_employee", error: "Your account is not linked to an employee record yet. Ask HR to link it." }, { status: 409 });
  const body = (await request.json().catch(() => null)) as { text?: unknown } | null;
  const help = hrmsScreenModule("help")?.forms?.new;
  if (!help) return NextResponse.json({ ok: false, error: "Help requests are not available." }, { status: 500 });
  const ctx = ownRecordContext(user, e, ["help"]);
  const res = await help(ctx, { type: HELP.other, text: String(body?.text ?? "") }, []);
  if (!res.ok) {
    const f = res.fieldErrors?.[0];
    return NextResponse.json({ ok: false, error: f?.message ?? res.error, field: f?.field }, { status: 422 });
  }
  return NextResponse.json({ ok: true, message: "Sent to HR" });
}
