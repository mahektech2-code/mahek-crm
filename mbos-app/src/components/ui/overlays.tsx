import React from 'react';
import { Animated, Easing, View, Text, Pressable, Modal, PanResponder, ScrollView, StyleSheet, useWindowDimensions, type NativeSyntheticEvent, type NativeScrollEvent } from 'react-native';
import { color as C, HIT, radius, shadow, type, weight, tabular } from '../../theme/tokens';
import { Icon, type IconName } from './Icon';
import { Input, PrimaryButton, SecondaryButton } from './primitives';
import { isoDate, monthName } from '../../lib/format';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { TAB_BAR_GAP, TAB_BAR_HEIGHT } from '../shell/Chrome';
import { useKeyboardHeight, useRevealFocusedField } from './keyboard';
import { useReduceMotion, EASE, Presence } from './motion';
import { feedback } from './feedback';
import { useModalOpen } from '../../state/push-banner';
import { useStore } from '../../state/store';
import type { FeedbackKind } from '../../engines/feedback';
import { useSheetTicket, useTopSheet } from './sheet-stack';
import { DWELL_REFUSAL_MIN_MS, makeFeltOnce, toastDwellMs } from './toast-timing';
import { BAR_FONT_CAP } from './font-scale';

/**
 * Everything that floats above a screen. All of it goes through `Modal` so it
 * sits above the tab bar and takes the hardware back button on Android — a
 * sheet you cannot dismiss with Back is a sheet people force-quit the app to
 * escape.
 */

/* ------------------------------------------------------------------ scrim */

/**
 * The modal every sheet floats in: the screen stays where it is and DIMS, and
 * only the sheet rises.
 *
 * It used to be `animationType="slide"` on the `Modal` itself, which slides the
 * modal's whole window — the dim layer included. So pressing `+` dropped a dark
 * pane over the screen from below, and on edge-to-edge Android the window
 * behind it was drawn black for a frame before the scrim arrived: the page
 * flickered and the sheet appeared to open on black rather than on the screen
 * somebody was looking at. The `Modal` now does no animation at all; the scrim
 * fades and the sheet translates, each on its own value.
 *
 * Closing plays the same motion backwards before the `Modal` goes, which is why
 * `shown` lags `open` on the way out — a sheet that blinks off reads as the app
 * dropping a frame.
 */
function SheetModal({
  open,
  onClose,
  children,
}: {
  open: boolean;
  onClose: () => void;
  children: React.ReactNode;
}) {
  const reduce = useReduceMotion();
  const progress = React.useRef(new Animated.Value(0)).current;
  const [shown, setShown] = React.useState(open);
  const [sheetHeight, setSheetHeight] = React.useState(480);

  /**
   * DRAGGED DOWN, IT GOES. The grabber has always been drawn on these sheets
   * and has never done anything: it is the universal sign for "pull me", and a
   * sign that does nothing teaches people the app ignores them. Only the top
   * strip listens (`grab`), never the body — the body is a ScrollView full of
   * forms, and a sheet that closed when somebody scrolled up through a reason
   * they were typing would lose the reason.
   *
   * Past a third of its own height, or flicked, it closes; anything less
   * springs back. Plain `PanResponder` rather than gesture-handler, which was
   * removed to keep the APK lean and is not needed for one vertical drag.
   */
  const drag = React.useRef(new Animated.Value(0)).current;
  const closeRef = React.useRef(onClose);
  const heightRef = React.useRef(sheetHeight);
  React.useEffect(() => {
    closeRef.current = onClose;
    heightRef.current = sheetHeight;
  });
  const grab = React.useMemo(
    () =>
      PanResponder.create({
        onStartShouldSetPanResponder: () => true,
        onMoveShouldSetPanResponder: (_e, g) => Math.abs(g.dy) > 4,
        onPanResponderMove: (_e, g) => drag.setValue(Math.max(0, g.dy)),
        onPanResponderRelease: (_e, g) => {
          if (g.dy > heightRef.current / 3 || g.vy > 0.9) {
            feedback('tap');
            closeRef.current();
            /* Let the close animation carry on from where the finger left it. */
            Animated.timing(drag, { toValue: 0, duration: 200, delay: 180, useNativeDriver: true }).start();
          } else {
            Animated.spring(drag, { toValue: 0, useNativeDriver: true, speed: 24, bounciness: 4 }).start();
          }
        },
        onPanResponderTerminate: () => {
          Animated.spring(drag, { toValue: 0, useNativeDriver: true, speed: 24, bounciness: 4 }).start();
        },
      }),
    [drag],
  );

  /* Adjusted during render rather than in an effect, so the Modal is mounted on
     the same pass `open` turns true. */
  if (open && !shown) setShown(true);
  /* A Modal is its own window over the app, so a push banner drawn under it
     would never be seen — while one is up, the system shows pushes instead. */
  useModalOpen(shown);
  /* The toast is drawn by whichever window is on top — see `sheet-stack.ts`. */
  const ticket = useSheetTicket(shown);
  const top = useTopSheet();

  React.useEffect(() => {
    if (!shown) return;
    if (reduce) {
      progress.setValue(open ? 1 : 0);
      if (!open) setShown(false);
      return;
    }
    const anim = Animated.timing(progress, {
      toValue: open ? 1 : 0,
      duration: open ? 240 : 180,
      easing: open ? Easing.bezier(0.2, 0, 0, 1) : Easing.bezier(0.4, 0, 1, 1),
      useNativeDriver: true,
    });
    anim.start(({ finished }) => {
      if (finished && !open) setShown(false);
    });
    return () => anim.stop();
  }, [open, shown, reduce, progress]);

  return (
    <Modal
      visible={shown}
      transparent
      animationType="none"
      onRequestClose={onClose}
      statusBarTranslucent
      navigationBarTranslucent>
      <View style={{ flex: 1, justifyContent: 'flex-end' }}>
        <Animated.View style={[StyleSheet.absoluteFill, { backgroundColor: C.scrim, opacity: progress }]}>
          <Pressable style={{ flex: 1 }} onPress={onClose} accessibilityLabel="Close" />
        </Animated.View>
        <Animated.View
          onLayout={(e) => setSheetHeight(e.nativeEvent.layout.height)}
          style={{
            transform: [
              {
                translateY: Animated.add(
                  progress.interpolate({ inputRange: [0, 1], outputRange: [sheetHeight, 0] }),
                  drag,
                ),
              },
            ],
          }}>
          {children}
          {/* The grab strip: the 160 × 32 points around the grabber and
              nowhere else, so a close button or a title in a sheet's top
              corner still takes its own taps. */}
          <View
            {...grab.panHandlers}
            accessibilityLabel="Drag down to close"
            style={{ position: 'absolute', top: 0, left: '50%', marginLeft: -80, width: 160, height: 32 }}
          />
        </Animated.View>
        {ticket != null && ticket === top ? <StoreToast placement="top" /> : null}
      </View>
    </Modal>
  );
}

