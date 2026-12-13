import { Pressable, StyleSheet, View } from "react-native";
import { nf } from "@/lib/factory/rules";
import type { ReqCard, ReqItem, ReqKit, ReqLine } from "@/lib/factory/types";
import { ic } from "../art";
import { showToast } from "../logic/floor";
import { addReqLine, askReqItem, cancelReqLine, loadReq, pickReqDay, reqBack, reqDay, reqDayWords, reqQuick, sendReq, setReq, startReq } from "../logic/requirement";
import type { ReqEntry } from "../model";
import { get, useApp } from "../state/store";
import { Bit, Button, C, Card, FadeIn, Field, IconTile, LongList, memoRow, Notice, Pill, Press, RiseIn, Row, Scroller, Txt, ui } from "../ui";
import { Blank, Chip, page as shape, PageTop, Problem, RoundButton } from "./page-parts";
import { SectionLabel } from "./shared";

type Kit = Extract<ReqKit, { ok: true }>;
type Step = { s: ReqEntry; kit: Kit };

const YELLOW = "#F0B43C";
const unitWord = (u: string) => (u === "Litre" ? "L" : u === "Kg" ? "kg" : "pcs");
const qtyWord = (n: number, u: string) => nf(n) + " " + unitWord(u);
const godownWord = (g: string) => (/godown/i.test(g) ? g : g + " godown");
const deptWord = (kit: Kit, key: string | null | undefined) => kit.depts.find((d) => d.key === key)?.label ?? "";

const PRIORITY: Record<ReqEntry["priority"], { l: string; bg: string; fg: string }> = {
  Urgent: { l: "Urgent", bg: C.redTint, fg: C.red },
  Medium: { l: "Medium", bg: C.line2, fg: C.ink2 },
  "For Stock": { l: "For stock", bg: C.line2, fg: C.ink2 },
};

/** The colour of an item's stage: cancelled, received, being ordered, on its way, or in between. */
function stageTone(l: ReqLine, steps: number) {
  if (l.step < 0) return { bg: C.line2, fg: C.mute };
  if (l.step >= steps) return { bg: C.greenTint, fg: C.green };
  if (l.step <= 1) return { bg: C.amberTint, fg: C.amber };
  return l.step >= 3 ? { bg: "#E8F1FD", fg: "#1A5BB5" } : { bg: C.violetTint, fg: C.violetDeep };
}

/** The steps as a line of bars: done, the one it is at, and still to come. */
function Steps({ steps, at, done, h }: { steps: string[]; at: number; done: string; h: number }) {
  return (
    <View style={st.steps}>
      {steps.map((x, i) => <View key={x} style={[st.step, { height: h, backgroundColor: at < 0 || i > at ? C.line2 : i < at ? done : YELLOW }]} />)}
    </View>
  );
}

function Search({ value, onChange, placeholder, label }: { value: string; onChange: (v: string) => void; placeholder: string; label: string }) {
  return (
    <Row gap={10} style={st.search}>
      {ic("search", 18, C.faint)}
      <Field value={value} onChange={(v) => onChange(v.slice(0, 60))} placeholder={placeholder} label={label} style={st.searchField} />
    </Row>
  );
}

/** The bar a step's one button stands on, under the part that scrolls. */
const Foot = ({ kind, label, onPress }: { kind: "p" | "off"; label: string; onPress: () => void }) => (
  <View style={st.foot}><Button kind={kind} h={58} label={label} onPress={onPress} /></View>
);

/* ---------------------------------------------------------------- the list */

