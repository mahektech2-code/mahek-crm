"use client";

import { cleanDepts, CREW_ROLES, crewLabel, DEPT_LABEL, FACTORY_DEPTS, isProc, placeProblem, placeSentence, procsOf, type CrewRole, type FactoryDept, type FactoryPlace } from "@/lib/factory/departments";

/**
 * WHERE THEY WORK ON THE FLOOR, under the Factory grant: the department, their
 * seat in its standing crew, their badge, and whether HR has confirmed the
 * name and role. With the level above it this is their department-level
 * permission, and the sentence beside it says exactly what that lets them do.
 */
export function FactoryPlaceRow({ value, onPick, level, error }: { value: FactoryPlace | null; onPick: (p: FactoryPlace | null) => void; level: string; error?: string }) {
  const p = value;
  const base: FactoryPlace = p ?? { depts: [], crews: {}, badge: null, hrConfirmed: true };
  const set = (patch: Partial<FactoryPlace>) => {
    const next = { ...base, ...patch };
    /* A seat only exists in a ticked production department. */
    const crews: FactoryPlace["crews"] = {};
    for (const d of procsOf(next.depts)) if (next.crews[d]) crews[d] = next.crews[d];
    next.crews = crews;
    onPick(next.depts.length || next.badge || p ? next : null);
  };
  /* The whole floor already covers every department: ticking it clears the
     rest, and ticking a department clears the whole floor. */
  const toggle = (d: FactoryDept) => {
    const on = base.depts.includes(d);
    const depts = on ? base.depts.filter((x) => x !== d) : d === "head" ? ["head" as FactoryDept] : cleanDepts([...base.depts.filter((x) => x !== "head"), d]);
    if (!depts.length && !base.badge) return onPick(null);
    set({ depts });
  };
  const problem = error || placeProblem(p, level);
  const label = "w-[132px] flex-none pt-[5px] text-[10px] leading-[14px] font-medium tracking-[0.04em] whitespace-nowrap text-muted uppercase";
  const select = "h-7 cursor-pointer rounded-[4px] border border-line bg-surface px-1.5 text-[13px] text-ink";
  const head = base.depts.includes("head");
  const ticked = FACTORY_DEPTS.filter((d) => base.depts.includes(d));
  return (
    <div className="flex flex-col gap-1 border-t border-divider bg-surface px-2.5 py-1.5">
      <div className="flex items-start gap-2">
        <span className={label}>Departments</span>
        <span className="flex min-w-0 flex-1 flex-col gap-1">
          <span className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Factory departments">
            {FACTORY_DEPTS.map((d) => {
              const on = base.depts.includes(d);
              const muted = head && d !== "head";
              return (
                <label
                  key={d}
                  title={muted ? "The whole floor already covers this department" : undefined}
                  className={
                    "flex h-7 cursor-pointer items-center gap-1.5 rounded-[4px] border px-2 text-[13px] " +
                    (on ? "border-brand bg-brand-soft text-ink" : "border-line bg-surface text-body hover:bg-canvas") +
                    (muted ? " opacity-60" : "")
                  }
                >
                  <input type="checkbox" checked={on || muted} onChange={() => toggle(d)} className="h-[14px] w-[14px] cursor-pointer accent-[#6835FB]" />
                  {d === "head" ? "Whole floor" : DEPT_LABEL[d]}
                </label>
              );
            })}
          </span>
          {ticked.filter(isProc).length ? (
            <span className="flex flex-col gap-1">
              {ticked.filter(isProc).map((d) => (
                <span key={d} className="flex items-center gap-2 text-[13px] text-body">
                  <span className="w-[140px] flex-none truncate">{DEPT_LABEL[d]}</span>
                  <select
                    value={base.crews[d] ?? ""}
                    aria-label={`Seat in the ${DEPT_LABEL[d]} crew`}
                    onChange={(e) => set({ crews: { ...base.crews, [d]: (e.target.value || undefined) as CrewRole | undefined } })}
                    className={select}
                  >
                    <option value="">No standing seat</option>
                    {CREW_ROLES.map((c) => (
                      <option key={c} value={c}>
                        {crewLabel(d, c)}
                      </option>
                    ))}
                  </select>
                </span>
              ))}
            </span>
          ) : null}
        </span>
      </div>
      {p && p.depts.length ? (
        <div className="flex items-start gap-2">
          <span className={label}>Badge · HR</span>
          <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-1">
            <input
              value={p.badge ?? ""}
              onChange={(e) => set({ badge: e.target.value || null })}
              placeholder="Badge code — blank uses the employee code"
              aria-label="Badge code"
              className="h-7 w-[260px] rounded-[4px] border border-line bg-surface px-1.5 text-[13px] text-ink"
            />
            <label className="flex cursor-pointer items-center gap-1.5 text-[13px] text-ink">
              <input type="checkbox" checked={p.hrConfirmed} onChange={(e) => set({ hrConfirmed: e.target.checked })} />
              Name and role confirmed by HR
            </label>
          </span>
        </div>
      ) : null}
      <div className="flex items-start gap-2">
        <span className={label} />
        <span className={"text-[12px] " + (problem ? "text-danger" : "text-muted")}>{problem || placeSentence(p, level)}</span>
      </div>
    </div>
  );
}
