"use server";

import { revalidatePath } from "next/cache";
import { requirePlatformAdminUser } from "@/lib/access-control";
import { ADMIN } from "@/lib/admin-routes";
import { runJob } from "@/lib/jobs";
import { fromThrown, ok, type Result } from "@/lib/result";
import { SyncAlreadyRunningError } from "@/lib/services/sheet-sync-core";

/**
 * Admin Console → Tally → Read Tally now. The same job the half-hourly cycle
 * runs, started by hand and recorded against whoever pressed it. Read-only
 * against Tally; it writes only MahekOne's copy of it.
 */
export async function readTallyNow(): Promise<Result<{ detail: string }>> {
  try {
    const user = await requirePlatformAdminUser();
    const [r] = await runJob("tally-sync", user.id);
    try {
      revalidatePath(ADMIN.tally);
      revalidatePath("/accounts/tally");
    } catch {
      /* no request context */
    }
    return ok({ detail: r.detail }, r.detail);
  } catch (e) {
    if (e instanceof SyncAlreadyRunningError) return fromThrown(new Error("Tally is being read right now — wait a minute and look again."));
    return fromThrown(e);
  }
}
