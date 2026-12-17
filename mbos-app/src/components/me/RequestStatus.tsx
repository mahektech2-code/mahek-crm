import React from 'react';
import { View } from 'react-native';
import { T } from '../ui/primitives';
import { color as C, weight } from '../../theme/tokens';

/** A request's state in its own colour: decided-good green, refused red, waiting amber. */
export function RequestStatus({ status }: { status: string }) {
  const s = status || 'Pending';
  const tone = /^(approved|paid|verified|resolved|done|closed)$/i.test(s)
    ? { bg: C.successBg, fg: C.success }
    : /^(rejected|declined|cancelled|withdrawn)$/i.test(s)
      ? { bg: C.dangerBg, fg: C.danger }
      : { bg: C.warnBg, fg: C.warnInk };
  return (
    <View style={{ height: 22, paddingHorizontal: 9, borderRadius: 11, backgroundColor: tone.bg, justifyContent: 'center' }}>
      <T style={[{ fontSize: 11.5, color: tone.fg }, weight(700)]}>{s}</T>
    </View>
  );
}
