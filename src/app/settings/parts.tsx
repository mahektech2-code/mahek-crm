import * as React from "react";

export function Section({ title, badge, children }: { title: string; badge?: React.ReactNode; children: React.ReactNode }) {
  return (
    <section className="rounded-[6px] border border-line bg-surface">
      <div className="flex items-center justify-between gap-3 px-5 py-4">
        <h2 className="m-0 text-[17px] font-semibold text-ink">{title}</h2>
        {badge}
      </div>
      {children}
    </section>
  );
}

export function Row({ title, sub, children }: { title: string; sub: string; children?: React.ReactNode }) {
  return (
    <div className="flex flex-wrap items-center gap-x-5 gap-y-3 border-t border-divider px-5 py-4">
      <div className="min-w-0 flex-[1_1_260px]">
        <div className="text-[15px] font-medium text-ink">{title}</div>
        <div className="mt-0.5 text-sm leading-[21px] text-muted">{sub}</div>
      </div>
      {children ? <div className="flex flex-wrap gap-2">{children}</div> : null}
    </div>
  );
}
