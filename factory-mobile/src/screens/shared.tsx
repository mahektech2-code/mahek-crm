import type { ReactNode } from "react";
import { View } from "react-native";
import { DEPT_TINT, inDept, myDepts } from "@/lib/factory/rules";
import type { Lot, Proc, Task } from "@/lib/factory/types";
import { art, ic } from "../art";
import { takeOffBox } from "../logic/boxes";
import { PC } from "../logic/constants";
import { floor, myDept, myTasks, pickDept, words } from "../logic/floor";
import { get, set, useApp } from "../state/store";
import { Avatar, C, Card, IconTile, Press, Row, Txt, ui } from "../ui";

/** The words for a department, a network state… looked up by the key the data carries. */
export const wordFor = (k: string) => (words() as Record<string, string>)[k];

/** A person's initials on their own colour, by their key in the roster. */
export function PersonAvatar({ who, ini, size, onPress, label }: { who: string; ini: string; size?: number; onPress?: () => void; label?: string }) {
  return <Avatar at={personAt(who)} ini={ini} size={size} onPress={onPress} label={label} />;
}

/** Their place in the roster, which is what picks their colour. */
export function personAt(key: string): number {
  const db = get().db;
  const i = db ? Object.keys(db.emp).indexOf(key) : 0;
  return i < 0 ? key.length : i;
}

/** The department switch: a pill under the name for somebody who works more than one department. */
export function DeptPill() {
  const { me } = useApp((s) => ({ me: s.me, dept: s.dept, lang: s.lang }));
  const T = words();
  if (!me || myDepts(me).length < 2) return null;
  const d = myDept();
  const [bg, fg] = d ? DEPT_TINT[d] : [C.violetTint, C.violetDeep];
  return (
    <Press onPress={() => set({ sheet: { type: "dept" } })} label={T.whichWork} style={[ui.row, { alignSelf: "flex-start", gap: 6, height: 28, paddingLeft: 10, paddingRight: 6, marginTop: 3, borderRadius: 14, borderWidth: 1.5, borderColor: fg + "33", backgroundColor: bg, maxWidth: "100%" }]}>
      {ic(d ? PC[d] : "list", 15, fg)}
      <Txt s={13} w={700} c={fg} lines={1} style={ui.shrink}>{d ? wordFor(d) : T.allWork}</Txt>
      {ic("chev", 16, fg)}
    </Press>
  );
}

/** The department chips across the top of a list: all of theirs, then each one with its open jobs. */
export function DeptChips() {
  const { me } = useApp((s) => ({ me: s.me, dept: s.dept, db: s.db, lang: s.lang }));
  if (!me) return null;
  const T = words(), ds = myDepts(me);
  if (ds.length < 2) return null;
  const d = myDept();
  const open = (p: Proc | null) => myTasks().filter((t) => t.status !== "done" && inDept(me, p, t.proc)).length;
  const chip = (p: Proc | null) => {
    const on = d === p, n = open(p), fg = on ? C.white : C.ink2;
    return (
      <Press key={p ?? "all"} touch="pick" selected={on} onPress={() => !on && pickDept(p)} style={[ui.row, { gap: 6, height: 40, paddingHorizontal: 14, borderRadius: 20, backgroundColor: on ? C.violet : C.white }, !on && { borderWidth: 1, borderColor: C.line }]}>
        {ic(p ? PC[p] : "list", 17, fg)}
        <Txt s={14} w={700} c={fg} lines={1}>{p ? wordFor(p) : T.allWork}</Txt>
        <View style={{ minWidth: 22, height: 22, paddingHorizontal: 6, borderRadius: 11, backgroundColor: on ? "rgba(255,255,255,0.22)" : n ? C.violetTint : C.bg }}>
          <Txt s={12} w={700} lh={22} center c={on ? C.white : n ? C.violetDeep : C.mute}>{n}</Txt>
        </View>
      </Press>
    );
  };
  return (
    <View accessibilityRole="tablist" accessibilityLabel={T.whichWork} style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, paddingTop: 2, paddingBottom: 4 }}>
      {chip(null)}
      {ds.map((p) => chip(p))}
    </View>
  );
}

/** The picture of what a job makes or moves. */
export function taskArt(t: Task, s: number) {
  const db = floor();
  if (t.proc === "mixing") {
    const f = db.sfg[t.item!];
    return art("tank", f?.col, f?.short, s);
  }
  if (t.proc === "filling") {
    const k = db.sku[t.item!];
    return art(k?.kind ?? "can", k?.col, k?.tag, s);
  }
  if (t.proc === "packing") {
    const b = db.box[t.item!], k = b && db.sku[b.sku];
    return art("box", k?.col, b ? b.cpb + "×" + k?.tag : "", s);
  }
  return art("truck", "", "", s);
}

