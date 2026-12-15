import "server-only";
import { z } from "zod";
import { inArray } from "drizzle-orm";
import { db } from "@/db";
import { users } from "@/db/schema";
import { resolveScope } from "@/lib/access-control";
import { periodRange, type DashboardPeriod } from "@/lib/business-date";
import { getConfig } from "@/lib/config/store";
import { money } from "@/lib/format";
import { actualsForWindow, readingsForPeriod } from "@/lib/services/performance-service";
import { capped, defineTool } from "../tool";

/* ---------------------------------------------------------------------------
 * The Sales Dashboard's figures: each person's month against the target they
 * were set, and the plain figures for a shorter span. Sales, money and tasks
 * only — nothing about where anybody was: no trails, visits' positions,
 * travel or handsets.
 *
 * The performance reads are company-wide (the screens show everybody to
 * whoever opens them), so scope is applied HERE from `resolveScope()`, the
 * same resolution every other list uses in this app: an associate gets their
 * own figures, a manager their reports and themself, an admin everybody.
 * ------------------------------------------------------------------------- */

export const MONTH = /^\d{4}-\d{2}$/;

/** Whose figures this person may read: user ids, or null for everybody. */
export async function whose(): Promise<{ ids: string[] | null; label: "own" | "team" | "everybody" }> {
  const { scope } = await resolveScope();
  if (scope.kind === "all") return { ids: null, label: "everybody" };
  return { ids: scope.userIds, label: scope.kind === "own" ? "own" : "team" };
}

export const pct = (bp: number | null | undefined) => (bp == null ? null : Math.round(bp) / 100);
export const litres = (ml: number) => Math.round(ml / 10) / 100;

export const teamTargets = defineTool({
  name: "team_targets",
  title: "Targets vs achieved",
  description:
    "A month's sales targets against what was achieved, per person — revenue, volume (litres), new customers, collection of old dues, tasks, product mix — with each achievement as a percentage, the score out of 100, the rating, the revenue forecast and any alerts. The person's own for an associate; their team for a manager; everybody for an admin. Month as YYYY-MM, default this month.",
  apps: ["sales"],
  modules: { sales: ["sales.targets"] },
  write: false,
  input: z.object({ month: z.string().regex(MONTH, "A month as YYYY-MM.").optional() }),
  async run({ month: asked }, ctx) {
    const month = asked ?? ctx.today.slice(0, 7);
    const { ids, label } = await whose();
    const readings = (await readingsForPeriod(month, ctx.today, ids ? { userIds: ids } : {})).filter((r) => !ids || ids.includes(r.userId));
    readings.sort((a, b) => Number(b.hasTarget) - Number(a.hasTarget) || b.score.totalBp - a.score.totalBp);
    const rows = capped(readings, ctx.maxRows);
    const comp = (r: (typeof readings)[number], k: string) => r.score.components.find((c) => c.key === k);
    return {
      summary: `${month}: ${readings.filter((r) => r.hasTarget).length} of ${readings.length} ${label === "own" ? "(you)" : "people"} with a target set.`,
      data: {
        month,
        whose: label,
        working_days: { elapsed: readings[0]?.workingDaysElapsed ?? null, total: readings[0]?.workingDaysTotal ?? null },
        people: rows.rows.map((r) => {
          const rev = comp(r, "revenue");
          const vol = comp(r, "volume");
          const nc = comp(r, "newCustomers");
          const col = comp(r, "collection");
          const act = comp(r, "activity");
          return {
            person_id: r.userId,
            person: r.userName,
            target_set: r.hasTarget,
            score_out_of_100: r.hasTarget ? pct(r.score.totalBp) : null,
            rating: r.hasTarget ? r.rating : "No target set",
            revenue: { target: rev?.target ? money(rev.target) : null, achieved: money(r.actuals.revenuePaise), percent: pct(rev?.achievementBp) },
            volume_litres: { target: vol?.target ? litres(vol.target) : null, achieved: litres(r.actuals.millilitres), percent: pct(vol?.achievementBp) },
            new_customers: { target: nc?.target || null, achieved: r.actuals.newCustomers, percent: pct(nc?.achievementBp) },
            collection: {
              target: col?.target ? money(col.target) : null,
              collected: money(r.actuals.collectionPaise),
              overdue_at_month_start: money(r.actuals.overdueAtStartPaise),
              percent: pct(col?.achievementBp),
            },
            tasks: { target: act?.target || null, done: r.actuals.activity, assigned: r.actuals.activityAssigned, percent: pct(act?.achievementBp) },
            product_mix_percent: pct(r.mix.achievementBp),
            not_targeted: r.score.untargeted,
            revenue_forecast: r.revenueForecast.projected == null ? null : money(r.revenueForecast.projected),
            revenue_short_by: r.revenueForecast.shortfall == null ? null : money(r.revenueForecast.shortfall),
            alerts: r.alerts.map((a) => a.message),
          };
        }),
        truncated: rows.truncated,
      },
    };
  },
});