/* ------------------------------------------------------------------ toast */

/**
 * The toast.
 *
 * It rises rather than appears, because it is confirming something the person
 * just did and a thing that fades UP from where their thumb was reads as
 * caused by them. It leaves the same way instead of blinking out, which is
 * what stops it feeling like a glitch on a slow frame.
 *
 * And it is CLEAR of the furniture underneath it. `bottom: 88` was a
 * hardcoded guess at the tab bar's height — which is
 * `64 + insets.bottom`, so on any handset with a gesture bar the toast landed
 * exactly ON the bar with nothing between them, and the raised action button
 * (which pokes 20 points above it) sat over the text. What it actually looked
 * like on a phone was a toast growing out of the tab bar and covering the last
 * row of whatever list was open.
 *
 * Measured rather than guessed, and the same arithmetic `TabBar` itself uses.
 * `lift` is for a screen with a pinned footer of its own — the pick screen's
 * save bar — because a message about what just happened must not cover the
 * button that did it.
 *
 * AND IT HAS A TONE, because this is the app's only error channel and it was
 * drawing every one of them under a green tick. "No number on this customer",
 * "that shop is billed to somebody who is not on your book", "the ticket could
 * not be added just now" — all refusals, all confirmed with the same lime tick
 * a saved order gets. A refusal somebody half-read, marked with a tick, reads
 * as a confirmation, and he walks away from the shop believing it went.
 *
 * A `warn` toast therefore differs in three ways and each of them earns its
 * place: the glyph is the refusal one rather than the tick, it stays on screen
 * longer because a sentence explaining what went wrong is longer than "Saved",
 * and it can be TAPPED away — which also means it is the one toast that takes
 * touches at all, so it is never left `pointerEvents="none"` over a button the
 * person is trying to press.
 */
export type ToastTone = 'success' | 'info' | 'warn' | 'error';

/**
 * A button on the notice itself — "Try again", "Undo". Run once, and the
 * notice leaves with it. Optional: most notices only tell.
 */
export type ToastAction = { label: string; run: () => void };

/**
 * WHAT EACH TONE LOOKS LIKE, in one place.
 *
 * It was a dark purple slab, then a white card with a coloured edge — and on
 * the white card every tone read alike at a glance, so a refusal was taken for
 * a "Saved". Now (Mahek's pick, November 2026: "B") the whole card takes the
 * tone's soft tint with a hairline edge, and a short LABEL above the message
 * says in words what kind of notice it is. Colour alone is not enough for
 * somebody reading in sunlight, or who does not tell red from green — the
 * label carries it either way. The tints are the light ones, so the card still
 * reads as part of the screen rather than as an alarm.
 *
 * `label` is the default for the tone; a caller who has a better word for the
 * moment ("Reminder set", "Could not download") passes its own to `notify`.
 */
const TONE: Record<
  ToastTone,
  { ink: string; tint: string; edge: string; icon: 'tick' | 'bell' | 'alert'; label: string; feel: FeedbackKind | null }
> = {
  success: { ink: C.success, tint: C.successBg, edge: C.successEdge, icon: 'tick', label: 'Done', feel: 'success' },
  info: { ink: C.primaryDeep, tint: C.primaryTint, edge: C.primaryEdge, icon: 'bell', label: 'Note', feel: null },
  warn: { ink: C.warnInk, tint: C.warnBg, edge: C.warnEdge, icon: 'alert', label: 'Check this', feel: 'warning' },
  error: { ink: C.danger, tint: C.dangerBg, edge: C.dangerEdge, icon: 'alert', label: 'Not done', feel: 'error' },
};

