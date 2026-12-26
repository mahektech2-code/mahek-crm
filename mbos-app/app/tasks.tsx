import React from 'react';
import { View, Pressable, Text } from 'react-native';
import Svg, { Path } from 'react-native-svg';
import { router, useFocusEffect } from 'expo-router';
import { AppFrame, useCameFrom } from '../src/components/shell/AppFrame';
import { HERO } from '../src/components/shell/Chrome';
import { Pill } from '../src/components/ui/v3';
import { Icon } from '../src/components/ui/Icon';
import { useBoot } from '../src/state/boot';
import { color as C, weight } from '../src/theme/tokens';
import { bucketOf, listOpenTasks, taskFormOf, type Task } from '../src/data/tasks';
import { useTaskSheets } from '../src/components/task-sheets';
import { isTask } from '../src/engines/todo-split';
import { customerNames, daysSince } from '../src/data/customers';
import { dmy, plural, todayIst } from '../src/lib/format';
import { useStore } from '../src/state/store';
import { Stagger, SwipeRow, animateLayoutFor } from '../src/components/ui/motion';

/**
 * Tasks, in five buckets.
 *
 * A bucket with nothing in it is not shown at all — an empty "Tomorrow"
 * heading is a line of furniture between the salesman and the work that is
 * actually overdue. Snoozing asks why, because a task pushed back three times
 * is something the manager needs to see rather than a habit the app helps.
 *
 * The buckets are DERIVED from the due date on every render rather than stored
 * on the row: a task written "Today" yesterday is overdue this morning, and
 * that is exactly the morning it matters.
 *
 * ONLY WORK A PERSON GAVE HIM is here — see `engines/todo-split`. He cannot
 * add a task; what he writes for himself is a to-do.
 *
 * IT MUST NAME EVERY BUCKET `bucketOf` CAN RETURN. It listed four of five, so
 * anything more than a week out was filed under `Later` and drawn by no branch
 * at all — and because the list was not empty the empty state was suppressed
 * too, leaving a salesman holding only far-dated work looking at blank space. The office's nurture and reorder tasks are routinely
 * 14 to 30 days out, so that was not an edge case: it was work assigned to him,
 * counting against him, invisible and impossible to complete.
 */

const BUCKETS = ['Overdue', 'Today', 'Tomorrow', 'This week', 'Later'] as const;

/** What a form asks, in one line: "4 questions · 2 photos". */
function formLine(fields: ReturnType<typeof taskFormOf>): string {
  const asks = fields.filter((f) => f.type !== 'info' && f.type !== 'photo').length;
  const photos = fields.filter((f) => f.type === 'photo').length;
  return [
    asks ? plural(asks, 'question') : '',
    photos ? plural(photos, 'photo') + ' to take' : '',
  ]
    .concat(fields.some((f) => f.link) ? ['updates the shop record'] : [])
    .filter(Boolean)
    .join(' · ') || 'Read and confirm';
}

