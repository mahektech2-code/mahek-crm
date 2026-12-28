import "server-only";
import { and, eq, inArray, ne } from "drizzle-orm";
import { db } from "@/db";
import { hrmsAssetAssignments, hrmsAssetStock, hrmsExits, users } from "@/db/schema";
import { calendarDate } from "@/lib/business-date";
import { fd, inr, type ActionSpec, type FormSpec } from "@/lib/erp/ui";
import { has, type HrmsContext } from "../access";
import { today } from "../server";
import { monthName, nowHM } from "../time";
import { allPeople, byId } from "./people";
import { advanceStanding } from "./advances";
import { cashHeldBy } from "./erp-cash";
import { exitStage, fnfTotals, noticeServed, regularPayMonth, undertakingLeft, type Clearance, type FnfLine, type FnfTotals, type Undertaking } from "../engines/exit";
import { exitActions, exits, grossOf } from "../screens/exits";

/* ---------------------------------------------------------------------------
 * THE EXIT SCREEN (Dec 2026 canvas, "Exit"). One read: the exits under way
 * as cards, the year's settled count with any undertaking still due, and the
 * exit opened — its statement, where it pays, and its checklist built from
 * what is stored (the asset register for company things, never a tick). The
 * buttons are `exitActions`, the same the server checks.
 * ------------------------------------------------------------------------- */

const money = (p: number | null | undefined) => (p == null ? "—" : inr(p) || "₹0");

export type ExitCard = { id: string; name: string; line: string; stage: { label: string; tone: "brand" | "info" | "warn" | "success" | "muted" } };

export type CheckItem = { key: string; label: string; sub?: string; state: "done" | "warn" | "todo"; when: string; act?: string };

export type ExitOpen = {
  id: string;
  exitNo: string;
  status: string;
  name: string;
  code: string;
  kind: string;
  noticeOn: string;
  lastDay: string;
  noticeDays: number | null;
  served: number;
  grossPaise: number | null;
  draftNo: number;
  lines: FnfLine[] | null;
  totals: FnfTotals | null;
  shortfallPaise: number;
  pays: { when: string; how: string };
  checklist: CheckItem[];
  letterOn: string | null;
  undertaking: (Undertaking & { leftPaise: number }) | null;
  sentBackRemark: string | null;
  approvedBy: string | null;
  preparedBy: string | null;
  actions: ActionSpec[];
};

export type ExitDeskData = { cards: ExitCard[]; past: boolean; settledYear: { count: number; open: number; duePaise: number }; open: ExitOpen | null; newForm: FormSpec | null };

