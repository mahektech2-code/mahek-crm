import React from 'react';
import { View } from 'react-native';
import { useFocusEffect } from 'expo-router';
import { AppFrame, BackLink, useCameFrom } from '../src/components/shell/AppFrame';
import { Card, Field, Input, PrimaryButton, T } from '../src/components/ui/primitives';
import { color as C, weight } from '../src/theme/tokens';
import { getFix, type Fix } from '../src/native/location';
import { homePinAccuracyLimit, proposeHomePin, readHomePin, type HomePinState } from '../src/data/home-pin';
import { useStore } from '../src/state/store';

/**
 * SET MY HOME — the one place a salesman says where he lives.
 *
 * His day is counted from leaving home to getting back to it, so the screen
 * says so first. He stands at home, the phone takes ONE high-accuracy reading,
 * and he saves it if it is good enough; the office refuses a wider one anyway,
 * so a reading past the limit is not offered. Saving PROPOSES: a manager
 * approves on the Home pins screen, and the answer arrives on the next sync.
 * docs/agents/home-time-and-field-integrity.md.
 */
export default function HomePinScreen() {
  const back = useCameFrom('more');
  const notify = useStore((s) => s.notify);
  const [state, setState] = React.useState<(HomePinState & { proposedHere: number | null }) | null>(null);
  const [limit, setLimit] = React.useState(100);
  const [fix, setFix] = React.useState<Fix | null>(null);
  const [reading, setReading] = React.useState(false);
  const [why, setWhy] = React.useState<string | null>(null);
  const [landmark, setLandmark] = React.useState('');
  const [saving, setSaving] = React.useState(false);

  const load = React.useCallback(async () => {
    const [s, l] = await Promise.all([readHomePin(), homePinAccuracyLimit()]);
    setState(s);
    setLimit(l);
  }, []);

  useFocusEffect(
    React.useCallback(() => {
      void load();
    }, [load]),
  );

  async function readHere() {
    setReading(true);
    setWhy(null);
    const result = await getFix({ accuracyThresholdM: limit, timeoutMs: 20_000, precise: true });
    setReading(false);
    if (result.status === 'ok') setFix(result.fix);
    else if (result.status === 'coarse') {
      setFix(null);
      setWhy(`The phone can only place you within ${result.fix.accuracyM} m. Stand near a window or step outside, then read it again. It needs to be within ${limit} m.`);
    } else {
      setFix(null);
      setWhy(result.reason);
    }
  }

  async function save() {
    if (!fix) return;
    setSaving(true);
    try {
      await proposeHomePin(fix, landmark);
      notify('Saved. Your manager will approve it.', 'success');
      setFix(null);
      await load();
    } finally {
      setSaving(false);
    }
  }

  const waiting = state?.pending != null || state?.proposedHere != null;

  return (
    <AppFrame title="Set my home" activeTab={null} onBack={back.go} contentStyle={{ padding: 14, paddingBottom: 24, gap: 12 }}>
      <BackLink label={back.label} onPress={back.go} />

      <View style={{ backgroundColor: C.lavender, borderRadius: 20, padding: 16 }}>
        <T style={[{ fontSize: 17, lineHeight: 23, color: C.lavenderInk }, weight(700)]}>Your day counts from leaving home</T>
        <T style={{ fontSize: 13, lineHeight: 19, color: C.lavenderMuted, marginTop: 4 }}>
          and stops when you get back. Time at home after punching in, and before punching out, is not counted after the first few minutes. Stand inside your home and save it once. Your manager approves it.
        </T>
      </View>

      {state ? (
        <Card>
          {state.approved ? (
            <>
              <T style={[{ fontSize: 15, color: C.success }, weight(700)]}>Home pin approved</T>
              <T s="small" style={{ marginTop: 2 }}>
                {state.approved.landmark ? `${state.approved.landmark}. ` : ''}Moving it needs your manager again.
              </T>
            </>
          ) : (
            <T style={[{ fontSize: 15, color: C.warnInk }, weight(700)]}>No home pin yet</T>
          )}
          {waiting ? (
            <T s="small" style={{ marginTop: 8, color: C.warnInk }}>
              A new pin is waiting for your manager to approve.
            </T>
          ) : null}
          {state.refused && !waiting ? (
            <T s="small" style={{ marginTop: 8, color: C.danger }}>
              Your last pin was refused{state.refused.note ? `: “${state.refused.note}”` : '.'}
            </T>
          ) : null}
        </Card>
      ) : null}

      <Card>
        <T style={[{ fontSize: 12, color: C.muted }, weight(600)]}>Where the phone says you are</T>
        {fix ? (
          <>
            <T style={[{ fontSize: 15, lineHeight: 22, color: C.ink, marginTop: 4 }, weight(700)]}>
              {fix.lat.toFixed(5)}, {fix.lng.toFixed(5)}
            </T>
            <T style={[{ fontSize: 13, color: C.success, marginTop: 2 }, weight(600)]}>Accurate to {fix.accuracyM} m</T>
          </>
        ) : (
          <T s="small" style={{ marginTop: 4 }}>
            {why ?? 'Not read yet. Stand inside your home and press the button below.'}
          </T>
        )}
        <View style={{ marginTop: 12 }}>
          <PrimaryButton
            label={reading ? 'Reading your location…' : fix ? 'Read it again' : 'Read my location'}
            tone="navy"
            disabled={reading || saving}
            onPress={() => void readHere()}
          />
        </View>
      </Card>

      <Field label="Landmark (optional)">
        <Input value={landmark} onChangeText={setLandmark} placeholder="Opposite Hanuman temple" />
      </Field>

      <PrimaryButton
        label={saving ? 'Saving…' : 'I am at home, save this'}
        disabled={!fix || saving}
        whyDisabled={!fix ? 'Read your location first, standing at home.' : undefined}
        onPress={() => void save()}
      />
    </AppFrame>
  );
}
