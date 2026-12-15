import { SETTINGS, type Config, type QueueReasonKind, type SettingDefinition } from "@/lib/config/registry";

/* ---------------------------------------------------------------------------
 * WHICH SETTINGS STAND BEHIND AN ANSWER, and the rule code's search — pure.
 *
 * The "explain" tools never work a rule out again: the reason, the figure and
 * the points all come from the engine that decided them. What an engine does
 * not hand back is the NAME of the setting it read, so that one thing is said
 * here, by key — and `mcp-tools.test.ts` fails a key the registry lost.
 * ------------------------------------------------------------------------- */

type Key = keyof Config;

/** The settings each Call Log reason is decided by. None = a date somebody promised, or the customer's own cycle. */
export const REASON_SETTINGS: Record<QueueReasonKind, readonly Key[]> = {
  paymentOverdue: ["escalation.quietCallDays", "escalation.callIntervalDays"],
  reminderOverdue: [],
  reminderDueToday: [],
  orderOverdueFullCycle: ["inactive.cycleMultiplier"],
  orderDue: [],
  routineCall: ["queue.routineCallPercent", "queue.routineConfidenceSwing", "queue.routineMinCycleDays"],
  prospect: ["queue.prospectIntervalDays"],
  checkInOverdue: ["queue.checkInIntervalDays"],
  orderLongOverdue: ["inactive.cycleMultiplier"],
  checkInDue: ["queue.checkInIntervalDays"],
  unreachable: ["queue.noAnswerMaxAttempts"],
  noAnswerRetry: ["queue.noAnswerRetryHours", "queue.noAnswerRetryDays", "queue.noAnswerMaxAttempts"],
  orderStatus: ["queue.showOrderStatus"],
};

/** What can hold a customer back, or keep them off the list for a while. */
export const HOLDING_SETTINGS: readonly Key[] = ["queue.quietDaysAfterOrder", "queue.outcomeCooldownDays", "queue.whatsappCooldownDays", "queue.maxSizePerUser"];

export const FOLLOW_UP_SETTINGS: readonly Key[] = [
  "bills.defaultCreditDays",
  "escalation.stage1Days",
  "escalation.stage2Days",
  "escalation.stage3Days",
  "escalation.stageDriver",
  "escalation.quietCallDays",
  "escalation.messageIntervalDays",
  "escalation.callIntervalDays",
];

export const SCORE_SETTINGS: readonly Key[] = ["performance.maxAchievementPercent", "performance.ratingBands", "performance.newCustomerBasis"];
export const MIX_SETTINGS: readonly Key[] = ["performance.mixScoreAtMinimum", "performance.mixScoreAtTarget", "performance.mixScoreAtStretch"];

const DEFINITIONS = new Map((SETTINGS as readonly SettingDefinition[]).map((s) => [s.key, s]));

/** Each setting by the name the Settings screen gives it, with today's value. A key the registry does not hold is left out. */
export function settingsUsed(keys: Iterable<string>, config: Config): { setting: string; value: unknown }[] {
  return [...new Set(keys)].flatMap((k) => {
    const d = DEFINITIONS.get(k);
    return d ? [{ setting: d.label, value: config[k as Key] }] : [];
  });
}

/* --------------------------------------------------------- the rule code */

export type RuleFile = { file: string; app: string; about: string; code: string };

const DECLARATION = /^export (?:async )?(?:function|const|type) (\w+)/;

/** What a file exports, with the line each starts on. */
export function ruleSymbols(code: string): { name: string; line: number }[] {
  return code.split("\n").flatMap((l, i) => {
    const m = DECLARATION.exec(l);
    return m ? [{ name: m[1], line: i + 1 }] : [];
  });
}

/** Setting keys a piece of code names. */
export function settingKeysIn(code: string): string[] {
  return [...new Set([...code.matchAll(/["']([a-z]\w*(?:\.\w+)+)["']/g)].map((m) => m[1]))].filter((k) => DEFINITIONS.has(k));
}

/**
 * The files that answer a question best: a word in what the file is ABOUT
 * counts most, then in a function's name, then anywhere in the text (capped,
 * so the longest file does not win every search).
 */
export function findRuleFiles(files: readonly RuleFile[], query: string, limit = 6): { file: RuleFile; lines: { line: number; text: string }[] }[] {
  const words = [...new Set(query.toLowerCase().match(/[a-z0-9]{3,}/g) ?? [])];
  if (!words.length) return [];
  return files
    .map((file) => {
      const about = `${file.app} ${file.about} ${file.file}`.toLowerCase();
      const names = ruleSymbols(file.code).map((s) => s.name.toLowerCase()).join(" ");
      const lines = file.code.split("\n");
      let score = 0;
      const hits: { line: number; text: string; n: number }[] = [];
      for (const w of words) {
        if (about.includes(w)) score += 10;
        if (names.includes(w)) score += 4;
      }
      lines.forEach((text, i) => {
        const low = text.toLowerCase();
        const n = words.filter((w) => low.includes(w)).length;
        if (n) hits.push({ line: i + 1, text: text.trim().slice(0, 200), n });
      });
      score += Math.min(6, hits.length / 4);
      return { file, score, lines: hits.sort((a, b) => b.n - a.n || a.line - b.line).slice(0, 5).map(({ line, text }) => ({ line, text })) };
    })
    .filter((r) => r.score > 0 && r.lines.length + r.score >= 1)
    .sort((a, b) => b.score - a.score || a.file.file.localeCompare(b.file.file))
    .slice(0, limit)
    .map(({ file, lines }) => ({ file, lines }));
}

/** Part of a file, whole lines only, and where to carry on from. */
export function ruleLines(code: string, from: number, count: number): { from: number; to: number; total: number; next: number | null; text: string } {
  const lines = code.replace(/\n$/, "").split("\n");
  const start = Math.min(Math.max(1, from), lines.length);
  const end = Math.min(lines.length, start + count - 1);
  return { from: start, to: end, total: lines.length, next: end < lines.length ? end + 1 : null, text: lines.slice(start - 1, end).join("\n") };
}
