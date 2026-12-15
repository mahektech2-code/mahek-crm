import "server-only";
import { z } from "zod";
import rules from "@/docs/_generated/rules.json";
import { addDays, daysBetween } from "@/lib/business-date";
import { getConfig } from "@/lib/config/store";
import { groupOutstanding } from "@/lib/engines/outstanding";
import { routineDayFor } from "@/lib/engines/queue";
import { money } from "@/lib/format";
import { getFollowUpDetail, getPaymentFollowUpPlan, listBills, undecidedReceiptsForBills } from "@/lib/services/payment-service";
import { readingsForPeriod } from "@/lib/services/performance-service";
import { getQueue, nextStepForCustomer } from "@/lib/services/queue-service";
import {
  FOLLOW_UP_SETTINGS,
  HOLDING_SETTINGS,
  MIX_SETTINGS,
  REASON_SETTINGS,
  SCORE_SETTINGS,
  findRuleFiles,
  ruleLines,
  ruleSymbols,
  settingKeysIn,
  settingsUsed,
  type RuleFile,
} from "../explain";
import { ToolError, capped, defineTool, entityId } from "../tool";
import { inScope } from "./customers";
import { MONTH, litres, pct, whose } from "./sales";
import { BOOK_APPS, plainDate } from "./shared";

/* ---------------------------------------------------------------------------
 * WHY — the app explaining its own answers, and an administrator reading the
 * rule itself.
 *
 * Nothing here works a rule out. `explain_call` reads the very list the Call
 * Log shows, `explain_outstanding` the bills behind the Outstanding screen,
 * `explain_score` the components the score was added up from — so a reason
 * given to a person is the reason the app acted on, and it moves with the code
 * and the settings instead of being written down beside them.
 *
 * `find_rules` and `read_rule` give the source of the rule files named in
 * `rule-files.json`, cut at build (`scripts/docs-index.mjs`), so it is the
 * code this deployment runs. Administrators of the Admin Console only, and
 * only the files on that list: nothing about sign-in, secrets or tracking.
 * ------------------------------------------------------------------------- */

export const explainCall = defineTool({
  name: "explain_call",
  title: "Why a customer is or isn't on the call list",
  description:
    "Why one customer is on today's Call Log, where they rank and why — or why they are held back or not on it — with the dates and settings that decided it, and when they come back. These are the app's own reasons: use this instead of working it out from orders and calls. Takes the id from find_customers.",
  apps: ["crm"],
  modules: { crm: ["crm.call-log"] },
  write: false,
  input: z.object({ customer_id: entityId }),
  async run({ customer_id }, ctx) {
    const c = await inScope(customer_id);
    const [config, queue, next, plan] = await Promise.all([getConfig(), getQueue(), nextStepForCustomer(customer_id), getPaymentFollowUpPlan()]);
    const chase = plan.calls.find((p) => p.customerId === customer_id);
    const at = queue.entries.findIndex((e) => e.customerId === customer_id);
    const entry = at >= 0 ? queue.entries[at] : null;
    const held = entry ? null : (queue.suppressed.find((s) => s.customerId === customer_id)?.reason ?? null);
    const dueToday = !entry && !held && next?.date === ctx.today;

    /* A guessed cycle dates nothing — the engine will not time a call from it, so neither does this. */
    const measured = !!c.lastOrderDate && !c.cycleIsDefault;
    const kinds = entry ? entry.reasons.map((r) => r.kind) : next?.reasonKind ? [next.reasonKind] : [];
    const status = entry ? "on_the_list" : held ? "held_back" : dueToday ? "due_but_not_on_todays_list" : "not_due";
    const why = entry
      ? `Number ${at + 1} of ${queue.entries.length} on today's list: ${entry.reasons[0].label}.`
      : held
        ? `Not on today's list — ${held}.`
        : dueToday
          ? "Qualifies for a call today but is not on the list. The day's list is fixed the first time it is opened, and has a maximum size."
          : "Not on today's list: no rule asks for a call to them today.";
    return {
      summary: `${c.name}: ${why}${chase && !entry?.reasons.some((r) => r.kind === "paymentOverdue") ? ` A payment call is due separately: ${chase.reason}.` : ""}`,
      data: {
        customer: c.name,
        status,
        position: entry ? at + 1 : null,
        list_length: queue.entries.length,
        whose_list: queue.scopeLabel,
        reasons: entry?.reasons.map((r) => ({ reason: r.label, priority: r.weight })) ?? [],
        how_the_list_is_ordered: "Highest priority reason first; then what the call is worth, the amount owed, the gap to target, and the longest since contact. The order is fixed when the day's list is first opened.",
        call_worth: entry ? money(entry.callValue) : null,
        held_back_because: held,
        /* Collections keeps its own list; the Call Log carries it only while the setting says so. */
        payment_call: chase
          ? {
              due_today: true,
              why: chase.reason,
              where: config["queue.includePaymentDue"] ? "Payment calls are part of the Call Log" : "Payment calls are kept on the payment follow-up list, not the Call Log, because of the setting below",
            }
          : { due_today: false, why: plan.heldBack.find((h) => h.customerId === customer_id && h.channel === "call")?.reason ?? null },
        facts: {
          last_order: plainDate(c.lastOrderDate),
          last_contact: plainDate(c.lastContactDate),
          outstanding: money(c.outstanding),
          buying_cycle_days: measured ? c.cycleDays : null,
          buying_cycle: measured ? "Measured from their own orders" : "Not enough orders to measure one yet",
          cycle_predictability_percent: measured ? c.cycleConfidence : null,
          next_order_expected: measured ? addDays(c.lastOrderDate!, c.cycleDays) : null,
          first_call_about_it_from: measured ? addDays(c.lastOrderDate!, routineDayFor(c.cycleDays, c.cycleConfidence, config)) : null,
          do_not_contact: c.doNotContact,
        },
        next: next ? { on: next.date, what: next.headline, why: next.detail } : null,
        settings_used: settingsUsed([...kinds.flatMap((k) => REASON_SETTINGS[k]), ...HOLDING_SETTINGS], config),
      },
    };
  },
});

