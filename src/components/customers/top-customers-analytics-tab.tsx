import "server-only";
import { topCustomersAnalytics } from "@/lib/services/top-customers-analytics-service";
import { TOP_CUSTOMER_METRICS, type TopCustomerMetric } from "@/lib/services/top-customers-service";
import { TOP_CUSTOMER_SPANS, type TopCustomerSpan } from "@/lib/top-customers-period";
import { TopCustomersAnalytics } from "./top-customers-analytics";

/**
 * The CRM's Top customers tab. Accounts keeps `readTopCustomersTab`; this is
 * a separate reader so replacing one cannot change the other.
 */
export async function readTopCustomersAnalyticsTab(
  one: (key: string) => string | undefined,
  basePath: string,
  customerHrefTemplate: string,
): Promise<{ view: "top"; topContent: React.ReactNode }> {
  const spanParam = Number(one("span"));
  const span: TopCustomerSpan = (TOP_CUSTOMER_SPANS as readonly number[]).includes(spanParam)
    ? (spanParam as TopCustomerSpan)
    : 3;
  const by = one("by");
  const metric: TopCustomerMetric = TOP_CUSTOMER_METRICS.includes(by as TopCustomerMetric)
    ? (by as TopCustomerMetric)
    : "value";
  const data = await topCustomersAnalytics(span, metric, one("month"));
  return {
    view: "top",
    topContent: <TopCustomersAnalytics data={data} basePath={basePath} customerHrefTemplate={customerHrefTemplate} />,
  };
}
