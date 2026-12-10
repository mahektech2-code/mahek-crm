import { NextResponse } from "next/server";
import { z } from "zod";
import { listUserApps } from "@/lib/access";
import { canFor, isPlatformAdmin } from "@/lib/access-control";
import { getCurrentUser } from "@/lib/auth";
import {
  ASK_APPS,
  askHistoryOn,
  deleteConversation,
  getConversation,
  listConversations,
  type AskApp,
} from "@/lib/services/ask-history-service";

/* ---------------------------------------------------------------------------
 * The Ask AI drawer's History: a person's own conversations in one app.
 *
 *   GET    ?app=crm            the list, newest first, and whether History is on
 *   GET    ?app=crm&id=…       one conversation, every turn
 *   DELETE ?app=crm&id=…       forget it
 *
 * The app must still be on the asker's account — the same gate its ask route
 * keeps — so losing the CRM also closes the CRM answers kept from before.
 * ------------------------------------------------------------------------- */

export const dynamic = "force-dynamic";

const query = z.object({ app: z.enum(ASK_APPS), id: z.string().min(1).max(64).optional() });

async function allowed(user: NonNullable<Awaited<ReturnType<typeof getCurrentUser>>>, app: AskApp): Promise<boolean> {
  if (app === "admin") return (await isPlatformAdmin(user)) || (await canFor(user, "config.write"));
  return (await listUserApps(user.id)).includes(app);
}

async function gate(request: Request) {
  const user = await getCurrentUser();
  if (!user) return { error: NextResponse.json({ ok: false, error: "Sign in again." }, { status: 401 }) } as const;
  const parsed = query.safeParse(Object.fromEntries(new URL(request.url).searchParams));
  if (!parsed.success) return { error: NextResponse.json({ ok: false, error: "Unknown app." }, { status: 400 }) } as const;
  if (!(await allowed(user, parsed.data.app))) {
    return { error: NextResponse.json({ ok: false, error: "That app is not on your account." }, { status: 403 }) } as const;
  }
  return { user, ...parsed.data } as const;
}

export async function GET(request: Request) {
  const g = await gate(request);
  if ("error" in g) return g.error;
  if (g.id) {
    const conversation = await getConversation(g.app, g.user.id, g.id);
    if (!conversation) return NextResponse.json({ ok: false, error: "That conversation is no longer kept." }, { status: 404 });
    return NextResponse.json({ ok: true, conversation }, { headers: { "cache-control": "no-store" } });
  }
  const [on, conversations] = await Promise.all([askHistoryOn(), listConversations(g.app, g.user.id)]);
  return NextResponse.json({ ok: true, on, conversations }, { headers: { "cache-control": "no-store" } });
}

export async function DELETE(request: Request) {
  const g = await gate(request);
  if ("error" in g) return g.error;
  if (!g.id) return NextResponse.json({ ok: false, error: "Which conversation?" }, { status: 400 });
  await deleteConversation(g.app, g.user.id, g.id);
  return NextResponse.json({ ok: true });
}
