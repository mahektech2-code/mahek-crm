import React from 'react';
import { Pressable, Text, TextInput, View } from 'react-native';
import { useLocalSearchParams } from 'expo-router';
import { AppFrame, useCameFrom } from '../src/components/shell/AppFrame';
import { PrimaryButton } from '../src/components/ui/primitives';
import { color as C, weight } from '../src/theme/tokens';
import { recordValidation } from '../src/data/validations';
import { getLead, type Lead } from '../src/data/leads';
import { useStore } from '../src/state/store';

/**
 * The Sales Manager's verification call for a direct or third-party lead — the
 * same questions, results and four decisions as the CRM's page. Approving makes
 * the lead Qualified; the GST check is compulsory before it.
 */

const OBJECTIONS = ['Price', 'Quality', 'Credit', 'Delivery / Service', 'Competitor', 'None'];
const READINESS = ['Ready for Trial', 'Ready for Commercial Discussion', 'Ready for Order Discussion'];
const RESULTS = ['Verified', 'Verified With Corrections', 'Follow-Up Required', 'Verification Failed'];
type Mode = null | 'return' | 'hold' | 'reject';

export default function LeadVerify() {
  const { id = '', taskId } = useLocalSearchParams<{ id?: string; taskId?: string }>();
  const back = useCameFrom('lead');
  const notify = useStore((s) => s.notify);
  const [lead, setLead] = React.useState<Lead | null>(null);
  const [visited, setVisited] = React.useState('');
  const [explained, setExplained] = React.useState('');
  const [impression, setImpression] = React.useState('');
  const [interested, setInterested] = React.useState('');
  const [objections, setObjections] = React.useState<string[]>([]);
  const [ready, setReady] = React.useState<string[]>([]);
  const [result, setResult] = React.useState('');
  const [mode, setMode] = React.useState<Mode>(null);
  const [note, setNote] = React.useState('');
  const [err, setErr] = React.useState<string | null>(null);
  const busy = React.useRef(false);

  React.useEffect(() => {
    let live = true;
    if (id) void getLead(id).then((l) => { if (live) setLead(l); });
    return () => { live = false; };
  }, [id]);

  /* The office refuses an approval while the number is unchecked, so say so here. */
  const gstWaiting = Boolean(lead?.gstin?.trim()) && !lead?.gstVerified;
  const toggle = (list: string[], v: string) => (list.includes(v) ? list.filter((x) => x !== v) : [...list, v]);
  const concern = (label: string) =>
    objections.length ? (objections.includes(label) ? 'Yes, a concern was raised' : 'No concern') : null;
  const readyFor = (label: string) => (ready.includes(label) ? 'Yes' : null);

  const send = async (verdict: 'confirmed' | 'pending' | 'on_hold' | 'not_qualified', reason: string | null, ret = false) => {
    if (busy.current) return;
    busy.current = true;
    const saved = await recordValidation({
      customerId: id,
      reached: true,
      salesmanVisited: visited || null,
      mahekExplained: explained || null,
      salesmanFeedback: impression.trim() || null,
      genuineInterest: interested || null,
      priceConcern: concern('Price'),
      qualityFeedback: concern('Quality'),
      creditConcern: concern('Credit'),
      dispatchFeedback: concern('Delivery / Service'),
      competitorConcern: concern('Competitor'),
      readyForTrial: readyFor('Ready for Trial'),
      readyForCommercial: readyFor('Ready for Commercial Discussion'),
      readyForOrder: readyFor('Ready for Order Discussion'),
      verdict,
      verdictReason: reason,
      notes: result || null,
      taskId: taskId ?? null,
      returnForCorrection: ret,
    });
    if (!saved.ok) {
      busy.current = false;
      return setErr(saved.message ?? 'Could not save. Try again.');
    }
    notify(verdict === 'confirmed' ? 'Approved · sending to office' : 'Saved · sending to office');
    back.go();
  };

  const approve = () => {
    if (!visited || !explained) return setErr('Say if the salesman visited, and if they explained Mahek properly.');
    if (interested !== 'Yes') return setErr('To approve, the customer must be interested. Otherwise use Return, Hold or Reject.');
    if (result !== 'Verified' && result !== 'Verified With Corrections') return setErr('To approve, the result must be Verified or Verified With Corrections.');
    void send('confirmed', null);
  };

  const decide = () => {
    if (!note.trim()) return setErr(mode === 'return' ? 'Write what has to be corrected.' : 'Write the reason.');
    void send(mode === 'reject' ? 'not_qualified' : mode === 'hold' ? 'on_hold' : 'pending', note.trim(), mode === 'return');
  };

  const open = (m: Mode, r?: string) => { setMode(m); setErr(null); setNote(''); if (r) setResult(r); };
  const action = (label: string, onPress: () => void, danger = false) => (
    <Pressable onPress={onPress} accessibilityRole="button"
      style={{ minHeight: 48, borderRadius: 24, alignItems: 'center', justifyContent: 'center', backgroundColor: danger ? C.dangerBg : C.surface }}>
      <Text style={[{ fontSize: 14, color: danger ? C.danger : C.ink }, weight(700)]}>{label}</Text>
    </Pressable>
  );

  return (
    <AppFrame title="Manager verification" activeTab={null} onBack={back.go} contentStyle={{ padding: 14, paddingBottom: 32, gap: 10 }}>
      <View style={card}>
        <Label>Customer summary</Label>
        <Text style={[{ fontSize: 16, color: C.ink }, weight(700)]}>{lead?.company?.trim() || lead?.name || 'Lead'}</Text>
        <Text style={[{ fontSize: 13, color: C.muted }, weight(400)]}>{[lead?.name, lead?.mobile, lead?.city].filter(Boolean).join(' · ')}</Text>
      </View>

      <View style={card}>
        <Label>GST number</Label>
        <Text style={[{ fontSize: 12, color: C.muted }, weight(400)]}>The GST number must be checked in the CRM before this lead can be approved. If it is not, the office will refuse the approval and tell you.</Text>
      </View>

      <View style={card}>
        <Label>Did the Salesman visit?</Label>
        <Chips options={['Yes', 'No']} on={(o) => o === visited} pick={setVisited} />
        <Label>Did the Salesman explain Mahek properly?</Label>
        <Chips options={['Yes', 'No']} on={(o) => o === explained} pick={setExplained} />
        <Label>Customer&apos;s impression of the Salesman</Label>
        <TextInput value={impression} onChangeText={setImpression} placeholder="Optional" placeholderTextColor={C.faint} style={[box, weight(400)]} />
        <Label>Is the customer genuinely interested?</Label>
        <Chips options={['Yes', 'No', 'Follow-up Required']} on={(o) => o === interested} pick={setInterested} />
        <Label>Objections</Label>
        <Chips options={OBJECTIONS} on={(o) => objections.includes(o)}
          pick={(o) => setObjections(o === 'None' ? (objections.includes('None') ? [] : ['None']) : toggle(objections.filter((x) => x !== 'None'), o))} />
        <Label>Readiness</Label>
        <Chips options={READINESS} on={(o) => ready.includes(o)} pick={(o) => setReady(toggle(ready, o))} />
        <Label>Verification result</Label>
        <Chips options={RESULTS} on={(o) => o === result} pick={setResult} />
      </View>

      {mode ? (
        <View style={card}>
          <Label>{mode === 'return' ? 'What should the employee correct?' : 'Reason'}</Label>
          <TextInput value={note} onChangeText={(v) => { setNote(v); setErr(null); }} multiline placeholderTextColor={C.faint}
            style={[box, { minHeight: 90, paddingTop: 12, textAlignVertical: 'top' }, weight(400)]} />
          {action(mode === 'return' ? 'Send back to employee' : mode === 'hold' ? 'Put on hold' : 'Reject lead', decide, mode === 'reject')}
          {action('Cancel', () => setMode(null))}
        </View>
      ) : null}

      {err ? <Text style={[{ fontSize: 13, color: C.danger, paddingHorizontal: 6 }, weight(600)]}>{err}</Text> : null}

      <PrimaryButton label={gstWaiting ? 'GST not checked yet' : 'Approve Qualification'} tone="navy" onPress={approve} disabled={gstWaiting} style={{ minHeight: 56, borderRadius: 28 }} />
      {action('Return for Correction', () => open('return', 'Follow-Up Required'))}
      {action('Hold', () => open('hold'))}
      {action('Reject', () => open('reject', 'Verification Failed'), true)}
    </AppFrame>
  );
}

const card = { backgroundColor: C.surface, borderRadius: 22, paddingHorizontal: 16, paddingVertical: 14, gap: 10 } as const;
const box = { minHeight: 48, borderRadius: 16, backgroundColor: C.canvas, paddingHorizontal: 14, fontSize: 15, color: C.ink } as const;

function Chips({ options, on, pick }: { options: string[]; on: (o: string) => boolean; pick: (o: string) => void }) {
  return (
    <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
      {options.map((o) => (
        <Pressable
          key={o}
          onPress={() => pick(o)}
          accessibilityRole="button"
          accessibilityState={{ selected: on(o) }}
          style={{ minHeight: 44, paddingHorizontal: 14, borderRadius: 22, justifyContent: 'center', backgroundColor: on(o) ? C.navy : C.canvas }}>
          <Text style={[{ fontSize: 13, color: on(o) ? '#FFFFFF' : C.ink }, weight(700)]}>{o}</Text>
        </Pressable>
      ))}
    </View>
  );
}

function Label({ children }: { children: React.ReactNode }) {
  return <Text style={[{ fontSize: 13, lineHeight: 18, color: C.ink }, weight(700)]}>{children}</Text>;
}
