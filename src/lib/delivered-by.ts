/**
 * WHO TAKES A CUSTOMER'S GOODS — the "Delivered by" field on the Commercial tab.
 * Where they go (door or godown) is `deliveryType`, a different question.
 *
 * Our own vehicle is already a reserved transporter by name, so choosing it
 * saves that name as the transporter and the ERP fills orders from it. The
 * other two choices keep the transporter box, which then offers everybody else.
 * PURE and client-safe.
 */
import { isMahekVehicle, MAHEK_VEHICLE } from "@/lib/erp/engines/logistics";

export const DELIVERED_BY = ["mahek_vehicle", "transporter", "customer_decides"] as const;
export type DeliveredBy = (typeof DELIVERED_BY)[number];

export const DELIVERED_BY_WORD: Record<DeliveredBy, string> = {
  mahek_vehicle: "Mahek vehicle",
  transporter: "Transporter",
  customer_decides: "Decide by customer",
};

/**
 * What a record reads as. Most customers were never asked, and the ERP can
 * change the transporter on its own, so the transporter has the last word on
 * whether it is our vehicle; "" is Not stated.
 */
export function deliveredByOf(stored: string | null | undefined, transporter: string | null | undefined): DeliveredBy | "" {
  if (isMahekVehicle(transporter)) return "mahek_vehicle";
  const has = !!transporter?.trim();
  const known = DELIVERED_BY.find((v) => v === stored);
  if (known && !(known === "mahek_vehicle" && has)) return known;
  return has ? "transporter" : "";
}

/**
 * The transporter to save beside the choice. `sent` is what the form changed
 * (undefined: it did not), `kept` what the record holds; undefined back means
 * leave the transporter alone.
 */
export function transporterFor(deliveredBy: string | undefined, sent: string | undefined, kept?: string | null): string | undefined {
  if (deliveredBy === "mahek_vehicle") return MAHEK_VEHICLE;
  if (deliveredBy && isMahekVehicle(sent ?? kept)) return "";
  return sent;
}
