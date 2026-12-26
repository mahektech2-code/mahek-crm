import React from 'react';
import { Linking, Pressable, Text, View } from 'react-native';
import { router, useFocusEffect, useLocalSearchParams } from 'expo-router';
import { AppFrame, useCameFrom } from '../src/components/shell/AppFrame';
import { HERO } from '../src/components/shell/Chrome';
import { Input } from '../src/components/ui/primitives';
import { PillButton, SheetActions } from '../src/components/ui/v3';
import { Icon } from '../src/components/ui/Icon';
import { BottomSheet, Calendar } from '../src/components/ui/overlays';
import { VoiceField } from '../src/components/ui/dictate';
import { Stagger, SwipeRow, animateLayoutFor } from '../src/components/ui/motion';
import { useTaskSheets } from '../src/components/task-sheets';
import { color as C, weight } from '../src/theme/tokens';
import { listDoneSince, listOpenTasks, type Task } from '../src/data/tasks';
import {
  addTodo,
  deleteTodo,
  editTodo,
  listTodos,
  setTodoDone,
  sweepTodos,
  todoShops,
  type Todo,
  type TodoShop,
} from '../src/data/todos';
import {
  ACTION_LABEL,
  actionFor,
  doFirst,
  dueText,
  tabFor,
  TAB_LABEL,
  TABS,
  todoCategory,
  type Side,
  type TodoTab,
} from '../src/engines/todo-split';
import { openMaps } from '../src/lib/messaging';
import { dmy, isoDate, todayIst } from '../src/lib/format';
import { useStore } from '../src/state/store';

/**
 * TO-DOS: what MahekOne raised by itself, split into Customer and Lead, and the
 * reminders he writes for himself under Mine.
 *
 * The automatic rows are still tasks at the office — closing one asks the same
 * note and counts the same way. Only Mine is private. See `engines/todo-split`.
 */

type View_ = Side | 'mine';

const startOfToday = () => new Date(todayIst() + 'T00:00:00').getTime();