const ReqRow = memoRow(function ReqRow({ r, kit }: { r: ReqCard; kit: Kit }) {
  const steps = kit.steps.length;
  const live = r.lines.filter((l) => l.step >= 0);
  const done = live.filter((l) => l.step >= steps).length;
  const all = live.length > 0 && done === live.length;
  return (
    <Press onPress={() => setReq({ view: "detail", open: r.no, expand: null })} style={[ui.card, st.req]}>
      <Row gap={8} style={st.apart}>
        <Txt s={15} w={600} mono style={ui.shrink}>{r.no}</Txt>
        <Row gap={6} style={ui.shrink}>
          {kit.depts.length > 1 && <Pill l={deptWord(kit, r.dept)} bg={C.violetTint} fg={C.violetDeep} />}
          <Pill {...PRIORITY[r.priority]} />
        </Row>
      </Row>
      <View style={st.reqLines}>
        {r.lines.slice(0, 3).map((l) => (
          <Row key={l.id} gap={8}>
            <Txt s={15} w={700} style={ui.grow}>{l.item}<Bit w={500} c={C.mute}>{" · " + qtyWord(l.qty, l.unit)}</Bit></Txt>
            <Pill l={l.stage} {...stageTone(l, steps)} />
          </Row>
        ))}
        {r.lines.length > 3 && <Txt s={13} w={700} c={C.violetInk}>{"+ " + (r.lines.length - 3) + " more"}</Txt>}
      </View>
      {r.state === "open" && <View style={st.reqSteps}><Steps steps={kit.steps} at={live.length ? Math.min(...live.map((l) => l.step)) : -1} done={C.violet} h={5} /></View>}
      <View style={st.reqFoot}>
        <Txt s={13} c={C.mute} style={ui.shrink}>{r.requiredBy ? "Needed by " + reqDayWords(r.requiredBy) : "Raised " + reqDayWords(r.date)}</Txt>
        <Txt s={13} w={700} c={all ? C.green : C.ink2} style={ui.shrink}>{r.state === "cancelled" ? "Cancelled" : done + " of " + live.length + " received"}</Txt>
      </View>
    </Press>
  );
});

const TABS: [ReqEntry["tab"], string][] = [["open", "Open"], ["received", "Received"], ["cancelled", "Cancelled"]];

function ReqList({ s, kit }: Step) {
  const f = s.find.trim().toLowerCase();
  const mine = kit.reqs.filter((r) => r.state === s.tab && (!f || r.no.toLowerCase().includes(f) || r.lines.some((l) => l.item.toLowerCase().includes(f))));
  const none = f ? "Nothing matches “" + s.find + "”." : s.tab === "open" ? "Nothing asked for yet. Tap Raise a requirement when the department needs something." : "None in the last 60 days.";
  const head = (
    <View style={st.head}>
      <ListTop kit={kit} />
      <Button h={58} icon="plus" label="Raise a requirement" onPress={startReq} />
      <Search value={s.find} onChange={(find) => setReq({ find })} placeholder="Search by REQ number or item" label="Search requirements" />
      <View style={shape.wrap}>
        {TABS.map(([t, l]) => <Chip key={t} l={l} on={s.tab === t} n={kit.reqs.filter((r) => r.state === t).length} onPress={() => setReq({ tab: t })} />)}
      </View>
      {s.err && <Problem e={s.err} />}
    </View>
  );
  return (
    <LongList
      items={mine}
      id={(r) => r.no}
      row={(r) => <ReqRow r={r} kit={kit} />}
      gap={10}
      inner={st.list}
      head={head}
      empty={s.loading ? undefined : <Blank lh={21}>{none}</Blank>}
      foot={s.loading ? <Txt s={15} c={C.mute}>Loading…</Txt> : undefined}
    />
  );
}

function ListTop({ kit }: { kit: Kit | null }) {
  const sub = kit ? kit.depts.map((d) => d.label).join(" · ") + " · " + kit.godown : undefined;
  return <PageTop gap={12} title="Purchase requirements" sub={sub} onBack={reqBack} onRefresh={() => void loadReq()} />;
}

/** The list before it has come, or when it could not. */
function NotYet({ s }: { s: ReqEntry | null }) {
  return (
    <Scroller inner={st.page}>
      <ListTop kit={null} />
      {s?.loading && <Txt s={15} c={C.mute}>Loading…</Txt>}
      {s?.err && <Problem e={s.err} />}
      {s?.err && <Button kind="s" h={52} label="Try again" onPress={() => void loadReq()} />}
    </Scroller>
  );
}

/* ---------------------------------------------------------------- one requirement, item by item */

