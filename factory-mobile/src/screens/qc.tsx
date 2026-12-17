import { StyleSheet, View } from "react-native";
import { nf } from "@/lib/factory/rules";
import type { QcLot } from "@/lib/factory/types";
import { loadQc, pickQc, qcBack, saveQc, setQc } from "../logic/qc";
import type { QcEntry } from "../model";
import { testsToAsk } from "../qc-asks";
import { useApp } from "../state/store";
import { Button, C, Card, Field, LongList, memoRow, Press, Scroller, Txt } from "../ui";
import { AnswerCard, AnswerHead, Blank, Fact, Heading, HeadingRow, LotCard, page, PageTop, Problem } from "./page-parts";

type Result = "Pass" | "Fail";

const TONE: Record<QcLot["status"], { bg: string; fg: string }> = {
  Approved: { bg: C.greenTint, fg: C.green },
  Rejected: { bg: C.redTint, fg: C.red },
  Pending: { bg: C.amberTint, fg: C.amber },
};
const statusWord = (v: QcLot["status"]) => (v === "Pending" ? "Waiting for QC" : v);

function Top({ picked }: { picked: boolean }) {
  return <PageTop title="Quality check" sub="Base liquid lots, tested before filling" onBack={qcBack} onRefresh={picked ? undefined : () => void loadQc()} />;
}

/* ---------------------------------------------------------------- the answer */

function Decided({ lot }: { lot: QcLot }) {
  const ok = lot.status === "Approved";
  return (
    <Scroller inner={page.inner}>
      <Top picked />
      <AnswerCard ok={ok}>
        <AnswerHead ok={ok} title={ok ? "Approved" : "Rejected"} sub={lot.lot + " · " + lot.product} />
        {Object.entries(lot.tests).map(([test, r]) => <Fact key={test} l={test} v={r} c={r === "Pass" ? C.green : C.red} />)}
        {!!lot.note && <Fact l="Note" v={lot.note} />}
        <Txt s={14} lh={20} c={C.ink2} style={st.then}>{ok ? "The filling team can use it now." : "It cannot be filled. The mixing team will see why."}</Txt>
      </AnswerCard>
      <Button h={58} label="Check the next lot" onPress={qcBack} />
    </Scroller>
  );
}

/* ---------------------------------------------------------------- deciding one lot */

function Answer({ test, r, on, onPress }: { test: string; r: Result; on: boolean; onPress: () => void }) {
  const [edge, tint] = r === "Pass" ? [C.green, C.greenTint] : [C.red, C.redTint];
  return (
    <Press onPress={onPress} touch="pick" selected={on} label={test + " " + r} style={[page.choice, { borderColor: on ? edge : C.line, backgroundColor: on ? tint : C.white }]}>
      <Txt s={16} w={700} c={on ? edge : C.ink2}>{r}</Txt>
    </Press>
  );
}

