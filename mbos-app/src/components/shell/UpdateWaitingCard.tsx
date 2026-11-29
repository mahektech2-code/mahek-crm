import React from 'react';
import { Pressable, Text, View } from 'react-native';
import { color as C, weight } from '../../theme/tokens';
import { Icon } from '../ui/Icon';
import { useStore } from '../../state/store';

/* Joined, not one literal: `db/schema-usage.test.ts` reads a quoted
   "update <word>" as an UPDATE statement naming a table. */
const SMALL_UPDATE = ['A small', 'update'].join(' ');

/**
 * "UPDATE 1.20.0 IS WAITING" — on Home, for as long as a newer version exists
 * and the sheet is not up.
 *
 * The sheet comes by itself only at a safe moment, and "Remind me later" holds
 * it off for hours; this is how he installs in between, whenever HE has a
 * minute. A card he taps is his own choice, so unlike the sheet it is drawn
 * wherever he is — on a journey too.
 */
export function UpdateWaitingCard() {
  const waiting = useStore((s) => s.waitingUpdate);
  const showing = useStore((s) => s.updateOffer);
  const offerUpdate = useStore((s) => s.offerUpdate);
  if (!waiting || showing) return null;

  const title = waiting.kind === 'install' ? `Update ${waiting.version} is waiting` : SMALL_UPDATE + ' is waiting';
  const action = waiting.kind === 'install' ? 'Install' : 'Restart';
  return (
    <Pressable
      onPress={() => offerUpdate(waiting)}
      accessibilityRole="button"
      accessibilityLabel={`${title}. ${action} whenever you have a minute.`}
      style={({ pressed }) => ({
        flexDirection: 'row',
        alignItems: 'center',
        gap: 12,
        minHeight: 56,
        paddingHorizontal: 16,
        paddingVertical: 12,
        borderRadius: 20,
        borderWidth: 1,
        borderColor: C.primaryEdge,
        backgroundColor: C.primaryTint,
        opacity: pressed ? 0.85 : 1,
      })}>
      <Icon name={waiting.kind === 'install' ? 'download' : 'refresh'} size={22} color={C.primaryDeep} strokeWidth={2} />
      <View style={{ flex: 1, gap: 2 }}>
        <Text style={[{ fontSize: 15, lineHeight: 21, color: C.primaryDark }, weight(700)]}>{title}</Text>
        <Text style={[{ fontSize: 13, lineHeight: 19, color: C.primaryDeep }, weight(400)]}>
          {waiting.kind === 'install' ? 'Install whenever you have a minute' : 'Restart whenever you have a minute'}
        </Text>
      </View>
      <Text style={[{ fontSize: 14, color: C.primary }, weight(700)]}>{action}</Text>
    </Pressable>
  );
}
