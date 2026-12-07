"use client";

import Link from "next/link";
import type { PersonRow } from "@/lib/meetings/service";
import { Av, PageHead, pct } from "./kit";

const LABEL = { week: "This week", month: "This month", all: "All time" } as const;

export function PeopleScreen({ rows, period, label }: { rows: PersonRow[]; period: keyof typeof LABEL; label: string }) {
  return (
    <>
      <PageHead title="People" sub={`Who was in which meetings — ${label} — and what the meetings asked of them. AI matches names in the notes to MahekOne accounts.`}>
        <div className="seg" role="group" aria-label="Period">
          {(Object.keys(LABEL) as Array<keyof typeof LABEL>).map((p) => (
            <Link key={p} href={p === "week" ? "/meetings/people" : `/meetings/people?period=${p}`} scroll={false} className={period === p ? "on" : ""}>
              {LABEL[p]}
            </Link>
          ))}
        </div>
      </PageHead>
      <div className="tw">
        <table className="t" style={{ minWidth: 900 }}>
          <thead>
            <tr>
              <th>Person</th>
              <th>Role</th>
              <th style={{ textAlign: "right" }}>Meetings</th>
              <th style={{ textAlign: "right" }} className="sorted">
                Suggested ↓
              </th>
              <th style={{ textAlign: "right" }}>In Tasks</th>
              <th style={{ textAlign: "right" }}>Waiting</th>
              <th style={{ width: 200 }}>Progress</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {rows.map((p) => (
              <tr key={p.userId}>
                <td>
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 8, fontWeight: 600, color: "#0f1b33" }}>
                    <Av ini={p.initials} />
                    {p.name}
                  </span>
                </td>
                <td>{p.role}</td>
                <td style={{ textAlign: "right" }}>{p.meetings}</td>
                <td style={{ textAlign: "right" }}>{p.total}</td>
                <td style={{ textAlign: "right", color: "#1d7a45", fontWeight: 600 }}>{p.added}</td>
                <td style={{ textAlign: "right", color: "#5223e0", fontWeight: 600 }}>{p.pending}</td>
                <td>
                  <span className="bar">
                    <span style={{ width: `${pct(p.added, p.total)}%`, background: "#1d7a45" }} />
                    <span style={{ width: `${pct(p.pending, p.total)}%`, background: "#6835fb" }} />
                  </span>
                </td>
                <td style={{ textAlign: "right", whiteSpace: "nowrap" }}>
                  <Link className="btn sm" href={`/meetings/all?person=${p.userId}`} style={{ marginRight: 6 }}>
                    Meetings
                  </Link>
                  <Link className="btn sm" href={`/tasks/suggested?person=${p.userId}&tab=all`}>
                    Their suggestions
                  </Link>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {!rows.length ? <div style={{ padding: 36, textAlign: "center", color: "#5e6b85" }}>Nobody with a MahekOne account was in a meeting in this period.</div> : null}
      </div>
    </>
  );
}