function ReqFact({ l, v, tag, last }: { l: string; v?: string; tag?: { l: string; bg: string; fg: string }; last?: boolean }) {
  return (
    <Row gap={12} style={[st.fact, !last && st.ruled]}>
      <Txt s={15} c={C.mute} style={ui.shrink}>{l}</Txt>
      {tag ? <Pill {...tag} /> : <Txt s={15} w={700} style={st.right}>{v}</Txt>}
    </Row>
  );
}

/** Every step an item goes through, down the side: done, now, and to come. */
function StepList({ steps, at }: { steps: string[]; at: number }) {
  return (
    <View>
      {steps.map((x, i) => {
        const done = i < at || at >= steps.length, now = i === at;
        return (
          <View key={x} style={st.stepRow}>
            <View style={st.rail}>
              <View style={[st.dot, { backgroundColor: done ? C.green : now ? C.white : C.line }, now && st.dotNow]} />
              {i < steps.length - 1 && <View style={[st.track, { backgroundColor: done ? C.green : C.line }]} />}
            </View>
            <Txt s={15} lh={20} w={done || now ? 700 : 500} c={done || now ? C.ink : C.faint} style={st.stepWords}>{x}</Txt>
          </View>
        );
      })}
    </View>
  );
}

function LineCard({ l, steps, open }: { l: ReqLine; steps: string[]; open: boolean }) {
  const facts: [string, string][] = [];
  if (l.po) facts.push(["Purchase order", l.po + (l.vendor ? " · " + l.vendor : "")]);
  else if (l.vendor) facts.push(["Vendor", l.vendor]);
  if (l.received != null) facts.push(["Received", qtyWord(l.received, l.unit) + " of " + qtyWord(l.qty, l.unit)]);
  return (
    <Card style={st.line}>
      <View style={st.lineTop}>
        <View style={ui.grow}>
          <Txt s={17} w={700}>{l.item}</Txt>
          <Txt s={14} c={C.mute} style={st.under}>{"Need " + qtyWord(l.qty, l.unit)}</Txt>
        </View>
        <Pill l={l.stage} {...stageTone(l, steps.length)} />
      </View>
      {l.step >= 0 && <Steps steps={steps} at={Math.min(l.step, steps.length)} done={C.green} h={6} />}
      <Txt s={14} lh={20} c={C.ink2}>{l.next}</Txt>
      {facts.length > 0 && (
        <View style={st.lineFacts}>
          {facts.map(([a, b], i) => (
            <View key={a} style={[st.lineFact, i < facts.length - 1 && st.ruled]}>
              <Txt s={14} c={C.mute} style={ui.shrink}>{a}</Txt>
              <Txt s={14} w={700} style={st.right}>{b}</Txt>
            </View>
          ))}
        </View>
      )}
      {l.step >= 0 && (
        <Press onPress={() => setReq({ expand: open ? null : l.id })}>
          <Txt s={14} w={700} c={C.violetInk}>{open ? "Hide the steps" : "Show every step"}</Txt>
        </Press>
      )}
      {open && <StepList steps={steps} at={l.step} />}
      {l.cancel?.ok && <Button kind="s" h={52} fg={C.red} label={"Cancel " + l.item + "…"} onPress={() => cancelReqLine(l)} style={st.cancel} />}
      {l.cancel && !l.cancel.ok && <Txt s={13} c={C.mute} center>{l.cancel.why}</Txt>}
    </Card>
  );
}

function Detail({ s, kit }: Step) {
  const r = kit.reqs.find((x) => x.no === s.open);
  const live = r?.lines.filter((l) => l.step >= 0) ?? [];
  const done = live.filter((l) => l.step >= kit.steps.length).length;
  return (
    <Scroller inner={st.page}>
      <PageTop gap={12} title={s.open ?? ""} sub={deptWord(kit, r?.dept)} mono onBack={reqBack} />
      {!r && <Card style={st.gone}><Txt c={C.mute}>That requirement is no longer on the list.</Txt></Card>}
      {r && (
        <>
          <Card style={st.facts}>
            <ReqFact l="Needed by" v={r.requiredBy ? reqDayWords(r.requiredBy) : "—"} />
            <ReqFact l="How urgent" tag={PRIORITY[r.priority]} />
            <ReqFact l="Raised" v={reqDayWords(r.date) + (r.by ? " · " + r.by : "")} />
            <ReqFact l="Deliver to" v={godownWord(r.godown)} />
            <ReqFact l="Progress" v={r.state === "cancelled" ? "Cancelled" : done + " of " + live.length + " received"} last={!r.remarks} />
            {!!r.remarks && <Txt s={15} lh={21} c={C.ink2} style={st.fact}><Bit c={C.mute}>Note · </Bit>{r.remarks}</Txt>}
          </Card>
          <SectionLabel>{"Items · " + r.lines.length}</SectionLabel>
          {r.lines.map((l) => <LineCard key={l.id} l={l} steps={kit.steps} open={s.expand === l.id} />)}
        </>
      )}
    </Scroller>
  );
}