/* How long each notice stays is `toastDwellMs` — a refusal is held long
   enough to be read, a "Saved" is not. The × closes any of them sooner. */
const feltOnce = makeFeltOnce(1500);

/**
 * The toast as the store has it, for the window on top. `AppFrame` draws one
 * for the screen while no sheet is open; the top sheet draws this one.
 */
export function StoreToast({ lift = 0, placement = 'bottom' }: { lift?: number; placement?: 'bottom' | 'top' }) {
  const toast = useStore((s) => s.toast);
  const toastTone = useStore((s) => s.toastTone);
  const toastLabel = useStore((s) => s.toastLabel);
  const toastAction = useStore((s) => s.toastAction);
  const clearToast = useStore((s) => s.clearToast);
  return (
    <Toast
      message={toast}
      tone={toastTone}
      label={toastLabel}
      action={toastAction}
      onDone={clearToast}
      lift={lift}
      placement={placement}
    />
  );
}

export function Toast({
  message,
  onDone,
  lift = 0,
  tone = 'success',
  label = null,
  action = null,
  placement = 'bottom',
}: {
  message: string | null;
  onDone: () => void;
  lift?: number;
  tone?: ToastTone;
  /** The word above the message; the tone's own when absent. */
  label?: string | null;
  action?: ToastAction | null;
  /**
   * `top` inside a sheet: the bottom of the window is the sheet itself, and a
   * notice about the form must not cover the form's own buttons.
   */
  placement?: 'bottom' | 'top';
}) {
  const insets = useSafeAreaInsets();
  /* Over the keyboard rather than behind it. Android runs edge-to-edge and
     does not resize for the keyboard, so a refusal raised while typing — "set
     a quantity on every line" — was drawn under the keys. */
  const keyboardHeight = useKeyboardHeight();
  const reduce = useReduceMotion();
  const progress = React.useRef(new Animated.Value(0)).current;
  const [showing, setShowing] = React.useState<{
    message: string;
    tone: ToastTone;
    label: string | null;
    action: ToastAction | null;
  } | null>(null);

  const hasAction = action != null;

  React.useEffect(() => {
    if (message) setShowing({ message, tone, label, action });
  }, [message, tone, label, action]);

  /* ONE way out, whether it is the timer or a thumb that ends it. Held apart
     from the effect below because a tap has to be able to run it too, and two
     copies of "animate out, then tell the store" is how one of them forgets to
     clear `showing` — which is exactly what the reduce-motion path did, leaving
     the card on screen for good. */
  const leave = React.useCallback(() => {
    if (reduce) {
      progress.setValue(0);
      setShowing(null);
      onDone();
      return;
    }
    Animated.timing(progress, {
      toValue: 0,
      duration: 160,
      easing: Easing.bezier(0.2, 0, 0.2, 1),
      useNativeDriver: true,
    }).start(() => {
      setShowing(null);
      onDone();
    });
  }, [onDone, progress, reduce]);

  /**
   * THE TOAST IS WHERE MOST OUTCOMES ARE ANNOUNCED, so it is where most of them
   * are FELT. Every save in the app that confirms itself does it through
   * `notify()`, and every refusal too — so one line here gives an order, a
   * payment, a leave request and forty other saves the same buzz, and a
   * refusal the same "no", without any of those screens learning that a
   * motor exists. `info` stays silent: a note is not an outcome.
   */
  React.useEffect(() => {
    if (!message) return;
    const feel = (TONE[tone] ?? TONE.info).feel;
    if (feel && feltOnce(message, Date.now())) feedback(feel);
  }, [message, tone]);

  /* Swiped sideways, it goes — the way every notification on the phone does. */
  const swipe = React.useRef(new Animated.Value(0)).current;
  const leaveRef = React.useRef<() => void>(() => {});
  /* The dwell timer, so a swipe that ends the toast also ends the timer — or
     the timer would fire a second `onDone` and clear the NEXT toast. */
  const dwellTimer = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const pan = React.useMemo(
    () =>
      PanResponder.create({
        onMoveShouldSetPanResponder: (_e, g) => Math.abs(g.dx) > 8 && Math.abs(g.dx) > Math.abs(g.dy),
        onPanResponderMove: (_e, g) => swipe.setValue(g.dx),
        onPanResponderRelease: (_e, g) => {
          if (Math.abs(g.dx) > 90 || Math.abs(g.vx) > 0.8) {
            Animated.timing(swipe, {
              toValue: g.dx > 0 ? 420 : -420,
              duration: 160,
              easing: EASE,
              useNativeDriver: true,
            }).start(() => {
              if (dwellTimer.current) clearTimeout(dwellTimer.current);
              leaveRef.current();
              swipe.setValue(0);
            });
          } else {
            Animated.spring(swipe, { toValue: 0, useNativeDriver: true, speed: 24, bounciness: 4 }).start();
          }
        },
        onPanResponderTerminate: () => {
          Animated.spring(swipe, { toValue: 0, useNativeDriver: true }).start();
        },
      }),
    [swipe],
  );
  React.useEffect(() => {
    leaveRef.current = () => {
      progress.setValue(0);
      setShowing(null);
      onDone();
    };
  });

  React.useEffect(() => {
    if (!message) return;
    /* A notice with a button on it is held long enough to reach the button. */
    const dwell = hasAction ? Math.max(DWELL_REFUSAL_MIN_MS, toastDwellMs(tone, message)) : toastDwellMs(tone, message);

    if (reduce) {
      progress.setValue(1);
      const t = setTimeout(leave, dwell);
      dwellTimer.current = t;
      return () => clearTimeout(t);
    }

    const enter = Animated.timing(progress, {
      toValue: 1,
      duration: 200,
      easing: Easing.bezier(0.2, 0, 0.2, 1),
      useNativeDriver: true,
    });
    enter.start();

    /* Leave BEFORE telling the store, so the exit is seen rather than cut off
       by the message being cleared out from under it. */
    const t = setTimeout(leave, dwell);
    dwellTimer.current = t;

    return () => {
      enter.stop();
      clearTimeout(t);
    };
  }, [message, tone, hasAction, leave, progress, reduce]);

  if (!showing) return null;
  /* An unknown tone draws as a plain note rather than taking the screen down
     — a toast is never worth a crash. */
  const look = TONE[showing.tone] ?? TONE.info;
  return (
    <Animated.View
      /* The card takes touches only on itself, never on the space around it,
         so it cannot swallow a tap meant for the screen underneath. */
      pointerEvents="box-none"
      accessibilityLiveRegion={look === TONE.error ? 'assertive' : 'polite'}
      style={[
        st.toast,
        { backgroundColor: look.tint, borderColor: look.edge },
        placement === 'top'
          ? { top: insets.top + 12 }
          : keyboardHeight > 0
            ? /* The tab bar hides while typing, so the keyboard is the floor. */
              { bottom: keyboardHeight + 12 }
            : /* Clears the floating bar and the round + beside it. */
              { bottom: TAB_BAR_HEIGHT + TAB_BAR_GAP + insets.bottom + 12 + lift },
        {
          opacity: progress,
          transform: [
            {
              translateY: progress.interpolate({
                inputRange: [0, 1],
                outputRange: [placement === 'top' ? -16 : 16, 0],
              }),
            },
            { translateX: swipe },
          ],
        },
      ]}
      {...pan.panHandlers}>
      <View style={st.toastIcon}>
        <Icon name={look.icon} size={20} color={look.ink} strokeWidth={2.4} />
      </View>
      <View style={{ flex: 1, gap: 2, paddingVertical: 2 }}>
        <Text
          accessibilityLabel={(showing.label ?? look.label) + '. ' + showing.message}
          style={[{ fontSize: 14, lineHeight: 20, color: C.ink }, weight(400)]}>
          <Text style={[{ fontSize: 13, lineHeight: 18, color: look.ink }, weight(700)]}>
            {(showing.label ?? look.label) + '\n'}
          </Text>
          {showing.message}
        </Text>
        {showing.action ? (
          <Pressable
            onPress={() => {
              const run = showing.action?.run;
              if (dwellTimer.current) clearTimeout(dwellTimer.current);
              leave();
              run?.();
            }}
            accessibilityRole="button"
            accessibilityLabel={showing.action.label}
            style={[st.toastAction, { borderColor: look.edge }]}>
            <Text style={[{ fontSize: 14, lineHeight: 20, color: look.ink }, weight(700)]}>{showing.action.label}</Text>
          </Pressable>
        ) : null}
      </View>
      <Pressable
        onPress={leave}
        accessibilityRole="button"
        accessibilityLabel="Close"
        hitSlop={10}
        style={st.toastClose}>
        <Icon name="close" size={16} color={look.ink} strokeWidth={2.2} />
      </Pressable>
    </Animated.View>
  );
}

