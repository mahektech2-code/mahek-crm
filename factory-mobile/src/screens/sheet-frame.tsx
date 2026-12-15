/* ---------------------------------------------------------------------------
 * THE FRAME EVERY SHEET STANDS IN, and the few parts sheets share.
 *
 * `SheetStage` is the dark behind and the white panel that rises over it. It
 * stays up while one sheet turns into another (a job's sheet into the number
 * pad and back), so the dark does not blink. `SheetFrame` is what a sheet puts
 * on it: its title, its content, its buttons.
 * ------------------------------------------------------------------------- */
import type { ReactNode } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { art, ic, type ArtKind } from "../art";
import type { Sheet } from "../model";
import { set, useApp } from "../state/store";
import { Button, C, FadeIn, memoRow, Press, RiseIn, Row, Scroller, Txt, ui, type ButtonKind } from "../ui";

export const closeSheet = () => set({ sheet: null });

/** The open sheet, if it is of this kind. Null while it is closing. */
export function useSheet<K extends Sheet["type"]>(type: K) {
  return useApp((s) => (s.sheet?.type === type ? (s.sheet as Extract<Sheet, { type: K }>) : null));
}

export function SheetStage({ children }: { children: ReactNode }) {
  return (
    <View style={st.stage} accessibilityViewIsModal>
      <FadeIn style={st.scrim}>
        {/* Not read out: every sheet has its own Back or Close. */}
        <Pressable accessible={false} onPress={closeSheet} style={ui.fill} />
      </FadeIn>
      <RiseIn style={st.panel}>{children}</RiseIn>
    </View>
  );
}

/** A button at the foot of a sheet. `flex` shares the line with the others; alone it takes all of it. */
export type Act = { l: string; run: () => void; kind?: ButtonKind; flex?: number; h?: number; s?: number };

/** `list`: the content is a long list that scrolls by itself, given whole. */
export function SheetFrame({ title, sub, acts, list, children }: { title: string; sub?: string; acts: Act[]; list?: boolean; children: ReactNode }) {
  return (
    <>
      <View style={st.handle} />
      <View style={st.head}>
        <Txt s={21} lh={27} w={700}>{title}</Txt>
        {!!sub && <Txt s={15} lh={21} c={C.mute} style={{ marginTop: 4 }}>{sub}</Txt>}
      </View>
      {list ? children : <Scroller sheet inner={sheetInner}>{children}</Scroller>}
      <View style={st.acts}>
        {acts.map((a) => <Button key={a.l} kind={a.kind ?? "s"} label={a.l} onPress={a.run} h={a.h ?? 58} s={a.s} style={a.flex ? { flex: a.flex } : undefined} />)}
      </View>
    </>
  );
}

/** A question inside a sheet, over its choices. */
export const Ask = ({ children }: { children: ReactNode }) => <Txt s={14} w={700} c={C.ink2} style={{ marginBottom: 8 }}>{children}</Txt>;

type Choice = {
  v: string;
  l: string;
  on: boolean;
  onPick: (v: string) => void;
  /** Its picture: a product's, or an icon. */
  kind?: ArtKind;
  col?: string;
  tag?: string;
  icon?: string;
  sub?: string;
  /** The smaller words and picture a sheet with three to a line has room for. */
  small?: boolean;
  h?: number;
};

/** One of several, as a tile. Drawn again only when it is chosen or let go, so `onPick` must not change between draws. */
export const ChoiceTile = memoRow(function ChoiceTile({ v, l, on, onPick, kind, col, tag, icon, sub, small, h }: Choice) {
  return (
    <Press touch="pick" selected={on} onPress={() => onPick(v)} style={[st.tile, on ? st.tileOn : st.tileOff, h != null && { height: h }, !!icon && { gap: 6 }]}>
      {!!kind && <View style={st.pic}>{art(kind, col, tag, small ? 44 : 48)}</View>}
      {!!icon && <View style={st.pic}>{ic(icon, 26, C.ink)}</View>}
      {small ? <Txt s={13} lh={17} w={700} center style={{ marginTop: 4 }}>{l}</Txt> : <Txt s={15} lh={20} w={700} center>{l}</Txt>}
      {!!sub && <Txt s={11} c={C.mute} center style={{ marginTop: 2 }}>{sub}</Txt>}
    </Press>
  );
});