/* ---------------------------------------------------------------- the answer */

function Sent({ s, sv }: { s: ReqEntry; sv: NonNullable<ReqEntry["saved"]> }) {
  return (
    <Scroller inner={[st.page, st.sentPage]}>
      <IconTile icon="check" size={80} bg={C.greenTint} color={C.green} iconSize={42} style={st.middle} />
      <View>
        <Txt s={26} lh={32} w={700} center>Requirement raised</Txt>
        <Txt s={17} c={C.ink2} mono center style={st.sentNo}>{sv.no + " · " + PRIORITY[s.priority].l + " · by " + reqDayWords(s.requiredBy)}</Txt>
      </View>
      <Card style={st.sentItems}>
        <Txt s={12} w={700} ls={0.72} c={C.mute} style={st.sentLabel}>Items</Txt>
        {sv.lines.map((l, i) => (
          <Row key={l.item} gap={8} style={[st.sentLine, i < sv.lines.length - 1 && st.ruled]}>
            <Txt s={15} w={700} style={ui.shrink}>{l.item}</Txt>
            <Txt s={15} c={C.ink2} style={ui.shrink}>{qtyWord(l.qty, l.unit)}</Txt>
          </Row>
        ))}
      </Card>
      <Card style={st.next}>
        <Txt s={15} w={700} style={st.nextTitle}>What happens next</Txt>
        {sv.next.map((x) => <Txt key={x} s={14} lh={21} c={C.ink2}>{x}</Txt>)}
      </Card>
      <Button h={58} label="Done" onPress={reqBack} />
    </Scroller>
  );
}

/* ---------------------------------------------------------------- step 2: when, how urgent, and send */

/** One of several, side by side: a day with its date under it, or how urgent. */
function Option({ l, sub, on, danger, onPress }: { l: string; sub?: string; on: boolean; danger?: boolean; onPress: () => void }) {
  const [edge, bg, fg] = !on ? [C.line, C.white, C.ink2] : danger ? [C.red, C.redTint, C.red] : [C.violet, C.violetTint2, C.violetDeep];
  return (
    <Press onPress={onPress} touch="pick" selected={on} style={[st.option, { borderColor: edge, backgroundColor: bg }]}>
      <Txt s={16} w={700} lh={19} c={fg}>{l}</Txt>
      {sub != null && <Txt s={11} w={600} lh={19} c={C.mute}>{sub}</Txt>}
    </Press>
  );
}

const Label = ({ children }: { children: string }) => <Txt s={14} c={C.mute} style={st.label}>{children}</Txt>;
const DAYS: [string, number][] = [["Tomorrow", 1], ["In 2 days", 2], ["In a week", 7]];
const URGENCY = ["Urgent", "Medium", "For Stock"] as const;

function Chosen({ s, items }: { s: ReqEntry; items: ReqItem[] }) {
  return (
    <Card style={st.table}>
      <View style={[st.tableHead, st.ruled]}>
        <Txt s={12} w={700} ls={0.6} c={C.mute} style={[ui.grow, st.upper]}>Item</Txt>
        <Txt s={12} w={700} ls={0.6} c={C.mute} style={[st.need, st.upper]}>Need</Txt>
      </View>
      {s.lines.map((l, i) => {
        const it = items.find((x) => x.id === l.itemId);
        return (
          <View key={l.itemId} style={[st.tableRow, i < s.lines.length - 1 && st.ruled]}>
            <Txt s={15} w={700} style={ui.grow}>{it?.name ?? ""}</Txt>
            <Txt s={15} w={700} style={st.need}>{qtyWord(l.need, it?.buyUnit ?? "")}</Txt>
          </View>
        );
      })}
    </Card>
  );
}