export const explainOutstanding = defineTool({
  name: "explain_outstanding",
  title: "How a customer's dues are worked out",
  description:
    "How what a customer owes is made up: each open bill, what is paid, its due date and where that date came from, bills left out and why, payments reported but not yet confirmed — then the follow-up stage and whether they are due a message or call today, with the settings that decided it. Takes the id from find_customers.",
  apps: BOOK_APPS,
  modules: { crm: ["crm.outstanding"], accounts: ["accounts.outstanding"] },
  write: false,
  input: z.object({ customer_id: entityId }),
  async run({ customer_id }, ctx) {
    const c = await inScope(customer_id);
    const [config, open, detail, plan] = await Promise.all([
      getConfig(),
      listBills({ openOnly: true, customerIds: [customer_id] }),
      getFollowUpDetail(customer_id),
      getPaymentFollowUpPlan(),
    ]);
    const row = groupOutstanding(open).find((r) => r.customerId === customer_id);
    const receipts = await undecidedReceiptsForBills(open.map((b) => b.id));
    const waiting = new Map([...receipts.values()].flat().map((r) => [r.id, r]));
    const stated = new Map((detail?.bills ?? []).map((b) => [b.id, b.dueDate]));
    const bills = capped(row?.bills ?? [], ctx.maxRows);
    const s = detail?.state ?? null;
    const mine = <T extends { customerId: string }>(rows: T[]) => rows.filter((r) => r.customerId === customer_id);
    const owed = row?.outstanding ?? 0;
    return {
      summary: `${c.name} owes ${money(owed)} on ${row?.openBills ?? 0} bill${row?.openBills === 1 ? "" : "s"}${row?.unstatedBills ? `, with ${money(row.unstatedAmount)} more on bills whose payment position nobody has recorded` : ""}.`,
      data: {
        customer: c.name,
        outstanding: money(owed),
        how: "The sum of amount minus paid over every open bill whose payment position is recorded. A bill nobody has recorded a position for is listed but not counted as owed. Money on account does not reduce it.",
        /* The record keeps a cached copy; said when the two differ rather than left for somebody to find. */
        figure_on_record: c.outstanding === owed ? null : money(c.outstanding),
        bills: bills.rows.map((b) => ({
          bill: b.billNo,
          date: b.billDate,
          amount: money(b.amount),
          paid: money(b.paid),
          balance: money(b.balance),
          counted: !b.unstated,
          due: b.dueDate,
          due_date_from: stated.get(b.id) ? "Written on the bill" : `Bill date plus ${daysBetween(b.billDate, b.dueDate)} credit days`,
          days_overdue: b.overdueDays,
          disputed: b.disputed,
        })),
        truncated: bills.truncated,
        reported_not_confirmed: [...waiting.values()].map((r) => ({ amount: money(r.amount), status: r.status === "held" ? "Held by Accounts" : "Waiting for Accounts" })),
        follow_up: s
          ? {
              stage: s.stage,
              days_overdue: s.daysOverdue,
              overdue: money(s.totalOverdue),
              overdue_bills: s.overdueBillCount,
              next_by: s.nextChannel,
              held_because: s.held ? s.heldReason : null,
              raised_by_hand: s.manualStageFloor ? { at_least_stage: s.manualStageFloor, because: s.floorReason } : null,
            }
          : null,
        today: {
          call: mine(plan.calls)[0]?.reason ?? null,
          message: mine(plan.messages)[0]?.reason ?? null,
          not_contacted_because: mine(plan.heldBack).map((h) => ({ channel: h.channel, reason: h.reason })),
        },
        settings_used: settingsUsed(FOLLOW_UP_SETTINGS, config),
      },
    };
  },
});