/* ------------------------------------------------------------- bottom sheet */

export function BottomSheet({
  open,
  onClose,
  children,
  scroll = false,
  page,
}: {
  open: boolean;
  onClose: () => void;
  children: React.ReactNode;
  scroll?: boolean;
  /**
   * Which of several views the sheet is showing, where one sheet swaps its
   * content for another — the lead form and its area picker. Each page keeps
   * its own scroll position: a new page opens at its top rather than wherever
   * the last one was scrolled to, and going back lands where he left off.
   */
  page?: string;
}) {
  const keyboardHeight = useKeyboardHeight();
  const { height: screenHeight } = useWindowDimensions();
  const reveal = useRevealFocusedField(keyboardHeight);
  const scrollY = React.useRef(0);
  const pageOffsets = React.useRef<Record<string, number>>({});
  const shownPage = React.useRef(page);
  React.useEffect(() => {
    if (page === shownPage.current) return;
    pageOffsets.current[shownPage.current ?? ''] = scrollY.current;
    shownPage.current = page;
    const y = pageOffsets.current[page ?? ''] ?? 0;
    /* A frame later, so the new page has been laid out and is tall enough to
       scroll to where it was. */
    const frame = requestAnimationFrame(() => reveal.ref.current?.scrollTo({ y, animated: false }));
    return () => cancelAnimationFrame(frame);
  }, [page, reveal.ref]);
  const onScroll = React.useCallback(
    (e: NativeSyntheticEvent<NativeScrollEvent>) => {
      scrollY.current = e.nativeEvent.contentOffset.y;
      reveal.onScroll(e);
    },
    [reveal],
  );

  /**
   * The sheet sits ON the keyboard, on BOTH platforms.
   *
   * The first attempt lifted it on iOS and added padding INSIDE it on Android,
   * which was the wrong lever entirely: padding makes the sheet taller without
   * moving its bottom edge, so the form grew downwards and the field being
   * typed into stayed behind the keys. The sheet has to MOVE.
   *
   * `marginBottom` does it, because the scrim aligns to `flex-end` — pushing
   * the bottom edge up by exactly the keyboard's height puts the whole sheet
   * above it. Android needs this more than iOS, since an edge-to-edge window
   * never resizes for the keyboard at all.
   *
   * These sheets are where the writing happens — the reason for a leave
   * request, what the customer actually said about a complaint — so a field
   * behind the keyboard is the form being unusable, not merely awkward.
   */
  const available = Math.max(200, screenHeight - keyboardHeight - 80);
  /*
   * CLEAR OF THE NAVIGATION BAR. The modal is drawn edge-to-edge
   * (`navigationBarTranslucent`), so on a phone with the three-button bar —
   * most of the budget handsets this runs on — the last 48 points of every
   * sheet sat under Back, Home and Recents: Cancel and Confirm half-covered,
   * and a thumb aimed at Confirm landing on Home. While the keyboard is up it
   * is the floor instead, and the inset is not added twice.
   */
  const insets = useSafeAreaInsets();
  const bottomInset = keyboardHeight > 0 ? 0 : insets.bottom;
  const pad = { padding: 20, paddingBottom: 24 + bottomInset };

  return (
    <SheetModal open={open} onClose={onClose}>
      <View style={[st.sheet, keyboardHeight > 0 && { marginBottom: keyboardHeight }]}>
        {/* The grabber says the sheet can be pulled down — and now it can. */}
        <View style={[st.grabber, { marginTop: 8, marginBottom: -4 }]} />
        {scroll ? (
          <ScrollView
            ref={reveal.ref}
            onScroll={onScroll}
            scrollEventThrottle={16}
            style={{ maxHeight: available }}
            keyboardShouldPersistTaps="handled"
            keyboardDismissMode="interactive"
            showsVerticalScrollIndicator={false}>
            <View style={pad}>{children}</View>
          </ScrollView>
        ) : (
          <ScrollView
            ref={reveal.ref}
            onScroll={onScroll}
            scrollEventThrottle={16}
            style={{ maxHeight: available }}
            keyboardShouldPersistTaps="handled"
            showsVerticalScrollIndicator={false}>
            <View style={pad}>{children}</View>
          </ScrollView>
        )}
      </View>
    </SheetModal>
  );
}