function Send({ s, kit }: Step) {
  const preset = DAYS.some(([, d]) => reqDay(d) === s.requiredBy);
  return (
    <>
      <Scroller inner={st.page}>
        <PageTop gap={12} title="New requirement" sub="Step 2 of 2 · Check and send" onBack={reqBack} />
        <Chosen s={s} items={itemsOf(s, kit)} />
        <View>
          <Label>Needed by</Label>
          <View style={st.options}>
            {DAYS.map(([l, d]) => {
              const day = reqDay(d);
              return <Option key={l} l={l} sub={reqDayWords(day, true)} on={s.requiredBy === day} onPress={() => setReq({ requiredBy: day })} />;
            })}
            <Option l={preset ? "📅" : reqDayWords(s.requiredBy, true)} sub={preset ? "Pick" : "Picked"} on={!preset} onPress={pickReqDay} />
          </View>
        </View>
        <View>
          <Label>How urgent?</Label>
          <View style={st.options}>
            {URGENCY.map((p) => <Option key={p} l={PRIORITY[p].l} on={s.priority === p} danger={p === "Urgent"} onPress={() => setReq({ priority: p })} />)}
          </View>
        </View>
        <View>
          <Label>Deliver to</Label>
          <Card style={st.deliver}>
            <Txt w={700} style={ui.shrink}>{godownWord(kit.godown)}</Txt>
            <Txt s={14} c={C.mute} style={ui.shrink}>where you work</Txt>
          </Card>
        </View>
        <View>
          <Label>Note for the office (optional)</Label>
          <Field multiline value={s.remarks} onChange={(v) => setReq({ remarks: v.slice(0, 1000) })} placeholder="What it is for, or anything the buyer should know" label="Note for the office" style={st.note} />
        </View>
        {s.err && <Problem e={s.err} />}
      </Scroller>
      <Foot kind={s.saving ? "off" : "p"} label={s.saving ? "Sending…" : "Raise requirement"} onPress={() => void sendReq()} />
    </>
  );
}

/* ---------------------------------------------------------------- step 1: pick the items and how much */

const deptOf = (s: ReqEntry, kit: Kit) => kit.depts.find((d) => d.key === s.dept) ?? kit.depts[0];
const itemsOf = (s: ReqEntry, kit: Kit): ReqItem[] => deptOf(s, kit)?.items ?? [];

/** Read when pressed, so a row need not be drawn again for what is on the others. */
const takeOff = (id: string) => setReq({ lines: (get().req?.lines ?? []).filter((x) => x.itemId !== id) });

/** One thing the department buys: not on the requirement, or on it and how much. */
const ItemRow = memoRow(function ItemRow({ it, need }: { it: ReqItem; need: number | null }) {
  const on = need != null;
  return (
    <Card style={[ui.row, st.item, on && st.itemOn]}>
      <Press onPress={() => askReqItem(it)} style={ui.grow}>
        <Txt w={700}>{it.name}</Txt>
        {on ? (
          <View style={st.itemNeed}><Pill l={"✓ Need " + qtyWord(need, it.buyUnit)} bg={C.violetTint} fg={C.violetDeep} /></View>
        ) : (
          <Txt s={13} c={C.mute} style={st.under}>{it.how}{it.openReq ? <Bit w={700} c={C.violetDeep}>{" · already on " + it.openReq}</Bit> : null}</Txt>
        )}
      </Press>
      {on ? (
        <Press onPress={() => takeOff(it.id)} style={st.remove}><Txt s={14} w={700} c={C.red}>Remove</Txt></Press>
      ) : (
        <Press onPress={() => askReqItem(it)} style={[ui.row, st.add]}>
          {ic("plus", 16, C.violetInk)}
          <Txt s={15} w={700} c={C.violetInk}>Add</Txt>
        </Press>
      )}
    </Card>
  );
});

