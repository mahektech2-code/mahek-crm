import { StyleSheet, View } from "react-native";
import { nf } from "@/lib/factory/rules";
import { clock12 } from "@/lib/factory/time";
import type { CheckItem, CountTask } from "@/lib/factory/types";
import { ic } from "../art";
import { MISMATCH_REASONS, STAGE_WORD, UNIT_SHORT, UNIT_WORD } from "../logic/constants";
import { loadStock, pickStock, saveStock, saveStockReason, setStock, stockBack, stockQty } from "../logic/stock";
import type { StockEntry } from "../model";
import { useApp } from "../state/store";
import { Bit, Button, C, Card, Field, LongList, memoRow, Pill, Press, Row, Scroller, Txt, ui } from "../ui";
import { AnswerCard, AnswerHead, Blank, Chip, Fact, Heading, page, PageTop, Problem } from "./page-parts";

/** As many of one kind as the list shows at once; the search finds the rest. */
const LIMIT = 200;

function Top({ s }: { s: StockEntry | null }) {
  return <PageTop title="Stock check" sub={s?.godown} onBack={stockBack} onRefresh={s?.pick ? undefined : () => void loadStock()} />;
}

/* ---------------------------------------------------------------- the answer: matched, or a mismatch and an optional reason */

function Why({ s }: { s: StockEntry }) {
  return (
    <Card style={st.why}>
      <Txt s={17} w={700}>Why might it differ? <Bit w={400} c={C.mute}>(optional)</Bit></Txt>
      <Txt s={14} c={C.mute}>The office has been told either way. A reason helps them find it faster.</Txt>
      {s.reasonSaved ? (
        <View style={st.reasonSaved}>
          <Txt s={15} c={C.green}>{"Reason saved: " + s.reason}</Txt>
        </View>
      ) : (
        <>
          <View style={page.wrap}>
            {MISMATCH_REASONS.map((r) => {
              const on = s.reason === r;
              return (
                <Press key={r} onPress={() => setStock({ reason: r })} touch="pick" selected={on} style={[st.reason, { borderColor: on ? C.violet : C.line, backgroundColor: on ? C.violetTint : C.white }]}>
                  <Txt s={14} center>{r}</Txt>
                </Press>
              );
            })}
          </View>
          <Field value={s.reason} onChange={(v) => setStock({ reason: v.slice(0, 300) })} maxLength={300} placeholder="Or say it in your words" label="Why it might differ" style={page.line} />
          <Button kind={!s.reason.trim() || s.reasonSaving ? "off" : "p"} h={54} label={s.reasonSaving ? "Saving…" : "Save reason"} onPress={() => void saveStockReason()} />
        </>
      )}
    </Card>
  );
}

function Answer({ s, sv }: { s: StockEntry; sv: NonNullable<StockEntry["saved"]> }) {
  const u = " " + UNIT_SHORT[sv.unit], ok = sv.matched, diff = sv.difference;
  return (
    <Scroller inner={page.inner}>
      <Top s={s} />
      <AnswerCard ok={ok}>
        <AnswerHead ok={ok} title={ok ? "Matches the book" : "Does not match the book"} sub={(sv.no ? sv.no + " · " : "") + sv.item} />
        <Fact l="You counted" v={nf(sv.qty) + u} />
        {sv.book != null && <Fact l="The book says" v={nf(sv.book) + u} />}
        {!ok && diff != null && <Fact l="Difference" v={(diff > 0 ? "+" : "") + nf(diff) + u + (diff > 0 ? " more on the shelf" : " short on the shelf")} c={C.red} />}
        {sv.kind === "count" && <Txt s={14} lh={20} c={C.ink2} style={st.message}>{sv.message}</Txt>}
      </AnswerCard>
      {!ok && <Why s={s} />}
      <Button kind={ok || s.reasonSaved ? "p" : "s"} h={58} label="Check the next item" onPress={stockBack} />
    </Scroller>
  );
}

/* ---------------------------------------------------------------- counting one item */