/** The grabber-and-list sheet the FAB and the row overflow both open. */
export function ActionSheet({
  open,
  title,
  items,
  onClose,
  layout = 'list',
}: {
  open: boolean;
  title: string;
  /* `glyph: string` AND IT WANTS TO BE `IconName`. `Icon` falls back to the
     three-dot "more" glyph for a name it does not carry, so a typo here draws
     the very symbol that opened this sheet and nothing anywhere reports it —
     which is exactly how "Request a tour" shipped asking for a `cal` that did
     not exist. Narrowing it stops the build in ONE place first,
     `shell/AppFrame.tsx:306`, whose own `sheetItems` prop is typed `string`;
     annotate that as `IconName` and this line can follow, and then so can
     `Icon`'s own `name`. See the note on it. */
  items: { glyph: string; label: string; sub: string; run: () => void; tint?: string }[];
  onClose: () => void;
  /**
   * `quick` is the + sheet as Version 3 draws it: the first action as a navy
   * bar with a lime disc, the rest as two-column tiles. Every other sheet is
   * the plain list.
   */
  layout?: 'list' | 'quick';
}) {
  const keyboardHeight = useKeyboardHeight();
  /* Clear of the navigation bar — see `BottomSheet`. */
  const insets = useSafeAreaInsets();
  const bottomInset = keyboardHeight > 0 ? 0 : insets.bottom;
  return (
    <SheetModal open={open} onClose={onClose}>
      <View style={[st.sheet, keyboardHeight > 0 && { marginBottom: keyboardHeight }, { paddingTop: 8, paddingBottom: 24 + bottomInset, boxShadow: shadow.sheet }]}>
        <View style={st.grabber} />
        <Text
          accessibilityRole="header"
          style={[
            layout === 'quick'
              ? { fontSize: 20, lineHeight: 26, color: C.ink, paddingHorizontal: 20, paddingTop: 8, paddingBottom: 6 }
              : { fontSize: 17, lineHeight: 23, color: C.ink, paddingHorizontal: 20, paddingTop: 8, paddingBottom: 4 },
            weight(800),
          ]}>
          {title}
        </Text>
        {layout === 'quick' && items.length > 0 ? (
          <View style={{ paddingHorizontal: 16, gap: 10, paddingTop: 8 }}>
            <Pressable
              onPress={() => {
                onClose();
                items[0].run();
              }}
              accessibilityRole="button"
              accessibilityLabel={items[0].label + '. ' + items[0].sub}
              style={({ pressed }) => [st.quickHero, pressed && { opacity: 0.9 }]}>
              <View style={st.quickHeroDisc}>
                <Icon name={items[0].glyph} size={22} color={C.navy} strokeWidth={2} />
              </View>
              <View style={{ flex: 1, minWidth: 0 }}>
                <Text maxFontSizeMultiplier={BAR_FONT_CAP} style={[{ fontSize: 16, lineHeight: 22, color: '#FFFFFF' }, weight(800)]}>
                  {items[0].label}
                </Text>
                <Text maxFontSizeMultiplier={BAR_FONT_CAP} style={{ marginTop: 4, fontSize: 12, lineHeight: 16, color: C.onNavyMuted }}>
                  {items[0].sub}
                </Text>
              </View>
            </Pressable>
            <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 10 }}>
              {items.slice(1).map((i) => (
                <Pressable
                  key={i.label}
                  onPress={() => {
                    onClose();
                    i.run();
                  }}
                  accessibilityRole="button"
                  accessibilityLabel={i.label + '. ' + i.sub}
                  style={({ pressed }) => [st.quickTile, pressed && { backgroundColor: C.primaryTint }]}>
                  <Icon name={i.glyph} size={24} color={i.tint ?? C.primary} strokeWidth={2} />
                  <View>
                    <Text maxFontSizeMultiplier={BAR_FONT_CAP} style={[{ fontSize: 15, lineHeight: 21, color: C.ink }, weight(800)]}>
                      {i.label}
                    </Text>
                    <Text maxFontSizeMultiplier={BAR_FONT_CAP} style={{ marginTop: 2, fontSize: 11, lineHeight: 15, color: C.muted }}>
                      {i.sub}
                    </Text>
                  </View>
                </Pressable>
              ))}
            </View>
          </View>
        ) : null}
        {layout === 'quick' ? null : items.map((i) => (
          <Pressable
            key={i.label}
            onPress={() => {
              onClose();
              i.run();
            }}
            accessibilityRole="button"
            accessibilityLabel={i.label + '. ' + i.sub}
            style={({ pressed }) => [st.sheetRow, pressed && { backgroundColor: C.wash }]}>
            <View style={st.sheetGlyph}>
              <Icon name={i.glyph} size={18} color={C.body} />
            </View>
            <View style={{ flex: 1, minWidth: 0 }}>
              <Text maxFontSizeMultiplier={BAR_FONT_CAP} style={[{ fontSize: 15, lineHeight: 21, color: C.ink }, weight(500)]}>
                {i.label}
              </Text>
              <Text maxFontSizeMultiplier={BAR_FONT_CAP} style={[type.caption, { marginTop: 2 }]}>
                {i.sub}
              </Text>
            </View>
          </Pressable>
        ))}
      </View>
    </SheetModal>
  );
}