/** The pale box of lines: what is set, and which of it can be changed. */
export const Lines = ({ children }: { children: ReactNode }) => <View style={st.lines}>{children}</View>;

export function Line({ l, v, run, rule }: { l: string; v: string; run?: () => void; rule?: boolean }) {
  const inside = (
    <>
      <Txt s={14} c={C.mute} style={{ flex: 1 }}>{l}</Txt>
      <Txt w={700} style={[ui.shrink, { textAlign: "right" }]}>{v}</Txt>
      {run && ic("chev", 24, C.faint)}
    </>
  );
  const box = [ui.row, st.line, rule && st.rule];
  return run ? <Press onPress={run} style={box}>{inside}</Press> : <View style={box}>{inside}</View>;
}

/** How many: one less, the number itself to type, one more. */
export function Stepper({ ask, v, onLess, onMore, onType }: { ask: string; v: string; onLess: () => void; onMore: () => void; onType: () => void }) {
  return (
    <View>
      <Ask>{ask}</Ask>
      <Row gap={10}>
        <StepKey sign="−" onPress={onLess} />
        <Press onPress={onType} style={st.count}><Txt s={26} w={800} center>{v}</Txt></Press>
        <StepKey sign="+" onPress={onMore} />
      </Row>
    </View>
  );
}

const StepKey = ({ sign, onPress }: { sign: string; onPress: () => void }) => <Press touch="pick" onPress={onPress} style={st.key}><Txt s={30} w={700} c={C.violetInk} center>{sign}</Txt></Press>;

/** The space round a sheet's content and between its parts. */
export const sheetInner = { paddingTop: 8, paddingHorizontal: 20, paddingBottom: 14, gap: 12 } as const;

const st = StyleSheet.create({
  stage: { position: "absolute", top: 0, left: 0, right: 0, bottom: 0, zIndex: 40, flexDirection: "row", alignItems: "flex-end" },
  scrim: { position: "absolute", top: 0, left: 0, right: 0, bottom: 0, backgroundColor: "rgba(14,16,22,0.5)" },
  panel: { width: "100%", maxHeight: "92%", flexShrink: 1, backgroundColor: C.white, borderTopLeftRadius: 26, borderTopRightRadius: 26 },
  handle: { width: 44, height: 5, borderRadius: 3, backgroundColor: C.line, marginTop: 10, alignSelf: "center", flexShrink: 0 },
  head: { paddingTop: 12, paddingHorizontal: 20, paddingBottom: 6, flexShrink: 0 },
  acts: { flexShrink: 0, flexDirection: "row", gap: 10, paddingTop: 12, paddingHorizontal: 20, paddingBottom: 18, borderTopWidth: 1, borderTopColor: C.line2 },
  tile: { paddingVertical: 10, paddingHorizontal: 6, borderRadius: 14, justifyContent: "center" },
  tileOn: { borderWidth: 3, borderColor: C.violet, backgroundColor: C.violetTint2 },
  tileOff: { borderWidth: 1, borderColor: C.line, backgroundColor: C.white },
  pic: { alignItems: "center" },
  lines: { paddingVertical: 2, paddingHorizontal: 14, borderRadius: 16, backgroundColor: C.bg },
  line: { gap: 10, width: "100%", paddingVertical: 12 },
  rule: { borderTopWidth: 1, borderTopColor: C.line2 },
  count: { flex: 1, height: 58, borderRadius: 14, borderWidth: 2, borderColor: C.violet, backgroundColor: C.white, justifyContent: "center" },
  key: { width: 58, height: 58, borderRadius: 14, backgroundColor: C.violetTint, justifyContent: "center", flexShrink: 0 },
});