function Pick({ s, kit }: Step) {
  const dept = deptOf(s, kit), all = itemsOf(s, kit), n = s.lines.length;
  const what = s.dept === "filling" ? "cans and drums" : s.dept === "packing" ? "boxes and stationery" : "chemicals";
  const q = s.q.trim().toLowerCase();
  const items = all.filter((i) => !q || i.name.toLowerCase().includes(q));
  const need = new Map(s.lines.map((l) => [l.itemId, l.need]));
  const onList = items.filter((i) => need.has(i.id));
  const recent = items.filter((i) => !need.has(i.id) && i.recent);
  const rest = items.filter((i) => !need.has(i.id) && !i.recent);
  const part = (title: string, of: ReqItem[]): (string | ReqItem)[] => (of.length ? [title, ...of] : []);
  const rows = [...part("On this requirement · " + onList.length, onList), ...part("Asked for recently", recent), ...part("All " + what, rest)];
  const asking = s.ask ? all.find((i) => i.id === s.ask!.itemId) : null;
  const head = (
    <View style={st.head}>
      <PageTop gap={12} title="New requirement" sub="Step 1 of 2 · What do you need?" close onBack={reqBack} />
      <View style={[shape.wrap, st.depts]}>
        {kit.depts.map((d) => {
          const on = d.key === dept?.key;
          return <Chip key={d.key} l={d.label} on={on} onPress={() => !on && (n ? showToast("Send or remove the items first — a requirement is for one department", "warn") : setReq({ dept: d.key }))} />;
        })}
      </View>
      <Search value={s.q} onChange={(v) => setReq({ q: v })} placeholder={"Search " + what} label={"Search " + what} />
      {!items.length && <Blank lh={21}>{q ? "Nothing matches “" + s.q + "”." : "No " + what + " for " + (dept?.label ?? "this department") + ". The office adds them in ERP → Masters → Raw materials."}</Blank>}
    </View>
  );
  return (
    <>
      <LongList
        items={rows}
        id={(x) => (typeof x === "string" ? "part:" + x.split(" ·")[0] : x.id)}
        row={(x) => (typeof x === "string" ? <SectionLabel>{x}</SectionLabel> : <ItemRow it={x} need={need.get(x.id) ?? null} />)}
        gap={10}
        inner={st.list}
        head={head}
      />
      <Foot kind={n ? "p" : "off"} label={n ? "Next · " + n + " item" + (n > 1 ? "s" : "") : "Next · add an item first"} onPress={() => n && setReq({ view: "send", err: null })} />
      {asking && s.ask && <AskHowMuch it={asking} typed={s.ask.need} />}
    </>
  );
}

function StepButton({ sign, label, onPress }: { sign: string; label: string; onPress: () => void }) {
  return <Press onPress={onPress} label={label} style={[ui.middle, st.sign]}><Txt s={30} w={700} c={C.violetInk}>{sign}</Txt></Press>;
}

/**
 * What the amount box holds while it is typed into. Cleaned a keystroke at a
 * time, so the point is KEPT even where the amount is whole: a box that drops
 * it turns 1 . 5 into 15. Pieces take nothing after it and "1." reads as 1.
 */
function cleanAmount(typed: string, whole: boolean): string {
  const [head, ...after] = typed.replace(/[^\d.]/g, "").split(".");
  if (!after.length) return head.slice(0, 8);
  return (head + "." + (whole ? "" : after.join("").slice(0, 3))).slice(0, 8);
}

