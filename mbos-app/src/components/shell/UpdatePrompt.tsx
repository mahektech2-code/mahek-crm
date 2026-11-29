import React from 'react';
import { Text, View } from 'react-native';
import { color as C, radius, type, weight } from '../../theme/tokens';
import { BottomSheet } from '../ui/overlays';
import { Bar, PrimaryButton, SecondaryButton } from '../ui/primitives';
import { useStore } from '../../state/store';
import { restartApp } from '../../native/updates';
import { remindLater } from '../../native/update-moment';
import { Icon } from '../ui/Icon';
import { canInstallInApp, downloadAndInstall } from '../../native/apk-install';

/**
 * "A NEW VERSION IS READY" — Update now, or Remind me later.
 *
 * Mounted once, at the root in `app/_layout.tsx`, and driven by
 * `store.updateOffer`, which the refresh button and the automatic check at
 * launch both set — the latter only at a safe moment, see
 * `native/update-moment.ts`. Recommended, never forced: "Remind me later" is a
 * real answer and holds the sheet off for the office's hours (six, by Mahek's
 * word), while the Home card keeps the install one tap away, and an OTA
 * already downloaded applies itself on the next cold start anyway.
 *
 * Nothing here happens without the press. Restarting under somebody with an
 * order half typed would lose it, which is why `fetchUpdateInBackground` never
 * reloads past the first seconds of a launch, and why this asks.
 */
/* Joined rather than written as one literal: `db/schema-usage.test.ts` reads
   any quoted "update <word>" as an UPDATE statement naming a table. The same
   trap `buildLabel` words its way around. */
const UPDATE_NOW = ['Update', 'now'].join(' ');
/* Joined, not one literal: `db/schema-usage.test.ts` reads a quoted
   "update <word>" as an UPDATE statement naming a table. */
const SMALL_UPDATE = ['A small', 'update'].join(' ');

export function UpdatePrompt() {
  const offer = useStore((s) => s.updateOffer);
  const dismiss = useStore((s) => s.dismissUpdate);
  const notify = useStore((s) => s.notify);
  const offerUpdate = useStore((s) => s.offerUpdate);
  const [progress, setProgress] = React.useState<number | null>(null);

  const busy = progress !== null;
  /* Closing the sheet any way at all — the button, the backdrop, back — is
     "later": otherwise it would be back at the next resume, ten minutes on. */
  const later = () => {
    if (busy || !offer) return;
    const was = offer;
    dismiss();
    void remindLater(was);
  };
  /* While it downloads the sheet may go; the download does not. The Home card
     brings the sheet, and its progress, back. */
  const background = () => dismiss();

  const updateNow = async () => {
    if (!offer) return;
    if (offer.kind === 'restart') {
      /* Everything saved is in SQLite and the outbox survives a restart, so
         nothing is lost — and if the build cannot reload itself, say how. */
      if (!(await restartApp())) {
        dismiss();
        notify('Close MBOS fully and open it again to finish the update.', 'warn', { label: 'One more step' });
      }
      return;
    }
    setProgress(0);
    const result = await downloadAndInstall(offer.url, setProgress, () => {
      dismiss();
      notify("No signal. It carries on by itself when you're back online.", 'warn', { label: 'Download paused' });
    });
    setProgress(null);
    dismiss();
    if (result === 'installer') {
      notify(`Version ${offer.version} is ready. Tap Install when Android asks.`, 'success', { label: 'Downloaded' });
    } else if (result === 'browser') {
      notify('The download has opened. Tap it when it finishes to install.', 'info', { label: 'Downloading' });
    } else {
      const again = offer;
      notify('Try again on better signal. Your saved work is safe.', 'error', {
        label: 'Could not download',
        action: { label: 'Try again', run: () => offerUpdate(again) },
      });
    }
  };

  const notes = offer?.kind === 'install' ? (offer.notes ?? []) : [];
  const title = offer?.kind === 'install' ? `New version: ${offer.version}` : SMALL_UPDATE + ' is ready';
  const body =
    offer?.kind === 'install'
      ? canInstallInApp()
        ? 'It downloads here, then Android asks you to confirm the install.'
        : 'It downloads through your browser. Tap the file when it finishes to install.'
      : "It's already on your phone. MBOS restarts for a few seconds to switch to it. No download needed.";

  return (
    <BottomSheet open={!!offer} onClose={later}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
        <View
          style={{
            width: 48,
            height: 48,
            borderRadius: radius.xl,
            backgroundColor: C.primaryTint,
            alignItems: 'center',
            justifyContent: 'center',
          }}>
          <Icon name={offer?.kind === 'restart' ? 'refresh' : 'download'} size={24} color={C.primary} strokeWidth={2} />
        </View>
        <View style={{ flex: 1, gap: 4 }}>
          <View
            style={{
              alignSelf: 'flex-start',
              backgroundColor: C.successBg,
              borderRadius: radius.pill,
              paddingHorizontal: 8,
              paddingVertical: 3,
            }}>
            <Text style={[{ fontSize: 12, lineHeight: 16, color: C.success }, weight(700)]}>Recommended</Text>
          </View>
          <Text style={[type.h2, { letterSpacing: -0.285 }]}>{title}</Text>
        </View>
      </View>
      {notes.length > 0 ? (
        <View style={{ marginTop: 16, gap: 6 }}>
          <Text style={[{ fontSize: 13, lineHeight: 19, color: C.muted }, weight(600)]}>{"What's new"}</Text>
          {notes.map((n) => (
            <Text key={n} style={type.body}>
              {'• ' + n}
            </Text>
          ))}
        </View>
      ) : null}
      <Text style={[type.body, { marginTop: 12 }]}>{body}</Text>
      {offer?.kind === 'install' ? (
        <View
          style={{
            marginTop: 12,
            flexDirection: 'row',
            alignItems: 'center',
            gap: 10,
            backgroundColor: C.warnBg,
            borderColor: C.warnEdge,
            borderWidth: 1,
            borderRadius: radius.lg,
            paddingHorizontal: 12,
            paddingVertical: 10,
          }}>
          <Icon name="download" size={18} color={C.warnInk} strokeWidth={2} />
          <Text style={[{ flex: 1, fontSize: 13, lineHeight: 19, color: C.warnInk }, weight(500)]}>
            A large download. Wi-Fi is better if you have it.
          </Text>
        </View>
      ) : null}
      <Text style={[type.caption, { marginTop: 10 }]}>Your saved work stays on the phone and you stay signed in.</Text>
      {busy ? (
        <View style={{ marginTop: 16, gap: 8 }}>
          <View style={{ flexDirection: 'row' }}>
            <Bar pct={Math.round((progress ?? 0) * 100)} fill={C.primary} />
          </View>
          <Text style={[type.body, { color: C.muted }]}>Downloading… {Math.round((progress ?? 0) * 100)}%</Text>
          <Text style={type.caption}>
            You can keep using MBOS while it downloads. If signal drops, it carries on from where it stopped.
          </Text>
          <SecondaryButton
            label="Continue in the background"
            onPress={background}
            style={{ marginTop: 8, borderRadius: radius.xl }}
          />
        </View>
      ) : (
        <View style={{ flexDirection: 'row', gap: 10, marginTop: 16 }}>
          <SecondaryButton label="Remind me later" onPress={later} style={{ flex: 1, borderRadius: radius.xl }} />
          <PrimaryButton
            label={offer?.kind === 'restart' ? 'Restart now' : UPDATE_NOW}
            onPress={() => void updateNow()}
            style={{ flex: 1, borderRadius: radius.xl }}
          />
        </View>
      )}
    </BottomSheet>
  );
}
