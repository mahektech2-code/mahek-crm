import React from 'react';
import { Pressable, View } from 'react-native';

import { BottomSheet } from './ui/overlays';
import { T } from './ui/primitives';
import { PillButton } from './ui/v3';
import { displayPartyName } from '../lib/party-match';
import { color as C, weight } from '../theme/tokens';

/**
 * "SIMILAR PARTY NAMES FOUND" — the sheet a shop pick opens when another shop on
 * his book carries a name it could be mistaken for.
 *
 * It decides nothing: `lib/party-match.ts` says whether there are lookalikes and
 * this draws them. Nothing is chosen for him — not even the shop he tapped — and
 * Confirm stays shut until he chooses. Cancel, and closing the sheet any other
 * way, are the same answer: nothing was confirmed, so the screen behind it goes
 * on asking which shop. There is no way through that keeps the first tap.
 *
 * The name drawn is `displayPartyName`, a LABEL: the shop's own name is never
 * changed by being listed here.
 */

export type PartyChoice = {
  id: string;
  name: string;
  city: string | null;
  /** State or region, then area — the handset holds no district or street. */
  where: string | null;
  /** The shop he tapped. Marked, never chosen. */
  isFirstPick: boolean;
};

export function PartyConfirmSheet({
  parties,
  totalMatches,
  onConfirm,
  onCancel,
}: {
  /** Null while nothing is being asked: the sheet is shut. */
  parties: PartyChoice[] | null;
  /** How many shops matched before the list was cut, where it was. */
  totalMatches?: number;
  onConfirm: (id: string) => void;
  onCancel: () => void;
}) {
  return (
    <BottomSheet open={!!parties} onClose={onCancel} scroll>
      {parties ? <Choices parties={parties} totalMatches={totalMatches} onConfirm={onConfirm} onCancel={onCancel} /> : null}
    </BottomSheet>
  );
}

/* Its own component so the choice starts empty each time the sheet opens. */
function Choices({
  parties,
  totalMatches,
  onConfirm,
  onCancel,
}: {
  parties: PartyChoice[];
  totalMatches?: number;
  onConfirm: (id: string) => void;
  onCancel: () => void;
}) {
  const [chosen, setChosen] = React.useState<string | null>(null);
  const first = parties.find((p) => p.isFirstPick);
  // Lookalikes are everyone but the shop he tapped; `totalMatches` counts those.
  const cut = totalMatches != null && totalMatches > parties.length - 1;
  return (
    <View style={{ gap: 12 }}>
      <T style={[{ fontSize: 18, lineHeight: 24, color: C.ink }, weight(700)]}>Similar Party Names Found</T>
      <T style={{ fontSize: 14, lineHeight: 21, color: C.body }}>
        Multiple parties have identical or similar names. Please select the correct party before proceeding.
      </T>
      {first ? (
        <T style={{ fontSize: 12.5, lineHeight: 18, color: C.muted }}>
          {'You picked '}
          <T style={[{ fontSize: 12.5, lineHeight: 18, color: C.ink }, weight(700)]}>{displayPartyName(first.name, first.city)}</T>
          {'. It is listed with the others, but not chosen for you.'}
        </T>
      ) : null}

      {cut ? (
        <View style={{ borderWidth: 1, borderColor: C.warnEdge, backgroundColor: C.warnBg, borderRadius: 12, padding: 10 }}>
          <T style={{ fontSize: 13, lineHeight: 18, color: C.warnInk }}>
            <T style={[{ fontSize: 13, lineHeight: 18, color: C.warnInk }, weight(700)]}>
              {'Showing the closest ' + (parties.length - 1) + ' of ' + totalMatches + '. '}
            </T>
            Go back and add the town or the rest of the name to narrow it.
          </T>
        </View>
      ) : null}

      <View accessibilityRole="radiogroup" style={{ gap: 8 }}>
        {parties.map((p) => {
          const on = chosen === p.id;
          return (
            <Pressable
              key={p.id}
              onPress={() => setChosen(p.id)}
              accessibilityRole="radio"
              accessibilityState={{ checked: on }}
              accessibilityLabel={displayPartyName(p.name, p.city) + (p.where ? ', ' + p.where : '') + (p.isFirstPick ? ', your first pick' : '')}
              style={({ pressed }) => ({
                flexDirection: 'row',
                alignItems: 'flex-start',
                gap: 12,
                padding: 12,
                borderRadius: 14,
                borderWidth: on ? 2 : 1,
                borderColor: on ? C.primary : C.border,
                backgroundColor: on ? C.primaryTint : C.surface,
                opacity: pressed ? 0.85 : 1,
              })}>
              <View
                style={{
                  width: 22,
                  height: 22,
                  borderRadius: 11,
                  marginTop: 1,
                  borderWidth: 2,
                  borderColor: on ? C.primary : C.faint,
                  alignItems: 'center',
                  justifyContent: 'center',
                }}>
                {on ? <View style={{ width: 10, height: 10, borderRadius: 5, backgroundColor: C.primary }} /> : null}
              </View>
              <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                <T style={[{ fontSize: 15, lineHeight: 20, color: C.ink }, weight(700)]}>{displayPartyName(p.name, p.city)}</T>
                <T style={{ fontSize: 13, lineHeight: 18, color: C.body }}>{p.where ?? 'Area not recorded'}</T>
                {p.isFirstPick ? (
                  <View
                    style={{
                      alignSelf: 'flex-start',
                      marginTop: 4,
                      paddingHorizontal: 8,
                      paddingVertical: 2,
                      borderRadius: 6,
                      backgroundColor: C.primaryEdge,
                    }}>
                    <T style={[{ fontSize: 11.5, lineHeight: 16, color: C.primaryDark }, weight(700)]}>Your first pick</T>
                  </View>
                ) : null}
              </View>
            </Pressable>
          );
        })}
      </View>

      <T style={{ fontSize: 12.5, lineHeight: 18, color: C.muted }}>
        {chosen ? 'Selected: ' + displayPartyName(parties.find((p) => p.id === chosen)?.name ?? '', parties.find((p) => p.id === chosen)?.city) : 'Choose one party to enable Confirm.'}
      </T>
      <PillButton label="Confirm" variant="navy" height={52} disabled={!chosen} onPress={() => chosen && onConfirm(chosen)} />
      <PillButton label="Cancel" variant="outline" height={52} onPress={onCancel} />
    </View>
  );
}