function Counting({ s, p }: { s: StockEntry; p: NonNullable<StockEntry["pick"]> }) {
  const task = p.kind === "count" ? p.task : null;
  const unit = p.kind === "count" ? p.task.unit : p.item.unit;
  const none = s.qty == null;
  return (
    <Scroller inner={page.inner}>
      <Top s={s} />
      <Card style={st.card}>
        <Txt s={21} lh={26} w={700}>{p.kind === "count" ? p.task.item : p.item.name}</Txt>
        {task && <Txt s={14} w={600} c={C.ink2} mono style={st.under}>{task.no + " · asked by the office"}</Txt>}
        <Fact l="Kind" v={p.kind === "count" ? STAGE_WORD.rm : STAGE_WORD[p.item.stage]} />
        <Fact l="Godown" v={task ? task.godown : s.godown} />
        <Fact l="Count in" v={UNIT_WORD[unit]} />
        {task && <Fact l="Why" v={task.reason} />}
        {task?.recount && <Fact l="Recount" v="Somebody else's count differed from the book" c={C.amber} />}
      </Card>
      {task?.blocked ? <Problem e={{ title: "Not yours to count", text: task.blocked, fix: "Leave it for somebody else." }} /> : (
        <>
          <Txt s={14} lh={20} c={C.mute}>Count every drum, can or box of it here. The book figure is shown only after you save.</Txt>
          <Press onPress={stockQty} style={[ui.card, st.count, { borderColor: none ? C.violet : C.line }]}>
            <View style={ui.shrink}>
              <Txt s={15} c={C.mute}>What you counted</Txt>
              <Txt s={13} c={C.faint} style={st.under}>Zero if there is none</Txt>
            </View>
            <Txt s={none ? 18 : 30} w={700} c={none ? C.violet : C.ink} style={st.figure}>{s.qty == null ? "Tap to enter" : nf(s.qty) + " " + UNIT_SHORT[unit]}</Txt>
          </Press>
          <View style={st.where}>
            <Txt s={15} c={C.mute}>Where (optional)</Txt>
            <Field value={s.bin} onChange={(v) => setStock({ bin: v.slice(0, 120) })} maxLength={120} placeholder="Bay, rack or bin" label="Where" style={page.line} />
          </View>
          {s.err && <Problem e={s.err} />}
          <Button kind={none || s.saving ? "off" : "p"} label={s.saving ? "Saving…" : "Save count"} onPress={() => void saveStock()} />
        </>
      )}
    </Scroller>
  );
}

/* ---------------------------------------------------------------- the list */

/** A count the office asked for. */
function Asked({ t }: { t: CountTask }) {
  /* Faded from outside: a Press keeps the opacity for the finger. */
  return (
    <View style={!!t.blocked && st.notYours}>
      <Press onPress={() => pickStock({ kind: "count", task: t })} style={[ui.card, st.asked, t.overdue && { borderColor: C.redLine }]}>
        <Row gap={8}>
          <Txt s={17} w={700} style={ui.grow}>{t.item}</Txt>
          <Txt s={13} c={C.mute} mono style={ui.shrink}>{t.no}</Txt>
        </Row>
        <Txt s={14} c={C.ink2}>{t.godown + " · " + (t.overdue ? "overdue since " : "due ") + clock12(t.due)}</Txt>
        <View style={st.tags}>
          <Pill l={t.kind} bg={C.line2} fg={C.ink2} />
          {t.recount && <Pill l="Recount" bg={C.amberTint} fg={C.amber} />}
          {t.overdue && <Pill l="Overdue" bg={C.redTint} fg={C.red} />}
        </View>
        {!!t.blocked && <Txt s={13} c={C.amber}>{t.blocked}</Txt>}
      </Press>
    </View>
  );
}

/** One thing that may be checked, and how today's check of it went. */
const ItemRow = memoRow(function ItemRow({ i }: { i: CheckItem }) {
  const c = i.checkedToday;
  const tone = c?.matched ? C.green : C.red;
  const sub = c ? (c.matched ? "Checked today · matched" : "Checked today · does not match") + " · " + c.by : "Count in " + UNIT_WORD[i.unit] + (i.here ? "" : " · none on the book here");
  return (
    <Press onPress={() => pickStock({ kind: "check", item: i })} style={[ui.card, ui.row, st.item, c && !c.matched && { borderColor: C.redLine }]}>
      <View style={ui.grow}>
        <Txt s={16} w={600}>{i.name}</Txt>
        <Txt s={13} c={c ? tone : C.mute}>{sub}</Txt>
      </View>
      {c ? ic(c.matched ? "check" : "alert", 22, tone) : ic("chev", 22, C.ink)}
    </Press>
  );
});

