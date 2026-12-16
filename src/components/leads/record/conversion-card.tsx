"use client";

import * as React from "react";
import Link from "next/link";
import { conversionSummary, type ConversionSummary } from "@/lib/actions/lead-conversion-summary";

/** "Lead successfully converted to Customer", with what it became. */
export function ConversionCard({ customerId, base }: { customerId: string; base: string }) {
  const [data, setData] = React.useState<ConversionSummary | null>(null);
  React.useEffect(() => {
    let live = true;
    void conversionSummary(customerId).then((r) => {
      if (live && r.ok) setData(r.data);
    });
    return () => {
      live = false;
    };
  }, [customerId]);
  if (!data) return null;
  const rows: [string, string | null][] = [
    ["Customer name", data.name],
    ["Customer code", data.code],
    ["First approved order", data.firstOrder],
    ["Conversion date", data.convertedOn],
    ["Lead source", data.source],
    ["Original lead owner", data.owner],
    ["Customer relationship owner", data.relationshipOwner],
  ];
  return (
    <section className="mb-4 rounded-[6px] border border-line bg-surface px-5 py-4" data-testid="conversion-card">
      <div className="rounded-[4px] bg-success-soft px-3 py-2 text-sm font-semibold text-success">
        ✓ Lead successfully converted to Customer
      </div>
      <dl className="m-0 mt-2">
        {rows.map(([k, v]) => (
          <div key={k} className="grid grid-cols-1 gap-1 border-b border-divider py-2 text-[13px] last:border-b-0 sm:grid-cols-[240px_minmax(0,1fr)]">
            <dt className="text-muted">{k}</dt>
            <dd className="m-0 font-medium text-ink">{v || "—"}</dd>
          </div>
        ))}
      </dl>
      <div className="mt-3 flex flex-wrap gap-4 text-[13px]">
        <Link href={`/crm/customers/${customerId}`}>Open the customer record</Link>
        <Link href={`${base}?tab=activity`}>See the full history</Link>
      </div>
    </section>
  );
}