/* ---------------------------------------------------------------- confirm */

/**
 * The one dialog in the app that can demand a reason.
 *
 * Every destructive or off-plan action here — saving an unverified visit,
 * adding a stop nobody planned, pushing a task back, asking for an attendance
 * correction — is allowed. What it is not is silent: the reason is required,
 * and the copy says who reads it.
 */
export function ConfirmSheet({
  open,
  title,
  body,
  reasonLabel,
  confirmLabel,
  reason,
  onReason,
  error,
  onCancel,
  onConfirm,
  cancelLabel = 'Cancel',
  tone = 'warn',
  placeholder = 'Tell your manager what happened',
  subtitle,
  lead,
}: {
  open: boolean;
  title: string;
  body: string;
  reasonLabel?: string;
  confirmLabel: string;
  cancelLabel?: string;
  tone?: 'warn' | 'navy' | 'danger';
  placeholder?: string;
  subtitle?: string;
  lead?: { top?: string; bottom?: string; icon?: IconName; tint?: string; bg?: string };
  reason: string;
  onReason: (v: string) => void;
  error: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <BottomSheet open={open} onClose={onCancel}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
        {lead ? (
          <View
            style={{
              width: 52,
              height: 52,
              borderRadius: 16,
              backgroundColor: lead.bg ?? (lead.icon ? C.primaryTint : C.navy),
              alignItems: 'center',
              justifyContent: 'center',
            }}>
            {lead.icon ? (
              <Icon name={lead.icon} size={24} color={lead.tint ?? C.primaryDeep} strokeWidth={2} />
            ) : (
              <>
                {lead.top ? (
                  <Text style={[{ fontSize: 18, lineHeight: 20, color: lead.tint ?? C.lime }, weight(800)]}>{lead.top}</Text>
                ) : null}
                {lead.bottom ? (
                  <Text style={[{ fontSize: 11, lineHeight: 13, color: C.onNavyMuted }, weight(600)]}>{lead.bottom}</Text>
                ) : null}
              </>
            )}
          </View>
        ) : null}
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text style={[{ fontSize: 20, lineHeight: 26, color: C.ink, letterSpacing: -0.4 }, weight(800)]}>{title}</Text>
          {subtitle ? <Text style={[type.caption, { marginTop: 2 }]}>{subtitle}</Text> : null}
        </View>
      </View>
      <Text style={[type.body, { marginTop: 10 }]}>{body}</Text>
      {reasonLabel ? (
        <View style={{ marginTop: 14 }}>
          <Text style={[type.label, { marginBottom: 6 }]}>{reasonLabel}</Text>
          <Input
            value={reason}
            onChangeText={onReason}
            multiline
            invalid={error}
            placeholder={placeholder}
            style={{ minHeight: 88, fontSize: 15 }}
          />
          {error ? <Text style={{ fontSize: 13, lineHeight: 18, color: C.danger, marginTop: 6 }}>Please write a reason.</Text> : null}
        </View>
      ) : null}
      <View style={{ flexDirection: 'row', gap: 10, marginTop: 16 }}>
        <SecondaryButton label={cancelLabel} onPress={onCancel} style={{ flex: 1, minHeight: 60, borderRadius: 30 }} />
        <PrimaryButton label={confirmLabel} onPress={onConfirm} tone={tone} style={{ flex: 1, minHeight: 60, borderRadius: 30 }} />
      </View>
    </BottomSheet>
  );
}

