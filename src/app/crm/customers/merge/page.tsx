import { requireUser } from "@/lib/auth";
import { db } from "@/db";
import { customers } from "@/db/schema";
import { eq, or } from "drizzle-orm";
import { isMergeAdmin, previewMerge } from "@/lib/services/customer-merge-service";
import { resolveCustomerId } from "@/lib/services/customer-alias-service";
import { MergeScreen } from "./merge-screen";

export const metadata = { title: "Merge customers — CRM — MahekOne" };

/**
 * ADMIN ONLY. Two records for one real customer, reviewed side by side and
 * joined by a person who picks the survivor, says why and types the
 * confirmation. Nothing is merged because two records look alike.
 *
 * `?a=<id>&b=<id or customer code>`; `b` may be left out and typed on the screen.
 */
export default async function Page({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const user = await requireUser();
  const q = await searchParams;
  const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v)?.trim() || "";
  if (!isMergeAdmin(user)) {
    return <MergeScreen adminOnly preview={null} error={null} a={one(q.a)} b={one(q.b)} />;
  }
  const find = async (v: string) => {
    if (!v) return null;
    const id = await resolveCustomerId(v);
    const [row] = await db
      .select({ id: customers.id })
      .from(customers)
      .where(or(eq(customers.id, id), eq(customers.customerCode, v)));
    return row?.id ?? null;
  };
  const [aId, bId] = await Promise.all([find(one(q.a)), find(one(q.b))]);
  let preview = null;
  let error: string | null = null;
  if (one(q.a) && !aId) error = "The first customer was not found.";
  else if (one(q.b) && !bId) error = "The second customer was not found.";
  else if (aId && bId) {
    const r = await previewMerge(user, aId, bId);
    if (r.ok) preview = r.data;
    else error = r.error;
  }
  return <MergeScreen adminOnly={false} preview={preview} error={error} a={aId ?? one(q.a)} b={one(q.b)} />;
}
