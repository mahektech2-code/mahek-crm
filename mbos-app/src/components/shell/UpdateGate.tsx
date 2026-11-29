import React from 'react';
import { Linking, View } from 'react-native';
import * as Application from 'expo-application';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { PrimaryButton, T } from '../ui/primitives';
import { color as C, weight } from '../../theme/tokens';
import { getConfig } from '../../data/config';
import { whenPulled } from '../../sync/engine';
import { mustUpdate } from '../../engines/update-gate';

/**
 * "UPDATE MBOS", over everything, for an app older than
 * `mbos.app.minimumVersion`.
 *
 * Set by the office once a build carrying something the day depends on is
 * published. Re-read on every pull, so lowering the setting releases the
 * phone at the next sync. It covers the screens but NOT the sync loop or the
 * trail underneath: what is already on the phone still goes up, because an app
 * that sat on a day's work it would not send would be worse than an old app.
 * Builds too old to have this component get a banner on Home instead
 * (`withUpdateBanner` on the server).
 */
export function UpdateGate() {
  const insets = useSafeAreaInsets();
  const [gate, setGate] = React.useState<{ minimum: string; url: string } | null>(null);

  const read = React.useCallback(async () => {
    const minimum = String((await getConfig<string>('mbos.app.minimumVersion', '')) ?? '').trim();
    const url = String((await getConfig<string>('mbos.app.updateUrl', '')) ?? '').trim();
    setGate(mustUpdate(Application.nativeApplicationVersion, minimum) ? { minimum, url } : null);
  }, []);

  React.useEffect(() => {
    void read();
    return whenPulled(() => void read());
  }, [read]);

  if (!gate) return null;
  return (
    <View
      accessibilityViewIsModal
      style={{
        position: 'absolute',
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        backgroundColor: C.navy,
        paddingTop: insets.top + 48,
        paddingBottom: insets.bottom + 24,
        paddingHorizontal: 24,
        justifyContent: 'space-between',
      }}>
      <View>
        <T style={[{ fontSize: 28, lineHeight: 34, color: C.onNavy, letterSpacing: -0.56 }, weight(800)]}>Update MBOS</T>
        <T style={{ fontSize: 15, lineHeight: 22, color: C.onNavyMuted, marginTop: 10 }}>
          This app is version {Application.nativeApplicationVersion ?? 'unknown'}. The office needs {gate.minimum} or newer before it can be used.
          What is already saved on this phone still sends.
        </T>
      </View>
      <View style={{ gap: 10 }}>
        {gate.url ? (
          <PrimaryButton label="Download the new MBOS" tone="lime" onPress={() => void Linking.openURL(gate.url)} />
        ) : (
          <T style={[{ fontSize: 15, color: C.lime, textAlign: 'center' }, weight(700)]}>Ask the office for the new MBOS app.</T>
        )}
      </View>
    </View>
  );
}