/** The sheet that adds one item: how much to buy. Nothing is counted first. */
function AskHowMuch({ it, typed }: { it: ReqItem; typed: string }) {
  const unit = unitWord(it.buyUnit), whole = it.buyUnit === "Pcs";
  const { step, quick, hint } = reqQuick(it);
  const n = Number(typed) || 0;
  const type = (v: string) => setReq({ ask: { itemId: it.id, need: v } });
  const setNeed = (v: number) => type(v > 0 ? String(Math.round(v * 1000) / 1000) : "");
  const close = () => setReq({ ask: null });
  return (
    <View style={st.over}>
      <FadeIn style={StyleSheet.absoluteFill}>
        <Pressable onPress={close} accessibilityLabel="Close" style={st.dark} />
      </FadeIn>
      <RiseIn style={st.sheetBox}>
        <Scroller sheet style={st.sheet} inner={st.sheetInner}>
          <View style={st.handle} />
          <View style={st.askTop}>
            <View style={ui.grow}>
              <Txt s={21} lh={27} w={700}>{it.name}</Txt>
              <Txt s={13} w={600} c={C.mute} style={st.how}>{it.how}</Txt>
            </View>
            <RoundButton icon="x" label="Close" onPress={close} size={40} iconSize={20} />
          </View>
          {it.openReq && <Notice t={"Already asked for on " + it.openReq + ". Add it again only if the department needs more."} />}
          <View>
            <Txt s={15} w={700} style={st.label}>How much to buy?</Txt>
            <Row gap={10}>
              <StepButton sign="−" label="Less" onPress={() => setNeed(Math.max(0, n - step))} />
              <Row gap={6} style={st.amount}>
                <Field value={typed} onChange={(v) => type(cleanAmount(v, whole))} kind={whole ? "number" : "decimal"} placeholder="0" label={"How much " + it.name + " to buy"} style={st.amountField} />
                <Txt s={17} w={600} c={C.mute} style={st.unit}>{unit}</Txt>
              </Row>
              <StepButton sign="＋" label="More" onPress={() => setNeed(n + step)} />
            </Row>
          </View>
          <View style={st.quicks}>
            {quick.map((v) => (
              <Press key={v} onPress={() => setNeed(v)} touch="pick" selected={n === v} style={[st.quick, { backgroundColor: n === v ? C.violet : C.violetTint }]}>
                <Txt s={15} w={600} c={n === v ? C.white : C.violetInk} center>{nf(v) + " " + unit}</Txt>
              </Press>
            ))}
          </View>
          <Txt s={13} c={C.mute}>{hint}</Txt>
          <Button kind={n > 0 ? "p" : "off"} h={58} label="Add to requirement" onPress={() => n > 0 && addReqLine()} />
        </Scroller>
      </RiseIn>
    </View>
  );
}

/** What the department asks the office to buy: the list, one of them, and raising a new one. */
export function RequirementScreen() {
  const s = useApp((x) => x.req);
  const kit = s?.kit;
  if (!s || !kit) return <NotYet s={s} />;
  if (s.view === "list") return <ReqList s={s} kit={kit} />;
  if (s.view === "detail") return <Detail s={s} kit={kit} />;
  if (s.view === "sent" && s.saved) return <Sent s={s} sv={s.saved} />;
  if (s.view === "send") return <Send s={s} kit={kit} />;
  return <Pick s={s} kit={kit} />;
}

