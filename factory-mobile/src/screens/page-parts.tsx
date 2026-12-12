/* The parts the pages opened from More share: their title row, a refusal, a fact, a chip, an answer, a lot. */
import type { ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import { words } from "../logic/floor";
import { useApp } from "../state/store";
import { Bit, C, Card, IconTile, Pill, Press, Row, Txt, ui } from "../ui";

/** Why something did not happen, as the server or the phone says it. */
export type Trouble = { title: string; text: string; fix: string };

export function Problem({ e }: { e: Trouble }) {
  return (
    <View style={st.problem}>
      <Txt s={17} w={700} c={C.red}>{e.title}</Txt>
      <Txt s={15} lh={22} style={st.problemText}>{e.text}</Txt>
      <Txt s={15} lh={22} style={st.problemText}><Bit w={700}>What to do: </Bit>{e.fix}</Txt>
    </View>
  );
}

/** A round button in a page's title row. */
export function RoundButton({ icon, label, onPress, size = 44, iconSize = 22 }: { icon: string; label: string; onPress: () => void; size?: number; iconSize?: number }) {
  return (
    <Press onPress={onPress} label={label} style={st.round}>
      <IconTile icon={icon} size={size} bg={C.violetTint} color={C.violetInk} iconSize={iconSize} />
    </Press>
  );
}

/** The title row: back (or close), the page's name, and refresh where the list can be asked again. */
export function PageTop({ title, sub, mono, gap = 10, close, onBack, onRefresh }: { title: string; sub?: string; mono?: boolean; gap?: number; close?: boolean; onBack: () => void; onRefresh?: () => void }) {
  useApp((s) => s.lang);
  return (
    <Row gap={gap}>
      <RoundButton icon={close ? "x" : "back"} label={close ? "Close" : words().back} onPress={onBack} />
      <View style={ui.grow}>
        <Txt s={20} w={700} mono={mono}>{title}</Txt>
        {!!sub && <Txt s={13} c={C.mute}>{sub}</Txt>}
      </View>
      {onRefresh && <RoundButton icon="sync" label="Refresh" onPress={onRefresh} />}
    </Row>
  );
}

/** A label and its value on one line, ruled off from the next. */
export function Fact({ l, v, c = C.ink }: { l: string; v: string; c?: string }) {
  return (
    <View style={st.fact}>
      <Txt s={15} c={C.mute} style={ui.shrink}>{l}</Txt>
      <Txt s={15} w={700} c={c} style={[ui.grow, st.right]}>{v}</Txt>
    </View>
  );
}

/** One of several lists or kinds, with how many are in it where that is known. */
export function Chip({ l, on, n, onPress }: { l: string; on: boolean; n?: number; onPress: () => void }) {
  const fg = on ? C.white : C.violetInk;
  return (
    <Press onPress={onPress} touch="pick" selected={on} style={[st.chip, { backgroundColor: on ? C.violet : C.violetTint }]}>
      <Txt s={15} w={600} c={fg} style={ui.shrink}>{l}</Txt>
      {n != null && (
        <View style={[st.count, { backgroundColor: on ? "rgba(255,255,255,0.25)" : C.white }]}>
          <Txt s={12} w={600} lh={20} c={fg}>{String(n)}</Txt>
        </View>
      )}
    </Press>
  );
}

/** Nothing to list, or still loading, said in a card of its own. */
export function Blank({ children, lh, s = 15, style }: { children: ReactNode; lh?: number; s?: number; style?: object }) {
  return (
    <Card style={[st.blank, style]}>
      <Txt s={s} lh={lh} c={C.mute} center>{children}</Txt>
    </Card>
  );
}

/** A section's name inside a page. */
export const Heading = ({ children }: { children: string }) => <Txt s={18} w={700}>{children}</Txt>;

/** A section's name with how much is in it at the other end. */
export function HeadingRow({ title, right }: { title: string; right: string }) {
  return (
    <View style={st.headingRow}>
      <Heading>{title}</Heading>
      <Txt s={14} c={C.mute}>{right}</Txt>
    </View>
  );
}

/** The top of an answer: a tick or a warning, and what it is about. */
export function AnswerHead({ ok, title, sub, plain }: { ok: boolean; title: string; sub: string; plain?: boolean }) {
  return (
    <Row gap={12}>
      <IconTile icon={ok ? "check" : "alert"} size={52} bg={ok ? C.greenTint : C.redTint} color={ok ? C.green : C.red} iconSize={28} />
      <View style={ui.grow}>
        <Txt s={22} w={700} c={plain ? C.ink : ok ? C.green : C.red}>{title}</Txt>
        <Txt s={15} c={C.mute}>{sub}</Txt>
      </View>
    </Row>
  );
}

/** The card an answer sits in, ruled green or red. */
export function AnswerCard({ ok, children }: { ok: boolean; children: ReactNode }) {
  return <Card style={[st.answer, { borderColor: ok ? OK_LINE : C.redLine }]}>{children}</Card>;
}

export type Tag = { l: string; bg: string; fg: string };

/** A lot waiting for a check, and what is known of it. */
export function LotCard({ name, code, line, tags, onPress }: { name: string; code: string; line: string; tags: Tag[]; onPress: () => void }) {
  return (
    <Press onPress={onPress} style={[ui.card, st.lot]}>
      <Row gap={8}>
        <Txt s={17} w={700} style={ui.grow}>{name}</Txt>
        <Txt s={13} c={C.mute} mono style={ui.shrink}>{code}</Txt>
      </Row>
      <Txt s={14} c={C.ink2}>{line}</Txt>
      <View style={st.tags}>
        {tags.map((t) => <Pill key={t.l} {...t} />)}
      </View>
    </Press>
  );
}

/** The edge of something that went through; a shade off the list's own green line. */
export const OK_LINE = "#BFE3CC";

const st = StyleSheet.create({
  round: { flexShrink: 0 },
  problem: { padding: 14, borderRadius: 14, backgroundColor: C.redTint },
  problemText: { marginTop: 6 },
  fact: { flexDirection: "row", justifyContent: "space-between", gap: 12, paddingVertical: 10, borderBottomWidth: 1, borderBottomColor: C.line2 },
  right: { textAlign: "right" },
  chip: { flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 1, paddingVertical: 10, paddingHorizontal: 14, borderRadius: 18 },
  count: { flexShrink: 0, paddingHorizontal: 6, borderRadius: 10 },
  blank: { padding: 20 },
  headingRow: { flexDirection: "row", alignItems: "baseline", justifyContent: "space-between" },
  answer: { padding: 16, borderWidth: 2 },
  lot: { paddingVertical: 14, paddingHorizontal: 16, gap: 6 },
  tags: { flexDirection: "row", flexWrap: "wrap", gap: 6 },
});

/** The shapes these pages repeat. */
export const page = StyleSheet.create({
  /** A page of parts 14 apart. */
  inner: { padding: 16, gap: 14 },
  /** The same padding where a long list draws the spaces itself. */
  list: { padding: 16 },
  wrap: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  /** A box of one line of typing. */
  line: { width: "100%", height: 48, minHeight: 48, borderWidth: 1.5, borderColor: C.line, borderRadius: 12, paddingHorizontal: 12, fontSize: 17, color: C.ink, backgroundColor: C.white },
  /** One of two or three answers side by side. */
  choice: { flex: 1, height: 48, borderRadius: 12, borderWidth: 2, alignItems: "center", justifyContent: "center" },
});
