import type { ReceiptStatus } from "@/lib/engines/tally-receipts";

export const RECEIPT_STATUS: Record<ReceiptStatus, { label: string; tone: string; say: string }> = {
  missing: { label: "Not entered here", tone: "bg-warn-soft text-warn-ink", say: "Tally received it; no payment here is that money." },
  differs: { label: "Amount differs", tone: "bg-danger-soft text-danger", say: "The same payment, for different money." },
  elsewhere: { label: "On another customer", tone: "bg-warn-soft text-warn-ink", say: "The same money is entered here on a customer whose bills Tally has under another party." },
  only_here: { label: "Only in MahekOne", tone: "bg-[#f1f3f6] text-muted", say: "Entered here; Tally has no receipt of that amount near that day." },
  match: { label: "Match", tone: "bg-success-soft text-success", say: "The same money, within days." },
};