const COMPONENT_NAMES = {
  revenue: "Revenue (excluding GST)",
  volume: "Volume in litres",
  mix: "Product mix",
  newCustomers: "New customers",
  collection: "Collection of old dues",
  activity: "Tasks",
} as const;

function amountOf(key: keyof typeof COMPONENT_NAMES, v: number): string | number | null {
  if (key === "mix") return null;
  if (key === "revenue" || key === "collection") return money(v);
  return key === "volume" ? litres(v) : v;
}

export const explainScore = defineTool({
  name: "explain_score",
  title: "How a sales score was worked out",
  description:
    "How one person's score out of 100 was added up for a month: each part's target, achievement, weight and points, what was left out and why, the product mix category by category, and the settings behind it. Defaults to the signed-in person and this month; for somebody else pass the person_id team_targets returns.",
  apps: ["sales"],
  modules: { sales: ["sales.targets"] },
  write: false,
  input: z.object({ person_id: entityId.optional(), month: z.string().regex(MONTH, "A month as YYYY-MM.").optional() }),
  async run({ person_id, month: asked }, ctx) {
    const month = asked ?? ctx.today.slice(0, 7);
    const id = person_id ?? ctx.userId;
    const { ids } = await whose();
    if (ids && !ids.includes(id)) throw new ToolError("No sales figures for that person among the people you can see.");
    const [config, readings] = await Promise.all([getConfig(), readingsForPeriod(month, ctx.today, { userIds: [id] })]);
    const r = readings.find((x) => x.userId === id);
    if (!r) throw new ToolError(`No target and no sales for that person in ${month}.`);
    if (!r.hasTarget) {
      return { summary: `${r.userName} has no published target for ${month}, so there is no score.`, data: { person: r.userName, month, target_set: false } };
    }
    return {
      summary: `${r.userName}, ${month}: ${pct(r.score.totalBp)} out of 100 — ${r.rating}.`,
      data: {
        person: r.userName,
        month,
        score_out_of_100: pct(r.score.totalBp),
        rating: r.rating,
        how: "Each part's achievement, up to the maximum, times its weight; the points are added up. A part nobody set a target for, or that cannot be measured yet, is left out and its weight is shared among the rest.",
        parts: r.score.components.map((p) => ({
          part: COMPONENT_NAMES[p.key],
          target: amountOf(p.key, p.target),
          achieved: amountOf(p.key, p.actual),
          achieved_percent: pct(p.achievementBp),
          percent_scored: pct(p.scoredBp),
          weight_set: p.weight,
          weight_used: Math.round(p.effectiveWeight * 100) / 100,
          points: pct(p.pointsBp),
          left_out_because: r.score.untargeted.includes(p.key) ? "No target was set, or there was nothing to set one against" : r.score.unmeasured.includes(p.key) ? "Nothing to measure yet" : null,
        })),
        collection_basis: { overdue_at_month_start: money(r.actuals.overdueAtStartPaise), note: "The collection target is a share of this." },
        tasks_basis: { given: r.actuals.activityAssigned, note: "The task target is a share of this." },
        product_mix: r.mix.categories.map((m) => ({
          category: m.name,
          sold: money(m.valuePaise),
          share_percent: pct(m.actualBp),
          minimum_percent: pct(m.minimumBp),
          target_percent: pct(m.targetBp),
          stretch_percent: pct(m.stretchBp),
        })),
        working_days: { elapsed: r.workingDaysElapsed, total: r.workingDaysTotal },
        settings_used: settingsUsed([...SCORE_SETTINGS, ...(r.mix.categories.length ? MIX_SETTINGS : [])], config),
      },
    };
  },
});

