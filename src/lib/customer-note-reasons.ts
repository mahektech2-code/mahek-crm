/** Why a customer is not ordering. Codes are stored, labels are shown. PURE and client-safe. */
export const NOTE_REASONS = [
  { code: "own_sales_down", label: "Customer's own sales are down" },
  { code: "market_low", label: "Market demand is low" },
  { code: "stock_available", label: "Stock already available" },
  { code: "payment_pending", label: "Payment pending" },
  { code: "price_issue", label: "Price issue" },
  { code: "competitor", label: "Buying from competitor" },
  { code: "no_requirement", label: "No current requirement" },
  { code: "seasonal", label: "Seasonal slowdown" },
  { code: "other", label: "Other" },
] as const;

export type NoteReason = (typeof NOTE_REASONS)[number]["code"];

export const NOTE_REASON_CODES = NOTE_REASONS.map((r) => r.code) as [NoteReason, ...NoteReason[]];

export const noteReasonLabel = (code: string) => NOTE_REASONS.find((r) => r.code === code)?.label ?? code;

export const NOTE_DETAILS_MAX = 500;
