import { notFound } from "next/navigation";
import { requireUser } from "@/lib/auth";
import { canFor } from "@/lib/access-control";
import { parentCustomerOptions, parentDetail } from "@/lib/services/third-party-customer-service";
import { ParentScreen } from "@/components/third-parties/parent-screen";

export const metadata = { title: "Third Parties - MahekOne CRM" };

export default async function ParentCustomerPage({ params }: { params: Promise<{ parentId: string }> }) {
  const { parentId } = await params;
  const user = await requireUser();
  const [detail, canManage, parentOptions] = await Promise.all([
    parentDetail(parentId),
    canFor(user, "customer.classify"),
    parentCustomerOptions(),
  ]);
  /* Absent to the reader, never a crash — the same rule the customer record follows. */
  if (!detail) notFound();
  return <ParentScreen detail={detail} parentOptions={parentOptions} canManage={canManage} />;
}
