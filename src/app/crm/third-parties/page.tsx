import { requireUser } from "@/lib/auth";
import { canFor } from "@/lib/access-control";
import {
  olderThirdPartyLeads,
  parentCustomerOptions,
  thirdPartyOverview,
} from "@/lib/services/third-party-customer-service";
import { ThirdPartiesScreen } from "@/components/third-parties/third-parties-screen";

export const metadata = { title: "Third Parties - MahekOne CRM" };

export default async function ThirdPartiesPage() {
  const user = await requireUser();
  const canManage = await canFor(user, "customer.classify");
  const [overview, parentOptions, older] = await Promise.all([
    thirdPartyOverview(),
    parentCustomerOptions(),
    canManage ? olderThirdPartyLeads() : Promise.resolve([]),
  ]);
  return (
    <ThirdPartiesScreen
      overview={overview}
      parentOptions={parentOptions}
      olderLeads={older}
      canManage={canManage}
    />
  );
}
