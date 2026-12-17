import React from 'react';
import { Pressable, Text, TextInput, View } from 'react-native';
import { useLocalSearchParams } from 'expo-router';
import { AppFrame, useCameFrom } from '../src/components/shell/AppFrame';
import { PrimaryButton } from '../src/components/ui/primitives';
import { color as C, weight } from '../src/theme/tokens';
import { NEGOTIATION_OUTCOMES, negotiationHistory, recordNegotiation, type NegotiationEntry } from '../src/data/lead-short-funnel';
import { useStore } from '../src/state/store';

/** A negotiation on a Qualified lead. Repeatable, and no sample is needed first. */
export default function LeadNegotiation() {
  const { id = '' } = useLocalSearchParams<{ id?: string }>();
  const back = useCameFrom('lead');
  const notify = useStore((s) => s.notify);
  const [f, setF] = React.useState({ product: '', price: '', credit: '', delivery: '', objections: '', followUp: '' });
  const [outcome, setOutcome] = React.useState(NEGOTIATION_OUTCOMES[0]);
  const [err, setErr] = React.useState<string | null>(null);
  const busy = React.useRef(false);
  const [history, setHistory] = React.useState<NegotiationEntry[]>([]);
  React.useEffect(() => {
    let live = true;
    if (id) void negotiationHistory(id).then((h) => { if (live) setHistory(h); });
    return () => { live = false; };
  }, [id]);

  const save = async () => {
    if (busy.current) return;
    const rupees = Number(f.price.replace(/,/g, ''));
    if (!f.product.trim()) return setErr('Write which product.');
    if (!Number.isFinite(rupees) || rupees <= 0) return setErr('Write the price you offered.');
    if (f.followUp && !/^\d{4}-\d{2}-\d{2}$/.test(f.followUp)) return setErr('Write the follow-up day as YYYY-MM-DD.');
    busy.current = true;
    try {
      await recordNegotiation({
        customerId: id,
        product: f.product.trim(),
        offeredPricePaise: Math.round(rupees * 100),
        requestedCredit: f.credit.trim(),
        deliveryDiscussion: f.delivery.trim(),
        objections: f.objections.trim(),
        outcome,
        nextFollowUp: f.followUp,
      });
      notify('Negotiation saved');
      back.go();
    } catch {
      setErr('Could not save. Try again.');
      busy.current = false;
    }
  };

  const field = (k: keyof typeof f, label: string, placeholder: string, numeric = false) => (
    <View style={{ gap: 6 }}>
      <Label>{label}</Label>
      <TextInput
        value={f[k]}
        onChangeText={(v) => { setF({ ...f, [k]: v }); setErr(null); }}
        placeholder={placeholder}
        placeholderTextColor={C.faint}
        keyboardType={numeric ? 'decimal-pad' : 'default'}
        accessibilityLabel={label}
        style={[box, weight(400)]}
      />
    </View>
  );

  return (
    <AppFrame title="Negotiation" activeTab={null} onBack={back.go} contentStyle={{ padding: 14, paddingBottom: 32, gap: 10 }}>
      <View style={card}>
        {field('product', 'Product', 'PU Thinner')}
        {field('price', 'Offered price (₹)', '142', true)}
        {field('credit', 'Requested credit', '30 days')}
        {field('delivery', 'Delivery discussion', 'Within 3 days')}
        {field('objections', 'Customer objections', 'Optional')}
        <Label>Negotiation outcome</Label>
        <Chips options={NEGOTIATION_OUTCOMES} on={(o) => o === outcome} pick={setOutcome} />
        {field('followUp', 'Next follow-up (YYYY-MM-DD)', 'Optional')}
        {err ? <Text style={[{ fontSize: 13, color: C.danger }, weight(600)]}>{err}</Text> : null}
      </View>
      <PrimaryButton label="Save negotiation" tone="navy" onPress={save} style={{ minHeight: 56, borderRadius: 28 }} />
      <View style={card}>
        <Label>Negotiation history</Label>
        {history.length === 0 ? (
          <Text style={[{ fontSize: 13, color: C.muted }, weight(400)]}>No negotiation recorded yet.</Text>
        ) : (
          history.map((h) => (
            <View key={h.id} style={{ gap: 2 }}>
              <Text style={[{ fontSize: 14, lineHeight: 20, color: C.ink }, weight(600)]}>{h.summary.replace(/^Negotiation: /, '')}</Text>
              <Text style={[{ fontSize: 12, color: C.muted }, weight(400)]}>
                {new Date(h.occurredAt).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })}
                {h.waiting ? ' · waiting to send to office' : ''}
              </Text>
            </View>
          ))
        )}
      </View>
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