export const teamPerformance = defineTool({
  name: "team_performance",
  title: "Sales performance",
  description:
    "Sales figures for today, yesterday (the previous working day), this week or this month to date, per person and in total: revenue excluding GST, litres, new customers, money collected against old dues, and tasks done of those due. The person's own for an associate; their team for a manager; everybody for an admin. Targets are in team_targets.",
  apps: ["sales"],
  modules: { sales: ["sales.performance"] },
  write: false,
  input: z.object({ period: z.enum(["today", "yesterday", "week", "month"]).optional() }),
  async run({ period }, ctx) {
    const config = await getConfig();
    const range = periodRange(ctx.today, (period ?? "month") as DashboardPeriod, {
      timezone: config["workingDay.timezone"],
      dayBoundaryHour: config["workingDay.dayBoundaryHour"],
      workingDays: config["workingDay.workingDays"],
    });
    const { ids, label } = await whose();
    const actuals = [...(await actualsForWindow(range.from, range.to, ctx.today)).values()].filter((a) => !ids || ids.includes(a.userId));
    const people = actuals.length
      ? await db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, actuals.map((a) => a.userId)))
      : [];
    const nameOf = new Map(people.map((p) => [p.id, p.name]));
    actuals.sort((a, b) => b.revenuePaise - a.revenuePaise);
    const total = actuals.reduce(
      (t, a) => ({ revenue: t.revenue + a.revenuePaise, ml: t.ml + a.millilitres, newCustomers: t.newCustomers + a.newCustomers, collected: t.collected + a.collectionPaise }),
      { revenue: 0, ml: 0, newCustomers: 0, collected: 0 },
    );
    const rows = capped(actuals, ctx.maxRows);
    const span = range.from === range.to ? range.from : `${range.from} to ${range.to}`;
    return {
      summary: `${label === "own" ? "Your" : label === "team" ? "Your team's" : "Everybody's"} sales for ${span}: ${money(total.revenue)}, ${litres(total.ml)} L.`,
      data: {
        whose: label,
        from: range.from,
        to: range.to,
        total: { revenue_excl_gst: money(total.revenue), litres: litres(total.ml), new_customers: total.newCustomers, collected_against_old_dues: money(total.collected) },
        people: rows.rows.map((a) => ({
          person: nameOf.get(a.userId) ?? "Unknown",
          revenue_excl_gst: money(a.revenuePaise),
          litres: litres(a.millilitres),
          new_customers: a.newCustomers,
          collected_against_old_dues: money(a.collectionPaise),
          old_dues_at_start: money(a.overdueAtStartPaise),
          tasks_done: a.activity,
          tasks_due: a.activityAssigned,
        })),
        truncated: rows.truncated,
      },
    };
  },
});

export const SALES_TOOLS = [teamTargets, teamPerformance];