function Deciding({ s, p }: { s: QcEntry; p: QcLot }) {
  const asks = testsToAsk(p, s.tests);
  const answered = asks.filter((t) => s.results[t]).length;
  const allPass = asks.every((t) => s.results[t] === "Pass");
  const anyFail = asks.some((t) => s.results[t] === "Fail");
  const canApprove = allPass && !s.saving && p.status !== "Approved";
  const canReject = !!s.note.trim() && !s.saving && p.status !== "Rejected";
  const answer = (test: string, r: Result) => <Answer test={test} r={r} on={s.results[test] === r} onPress={() => setQc({ results: { ...s.results, [test]: r }, err: null })} />;
  return (
    <Scroller inner={page.inner}>
      <Top picked />
      <Card style={st.card}>
        <Txt s={21} lh={26} w={700}>{p.product}</Txt>
        <Txt s={14} w={600} c={C.ink2} mono style={st.code}>{p.lot}</Txt>
        <Fact l="Made" v={p.made} />
        <Fact l="In stock" v={nf(p.litres) + " L · " + p.godown} />
        <Fact l="Now" v={statusWord(p.status)} c={TONE[p.status].fg} />
        {p.status !== "Pending" && !!p.by && <Fact l="Decided by" v={p.by} />}
      </Card>
      <HeadingRow title="Tests" right={answered + " of " + asks.length + " answered"} />
      {asks.map((test) => (
        <Card key={test} style={st.test}>
          <Txt s={16} w={700}>{test}</Txt>
          <View style={st.two}>
            {answer(test, "Pass")}
            {answer(test, "Fail")}
          </View>
        </Card>
      ))}
      {!asks.length && (
        <Card style={st.card}>
          <Txt s={15} lh={21} c={C.mute}>No tests are on the Testing list. The office sets them in ERP → Settings → Reference lists.</Txt>
        </Card>
      )}
      <View style={st.note}>
        <Txt s={15} c={C.mute}>{anyFail ? "Why it failed (needed to reject)" : "Note (optional — needed to reject)"}</Txt>
        <Field value={s.note} onChange={(v) => setQc({ note: v.slice(0, 500), err: null })} maxLength={500} placeholder={anyFail ? "What was wrong with it" : "Anything the next person should know"} label="Note" style={page.line} />
      </View>
      {s.err && <Problem e={s.err} />}
      {anyFail && <Txt s={14} lh={20} c={C.red}>A lot that fails a test is rejected, not approved.</Txt>}
      <Button kind={canApprove ? "p" : "off"} label={s.saving ? "Saving…" : p.status === "Approved" ? "Already approved" : allPass ? "Approve — it may be filled" : "Approve (every test must pass)"} onPress={() => void saveQc("Approved")} />
      <Button kind={canReject ? "s" : "off"} h={54} label={p.status === "Rejected" ? "Already rejected" : "Reject"} onPress={() => void saveQc("Rejected")} />
    </Scroller>
  );
}

/* ---------------------------------------------------------------- the list */

const QcRow = memoRow(function QcRow({ l }: { l: QcLot }) {
  return <LotCard name={l.product} code={l.lot} line={"Made " + l.made + " · " + nf(l.litres) + " L · " + l.godown} tags={[{ l: statusWord(l.status), ...TONE[l.status] }]} onPress={() => pickQc(l)} />;
});

function Waiting({ s }: { s: QcEntry }) {
  const ready = !s.loading && !s.err;
  const rows: (QcLot | string)[] = ready ? [...s.waiting, ...(s.decided.length ? ["Decided this week", ...s.decided] : [])] : [];
  const head = (
    <View style={st.head}>
      <Top picked={false} />
      {s.err && <Problem e={s.err} />}
      {s.err && <Button kind="s" h={54} label="Try again" onPress={() => void loadQc()} />}
      {s.loading && !s.waiting.length && !s.err && <Txt s={15} c={C.mute}>Loading…</Txt>}
      {ready && <Heading>{"Waiting for QC" + (s.waiting.length ? " · " + s.waiting.length : "")}</Heading>}
      {ready && !s.waiting.length && <Blank lh={21}>Nothing is waiting. Every base liquid in stock has been checked.</Blank>}
    </View>
  );
  return <LongList items={rows} id={(x) => (typeof x === "string" ? x : x.lot)} row={(x) => (typeof x === "string" ? <Heading>{x}</Heading> : <QcRow l={x} />)} gap={14} inner={page.list} head={head} />;
}

/** Base liquid lots: what waits for a test, and the one being decided. */
export function QcScreen() {
  const s = useApp((x) => x.qc);
  if (!s) return <Scroller inner={page.inner}><Top picked={false} /></Scroller>;
  if (s.pick && s.saved) return <Decided lot={s.saved.lot} />;
  if (s.pick) return <Deciding s={s} p={s.pick} />;
  return <Waiting s={s} />;
}

const st = StyleSheet.create({
  head: { gap: 14 },
  card: { padding: 16 },
  code: { marginTop: 2 },
  then: { marginTop: 10 },
  test: { paddingVertical: 12, paddingHorizontal: 14, gap: 8 },
  two: { flexDirection: "row", gap: 8 },
  note: { gap: 6 },
});
