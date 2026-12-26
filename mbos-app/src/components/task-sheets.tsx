import React from 'react';
import { View, Pressable, Text } from 'react-native';
import Svg, { Path } from 'react-native-svg';
import { Input } from './ui/primitives';
import { SheetActions } from './ui/v3';
import { Icon } from './ui/Icon';
import { feedback } from './ui/feedback';
import { BottomSheet, Calendar } from './ui/overlays';
import { VoiceField } from './ui/dictate';
import { animateLayoutFor } from './ui/motion';
import { takePhoto } from '../native/capture';
import { discardQueuedMedia } from '../sync/media';
import { getConfig } from '../data/config';
import { color as C, weight } from '../theme/tokens';
import {
  completeTask,
  dropTaskDraft,
  loadTaskDraft,
  saveTaskDraft,
  snoozeTarget,
  snoozeTask,
  taskFormForShop,
  taskFormOf,
  type Task,
} from '../data/tasks';
import { TaskFormFields } from './task-form';
import { cleanTaskAnswers, taskAnswerProblems, taskAnswersNote, type TaskAnswers } from '../engines/task-form';
import { dmy } from '../lib/format';
import { useStore } from '../state/store';

/**
 * The "Mark as done" and "Move to another day" sheets, shared by Tasks and
 * To-dos so the two pages cannot ask different things to close one row.
 */
