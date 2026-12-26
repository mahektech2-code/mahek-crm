/**
 * TASKS AND TO-DOS ARE TWO PAGES, and this is the one rule that says which.
 *
 * A TASK is work a person gave him — a manager, the office, a campaign — or
 * anything whose origin is not recorded. A TO-DO is work MahekOne raised by
 * itself, plus the reminders he writes for himself (those are a separate table,
 * `todos`, and never reach this file).
 *
 * The rows are all still `tasks`: nothing moves in the database and nothing is
 * reclassified on the server, so an older build goes on showing them all under
 * Tasks. A source this build does not know stays a Task, which is the safe
 * direction — a new kind of work must never disappear from the manager-facing
 * list because a phone has not heard of it.
 *
 * Pure, so it is tested without a handset.
 */

export type TodoCategory = 'call' | 'visit' | 'payment' | 'order' | 'sample';

export type SplitInput = {
  sourceType: string | null;
  sourceId: string | null;
  campaignId?: string | null;
};

const SOURCES: Record<string, TodoCategory> = {
  reorder: 'order',
  rejected_order: 'order',
  cheque_bounced: 'payment',
  visit_follow_up: 'visit',
  requirement_visit: 'visit',
  call_follow_up: 'call',
  lead_verification: 'call',
  lead_validation: 'call',
  lead_nurture: 'call',
  sample_in_transit: 'sample',
  sample_review: 'sample',
};

/** Null is a Task. */
export function todoCategory(t: SplitInput): TodoCategory | null {
  if (t.campaignId) return null;
  const source = t.sourceType ?? '';
  /* A nurture task about a sample is keyed on the sample's own events. */
  if (source === 'lead_nurture' && t.sourceId?.startsWith('sample')) return 'sample';
  return Object.prototype.hasOwnProperty.call(SOURCES, source) ? SOURCES[source] : null;
}

export function isTask(t: SplitInput): boolean {
  return todoCategory(t) === null;
}

export type Side = 'customer' | 'lead';
export type TodoTab = 'call' | 'visit' | 'payment' | 'order' | 'sample';

export const TABS: Record<Side, TodoTab[]> = {
  customer: ['call', 'visit', 'payment', 'order'],
  lead: ['call', 'visit', 'sample'],
};

export const TAB_LABEL: Record<TodoTab, string> = {
  call: 'Call',
  visit: 'Visit',
  payment: 'Payment',
  order: 'Order',
  sample: 'Sample',
};

/**
 * Which sub-tab a to-do sits under on its side. A customer has no Sample tab —
 * a sample chase there is a call. A lead has no Payment or Order tab: a lead
 * that orders is a customer, so anything of that kind left on one is a call.
 */
export function tabFor(category: TodoCategory, side: Side): TodoTab {
  return TABS[side].includes(category) ? category : 'call';
}

export type Action = 'call' | 'directions' | 'payment' | 'order';

/** The one button a card carries. */
export function actionFor(tab: TodoTab): Action {
  if (tab === 'visit') return 'directions';
  if (tab === 'payment') return 'payment';
  if (tab === 'order') return 'order';
  return 'call';
}

export const ACTION_LABEL: Record<Action, string> = {
  call: 'Call',
  directions: 'Directions',
  payment: 'Record payment',
  order: 'Take order',
};

const daysBetween = (from: string, to: string) =>
  Math.round((Date.parse(to + 'T00:00:00') - Date.parse(from + 'T00:00:00')) / 86_400_000);

export function dueText(dueDate: string, today: string): { text: string; tone: 'late' | 'today' | 'ahead' } {
  const late = daysBetween(dueDate, today);
  if (late > 0) return { text: late === 1 ? '1 day late' : `${late} days late`, tone: 'late' };
  if (late === 0) return { text: 'Today', tone: 'today' };
  return { text: late === -1 ? 'Tomorrow' : `In ${-late} days`, tone: 'ahead' };
}

const URGENCY: Record<TodoCategory, number> = { payment: 0, order: 1, sample: 2, call: 3, visit: 4 };

/**
 * "Do these first": late before today, the longest late first, then money
 * before the rest. Nothing not yet due is ever urgent.
 */
export function doFirst<T extends SplitInput & { dueDate: string }>(tasks: T[], today: string, count = 3): T[] {
  return tasks
    .filter((t) => todoCategory(t) !== null && t.dueDate <= today)
    .sort(
      (a, b) =>
        a.dueDate.localeCompare(b.dueDate) || URGENCY[todoCategory(a)!] - URGENCY[todoCategory(b)!],
    )
    .slice(0, count);
}

/** What the shop's own saved work closes by itself. */
export type Closer = 'order' | 'payment' | 'visit';

const CLOSES: Record<Closer, string[]> = {
  order: ['reorder', 'rejected_order'],
  payment: ['cheque_bounced'],
  visit: ['visit_follow_up'],
};

export const CLOSING_NOTE: Record<Closer, string> = {
  order: 'Order taken',
  payment: 'Payment recorded',
  visit: 'Visit done',
};

/**
 * Only the automatic kinds that the act actually answers, and never a
 * manager's task or a campaign. A visit closes a follow-up that is DUE — one
 * booked for next week is not answered by being there today.
 */
export function closedBy(
  closer: Closer,
  t: SplitInput & { dueDate: string },
  today: string,
): boolean {
  if (t.campaignId || !CLOSES[closer].includes(t.sourceType ?? '')) return false;
  return closer !== 'visit' || t.dueDate <= today;
}

/** What a save says when it closed follow-ups on its own. Null when it closed none. */
export function closedMessage(count: number): string | null {
  if (count <= 0) return null;
  return count === 1 ? 'Follow-up closed' : `${count} follow-ups closed`;
}
