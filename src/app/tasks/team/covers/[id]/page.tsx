import { notFound } from "next/navigation";
import { requireUser } from "@/lib/auth";
import { today } from "@/lib/recompute";
import { coverDetail } from "@/lib/tasks/cover-service";
import { CoverDetailScreen } from "../../../_ui/covers";

export const metadata = { title: "Cover" };

/** One cover: its days, what moved to whom, and what happened. */
export default async function CoverPage({ params }: { params: Promise<{ id: string }> }) {
  const user = await requireUser();
  const [{ id }, day] = await Promise.all([params, today()]);
  const view = await coverDetail(user, id, day);
  if (!view) notFound();
  return <CoverDetailScreen view={view} today={day} />;
}