export function useTaskSheets({
  today,
  count,
  reload,
}: {
  today: string;
  /** How many rows are on the screen, for the layout animation. */
  count: number;
  reload: (animate?: boolean) => unknown;
}) {
  const notify = useStore((s) => s.notify);
  /* DONE ASKS HOW. See `completeTask` — the office refuses a closed task with
     nothing said about it, so the note is asked here, at the one moment the
     salesman still remembers what he did. */
  const [closing, setClosing] = React.useState<Task | null>(null);
  const [doneNote, setDoneNote] = React.useState('');
  const [donePhoto, setDonePhoto] = React.useState<string | null>(null);
  const [doneErr, setDoneErr] = React.useState<string | null>(null);
  const [doneBusy, setDoneBusy] = React.useState(false);
  /* A task the office attached a form to is answered by the form. The
     answers are kept as a draft as they are given, so a form left half done
     opens where he left it. */
  const [answers, setAnswers] = React.useState<TaskAnswers>({});
  const [answerErrs, setAnswerErrs] = React.useState<Map<string, string>>(new Map());
  /* The form as he answers it on this shop — linked questions show what the
     customer record holds, and a question about every contact is asked once
     per person. */
  const closingForm = React.useMemo(() => (closing ? taskFormForShop(closing).fields : []), [closing]);
  const doneLock = React.useRef(false);
  const [noteRequired, setNoteRequired] = React.useState(true);
  React.useEffect(() => {
    void getConfig<boolean>('mbos.tasks.requireCompletionNote', true)
      .then((v) => setNoteRequired(v !== false))
      .catch(() => setNoteRequired(true));
  }, []);

  const [snoozing, setSnoozing] = React.useState<Task | null>(null);
  const [snoozeTo, setSnoozeTo] = React.useState('');
  const [snoozeWhy, setSnoozeWhy] = React.useState('');
  const [snoozeErr, setSnoozeErr] = React.useState<string | null>(null);

  const openDone = (t: Task) => {
    setClosing(t);
    setDoneNote('');
    setDonePhoto(null);
    setDoneErr(null);
    setAnswerErrs(new Map());
    setAnswers({});
    if (taskFormOf(t).length) void loadTaskDraft(t).then(setAnswers).catch(() => undefined);
  };

  const changeAnswers = (next: TaskAnswers) => {
    setAnswers(next);
    setAnswerErrs(new Map());
    setDoneErr(null);
    if (closing) void saveTaskDraft(closing.id, next).catch(() => undefined);
  };

  const closeDone = () => {
    /* A photograph taken for a task that was then not closed belongs to
       nothing — drop it rather than let it upload as an orphan. */
    if (donePhoto) void discardQueuedMedia(donePhoto).catch(() => undefined);
    setClosing(null);
  };

  const addDonePhoto = async () => {
    if (!closing) return;
    const shot = await takePhoto({ parentType: 'task', parentId: closing.id, kind: 'task_proof' });
    if (!shot.ok) {
      if (shot.reason !== 'cancelled') setDoneErr(shot.reason);
      return;
    }
    if (donePhoto) void discardQueuedMedia(donePhoto).catch(() => undefined);
    setDonePhoto(shot.mediaId);
    setDoneErr(null);
  };

  /* The row leaves once the write has landed, not before: a local SQLite
     write is instant, and a row that vanished on a write that then threw
     would come back with nothing on the screen saying why. */
  const markDone = async () => {
    const t = closing;
    if (!t || doneLock.current) return;
    const form = taskFormForShop(t).fields;
    let responses: TaskAnswers | null = null;
    let note = doneNote;
    if (form.length) {
      const problems = taskAnswerProblems(form, answers);
      if (problems.length) {
        setAnswerErrs(new Map(problems.map((p) => [p.fieldId, p.message])));
        setDoneErr(problems.length === 1 ? 'One answer is still needed.' : problems.length + ' answers are still needed.');
        return;
      }
      responses = cleanTaskAnswers(form, answers);
      /* The answers are the "how"; a note he adds goes on top of them. */
      const summary = taskAnswersNote(form, responses);
      note = [doneNote.trim(), summary].filter(Boolean).join('\n');
    } else if (noteRequired && !doneNote.trim()) {
      setDoneErr('Say what you did. Your manager reads this.');
      return;
    }
    doneLock.current = true;
    setDoneBusy(true);
    try {
      await completeTask(t.id, { note, photoId: donePhoto, responses });
      if (responses) void dropTaskDraft(t.id);
      animateLayoutFor(count);
      setClosing(null);
      notify('Done · ' + t.title);
    } catch (e) {
      setDoneErr(e instanceof Error && e.message ? e.message : 'Could not save. Try again.');
    } finally {
      doneLock.current = false;
      setDoneBusy(false);
      reload();
    }
  };

  const openSnooze = (t: Task) => {
    setSnoozing(t);
    setSnoozeTo(snoozeTarget(t.dueDate, today, 1));
    setSnoozeWhy('');
    setSnoozeErr(null);
  };

  const saveSnooze = async () => {
    const t = snoozing;
    if (!t) return;
    const why = snoozeWhy.trim();
    if (!why) return setSnoozeErr('Say why it is moving. Three moves is a story your manager needs.');
    if (!snoozeTo) return setSnoozeErr('Pick the day it moves to.');
    try {
      /* Both halves are kept: the new day and the reason for it, appended
         rather than replaced, because three snoozes is the story. */
      await snoozeTask(t.id, snoozeTo, why);
      setSnoozing(null);
      reload(true);
      notify('Moved to ' + dmy(snoozeTo));
    } catch (e) {
      setSnoozeErr(e instanceof Error && e.message ? e.message : 'Could not save. Try again.');
    }
  };

  const sheets = (
    <>
      <BottomSheet open={closing !== null} onClose={closeDone} scroll>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
          <View
            style={{
              width: 44,
              height: 44,
              borderRadius: 22,
              backgroundColor: closingForm.length ? C.primaryTint : C.successBg,
              alignItems: 'center',
              justifyContent: 'center',
            }}>
            {closingForm.length ? (
              <ClipboardGlyph />
            ) : (
              <Icon name="tick" size={22} color={C.success} strokeWidth={2.2} />
            )}
          </View>
          <View style={{ flex: 1, minWidth: 0 }}>
            <Text accessibilityRole="header" style={[{ fontSize: 20, lineHeight: 25, color: C.ink }, weight(800)]}>
              {closingForm.length ? 'Answer and finish' : 'Mark as done'}
            </Text>
            {closing ? <Text style={{ marginTop: 4, fontSize: 12, lineHeight: 17, color: C.muted }}>{closing.title}</Text> : null}
          </View>
        </View>
        {closing?.description && closingForm.length ? (
          <Text style={{ fontSize: 13, lineHeight: 18, color: C.body, marginTop: 8 }}>{closing.description}</Text>
        ) : null}
        {closing && closingForm.length ? (
          <View style={{ marginTop: 14 }}>
            <TaskFormFields
              taskId={closing.id}
              fields={closingForm}
              answers={answers}
              onChange={changeAnswers}
              problems={answerErrs}
            />
          </View>
        ) : null}
        <Text
          accessibilityLabel={closingForm.length ? 'Anything else (optional)' : noteRequired ? 'What you did · needed' : 'What you did'}
          style={[{ fontSize: 13, lineHeight: 18, color: C.ink, marginTop: 14 }, weight(700)]}>
          {closingForm.length ? 'Anything else' : 'What you did'}
          {closingForm.length ? (
            <Text style={[{ color: C.faint }, weight(500)]}>{' optional'}</Text>
          ) : noteRequired ? (
            <Text style={{ color: C.danger }}>{' *'}</Text>
          ) : null}
        </Text>
        <VoiceField
          value={doneNote}
          onChangeText={(v) => {
            setDoneNote(v);
            setDoneErr(null);
          }}
          placeholder={closingForm.length ? 'Anything the questions did not ask.' : 'Gave them the new rate list. They will order next week.'}
          multiline
          maxLength={2000}
          style={[WASH, { borderRadius: 20, minHeight: closingForm.length ? 64 : 88, marginTop: 6, paddingVertical: 12 }]}
        />
        {closingForm.length ? null : (
          <Pressable
            onPress={() => void addDonePhoto()}
            accessibilityRole="button"
            accessibilityLabel={donePhoto ? 'Photo added. Take it again' : 'Add a photo (optional)'}
            style={({ pressed }) => ({
              marginTop: 10,
              minHeight: 48,
              paddingVertical: 8,
              borderRadius: 24,
              borderWidth: 1.5,
              borderStyle: 'dashed',
              borderColor: donePhoto ? C.success : '#B9A6FF',
              backgroundColor: donePhoto ? C.successBg : pressed ? C.primaryTint : '#F7F4FF',
              flexDirection: 'row',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 8,
            })}>
            <Icon name={donePhoto ? 'tick' : 'camera'} size={18} color={donePhoto ? C.success : C.primaryDeep} strokeWidth={2} />
            <Text style={[{ flexShrink: 1, fontSize: 14, lineHeight: 20, color: donePhoto ? C.success : C.primaryDeep }, weight(700)]}>
              {donePhoto ? 'Photo added · take it again' : 'Photo · optional'}
            </Text>
          </Pressable>
        )}
        {closingForm.length ? (
          <View
            accessible
            accessibilityLabel="Your answers are kept on the phone if you close this — finish later."
            style={{ flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: 8 }}>
            <SaveGlyph />
            <Text style={{ flex: 1, fontSize: 12, lineHeight: 17, color: C.muted }}>Answers kept on the phone if you close · finish later</Text>
          </View>
        ) : null}
        {doneErr ? <ErrBox text={doneErr} /> : null}
        <SheetActions
          onCancel={closeDone}
          label={doneBusy ? 'Saving…' : closingForm.length ? 'Submit' : 'Done'}
          busy={doneBusy}
          onPress={() => void markDone()}
        />
      </BottomSheet>

      <BottomSheet open={snoozing !== null} onClose={() => setSnoozing(null)} scroll>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
          <View
            style={{ width: 44, height: 44, borderRadius: 22, backgroundColor: C.warnBg, alignItems: 'center', justifyContent: 'center' }}>
            <Icon name="forward" size={22} color={C.warnInk} strokeWidth={2} />
          </View>
          <View style={{ flex: 1, minWidth: 0 }}>
            <Text accessibilityRole="header" style={[{ fontSize: 20, lineHeight: 25, color: C.ink }, weight(800)]}>
              Move to another day
            </Text>
            {snoozing ? <Text style={{ marginTop: 4, fontSize: 12, lineHeight: 17, color: C.muted }}>{snoozing.title}</Text> : null}
          </View>
        </View>
        {snoozing ? (
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: 14 }}>
            {(
              [
                { n: 1, label: '+1 day', a11y: 'Next day' },
                { n: 7, label: '+1 week', a11y: 'A week later' },
              ] as const
            ).map((o) => {
              const d = snoozeTarget(snoozing.dueDate, today, o.n);
              const on = snoozeTo === d;
              return (
                <Pressable
                  key={o.n}
                  onPress={() => {
                    if (!on) feedback('select');
                    setSnoozeTo(d);
                  }}
                  accessibilityRole="radio"
                  accessibilityState={{ checked: on }}
                  accessibilityLabel={o.a11y}
                  hitSlop={{ top: 4, bottom: 4 }}
                  style={{
                    minHeight: 40,
                    paddingVertical: 6,
                    paddingHorizontal: 16,
                    borderRadius: 20,
                    backgroundColor: on ? C.navy : C.canvas,
                    alignItems: 'center',
                    justifyContent: 'center',
                  }}>
                  <Text style={[{ fontSize: 13, lineHeight: 18, color: on ? '#FFFFFF' : C.ink }, weight(700)]}>{o.label}</Text>
                </Pressable>
              );
            })}
            <Text
              accessibilityLabel={snoozeTo ? 'Moves to ' + dmy(snoozeTo) : undefined}
              style={[{ flex: 1, textAlign: 'right', fontSize: 14, lineHeight: 20, color: C.ink }, weight(700)]}>
              {snoozeTo ? '→ ' + dmy(snoozeTo) : ''}
            </Text>
          </View>
        ) : null}
        <View style={{ marginTop: 12 }}>
          <Calendar
            selected={snoozeTo}
            onPick={(d) => {
              setSnoozeTo(d);
              setSnoozeErr(null);
            }}
            disabledReason={(d) =>
              snoozing && d <= (snoozing.dueDate > today ? snoozing.dueDate : today)
                ? 'Pick a day after ' + dmy(snoozing.dueDate > today ? snoozing.dueDate : today) + '.'
                : null
            }
          />
        </View>
        <Text accessibilityLabel="Why · needed" style={[{ fontSize: 13, lineHeight: 18, color: C.ink, marginTop: 12 }, weight(700)]}>
          Why
          <Text style={{ color: C.danger }}>{' · needed'}</Text>
        </Text>
        <Input
          value={snoozeWhy}
          onChangeText={(v) => {
            setSnoozeWhy(v);
            setSnoozeErr(null);
          }}
          accessibilityLabel="Why it is moving"
          placeholder="Shop was closed today"
          style={[WASH, { marginTop: 6 }]}
        />
        {snoozeErr ? (
          <Text style={[{ fontSize: 12, lineHeight: 17, color: C.danger, marginTop: 6 }, weight(600)]}>{snoozeErr}</Text>
        ) : null}
        <SheetActions onCancel={() => setSnoozing(null)} label="Move it" onPress={() => void saveSnooze()} />
      </BottomSheet>
    </>
  );

  return { openDone, openSnooze, sheets };
}

/** The wash pill a typed answer goes into on these sheets. */
const WASH = { backgroundColor: C.canvas, borderWidth: 0, borderRadius: 24, minHeight: 48, fontSize: 15, paddingHorizontal: 16 } as const;

/** The red line a sheet refuses with. */
function ErrBox({ text }: { text: string }) {
  return (
    <View style={{ marginTop: 10, backgroundColor: C.dangerBg, borderRadius: 16, paddingHorizontal: 14, paddingVertical: 10 }}>
      <Text style={[{ fontSize: 13, lineHeight: 18, color: C.danger }, weight(600)]}>{text}</Text>
    </View>
  );
}

function ClipboardGlyph() {
  return (
    <Svg width={22} height={22} viewBox="0 0 24 24" fill="none">
      <Path d="M9 4h6v3H9zM6 6h12v15H6zM9 12l2 2 4-4" stroke={C.primaryDeep} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
    </Svg>
  );
}

function SaveGlyph() {
  return (
    <Svg width={14} height={14} viewBox="0 0 24 24" fill="none">
      <Path d="M5 5h11l3 3v11H5zM8 5v5h7V5" stroke={C.success} strokeWidth={2} strokeLinejoin="round" />
    </Svg>
  );
}