export async function exitDesk(ctx: HrmsContext, sp: Record<string, string | undefined>): Promise<ExitDeskData> {
  const t = today();
  const [rows, people, list] = await Promise.all([db.select().from(hrmsExits), allPeople(), exits.load(ctx, {})]);
  const pb = byId(people);
  const ids = [...new Set(rows.map((r) => r.employeeId))];
  const [gross, held] = await Promise.all([
    grossOf(ids),
    ids.length
      ? db
          .select({ emp: hrmsAssetAssignments.employeeId, qty: hrmsAssetAssignments.qty, name: hrmsAssetStock.name })
          .from(hrmsAssetAssignments)
          .innerJoin(hrmsAssetStock, eq(hrmsAssetStock.id, hrmsAssetAssignments.stockId))
          .where(and(inArray(hrmsAssetAssignments.employeeId, ids), ne(hrmsAssetAssignments.status, "Restored")))
      : Promise.resolve([]),
  ]);
  const stageOf = (r: (typeof rows)[number]) =>
    exitStage({
      status: r.status,
      today: t,
      noticeOn: r.noticeOn,
      lastDay: r.lastDay,
      noticeDays: r.noticeDays,
      prepared: !!r.lines,
      approved: !!r.approvedAt,
      sentBack: !!r.sentBackRemark,
      acknowledged: !!r.acknowledgedOn,
    });

  const year = t.slice(0, 4);
  const settled = rows.filter((r) => r.status === "Settled" && (r.paidOn ?? "").slice(0, 4) === year);
  const owing = rows.filter((r) => undertakingLeft(r.undertaking) > 0);
  const past = sp.past === "1";
  const shown = rows
    .filter((r) => (past ? r.status !== "Notice" : r.status === "Notice"))
    .sort((a, b) => (past ? b.lastDay.localeCompare(a.lastDay) : a.lastDay.localeCompare(b.lastDay)));
  const cards: ExitCard[] = shown.map((r) => {
    const p = pb.get(r.employeeId);
    return { id: r.id, name: p?.name ?? "", line: [p?.positionType ?? p?.position, p?.office, `LWD ${fd(r.lastDay)}`].filter(Boolean).join(" · "), stage: stageOf(r) };
  });

  const chosen = rows.find((r) => r.id === sp.open) ?? shown[0] ?? null;
  let open: ExitOpen | null = null;
  if (chosen) {
    const p = pb.get(chosen.employeeId);
    const lines = chosen.lines ?? null;
    const totals = lines ? fnfTotals(lines) : null;
    const asked = (lines ?? []).filter((l) => l.kind === "recover").reduce((a, l) => a + Math.max(0, l.paise), 0);
    const c = (chosen.clearance ?? {}) as Clearance;
    const names = new Map(
      (
        await (async () => {
          const want = [chosen.preparedById, chosen.approvedById, chosen.settledById, chosen.signinOffById, ...Object.values(c).map((v) => v?.by)].filter((x): x is string => !!x);
          return want.length ? db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, want)) : [];
        })()
      ).map((u) => [u.id, u.name]),
    );
    const mine = held.filter((h) => h.emp === chosen.employeeId);
    const out = mine.reduce((a, h) => a + h.qty, 0);
    const owedNow = chosen.status === "Notice" ? ((await advanceStanding(chosen.employeeId))?.owedPaise ?? 0) : 0;
    const cash = chosen.status === "Notice" ? ((await cashHeldBy([chosen.employeeId])).get(chosen.employeeId) ?? []) : [];
    const adv = lines?.find((l) => l.key === "advance");
    const damage = lines?.find((l) => l.key === "damage" && l.paise > 0);
    const stamp = (s: string | null | undefined) => (s ? fd(s) : "");
    const at = (d: Date | null | undefined) => (d ? `${fd(calendarDate(d))}, ${nowHM(d)}` : "");
    const settledRow = chosen.status === "Settled";
    const item = (key: string, label: string, done: boolean, when: string, extra: Partial<CheckItem> = {}): CheckItem => ({ key, label, state: done ? "done" : "todo", when, ...extra });
    const checklist: CheckItem[] = [
      item("notice", chosen.kind === "Resigned" ? "Resignation received & accepted" : `${chosen.kind} · recorded`, true, stamp(chosen.noticeOn)),
      item("handover", c.handover?.to ? `Handover to ${c.handover.to}` : "Work handed over", !!c.handover, c.handover ? stamp(c.handover.at) : "", { act: c.handover ? undefined : "clear" }),
      item("attendance", "Attendance & leave final", !!c.attendance, c.attendance ? stamp(c.attendance.at) : "", { act: c.attendance ? undefined : "clear" }),
      item("assets", "Company things & ID card returned", out === 0 && !!c.idCard, c.idCard && out === 0 ? stamp(c.idCard.at) : "", {
        sub: out ? `Still with them: ${mine.map((h) => (h.qty > 1 ? `${h.name} ×${h.qty}` : h.name)).join(", ")} — take back on Assets` : !c.idCard ? "ID card not ticked yet" : "from the asset register",
        act: out ? undefined : c.idCard ? undefined : "clear",
      }),
      ...(damage
        ? [
            {
              key: "damage",
              label: `${damage.label} — ${money(damage.paise)}`,
              sub: damage.decision ? (damage.decision === "deduct" ? "Deducted · authorisation signed" : damage.decision === "waive" ? "Waived" : "Insurance claim") : "Deduct, waive or claim insurance?",
              state: damage.decision ? ("done" as const) : ("warn" as const),
              when: "",
              act: chosen.status === "Notice" ? "damage" : undefined,
            },
          ]
        : []),
      item("accounts", "No dues with accounts", !!c.accounts, c.accounts ? stamp(c.accounts.at) : "", { act: c.accounts ? undefined : "clear" }),
      item(
        "advance",
        adv && adv.paise > 0 ? "Advance closed in settlement" : "No advance to recover",
        settledRow || (!!lines && (adv?.paise ?? 0) >= owedNow),
        adv && adv.paise > 0 ? money(adv.paise) : "",
        { sub: !settledRow && lines && (adv?.paise ?? 0) < owedNow ? `${money(owedNow)} owed — the statement recovers ${money(adv?.paise ?? 0)}` : undefined },
      ),
      item("erpCash", cash.length ? "Company cash from the ERP accounted for" : "No company cash with them", cash.length === 0, "", {
        sub: cash.length ? `${cash.map((x) => `${x.label} · ${money(x.paise)} not yet accounted for${x.billsWaiting ? " (bills waiting for review)" : ""}`).join(" · ")} — account for the bills, or hand the cash over on Petty Cash, before settling` : undefined,
        state: cash.length ? "warn" : "done",
      }),
      item("signin", "MahekOne sign-in switched off", !!chosen.signinOffAt, chosen.signinOffAt ? at(chosen.signinOffAt) : "", { act: chosen.signinOffAt || chosen.status !== "Notice" ? undefined : "signOff" }),
      item("statement", lines ? `Statement prepared · draft ${chosen.draftNo}` : "Statement prepared", !!lines, lines ? (chosen.preparedAt ? fd(calendarDate(chosen.preparedAt)) : "") : "", {
        sub: chosen.sentBackRemark ? `Sent back: ${chosen.sentBackRemark}` : undefined,
        state: chosen.sentBackRemark ? "warn" : lines ? "done" : "todo",
        act: lines ? undefined : "statement",
      }),
      item("approved", "Settlement approved by Management", !!chosen.approvedAt || settledRow, chosen.approvedAt ? fd(calendarDate(chosen.approvedAt)) : "waiting", {
        sub: chosen.approvedById ? names.get(chosen.approvedById) : undefined,
      }),
      item("paid", "Paid · proof attached", settledRow, chosen.paidOn ? fd(chosen.paidOn) : chosen.payOn ? fd(chosen.payOn) : `${monthName(regularPayMonth(chosen.lastDay))} run`, {
        sub: chosen.utr ? `UTR ${chosen.utr}` : undefined,
      }),
      item("ack", "Their signed acknowledgement", !!chosen.acknowledgedOn, chosen.acknowledgedOn ? fd(chosen.acknowledgedOn) : "after payment", { act: settledRow && !chosen.acknowledgedOn ? "acknowledge" : undefined }),
    ];
    const listRow = list.rows.find((r) => r.id === chosen.id);
    open = {
      id: chosen.id,
      exitNo: chosen.exitNo,
      status: chosen.status,
      name: p?.name ?? "",
      code: p?.code ?? "",
      kind: chosen.kind,
      noticeOn: chosen.noticeOn,
      lastDay: chosen.lastDay,
      noticeDays: chosen.noticeDays,
      served: noticeServed(chosen.noticeOn, chosen.lastDay),
      grossPaise: gross.get(chosen.employeeId) ?? null,
      draftNo: chosen.draftNo,
      lines,
      totals,
      shortfallPaise: totals ? Math.max(0, asked - totals.payablePaise) : 0,
      pays: chosen.paidOn
        ? { when: `Paid ${fd(chosen.paidOn)}`, how: chosen.utr ?? "" }
        : chosen.payOn
          ? { when: fd(chosen.payOn), how: `brought forward · ${chosen.payOnReason ?? ""}` }
          : { when: `${monthName(regularPayMonth(chosen.lastDay))} salary run`, how: "regular cycle" },
      checklist,
      letterOn: chosen.letterOn,
      undertaking: chosen.undertaking ? { ...chosen.undertaking, leftPaise: undertakingLeft(chosen.undertaking) } : null,
      sentBackRemark: chosen.sentBackRemark,
      approvedBy: names.get(chosen.approvedById ?? "") ?? null,
      preparedBy: names.get(chosen.preparedById ?? "") ?? null,
      actions: listRow?.actions ?? exitActions(ctx, chosen, out, gross.get(chosen.employeeId) ?? null, cash),
    };
  }

  return {
    cards,
    past,
    settledYear: { count: settled.length, open: owing.length, duePaise: owing.reduce((a, r) => a + undertakingLeft(r.undertaking), 0) },
    open,
    newForm: has(ctx, "hr") ? (list.spec.newForm ?? null) : null,
  };
}
