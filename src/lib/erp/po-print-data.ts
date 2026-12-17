import "server-only";
import { eq } from "drizzle-orm";
import { db } from "@/db";
import { erpGodowns, erpSuppliers } from "@/db/schema";

/**
 * The supplier's and the godown's letterhead details, for the printed PO alone.
 * Kept out of `purchaseOrderViews` on purpose: that read also feeds the list
 * and the vendor's shared PDF, neither of which prints these.
 */
export async function poPrintParties(supplierId: string, godownId: string) {
  const [[supplier], [godown]] = await Promise.all([
    db
      .select({ gstin: erpSuppliers.gstin, area: erpSuppliers.area, location: erpSuppliers.location, state: erpSuppliers.state })
      .from(erpSuppliers)
      .where(eq(erpSuppliers.id, supplierId)),
    db
      .select({ address: erpGodowns.address, city: erpGodowns.city, state: erpGodowns.state, phone: erpGodowns.phone, gstin: erpGodowns.gstin })
      .from(erpGodowns)
      .where(eq(erpGodowns.id, godownId)),
  ]);
  return {
    supplier: { gstin: clean(supplier?.gstin), address: addressLine(supplier?.area, supplier?.location, supplier?.state) },
    godown: { gstin: clean(godown?.gstin), phone: clean(godown?.phone), address: addressLine(godown?.address, godown?.city, godown?.state) },
  };
}

function clean(v: string | null | undefined): string | null {
  return v?.trim() || null;
}

/** The parts that are filled, once each: an address that already ends in its city does not say it twice. */
function addressLine(...parts: (string | null | undefined)[]): string | null {
  const out: string[] = [];
  for (const raw of parts) {
    const p = clean(raw);
    if (p && !out.some((o) => o.toLowerCase().includes(p.toLowerCase()))) out.push(p);
  }
  return out.length ? out.join(", ") : null;
}