const st = StyleSheet.create({
  list: { paddingHorizontal: 16, paddingTop: 14, paddingBottom: 16 },
  page: { paddingHorizontal: 16, paddingTop: 14, paddingBottom: 16, gap: 10 },
  head: { gap: 10 },
  foot: { flexShrink: 0, backgroundColor: C.white, borderTopWidth: 1, borderTopColor: C.line2, paddingTop: 12, paddingHorizontal: 16, paddingBottom: 16 },
  apart: { justifyContent: "space-between" },
  ruled: { borderBottomWidth: 1, borderBottomColor: C.line2 },
  right: { flexShrink: 1, textAlign: "right" },
  under: { marginTop: 2 },
  upper: { textTransform: "uppercase" },
  label: { marginBottom: 6 },
  search: { height: 48, minHeight: 48, borderWidth: 1.5, borderColor: C.line, borderRadius: 12, paddingHorizontal: 12, backgroundColor: C.white },
  searchField: { flex: 1, minWidth: 0, fontSize: 17 },
  steps: { flexDirection: "row", gap: 4 },
  step: { flex: 1, borderRadius: 3 },
  /* the list */
  req: { padding: 14 },
  reqLines: { gap: 8, marginTop: 10 },
  reqSteps: { marginTop: 12 },
  reqFoot: { flexDirection: "row", justifyContent: "space-between", gap: 8, marginTop: 10 },
  /* one requirement */
  gone: { padding: 20 },
  facts: { paddingVertical: 2, paddingHorizontal: 16 },
  fact: { justifyContent: "space-between", paddingVertical: 11 },
  line: { padding: 14, gap: 10 },
  lineTop: { flexDirection: "row", alignItems: "flex-start", justifyContent: "space-between", gap: 8 },
  lineFacts: { borderTopWidth: 1, borderTopColor: C.line2 },
  lineFact: { flexDirection: "row", justifyContent: "space-between", gap: 12, paddingVertical: 9 },
  cancel: { borderColor: C.redLine },
  stepRow: { flexDirection: "row", gap: 12 },
  rail: { width: 22, alignItems: "center", flexShrink: 0 },
  dot: { width: 14, height: 14, borderRadius: 7, marginTop: 3, flexShrink: 0 },
  dotNow: { borderWidth: 3, borderColor: YELLOW },
  track: { flex: 1, width: 2, minHeight: 8, marginVertical: 2 },
  stepWords: { flexShrink: 1, paddingBottom: 10 },
  /* sent */
  sentPage: { gap: 14, paddingHorizontal: 24, paddingTop: 22, paddingBottom: 24 },
  middle: { alignSelf: "center" },
  sentNo: { marginTop: 4 },
  sentItems: { paddingVertical: 6, paddingHorizontal: 16 },
  sentLabel: { textTransform: "uppercase", paddingTop: 8, paddingBottom: 4 },
  sentLine: { justifyContent: "space-between", paddingVertical: 10 },
  next: { paddingVertical: 14, paddingHorizontal: 16 },
  nextTitle: { marginBottom: 6 },
  /* check and send */
  table: { paddingVertical: 2, paddingHorizontal: 14 },
  tableHead: { flexDirection: "row", paddingVertical: 10 },
  tableRow: { flexDirection: "row", paddingVertical: 11 },
  need: { width: 90, textAlign: "right" },
  options: { flexDirection: "row", gap: 6 },
  option: { flex: 1, minWidth: 0, height: 52, borderRadius: 12, borderWidth: 2, alignItems: "center", justifyContent: "center" },
  deliver: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", borderRadius: 14, paddingVertical: 12, paddingHorizontal: 14 },
  note: { width: "100%", minHeight: 84, borderWidth: 1.5, borderColor: C.line, borderRadius: 12, padding: 12, fontSize: 17, lineHeight: 23, backgroundColor: C.white },
  /* pick the items */
  depts: { justifyContent: "flex-end" },
  item: { gap: 12, paddingVertical: 12, paddingHorizontal: 14 },
  itemOn: { borderWidth: 2, borderColor: C.violet },
  itemNeed: { flexDirection: "row", marginTop: 6 },
  remove: { flexShrink: 0 },
  add: { flexShrink: 0, gap: 4, height: 40, paddingHorizontal: 16, borderRadius: 12, borderWidth: 1.5, borderColor: C.line, backgroundColor: C.white },
  /* how much */
  over: { ...StyleSheet.absoluteFill, zIndex: 40, justifyContent: "flex-end" },
  dark: { flex: 1, backgroundColor: "rgba(14,16,22,0.5)" },
  sheetBox: { width: "100%", maxHeight: "94%" },
  sheet: { backgroundColor: C.white, borderTopLeftRadius: 26, borderTopRightRadius: 26 },
  sheetInner: { paddingTop: 10, paddingHorizontal: 20, paddingBottom: 18, gap: 14 },
  handle: { width: 44, height: 5, borderRadius: 3, backgroundColor: C.line, alignSelf: "center", flexShrink: 0 },
  askTop: { flexDirection: "row", alignItems: "flex-start", justifyContent: "space-between", gap: 10 },
  how: { marginTop: 4 },
  sign: { width: 60, height: 60, borderRadius: 14, backgroundColor: C.violetTint },
  amount: { flex: 1, minWidth: 0, height: 60, borderRadius: 14, borderWidth: 2, borderColor: C.violet, backgroundColor: C.white, justifyContent: "center", paddingHorizontal: 10 },
  amountField: { flexShrink: 1, width: "100%", minWidth: 0, fontSize: 28, fontWeight: "700", textAlign: "center" },
  unit: { flexShrink: 0 },
  quicks: { flexDirection: "row", gap: 8 },
  quick: { flex: 1, paddingVertical: 10, paddingHorizontal: 4, borderRadius: 18 },
});
