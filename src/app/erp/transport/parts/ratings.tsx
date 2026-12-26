"use client";

import { useState } from "react";
import { NavLink } from "@/components/shell/nav-link";
import { Card, Td, Th, Tr } from "@/components/ui/primitives";
import { calendarDate } from "@/lib/business-date";
import { erpLink } from "@/lib/erp/registry";
import type { RatingRow } from "@/lib/erp/order-rating";
import { stamp } from "@/lib/format";
import { RatingComplaint, Stars } from "../../_ui/rating/rating-view";
import { linkClass } from "../../_ui/look";
import { Empty } from "./common";

/**
 * What billing parties thought of their delivered orders, newest first,
 * filtered by date, stars and party.
 */
const input = "h-9 rounded-control border border-line bg-surface px-2.5 text-sm text-ink";

export function Ratings({ rows, canWrite }: { rows: RatingRow[]; canWrite: boolean }) {
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [stars, setStars] = useState("all");
  const [party, setParty] = useState("");
  const q = party.trim().toLowerCase();
  const shown = rows.filter((r) => {
    const day = calendarDate(new Date(r.at));
    if (from && day < from) return false;
    if (to && day > to) return false;
    if (stars === "low" ? !r.low : stars !== "all" && r.stars !== Number(stars)) return false;
    return !q || r.customer.toLowerCase().includes(q);
  });
  const average = shown.length ? shown.reduce((n, r) => n + r.stars, 0) / shown.length : 0;

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-end gap-3">
        <label className="grid gap-1 text-xs text-muted">
          From
          <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} className={input} />
        </label>
        <label className="grid gap-1 text-xs text-muted">
          To
          <input type="date" value={to} onChange={(e) => setTo(e.target.value)} className={input} />
        </label>
        <label className="grid gap-1 text-xs text-muted">
          Stars
          <select value={stars} onChange={(e) => setStars(e.target.value)} className={input}>
            <option value="all">All stars</option>
            <option value="low">Low ratings</option>
            {[5, 4, 3, 2, 1].map((n) => (
              <option key={n} value={n}>
                {n} {n === 1 ? "star" : "stars"}
              </option>
            ))}
          </select>
        </label>
        <label className="grid min-w-[220px] flex-1 gap-1 text-xs text-muted">
          Party
          <input value={party} onChange={(e) => setParty(e.target.value)} placeholder="Search by name" className={input} />
        </label>
        <span className="ml-auto text-meta text-muted">
          {shown.length ? `${shown.length} rating${shown.length === 1 ? "" : "s"} · average ${average.toFixed(1)} of 5 · ${shown.filter((r) => r.low).length} low` : "No ratings"}
        </span>
      </div>
      <Card className="overflow-x-auto">
        {shown.length ? (
          <table className="w-full min-w-[860px] text-sm">
            <thead>
              <Tr>
                {["Date", "Order", "Party", "Stars", "Reasons", "Comment", "Complaint"].map((h) => (
                  <Th key={h}>{h}</Th>
                ))}
              </Tr>
            </thead>
            <tbody>
              {shown.map((r) => (
                <Tr key={r.id} className="align-top">
                  <Td>{stamp(r.at)}</Td>
                  <Td>
                    <NavLink href={erpLink("orders", { q: String(r.orderNo) })} className={linkClass()}>
                      {r.orderNo}
                    </NavLink>
                    {r.reopened ? <div className="text-xs text-warn-ink">Delivery reopened</div> : null}
                  </Td>
                  <Td>{r.customer}</Td>
                  <Td>
                    <Stars n={r.stars} />
                  </Td>
                  <Td>{r.reasons.join(", ")}</Td>
                  <Td className="max-w-[320px] break-words whitespace-normal">{r.comment}</Td>
                  <Td>
                    <RatingComplaint rating={r} canWrite={canWrite} />
                  </Td>
                </Tr>
              ))}
            </tbody>
          </table>
        ) : (
          <Empty>{rows.length ? "No ratings match these filters." : "No ratings yet."}</Empty>
        )}
      </Card>
    </div>
  );
}
