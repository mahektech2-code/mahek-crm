import { NextResponse } from "next/server";
import { listUserApps } from "@/lib/access";
import { getCurrentUser } from "@/lib/auth";
import { readExpenseBill } from "@/lib/services/expense-ai-service";

/** What a bill this person has just uploaded says, for the Add expense form to fill itself. */
export async function POST(request: Request) {
  const user = await getCurrentUser();
  if (!user || !(await listUserApps(user.id)).length) return NextResponse.json({ error: "Sign in again." }, { status: 401 });
  const body = (await request.json().catch(() => null)) as { id?: unknown } | null;
  if (typeof body?.id !== "string") return NextResponse.json({ error: "No bill was named." }, { status: 400 });
  try {
    const r = await readExpenseBill(body.id, user.id);
    return r.ok ? NextResponse.json({ fields: r.fields }) : NextResponse.json({ error: r.error }, { status: 422 });
  } catch (e) {
    console.error("Expense bill read failed:", e instanceof Error ? e.message : e);
    return NextResponse.json({ error: "The bill could not be read just now. Fill the form yourself; the bill is kept." }, { status: 500 });
  }
}