/* ---------------------------------------------------------- the rule code */

const FILES = (rules as { files: RuleFile[] }).files;
const LINES_AT_ONCE = 300;

export const findRules = defineTool({
  name: "find_rules",
  title: "Find the code behind a rule",
  description:
    "For administrators: find which of MahekOne's business-rule files decides something, by plain words (\"order quiet days\", \"leave\", \"freight\"). Leave the query out to list them all. Then use read_rule. To explain one customer's or person's result, use explain_call, explain_outstanding or explain_score first — they report what the app decided.",
  apps: ["admin"],
  modules: { admin: "app" },
  write: false,
  adminOnly: true,
  input: z.object({ query: z.string().trim().min(3).max(200).optional() }),
  async run({ query }) {
    if (!query) {
      return { summary: `${FILES.length} rule files.`, data: { files: FILES.map((f) => ({ file: f.file, app: f.app, about: f.about })) } };
    }
    const found = findRuleFiles(FILES, query);
    return {
      summary: found.length ? `${found.length} rule file${found.length === 1 ? "" : "s"} for "${query}".` : `No rule file mentions "${query}".`,
      data: { files: found.map(({ file, lines }) => ({ file: file.file, app: file.app, about: file.about, functions: ruleSymbols(file.code).map((x) => `${x.name} (line ${x.line})`), matching_lines: lines })) },
    };
  },
});

export const readRule = defineTool({
  name: "read_rule",
  title: "Read the code of a rule",
  description:
    "For administrators: the source code of one rule file exactly as this version of MahekOne runs it, up to 300 lines at a time, with the live value of every setting that part names. Comments say why a rule is as it is, but the code is what runs: where they differ, trust the code. Quote values from settings_now, not from comments.",
  apps: ["admin"],
  modules: { admin: "app" },
  write: false,
  adminOnly: true,
  input: z.object({
    file: z.string().trim().min(3).max(200).describe("A file find_rules returned."),
    function_name: z.string().trim().max(100).optional().describe("Start at this function."),
    from_line: z.number().int().min(1).optional(),
  }),
  async run({ file, function_name, from_line }) {
    const f = FILES.find((x) => x.file === file);
    if (!f) throw new ToolError("That file is not one of the rules that can be read here. find_rules lists them.");
    const symbols = ruleSymbols(f.code);
    const start = function_name ? symbols.find((s) => s.name === function_name)?.line : (from_line ?? 1);
    if (!start) throw new ToolError(`${file} has no function called ${function_name}. It has: ${symbols.map((s) => s.name).join(", ")}.`);
    const part = ruleLines(f.code, start, LINES_AT_ONCE);
    return {
      summary: `${f.about} — lines ${part.from} to ${part.to} of ${part.total}.`,
      data: { file: f.file, app: f.app, lines: `${part.from}-${part.to}`, next_from_line: part.next, code: part.text, settings_now: settingsUsed(settingKeysIn(part.text), await getConfig()) },
    };
  },
});

export const EXPLAIN_TOOLS = [explainCall, explainOutstanding, explainScore, findRules, readRule];
