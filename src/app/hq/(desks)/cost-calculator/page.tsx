import { redirect } from "next/navigation";
import { founderPageAccess } from "@/lib/command-centre/access";
import { costBands, history, loadProduct, productOptions } from "@/lib/services/cost-calculator-service";
import { today } from "@/lib/recompute";
import { CostCalculatorDesk } from "./cost-calculator-desk";

export const metadata = { title: "Cost calculator - HQ - MahekOne" };

/**
 * THE OWNER'S COST CALCULATOR (PRD 14 Dec 2026). The page reads the product
 * list, the first product's recipe, SKUs and latest rates, HQ's margin bands
 * and the saved versions; the desk simulates in the browser with the same
 * engine the server saves with. Owner-only: `costing` is in `allowed` only for
 * an HQ admin, and every action asks again.
 */
export default async function CostCalculatorPage({ searchParams }: { searchParams: Promise<{ p?: string }> }) {
  const params = await searchParams;
  const access = await founderPageAccess();
  if (!access.allowed.includes("costing")) redirect("/hq");

  const [options, bands, saved, day] = await Promise.all([productOptions(), costBands(), history(), today()]);
  const pick = options.find((o) => o.id === params.p) ?? options[0] ?? null;
  const product = pick ? await loadProduct(pick.id) : null;

  return <CostCalculatorDesk key={pick?.id ?? "none"} options={options} initial={product} bands={bands} history={saved} today={day} userName={access.user.name} />;
}
