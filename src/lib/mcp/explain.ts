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
export const HOLDING_SETTINGS: readonly Key[] = ["queue.quietDaysAfterOrder", "queue.outcomeCooldownDays", "queue.whatsappCooldownDays", "queue.maxSizePerUser", "queue.includePaymentDue"];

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

/* Words a question is made of rather than about. Left in, "how many … an order" found whichever file said "how" most. */
const FILLER = new Set(
  "about after all and any are before being but can come does each for from get gets has have how into its just let made many may more most much not now one only our out rule rules set should than that the their them then there these they this those was what when where which who why will with work worked you your".split(" "),
);

/**
 * The files that answer a question best. A word counts by how FEW files say
 * it, and by where: the name of a setting the file reads and what the file is
 * about first, then a function's name, then its text. Settings matter most
 * because their names are the words the business uses.
 */
export function findRuleFiles(files: readonly RuleFile[], query: string, limit = 6): { file: RuleFile; lines: { line: number; text: string }[] }[] {
  const words = [...new Set(query.toLowerCase().match(/[a-z0-9]{3,}/g) ?? [])].filter((w) => !FILLER.has(w));
  if (!words.length) return [];
  const read = files.map((file) => ({
    file,
    low: file.code.toLowerCase(),
    about: `${file.app} ${file.about} ${file.file}`.toLowerCase(),
    names: ruleSymbols(file.code).map((s) => s.name.toLowerCase()).join(" "),
    settings: settingKeysIn(file.code).map((k) => DEFINITIONS.get(k)!.label.toLowerCase()),
  }));
  const weight = new Map(words.map((w) => [w, Math.log(1 + files.length / (1 + read.filter((r) => r.low.includes(w) || r.about.includes(w)).length))]));
  const sum = (has: (w: string) => boolean) => words.reduce((t, w) => t + (has(w) ? weight.get(w)! : 0), 0);
  return read
    .map((r) => {
      const score = 4 * sum((w) => r.about.includes(w)) + 4 * Math.max(0, ...r.settings.map((l) => sum((w) => l.includes(w)))) + 2 * sum((w) => r.names.includes(w)) + sum((w) => r.low.includes(w));
      const lines = r.file.code
        .split("\n")
        .map((text, i) => ({ line: i + 1, text: text.trim().slice(0, 200), n: sum((w) => text.toLowerCase().includes(w)) }))
        .filter((l) => l.n > 0)
        .sort((a, b) => b.n - a.n || a.line - b.line)
        .slice(0, 5)
        .map(({ line, text }) => ({ line, text }));
      return { file: r.file, score, lines };
    })
    .filter((r) => r.score > 0)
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