function StockList({ s }: { s: StockEntry }) {
  const q = s.search.trim().toLowerCase();
  const ofStage = s.items.filter((i) => i.stage === s.stage);
  const shown = ofStage.filter((i) => !q || i.name.toLowerCase().includes(q));
  const here = ofStage.filter((i) => i.here);
  const wrong = s.items.filter((i) => i.checkedToday && !i.checkedToday.matched).length;
  const head = (
    <View style={st.head}>
      <Top s={s} />
      {s.err && <Problem e={s.err} />}
      {s.err && <Button kind="s" h={54} label="Try again" onPress={() => void loadStock()} />}
      {wrong > 0 && (
        <Row gap={10} style={st.wrong}>
          {ic("alert", 22, C.red)}
          <Txt s={15} w={600} c={C.red} style={ui.grow}>{wrong + (wrong === 1 ? " item does" : " items do") + " not match the book today. The office has been told."}</Txt>
        </Row>
      )}
      {s.office.length > 0 && <Heading>Asked by the office</Heading>}
      {s.office.map((t) => <Asked key={t.id} t={t} />)}
      <Heading>Check your stock</Heading>
      <View style={page.wrap}>
        {s.stages.length > 1 && s.stages.map((k) => <Chip key={k} l={STAGE_WORD[k]} on={s.stage === k} onPress={() => setStock({ stage: k })} />)}
      </View>
      <Field value={s.search} onChange={(v) => setStock({ search: v.slice(0, 60) })} placeholder="Search by name" label="Search" style={page.line} />
      {here.length > 0 && <Txt s={14} c={C.mute}>{here.filter((i) => i.checkedToday).length + " of " + here.length + " on the book here checked today"}</Txt>}
      {s.loading && !s.items.length && <Blank s={16} style={st.blank}>Loading the stock…</Blank>}
      {!s.loading && !shown.length && <Blank s={16} style={st.blank}>{q ? "Nothing by that name." : s.stages.length ? "Nothing of this kind yet." : "Your department has no stock to check here."}</Blank>}
    </View>
  );
  return (
    <LongList
      items={shown.slice(0, LIMIT)}
      id={(i) => i.stage + i.id}
      row={(i) => <ItemRow i={i} />}
      gap={14}
      inner={page.list}
      head={head}
      foot={shown.length > LIMIT ? <Txt s={14} c={C.mute} center>{"Showing " + LIMIT + " of " + shown.length + " — search to find the rest."}</Txt> : undefined}
    />
  );
}

/** Counting what is on the floor against the book, which is shown only after the count is saved. */
export function StockScreen() {
  const s = useApp((x) => x.stock);
  if (!s) return <Scroller inner={page.inner}><Top s={null} /></Scroller>;
  if (s.pick && s.saved) return <Answer s={s} sv={s.saved} />;
  if (s.pick) return <Counting s={s} p={s.pick} />;
  return <StockList s={s} />;
}

const st = StyleSheet.create({
  head: { gap: 14 },
  card: { padding: 16 },
  under: { marginTop: 2 },
  message: { marginTop: 10 },
  why: { padding: 16, gap: 10 },
  reasonSaved: { padding: 12, borderRadius: 12, backgroundColor: C.greenTint },
  reason: { paddingVertical: 8, paddingHorizontal: 12, borderRadius: 16, borderWidth: 1.5 },
  count: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", padding: 16, borderWidth: 2 },
  figure: { textAlign: "right", flexShrink: 1 },
  where: { gap: 6 },
  wrong: { paddingVertical: 12, paddingHorizontal: 14, borderRadius: 14, backgroundColor: C.redTint },
  notYours: { opacity: 0.6 },
  asked: { paddingVertical: 14, paddingHorizontal: 16, gap: 6 },
  tags: { flexDirection: "row", flexWrap: "wrap", gap: 6 },
  item: { minHeight: 64, paddingVertical: 12, paddingHorizontal: 14, gap: 10 },
  blank: { paddingVertical: 28, paddingHorizontal: 20 },
});