/** The picture of what a label is on. */
export function lotArt(x: Lot | undefined, s: number) {
  if (!x) return null;
  const db = floor();
  if (x.type === "rm") return art("rm", db.rm[x.item]?.col, db.rm[x.item]?.code, s);
  if (x.type === "sfg") {
    const f = db.sfg[x.item];
    return art("tank", f?.col, f?.short, s);
  }
  if (x.type === "pm") {
    const nm = (db.pm[x.item] ?? "").toLowerCase();
    const k = Object.values(db.sku).find((z) => z.pm === x.item);
    return art(nm.includes("drum") || k?.kind === "drum" ? "drum" : "can", "#9BA3B2", k?.tag ?? "", s);
  }
  if (x.type === "fg") {
    const k = db.sku[x.item];
    return art(k?.kind ?? "can", k?.col, k?.tag, s);
  }
  const b = db.box[x.item], k = b && db.sku[b.sku];
  return art("box", k?.col, b ? b.cpb + "×" + k?.tag : "", s);
}

/** The boxes scanned onto a one-order loading, each of which can be taken off. */
export function BoxesOn({ t }: { t: Task }) {
  const b = useApp((s) => s.board);
  if (!b || b.order !== t.order || !b.boxes.length) return null;
  return (
    <Card style={{ padding: 14 }}>
      <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "baseline" }}>
        <Txt s={17} w={700}>Boxes on the lorry</Txt>
        <Txt s={14} c={C.mute}>{b.boxes.length + " scanned"}</Txt>
      </View>
      {b.boxes.map((x) => (
        <Row key={x.id} gap={10} style={{ paddingVertical: 10, borderTopWidth: 1, borderTopColor: C.line2 }}>
          <View style={ui.grow}>
            <Txt s={14} w={600} mono>{x.id}</Txt>
            <Txt s={13} c={C.mute} style={{ marginTop: 1 }}>{x.sku + " · lot " + x.lot}</Txt>
          </View>
          <Press onPress={() => void takeOffBox(x.id)} style={[ui.middle, { height: 40, paddingHorizontal: 14, borderRadius: 12, borderWidth: 1, borderColor: "#F3C8C5", backgroundColor: C.white }]}>
            <Txt s={14} w={700} c={C.red}>Take off</Txt>
          </Press>
        </Row>
      ))}
    </Card>
  );
}

/* ================================================================ More and Settings
 * WORK is the More tab — what somebody does on the floor besides their tasks.
 * SETTINGS is its own page — who they are, the language, the PIN, help and
 * signing out — opened from the bottom bar or by tapping their name.
 * ------------------------------------------------------------------------- */
export function MenuRow({ title, sub, icon, onPress, danger, badge }: { title: string; sub?: string; icon: string; onPress: () => void; danger?: boolean; badge?: number }) {
  return (
    <Press onPress={onPress} style={[ui.row, { gap: 14, width: "100%", minHeight: 68, paddingVertical: 12, paddingHorizontal: 14, borderRadius: 16, borderWidth: 1, borderColor: danger ? C.redLine : C.line, backgroundColor: C.white }]}>
      <IconTile icon={icon} size={44} radius={12} bg={danger ? C.redTint : C.violetTint} color={danger ? C.red : C.violetInk} iconSize={22} />
      <View style={ui.grow}>
        <Txt s={17} lh={22} w={700} c={danger ? C.red : C.ink}>{title}</Txt>
        {!!sub && <Txt s={14} lh={19} c={C.mute} style={{ marginTop: 2 }}>{sub}</Txt>}
      </View>
      {!!badge && (
        <View style={[ui.middle, { minWidth: 26, height: 26, paddingHorizontal: 8, borderRadius: 13, backgroundColor: C.amberTint }]}>
          <Txt s={13} w={700} c={C.amber}>{String(badge)}</Txt>
        </View>
      )}
      {ic("chev", 22, C.faint)}
    </Press>
  );
}

/** A page's title, with a way back where it was opened from another. */
export function PageHead({ title, sub, onBack }: { title: string; sub?: string; onBack?: () => void }) {
  return (
    <Row gap={12} style={{ minHeight: 48 }}>
      {onBack && (
        <Press onPress={onBack} label={words().back}>
          <IconTile icon="back" size={44} bg={C.violetTint} color={C.violetInk} iconSize={22} />
        </Press>
      )}
      <View style={ui.grow}>
        <Txt s={24} lh={30} w={700}>{title}</Txt>
        {!!sub && <Txt s={14} lh={19} c={C.mute} style={{ marginTop: 2 }}>{sub}</Txt>}
      </View>
    </Row>
  );
}

export function SectionLabel({ children }: { children: ReactNode }) {
  return <Txt s={13} lh={18} w={700} ls={0.78} c={C.mute} style={{ textTransform: "uppercase", marginTop: 6 }}>{children}</Txt>;
}