/* --------------------------------------------------------------- calendar */

export type CalendarProps = {
  /** ISO day currently chosen, or '' for none. */
  selected: string;
  onPick: (iso: string) => void;
  /** Shades the days between two ISO dates, for a leave range. */
  rangeFrom?: string;
  rangeTo?: string;
  /** Returning a sentence refuses the day and says why. */
  disabledReason?: (iso: string) => string | null;
  /** Six full weeks keeps the sheet from resizing as months change. */
  fixedWeeks?: boolean;
};

export function Calendar({ selected, onPick, rangeFrom, rangeTo, disabledReason, fixedWeeks = true }: CalendarProps) {
  /* THE PHONE'S OWN ZONE, deliberately. A calendar is a picture of the days on
     the wall where he is standing, and every handset this ships to is set to
     India time; `isoDate` reads the same zone, so a cell and the ISO day it
     hands back can never disagree. Anything stored against a business day is
     converted by the caller, which is where `Asia/Kolkata` is named. */
  const today = React.useMemo(() => {
    const d = new Date();
    d.setHours(0, 0, 0, 0);
    return d;
  }, []);
  const [offset, setOffset] = React.useState(0);
  const shown = new Date(today.getFullYear(), today.getMonth() + offset, 1);
  /*
   * WHY A DAY CANNOT BE PICKED, said where the tap was.
   *
   * Callers have always passed a sentence for each refused day — "Last day
   * cannot be before the first day", "That day has passed." — and the grid used
   * it only as a yes/no: the cell went grey and a tap on it did nothing. Nine
   * screens wrote reasons nobody ever saw, and a dead tap reads as a frozen
   * phone. The sentence is shown under the grid instead — not as a toast,
   * because this grid lives in a sheet and a sheet is exactly where a toast
   * used to go unseen.
   */
  const [refused, setRefused] = React.useState<string | null>(null);

  /* A month change SLIDES the way it went — next month comes in from the
     right, the previous from the left — so it reads as paging through time
     rather than as the grid being redrawn with different numbers. */
  const reduce = useReduceMotion();
  const slide = React.useRef(new Animated.Value(0)).current;
  const page = (by: number) => {
    feedback('select');
    setRefused(null);
    setOffset(offset + by);
    if (reduce) return;
    slide.setValue(by * 24);
    Animated.timing(slide, { toValue: 0, duration: 220, easing: EASE, useNativeDriver: true }).start();
  };
  const todayIso = isoDate(today);

  /* Weeks start on Monday, which is how a working week is read here. */
  const lead = (shown.getDay() + 6) % 7;
  const cells: (Date | null)[] = [];
  if (fixedWeeks) {
    const first = new Date(shown);
    first.setDate(1 - lead);
    for (let i = 0; i < 42; i++) {
      const d = new Date(first);
      d.setDate(first.getDate() + i);
      cells.push(d);
    }
  } else {
    for (let i = 0; i < lead; i++) cells.push(null);
    const total = new Date(shown.getFullYear(), shown.getMonth() + 1, 0).getDate();
    for (let d = 1; d <= total; d++) cells.push(new Date(shown.getFullYear(), shown.getMonth(), d));
  }

  return (
    <View>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
        <Pressable onPress={() => page(-1)} accessibilityRole="button" accessibilityLabel="Previous month" style={st.calNav}>
          <Icon name="back" size={18} color={C.ink} strokeWidth={2} />
        </Pressable>
        <Text style={[{ flex: 1, textAlign: 'center', fontSize: 17, lineHeight: 24, color: C.ink }, weight(800)]}>
          {monthName(shown.getMonth()) + ' ' + shown.getFullYear()}
        </Text>
        <Pressable onPress={() => page(1)} accessibilityRole="button" accessibilityLabel="Next month" style={st.calNav}>
          <Icon name="forward" size={18} color={C.ink} strokeWidth={2} />
        </Pressable>
      </View>

      <View style={{ flexDirection: 'row', marginTop: 4 }}>
        {['M', 'T', 'W', 'T', 'F', 'S', 'S'].map((d, i) => (
          <Text key={i} maxFontSizeMultiplier={BAR_FONT_CAP} style={[{ flex: 1, height: 28, textAlign: 'center', lineHeight: 28, fontSize: 12, color: C.muted }, weight(600)]}>
            {d}
          </Text>
        ))}
      </View>

      <Animated.View
        style={{
          flexDirection: 'row',
          flexWrap: 'wrap',
          opacity: slide.interpolate({ inputRange: [-24, 0, 24], outputRange: [0.2, 1, 0.2] }),
          transform: [{ translateX: slide }],
        }}>
        {cells.map((d, i) => {
          if (!d) return <View key={i} style={{ width: `${100 / 7}%`, height: 44 }} />;
          const key = isoDate(d);
          const inMonth = d.getMonth() === shown.getMonth();
          const isToday = key === todayIso;
          const picked = key === selected;
          const between = !!rangeFrom && !!rangeTo && key > rangeFrom && key < rangeTo;
          const refusal = disabledReason ? disabledReason(key) : null;
          const off = !!refusal;
          return (
            <Pressable
              key={i}
              onPress={() => {
                if (off) {
                  feedback('warning');
                  setRefused(refusal);
                  return;
                }
                setRefused(null);
                if (!picked) feedback('select');
                onPick(key);
              }}
              accessibilityRole="button"
              accessibilityLabel={d.getDate() + ' ' + monthName(d.getMonth())}
              accessibilityHint={refusal ?? undefined}
              accessibilityState={{ selected: picked, disabled: off }}
              style={{
                width: `${100 / 7}%`,
                height: 44,
                alignItems: 'center',
                justifyContent: 'center',
              }}>
              <View
                style={{
                  width: 40,
                  height: 40,
                  borderRadius: between && !picked ? 0 : 20,
                  alignItems: 'center',
                  justifyContent: 'center',
                  backgroundColor: picked ? C.navy : between ? C.primaryTint : 'transparent',
                  borderWidth: isToday && !picked ? 1.5 : 0,
                  borderColor: C.primary,
                }}>
                <Text
                  maxFontSizeMultiplier={BAR_FONT_CAP}
                  style={[
                    {
                      fontSize: 15, lineHeight: 21,
                      color: picked ? C.lime : off || !inMonth ? C.faint : isToday ? C.primary : C.ink,
                    },
                    weight(picked || isToday ? 800 : 500),
                    tabular,
                  ]}>
                  {d.getDate()}
                </Text>
              </View>
            </Pressable>
          );
        })}
      </Animated.View>
      <Presence show={!!refused}>
        <Text accessibilityLiveRegion="polite" style={{ fontSize: 13, lineHeight: 18, color: C.danger, marginTop: 8, textAlign: 'center' }}>
          {refused}
        </Text>
      </Presence>
    </View>
  );
}