export default function TodosScreen() {
  const back = useCameFrom('more');
  const notify = useStore((s) => s.notify);
  const set = useStore((s) => s.set);
  const params = useLocalSearchParams<{ add?: string }>();

  const [view, setView] = React.useState<View_>('customer');
  const [tab, setTab] = React.useState<TodoTab>('call');
  const [open, setOpen] = React.useState<Task[]>([]);
  const [done, setDone] = React.useState<Task[]>([]);
  const [mine, setMine] = React.useState<Todo[]>([]);
  const [shops, setShops] = React.useState<Map<string, TodoShop>>(new Map());
  const [today, setToday] = React.useState(todayIst);

  const load = React.useCallback((animate?: boolean) => {
    let live = true;
    void (async () => {
      await sweepTodos().catch(() => undefined);
      const [tasks, closed, own] = await Promise.all([listOpenTasks(), listDoneSince(startOfToday()), listTodos()]);
      const autos = tasks.filter((t) => todoCategory(t) !== null);
      const closedAutos = closed.filter((t) => todoCategory(t) !== null);
      const found = await todoShops([...autos, ...closedAutos].map((t) => t.customerId ?? ''));
      if (!live) return;
      if (animate === true) animateLayoutFor(autos.length);
      setOpen(autos);
      setDone(closedAutos);
      setMine(own);
      setShops(found);
    })();
    return () => {
      live = false;
    };
  }, []);

  const pullSeq = useStore((s) => s.pullSeq);
  useFocusEffect(
    React.useCallback(() => {
      void pullSeq;
      setToday(todayIst());
      return load();
    }, [load, pullSeq]),
  );

  const { openDone, openSnooze, sheets } = useTaskSheets({ today, count: open.length, reload: load });

  /* ---- his own reminders ---- */
  const [editing, setEditing] = React.useState<Todo | 'new' | null>(null);
  const [title, setTitle] = React.useState('');
  const [due, setDue] = React.useState<string | null>(null);
  const [picking, setPicking] = React.useState(false);
  const [titleErr, setTitleErr] = React.useState(false);

  const openSheet = React.useCallback((t: Todo | 'new') => {
    setEditing(t);
    setTitle(t === 'new' ? '' : t.title);
    setDue(t === 'new' ? null : t.dueDate);
    setPicking(false);
    setTitleErr(false);
  }, []);

  /* "Add to-do" on the + sheet lands on Mine with the box already open. */
  React.useEffect(() => {
    if (params.add !== '1') return;
    setView('mine');
    openSheet('new');
  }, [params.add, openSheet]);

  const saveOwn = async () => {
    if (!title.trim()) return setTitleErr(true);
    if (editing === 'new') await addTodo(title, due);
    else if (editing) await editTodo(editing, title, due);
    setEditing(null);
    load(true);
    notify(editing === 'new' ? 'To-do added' : 'Saved');
  };

  const tick = async (t: Todo) => {
    await setTodoDone(t, t.status !== 'done');
    load(true);
  };

  const remove = async (t: Todo) => {
    await deleteTodo(t);
    setEditing(null);
    load(true);
    notify('Deleted');
  };

  /* ---- the automatic ones ---- */
  const sideOf = (t: Task): Side => (shops.get(t.customerId ?? '')?.isLead ? 'lead' : 'customer');
  const tabOf = (t: Task) => tabFor(todoCategory(t)!, sideOf(t));
  const onSide = (side: Side) => open.filter((t) => sideOf(t) === side);
  const mineOpen = mine.filter((t) => t.status === 'open');
  const mineDone = mine.filter((t) => t.status === 'done');
  const rows = view === 'mine' ? [] : onSide(view).filter((t) => tabOf(t) === tab);
  const doneRows = view === 'mine' ? [] : done.filter((t) => sideOf(t) === view && tabOf(t) === tab);
  const urgent = view === 'mine' ? [] : doFirst(onSide(view), today);

  const pickView = (v: View_) => {
    setView(v);
    if (v !== 'mine' && !TABS[v].includes(tab)) setTab('call');
  };

  const openShop = (t: Task) => {
    const shop = shops.get(t.customerId ?? '');
    if (!t.customerId) return;
    if (shop?.isLead) return router.push(`/lead?id=${t.customerId}&from=todos`);
    set({ custId: t.customerId, pTab: 0 });
    router.push('/customer?from=todos');
  };

  const act = async (t: Task) => {
    const shop = shops.get(t.customerId ?? '');
    const action = actionFor(tabOf(t));
    /* The verification call has a form of its own, and only that form closes it. */
    if (action === 'call' && t.sourceType === 'lead_validation' && t.customerId) {
      return router.push(`/validate?id=${t.customerId}&taskId=${t.id}&from=todos`);
    }
    if (!shop) return notify('This shop is not on the phone.');
    if (action === 'call') {
      if (!shop.phone) return notify('No number saved for this shop.');
      return void Linking.openURL(`tel:${shop.phone.replace(/[^0-9+]/g, '')}`).catch(() => notify('This phone cannot make calls.'));
    }
    if (action === 'directions') {
      const out = await openMaps({ lat: shop.gpsLat, lng: shop.gpsLng, name: shop.name, city: shop.city });
      if (out.status !== 'opened') notify(out.reason, 'warn');
      return;
    }
    set({ custId: shop.id });
    router.push(action === 'payment' ? '/pay?from=customer&back=%2Ftodos' : '/order?from=customer&back=%2Ftodos');
  };

  const h = HERO.lavender;

  return (
    <AppFrame
      chipsBelowTitle
      title="To-dos"
      activeTab={null}
      onBack={back.go}
      showTitle={false}
      hero={
        <View style={{ marginTop: 16, gap: 12 }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
            <Text accessibilityRole="header" style={[{ flex: 1, fontSize: 26, lineHeight: 32, letterSpacing: -0.52, color: h.ink }, weight(800)]}>
              To-dos
            </Text>
            {view === 'mine' ? <PillButton label="Add" variant="primary" height={44} icon="add" onPress={() => openSheet('new')} /> : null}
          </View>
          <View accessibilityRole="tablist" style={{ flexDirection: 'row', gap: 4, padding: 4, borderRadius: 24, backgroundColor: C.surface }}>
            {(
              [
                ['customer', 'Customer', onSide('customer').length],
                ['lead', 'Lead', onSide('lead').length],
                ['mine', 'Mine', mineOpen.length],
              ] as const
            ).map(([k, label, n]) => (
              <Pressable
                key={k}
                onPress={() => pickView(k)}
                accessibilityRole="tab"
                accessibilityState={{ selected: view === k }}
                style={{ flex: 1, minHeight: 40, borderRadius: 20, alignItems: 'center', justifyContent: 'center', backgroundColor: view === k ? C.navy : 'transparent' }}>
                <Text style={[{ fontSize: 14, lineHeight: 20, color: view === k ? '#FFFFFF' : C.ink }, weight(700)]}>{`${label} · ${n}`}</Text>
              </Pressable>
            ))}
          </View>
        </View>
      }
      contentStyle={{ padding: 14, paddingTop: 16, paddingBottom: 24, gap: 10 }}>
      {view !== 'mine' ? (
        <>
          {urgent.length ? (
            <View style={{ backgroundColor: C.surface, borderRadius: 20, paddingHorizontal: 16, paddingVertical: 12, gap: 8 }}>
              <Text accessibilityRole="header" style={[{ fontSize: 13, lineHeight: 18, color: C.ink }, weight(800)]}>
                Do these first
              </Text>
              {urgent.map((t) => {
                const d = dueText(t.dueDate, today);
                return (
                  <View key={t.id} style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                    <Pressable onPress={() => openShop(t)} accessibilityRole="button" style={{ flex: 1, minWidth: 0 }}>
                      <Text numberOfLines={1} style={[{ fontSize: 14, lineHeight: 20, color: C.ink }, weight(700)]}>{t.title}</Text>
                      <Text style={[{ fontSize: 12, lineHeight: 17, color: d.tone === 'late' ? C.danger : C.warnInk }, weight(600)]}>
                        {[shops.get(t.customerId ?? '')?.name, d.text].filter(Boolean).join(' · ')}
                      </Text>
                    </Pressable>
                    <SmallButton label={ACTION_LABEL[actionFor(tabOf(t))]} onPress={() => void act(t)} />
                  </View>
                );
              })}
            </View>
          ) : null}

          <View accessibilityRole="tablist" style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
            {TABS[view].map((k) => {
              const on = tab === k;
              const n = onSide(view).filter((t) => tabOf(t) === k).length;
              return (
                <Pressable
                  key={k}
                  onPress={() => setTab(k)}
                  accessibilityRole="tab"
                  accessibilityState={{ selected: on }}
                  style={{ minHeight: 40, paddingHorizontal: 16, borderRadius: 20, justifyContent: 'center', backgroundColor: on ? C.primary : C.primaryTint }}>
                  <Text style={[{ fontSize: 13, lineHeight: 18, color: on ? '#FFFFFF' : C.primaryDeep }, weight(700)]}>{`${TAB_LABEL[k]} ${n}`}</Text>
                </Pressable>
              );
            })}
          </View>

          {rows.length === 0 ? <Empty title="Nothing here" line="Follow-ups the app raises show here on their day." /> : null}

          {rows.map((t, i) => {
            const d = dueText(t.dueDate, today);
            const edge = d.tone === 'late' ? C.danger : d.tone === 'today' ? C.warn : null;
            const ink = d.tone === 'late' ? C.danger : d.tone === 'today' ? C.warnInk : C.muted;
            const shop = shops.get(t.customerId ?? '');
            return (
              <Stagger key={t.id} index={i}>
                <SwipeRow buzz={false} right={{ label: 'Done', color: C.success, run: () => openDone(t) }} left={{ label: 'Move', color: C.warnInk, run: () => openSnooze(t) }} style={{ borderRadius: 20, overflow: 'hidden' }}>
                  <View style={{ backgroundColor: C.surface, borderRadius: 20, paddingHorizontal: 16, paddingVertical: 14, overflow: 'hidden' }}>
                    {edge ? <View style={{ position: 'absolute', left: 0, top: 0, bottom: 0, width: 4, backgroundColor: edge }} /> : null}
                    <Pressable onPress={() => openShop(t)} accessibilityRole="button">
                      <Text style={[{ fontSize: 15, lineHeight: 20, color: C.ink }, weight(700)]}>{t.title}</Text>
                      <Text numberOfLines={2} style={[{ fontSize: 12, lineHeight: 17, color: C.muted, marginTop: 2 }, weight(600)]}>
                        {[shop?.name, t.description].filter(Boolean).join(' · ')}
                      </Text>
                    </Pressable>
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: 10 }}>
                      <Text style={[{ flex: 1, fontSize: 13, lineHeight: 18, color: ink }, weight(700)]}>{d.text}</Text>
                      <SmallButton label={ACTION_LABEL[actionFor(tabOf(t))]} onPress={() => void act(t)} primary />
                      <Ring label="Done" onPress={() => openDone(t)} />
                    </View>
                  </View>
                </SwipeRow>
              </Stagger>
            );
          })}

          {doneRows.length ? (
            <>
              <Text accessibilityRole="header" style={[{ fontSize: 13, lineHeight: 18, color: C.muted, marginTop: 4 }, weight(800)]}>
                {`Done today · ${doneRows.length}`}
              </Text>
              {doneRows.map((t) => (
                <View key={t.id} style={{ backgroundColor: C.surface, borderRadius: 20, paddingHorizontal: 16, paddingVertical: 12, flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                  <Icon name="tick" size={18} color={C.success} strokeWidth={2.4} />
                  <View style={{ flex: 1, minWidth: 0 }}>
                    <Text style={[{ fontSize: 14, lineHeight: 20, color: C.muted, textDecorationLine: 'line-through' }, weight(600)]}>{t.title}</Text>
                    {t.completionNote ? <Text style={{ fontSize: 12, lineHeight: 17, color: C.success }}>{t.completionNote}</Text> : null}
                  </View>
                </View>
              ))}
            </>
          ) : null}
        </>
      ) : (
        <>
          <Text style={{ fontSize: 12, lineHeight: 17, color: C.muted }}>Only you see these. No score, no escalation.</Text>
          {mine.length === 0 ? <Empty title="No reminders yet" line="Write what you want to remember." /> : null}
          {[...mineOpen, ...mineDone].map((t) => {
            const isDone = t.status === 'done';
            const d = t.dueDate && !isDone ? dueText(t.dueDate, today) : null;
            return (
              <SwipeRow key={t.id} right={{ label: 'Delete', color: C.danger, run: () => void remove(t) }} style={{ borderRadius: 20, overflow: 'hidden' }}>
                <View style={{ backgroundColor: C.surface, borderRadius: 20, paddingHorizontal: 12, paddingVertical: 8, flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                  <Ring label={isDone ? 'Not done yet' : 'Done'} on={isDone} onPress={() => void tick(t)} />
                  <Pressable onPress={() => openSheet(t)} accessibilityRole="button" accessibilityHint="Edit" style={{ flex: 1, minWidth: 0, paddingVertical: 6 }}>
                    <Text style={[{ fontSize: 15, lineHeight: 20, color: isDone ? C.faint : C.ink, textDecorationLine: isDone ? 'line-through' : 'none' }, weight(600)]}>{t.title}</Text>
                    {d ? (
                      <Text style={[{ fontSize: 12, lineHeight: 17, color: d.tone === 'late' ? C.danger : d.tone === 'today' ? C.warnInk : C.muted }, weight(600)]}>
                        {d.tone === 'ahead' && d.text !== 'Tomorrow' ? dmy(t.dueDate!) : d.text}
                      </Text>
                    ) : null}
                  </Pressable>
                </View>
              </SwipeRow>
            );
          })}
        </>
      )}

      {sheets}

      <BottomSheet open={editing !== null} onClose={() => setEditing(null)} scroll>
        <Text accessibilityRole="header" style={[{ fontSize: 20, lineHeight: 25, color: C.ink }, weight(800)]}>
          {editing === 'new' ? 'New to-do' : 'Edit to-do'}
        </Text>
        <VoiceField
          value={title}
          onChangeText={(v) => {
            setTitle(v);
            setTitleErr(false);
          }}
          placeholder="Carry the new shade card tomorrow"
          multiline
          maxLength={300}
          style={[WASH, { borderRadius: 20, minHeight: 72, marginTop: 12, paddingVertical: 12 }]}
        />
        {titleErr ? <Text style={[{ fontSize: 12, lineHeight: 17, color: C.danger, marginTop: 6 }, weight(600)]}>Write the reminder.</Text> : null}
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 12 }}>
          {(
            [
              ['No date', null],
              ['Today', today],
              ['Tomorrow', nextDay(today)],
            ] as const
          ).map(([label, value]) => (
            <DayChip key={label} label={label} on={!picking && due === value} onPress={() => { setDue(value); setPicking(false); }} />
          ))}
          <DayChip
            label={due && due !== today && due !== nextDay(today) ? dmy(due) : 'Pick'}
            on={picking || Boolean(due && due !== today && due !== nextDay(today))}
            onPress={() => setPicking((v) => !v)}
          />
        </View>
        {picking ? (
          <View style={{ marginTop: 10 }}>
            <Calendar
              selected={due ?? ''}
              onPick={(v) => {
                setDue(v);
                setPicking(false);
              }}
              disabledReason={(v) => (v < today ? 'Pick today or later.' : null)}
            />
          </View>
        ) : null}
        {editing && editing !== 'new' ? (
          <Pressable onPress={() => void remove(editing)} accessibilityRole="button" style={{ minHeight: 48, justifyContent: 'center', alignSelf: 'flex-start' }}>
            <Text style={[{ fontSize: 14, lineHeight: 20, color: C.danger }, weight(700)]}>Delete this to-do</Text>
          </Pressable>
        ) : null}
        <SheetActions onCancel={() => setEditing(null)} label={editing === 'new' ? 'Add to-do' : 'Save'} onPress={() => void saveOwn()} />
      </BottomSheet>
    </AppFrame>
  );
}

const WASH = { backgroundColor: C.canvas, borderWidth: 0, borderRadius: 24, minHeight: 48, fontSize: 15, paddingHorizontal: 16 } as const;

function nextDay(today: string): string {
  const d = new Date(today + 'T00:00:00');
  d.setDate(d.getDate() + 1);
  return isoDate(d);
}

function Empty({ title, line }: { title: string; line: string }) {
  return (
    <View accessible style={{ backgroundColor: C.surface, borderRadius: 20, paddingHorizontal: 16, paddingVertical: 28, alignItems: 'center' }}>
      <Icon name="task" size={32} color={C.faint} strokeWidth={1.8} />
      <Text style={[{ fontSize: 17, lineHeight: 24, color: C.ink, marginTop: 6, textAlign: 'center' }, weight(800)]}>{title}</Text>
      <Text style={{ fontSize: 13, lineHeight: 18, color: C.muted, textAlign: 'center', marginTop: 4 }}>{line}</Text>
    </View>
  );
}

function SmallButton({ label, onPress, primary }: { label: string; onPress: () => void; primary?: boolean }) {
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      style={({ pressed }) => ({
        minHeight: 40,
        paddingHorizontal: 16,
        borderRadius: 20,
        justifyContent: 'center',
        backgroundColor: primary ? C.primary : C.primaryTint,
        opacity: pressed ? 0.88 : 1,
      })}>
      <Text style={[{ fontSize: 13, lineHeight: 18, color: primary ? '#FFFFFF' : C.primaryDeep }, weight(700)]}>{label}</Text>
    </Pressable>
  );
}

function Ring({ label, on, onPress }: { label: string; on?: boolean; onPress: () => void }) {
  return (
    <Pressable onPress={onPress} accessibilityRole="button" accessibilityLabel={label} style={{ width: 44, height: 44, alignItems: 'center', justifyContent: 'center' }}>
      <View style={{ width: 30, height: 30, borderRadius: 15, borderWidth: on ? 0 : 2, borderColor: C.border, backgroundColor: on ? C.success : 'transparent', alignItems: 'center', justifyContent: 'center' }}>
        <Icon name="tick" size={14} color={on ? '#FFFFFF' : C.faint} strokeWidth={2.6} />
      </View>
    </Pressable>
  );
}

function DayChip({ label, on, onPress }: { label: string; on: boolean; onPress: () => void }) {
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="radio"
      accessibilityState={{ checked: on }}
      style={{ minHeight: 40, paddingHorizontal: 16, borderRadius: 20, justifyContent: 'center', backgroundColor: on ? C.navy : C.canvas }}>
      <Text style={[{ fontSize: 13, lineHeight: 18, color: on ? '#FFFFFF' : C.ink }, weight(700)]}>{label}</Text>
    </Pressable>
  );
}
