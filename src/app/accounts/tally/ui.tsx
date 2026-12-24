import Link from "next/link";
import { cx } from "@/components/ui/primitives";

/* What every Accounts → Tally view is drawn with. No hooks: server and client views both use it. */

export type Params = Record<string, string | undefined>;
export const th = "border-b border-line bg-[#fafbfc] px-3 py-[9px] text-left text-[11px] font-bold tracking-[0.06em] whitespace-nowrap text-muted uppercase";
export const td = "border-b border-divider px-3 py-2 text-[12.8px] whitespace-nowrap text-body";
export const num = "text-right tabular-nums";
export const input = "h-8 rounded-[8px] border border-line px-2.5 text-[12.5px] outline-none placeholder:text-faint focus:border-brand";
export const small = "text-[11.5px] text-muted";
export const act = "cursor-pointer border-none bg-transparent p-0 text-[12.5px] font-semibold text-brand-deep hover:underline disabled:cursor-not-allowed disabled:text-faint disabled:no-underline";

export const href = (p: Params) => {
  const u = new URLSearchParams();
  for (const [k, v] of Object.entries(p)) if (v) u.set(k, v);
  const q = u.toString();
  return q ? `/accounts/tally?${q}` : "/accounts/tally";
};

export function Pill({ tone, children }: { tone: string; children: React.ReactNode }) {
  return <span className={cx("inline-flex h-[22px] items-center rounded-full px-2 text-[11.5px] font-semibold", tone)}>{children}</span>;
}

export function Two({ a, b }: { a: React.ReactNode; b?: React.ReactNode }) {
  return (
    <>
      <b className="font-[650] text-ink">{a}</b>
      {b ? <div className={cx(small, "overflow-hidden text-ellipsis")}>{b}</div> : null}
    </>
  );
}

/** Column headings; one in an array is a figure, set right. */
export function Heads({ h }: { h: Array<string | [string]> }) {
  return (
    <thead>
      <tr>
        {h.map((x, i) => (
          <th key={i} className={cx(th, Array.isArray(x) && "text-right")}>
            {Array.isArray(x) ? x[0] : x}
          </th>
        ))}
      </tr>
    </thead>
  );
}

export function Cards<S extends string>({
  order,
  meta,
  counts,
  active,
  link,
}: {
  order: S[];
  meta: Record<S, { label: string; say: string }>;
  counts: Record<S, { count: number; sub: string }>;
  active: S | null;
  link: (s: S | null) => string;
}) {
  return (
    <div className="mb-3.5 flex overflow-hidden rounded-[12px] border border-line bg-surface">
      {order.map((s, i) => (
        <Link
          key={s}
          href={link(active === s ? null : s)}
          title={meta[s].say}
          className={cx("flex-1 px-4 py-3 no-underline hover:bg-[#f7f9fc] hover:no-underline", i < order.length - 1 && "border-r border-divider", active === s && "bg-[#f3f1ff]")}
        >
          <div className="text-[11.5px] font-semibold text-muted">{meta[s].label}</div>
          <div className="text-[19px] font-[750] text-heading tabular-nums">{counts[s].count.toLocaleString("en-IN")}</div>
          <div className="text-[11.5px] text-muted tabular-nums">{counts[s].sub}</div>
        </Link>
      ))}
    </div>
  );
}