const st = StyleSheet.create({
  sheet: {
    width: '100%',
    backgroundColor: C.surface,
    borderTopLeftRadius: radius.sheetTall,
    borderTopRightRadius: radius.sheetTall,
  },
  grabber: {
    width: 40,
    height: 5,
    borderRadius: 3,
    backgroundColor: C.border,
    alignSelf: 'center',
    marginVertical: 6,
  },
  quickHero: {
    minHeight: 72,
    borderRadius: 22,
    backgroundColor: C.navy,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 16,
    paddingVertical: 10,
  },
  quickHeroDisc: {
    width: 44,
    height: 44,
    borderRadius: 22,
    backgroundColor: C.lime,
    alignItems: 'center',
    justifyContent: 'center',
  },
  quickTile: {
    flexBasis: '47%',
    flexGrow: 1,
    minHeight: 100,
    borderRadius: 20,
    backgroundColor: C.canvas,
    padding: 12,
    justifyContent: 'space-between',
  },
  sheetRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 14,
    /* At least 60, and taller when a large font wraps the sub-line rather
       than cutting it off. */
    minHeight: 60,
    paddingVertical: 6,
    paddingHorizontal: 16,
  },
  sheetGlyph: {
    width: HIT,
    height: HIT,
    borderRadius: HIT / 2,
    backgroundColor: C.primaryTint,
    alignItems: 'center',
    justifyContent: 'center',
  },
  calNav: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center', borderRadius: 22, backgroundColor: C.canvas },
  toast: {
    position: 'absolute',
    left: 16,
    right: 16,
    /* `bottom` is set on the element — see the note on `Toast`. */
    zIndex: 50,
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 12,
    /* Tint and edge come from the tone, on the element. */
    borderWidth: 1,
    borderRadius: 16,
    paddingLeft: 14,
    paddingRight: 4,
    paddingVertical: 10,
    minHeight: 56,
    overflow: 'hidden',
    boxShadow: '0 8px 24px -10px rgba(22,22,22,0.20)',
  },
  toastIcon: {
    width: 20,
    height: 20,
    marginTop: 2,
    alignItems: 'center',
    justifyContent: 'center',
  },
  toastAction: {
    alignSelf: 'flex-start',
    marginTop: 6,
    minHeight: 36,
    paddingHorizontal: 12,
    justifyContent: 'center',
    borderWidth: 1,
    borderRadius: 10,
    backgroundColor: C.surface,
  },
  toastClose: {
    width: 36,
    height: 36,
    borderRadius: 18,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