export default function TasksScreen() {
  const set = useStore((st) => st.set);
  const back = useCameFrom('more');

  const [tasks, setTasks] = React.useState<Task[]>([]);
  const [names, setNames] = React.useState<Map<string, string>>(new Map());
  /* THE OFFICE'S DAY, and read again on every focus: kept from the first
     open, a screen left on overnight sorted this morning's tasks as
     tomorrow's. */
  const [today, setToday] = React.useState(todayIst);

  const boot = useBoot();
  const me = boot.session?.user.id ?? null;

  /* `animate` is asked for by the two acts that move a row — done and snooze —
     and not by focus: a screen opening on its list is not that list changing. */
  const load = React.useCallback((animate?: boolean) => {
    let live = true;
    void listOpenTasks().then(async (t) => {
      if (!live) return;
      /* Only what a person gave him. What the app raised itself is on To-dos. */
      const mine = t.filter(isTask);
      if (animate === true) animateLayoutFor(mine.length);
      setTasks(mine);
      const found = await customerNames(mine.map((x) => x.customerId ?? '').filter(Boolean));
      if (live) setNames(found);
    });
    return () => {
      live = false;
    };
  }, []);

  /* Re-read when a pull lands, too — a task a push opened this screen for may
     arrive a moment after it. */
  const pullSeq = useStore((s) => s.pullSeq);
  useFocusEffect(
    React.useCallback(() => {
      void pullSeq;
      setToday(todayIst());
      return load();
    }, [load, pullSeq]),
  );

  const nameOf = (id: string | null) => (id ? (names.get(id) ?? '') : '');

  const { openDone, openSnooze, sheets } = useTaskSheets({ today, count: tasks.length, reload: load });

  const h = HERO.lavender;

  return (
    <AppFrame
      chipsBelowTitle
      title="Tasks"
      activeTab={null}
      onBack={back.go}
      showTitle={false}
      hero={
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10, marginTop: 16 }}>
          <Text
            accessibilityRole="header"
            style={[{ flex: 1, fontSize: 26, lineHeight: 32, letterSpacing: -0.52, color: h.ink }, weight(800)]}>
            Tasks
          </Text>
        </View>
      }
      contentStyle={{ padding: 14, paddingTop: 16, paddingBottom: 24, gap: 10 }}>
      {tasks.length === 0 ? (
        <View
          accessible
          style={{ backgroundColor: C.surface, borderRadius: 20, paddingHorizontal: 16, paddingVertical: 28, alignItems: 'center' }}>
          <Icon name="task" size={32} color={C.faint} strokeWidth={1.8} />
          <Text style={[{ fontSize: 17, lineHeight: 24, color: C.ink, marginTop: 6, textAlign: 'center' }, weight(800)]}>Nothing pending</Text>
          <Text style={{ fontSize: 13, lineHeight: 18, color: C.muted, textAlign: 'center', marginTop: 4 }}>
            Work from your manager or the office shows here.
          </Text>
        </View>
      ) : null}

      {BUCKETS.map((g) => {
        const items = tasks.filter((t) => bucketOf(t.dueDate, today) === g);
        const before = BUCKETS.slice(0, BUCKETS.indexOf(g)).reduce(
          (n, b) => n + tasks.filter((t) => bucketOf(t.dueDate, today) === b).length,
          0,
        );
        if (items.length === 0) return null;
        const headInk = g === 'Overdue' ? C.danger : g === 'Today' ? C.warnInk : C.muted;
        return (
          <React.Fragment key={g}>
            {g === 'Overdue' ? (
              <View
                accessible
                accessibilityRole="header"
                accessibilityLabel={g + ', ' + items.length}
                style={{ flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: before ? 4 : 0 }}>
                <Text style={[{ flexShrink: 1, fontSize: 13, lineHeight: 18, color: headInk }, weight(800)]}>{g}</Text>
                <View
                  style={{
                    minHeight: 22,
                    minWidth: 22,
                    paddingHorizontal: 6,
                    borderRadius: 11,
                    backgroundColor: C.dangerBg,
                    alignItems: 'center',
                    justifyContent: 'center',
                  }}>
                  <Text style={[{ fontSize: 12, lineHeight: 17, color: C.danger }, weight(800)]}>{String(items.length)}</Text>
                </View>
              </View>
            ) : (
              <Text accessibilityRole="header" style={[{ fontSize: 13, lineHeight: 18, color: headInk, marginTop: before ? 4 : 0 }, weight(800)]}>
                {g + ' · ' + items.length}
              </Text>
            )}
            {items.map((t, i) => {
              const edge = t.priority === 'High' || g === 'Overdue' ? C.danger : g === 'Today' ? C.warn : null;
              const form = taskFormOf(t);
              const shop = nameOf(t.customerId) || (t.customerId ? '' : 'No shop');
              const from = t.campaignId
                ? 'Campaign'
                : t.assignerId && t.assignerId !== me
                  ? 'From the office'
                  : !t.sourceType && t.deviceId !== 'server'
                    ? 'Added by you'
                    : '';
              /* A heading of "Later" says nothing a man planning a week can
                 use, so anything past tomorrow prints its own date instead of
                 repeating the bucket's name. */
              const due =
                g === 'Overdue'
                  ? 'Overdue by ' + plural(daysSince(t.dueDate, today) ?? 0, 'day')
                  : g === 'This week' || g === 'Later'
                    ? dmy(t.dueDate)
                    : g;
              const action =
                t.sourceType === 'lead_validation' && t.customerId
                  ? 'call'
                  : t.sourceType === 'requirement_visit' && t.customerId
                    ? 'shop'
                    : null;
              const roomy = Boolean(t.description || form.length || action || g === 'Overdue');
              const doneLabel = form.length ? 'Answer' : 'Done';
              const buttons = (
                <>
                  <Pressable
                    onPress={() => openSnooze(t)}
                    accessibilityRole="button"
                    accessibilityLabel="Snooze"
                    accessibilityHint="Move this task to another day"
                    style={({ pressed }) => ({
                      width: 48,
                      height: 48,
                      borderRadius: 24,
                      backgroundColor: pressed ? C.hairline : C.canvas,
                      alignItems: 'center',
                      justifyContent: 'center',
                    })}>
                    <Icon name="forward" size={18} color={C.ink} strokeWidth={2} />
                  </Pressable>
                  <Pressable
                    onPress={() => openDone(t)}
                    accessibilityRole="button"
                    accessibilityLabel={doneLabel}
                    style={({ pressed }) => ({
                      minHeight: 48,
                      paddingVertical: 6,
                      minWidth: 48,
                      paddingHorizontal: form.length ? 18 : 0,
                      borderRadius: 24,
                      backgroundColor: C.primary,
                      alignItems: 'center',
                      justifyContent: 'center',
                      opacity: pressed ? 0.88 : 1,
                    })}>
                    {form.length ? (
                      <Text style={[{ fontSize: 14, lineHeight: 20, color: '#FFFFFF' }, weight(700)]}>Answer</Text>
                    ) : (
                      <Icon name="tick" size={18} color="#FFFFFF" strokeWidth={2.4} />
                    )}
                  </Pressable>
                </>
              );
              const meta = [shop, from].filter(Boolean);
              /* Swiping left is a SHORTCUT to the Done button on the row,
                 and opens the same sheet: a closed task has to say how. */
              return (
                <Stagger key={t.id} index={before + i}>
                  <SwipeRow
                    /* The "Done" toast already buzzes. */
                    buzz={false}
                    right={{ label: doneLabel, color: C.success, run: () => openDone(t) }}
                    style={{ borderRadius: 20, overflow: 'hidden' }}>
                    <View
                      accessible={false}
                      style={{
                        backgroundColor: C.surface,
                        borderRadius: 20,
                        paddingHorizontal: 16,
                        paddingVertical: 14,
                        overflow: 'hidden',
                      }}>
                      {edge ? (
                        <View style={{ position: 'absolute', left: 0, top: 0, bottom: 0, width: 4, backgroundColor: edge }} />
                      ) : null}
                      <View style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 8 }}>
                        <Text style={[{ flex: 1, minWidth: 0, fontSize: 15, lineHeight: 20, color: C.ink }, weight(700)]}>
                          {t.title}
                        </Text>
                        {t.priority === 'High' ? (
                          <View
                            accessible
                            accessibilityRole="image"
                            accessibilityLabel="High priority"
                            style={{
                              minHeight: 24,
                              paddingVertical: 3,
                              paddingHorizontal: 8,
                              borderRadius: 12,
                              backgroundColor: C.dangerBg,
                              alignItems: 'center',
                              justifyContent: 'center',
                            }}>
                            <Text style={[{ fontSize: 11, color: C.danger }, weight(800)]}>HIGH</Text>
                          </View>
                        ) : null}
                      </View>

                      {roomy ? (
                        <>
                          {/* The shop, or — for a task that belongs to none — who
                              set it, so the caption line is never left blank. */}
                          <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 10, marginTop: 4 }}>
                            {shop ? (
                              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
                                {t.customerId ? <Icon name="shop" size={12} color={C.muted} strokeWidth={2} /> : null}
                                <Text style={[{ flexShrink: 1, fontSize: 12, lineHeight: 17, color: t.customerId ? C.muted : C.faint }, weight(600)]}>{shop}</Text>
                              </View>
                            ) : null}
                            {from ? (
                              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
                                <OfficeGlyph />
                                <Text style={[{ flexShrink: 1, fontSize: 12, lineHeight: 17, color: C.muted }, weight(600)]}>{from}</Text>
                              </View>
                            ) : null}
                          </View>
                          {/* What the office wrote is the half of the task that says
                              what to do — a refusal's reason, a manager's
                              instruction. It was stored and never drawn. */}
                          {t.description ? (
                            <Text style={{ fontSize: 13, lineHeight: 18, color: C.body, marginTop: 8 }}>{t.description}</Text>
                          ) : null}
                          {/* A task with a form says how much it asks before he
                              opens it, so "two questions" and "fifteen questions
                              and four photos" are not the same tap. */}
                          {form.length ? (
                            <View
                              accessible
                              accessibilityLabel={formLine(form)}
                              style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: 8 }}>
                              {formLine(form)
                                .split(' · ')
                                .map((part) => (
                                  <Pill key={part} text={part} bg={C.primaryTint} fg={C.primaryDeep} height={28} />
                                ))}
                            </View>
                          ) : null}
                          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: 12 }}>
                            {/* A task that ASKS for something specific opens the screen
                                that answers it. Without this the office raises a
                                validation call and the salesman reads a title with
                                nowhere to go — which is how a workflow becomes a list
                                of sentences people tick off without doing. */}
                            {action === 'call' ? (
                              <Pressable
                                onPress={() => router.push(`/validate?id=${t.customerId}&taskId=${t.id}&from=tasks`)}
                                accessibilityRole="button"
                                accessibilityLabel="Call now"
                                style={({ pressed }) => ({
                                  minHeight: 48,
                                  paddingVertical: 6,
                                  paddingHorizontal: 14,
                                  borderRadius: 24,
                                  backgroundColor: C.navy,
                                  flexDirection: 'row',
                                  alignItems: 'center',
                                  gap: 6,
                                  opacity: pressed ? 0.88 : 1,
                                })}>
                                <Icon name="call" size={16} color={C.lime} strokeWidth={2.2} />
                                <Text style={[{ flexShrink: 1, fontSize: 14, lineHeight: 20, color: '#FFFFFF' }, weight(700)]}>Call now</Text>
                              </Pressable>
                            ) : null}
                            {action === 'shop' ? (
                              <Pressable
                                onPress={() => {
                                  set({ custId: t.customerId ?? undefined, pTab: 0 });
                                  router.push('/customer');
                                }}
                                accessibilityRole="button"
                                accessibilityLabel="Open shop"
                                style={({ pressed }) => ({
                                  minHeight: 48,
                                  paddingVertical: 6,
                                  paddingHorizontal: 14,
                                  borderRadius: 24,
                                  backgroundColor: pressed ? C.hairline : C.canvas,
                                  alignItems: 'center',
                                  justifyContent: 'center',
                                })}>
                                <Text style={[{ fontSize: 14, lineHeight: 20, color: C.ink }, weight(700)]}>Open shop</Text>
                              </Pressable>
                            ) : null}
                            <View
                              accessible
                              accessibilityLabel={due}
                              style={{
                                flex: 1,
                                flexDirection: 'row',
                                alignItems: 'center',
                                justifyContent: action ? 'flex-end' : 'flex-start',
                                gap: 4,
                              }}>
                              {g === 'Overdue' ? (
                                <>
                                  <Icon name="clock" size={14} color={C.danger} strokeWidth={2.2} />
                                  <Text style={[{ flexShrink: 1, fontSize: 13, lineHeight: 18, color: C.danger }, weight(700)]}>
                                    {plural(daysSince(t.dueDate, today) ?? 0, 'day') + ' late'}
                                  </Text>
                                </>
                              ) : g === 'This week' || g === 'Later' ? (
                                <>
                                  <Icon name="cal" size={13} color={C.muted} strokeWidth={2} />
                                  <Text style={[{ flexShrink: 1, fontSize: 12, lineHeight: 17, color: C.muted }, weight(700)]}>{due}</Text>
                                </>
                              ) : null}
                            </View>
                            {buttons}
                          </View>
                        </>
                      ) : (
                        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: 4 }}>
                          <Text
                            accessibilityLabel={[...meta, due].join(', ')}
                            style={[{ flex: 1, minWidth: 0, fontSize: 12, lineHeight: 17, color: t.customerId || from ? C.muted : C.faint }, weight(600)]}>
                            {[...meta, g === 'Later' || g === 'This week' ? due : ''].filter(Boolean).join(' · ')}
                          </Text>
                          {buttons}
                        </View>
                      )}
                    </View>
                  </SwipeRow>
                </Stagger>
              );
            })}
          </React.Fragment>
        );
      })}

      {sheets}
    </AppFrame>
  );
}

function OfficeGlyph() {
  return (
    <Svg width={12} height={12} viewBox="0 0 24 24" fill="none">
      <Path d="M4 21V5l8-2 8 2v16M9 21v-4h6v4" stroke={C.muted} strokeWidth={2} strokeLinejoin="round" />
    </Svg>
  );
}
