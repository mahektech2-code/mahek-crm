import { Image, StyleSheet, View } from "react-native";
import type { LtField, LtKit, LtLot } from "@/lib/factory/types";
import { SITE, sessionHeaders } from "../api";
import { ic } from "../art";
import { openKp } from "../logic/job";
import { decideLt, loadLt, ltBack, ltDirty, ltPhoto, pickLt, saveLt, setLt } from "../logic/lot-testing";
import type { LtEntry } from "../model";
import { useApp } from "../state/store";
import { Bit, Button, C, Card, Field, LongList, memoRow, Notice, Pill, Press, Scroller, Txt } from "../ui";
import { CountField } from "./job-form";
import { AnswerCard, AnswerHead, Blank, Chip, Fact, Heading, HeadingRow, LotCard, page, PageTop, Problem, type Tag } from "./page-parts";

type Kit = Extract<LtKit, { ok: true }>;

const TONE: Record<LtLot["bucket"], Tag> = {
  toTest: { l: "To test", bg: C.amberTint, fg: C.amber },
  toVerify: { l: "To verify", bg: "#E8F1FD", fg: "#1A5BB5" },
  verified: { l: "Verified", bg: C.greenTint, fg: C.green },
  failed: { l: "Not verified", bg: C.redTint, fg: C.red },
};

function Top({ picked }: { picked: boolean }) {
  return <PageTop title="Lot testing" sub="Chemical lots that came in, tested before use" onBack={ltBack} onRefresh={picked ? undefined : () => void loadLt()} />;
}

/* ---------------------------------------------------------------- the answer */

function nextFor(title: string, ok: boolean): string {
  if (title === "Test saved" || title === "Evidence saved") return "It waits for the verifier now. It cannot be used until it is verified.";
  return ok ? "The lot is released. It is on the purchase register now." : "The lot stays held. The office will see it under Failed.";
}

function Answer({ p, saved }: { p: LtLot; saved: NonNullable<LtEntry["saved"]> }) {
  const ok = saved.tone === "ok";
  return (
    <Scroller inner={page.inner}>
      <Top picked />
      <AnswerCard ok={ok}>
        <AnswerHead ok={ok} title={saved.title} sub={p.item + " · " + p.lot} />
        <Txt s={15} lh={21} c={C.ink2} style={st.msg}>{saved.msg}</Txt>
        <Txt s={14} lh={20} c={C.mute} style={st.then}>{nextFor(saved.title, ok)}</Txt>
      </AnswerCard>
      <Button h={58} label="Test the next lot" onPress={ltBack} />
    </Scroller>
  );
}

/* ---------------------------------------------------------------- one lot */

/** A test photo: the one just taken, from this phone, or one already on the test. */
function TestPhoto({ local, stored }: { local?: string; stored?: string }) {
  const uri = local ?? SITE + "/api/factory/photo/" + stored;
  return <Image source={local ? { uri } : { uri, headers: sessionHeaders() }} style={st.photo} resizeMode="cover" />;
}

function PhotoTile({ f, s, may }: { f: LtField; s: LtEntry; may: boolean }) {
  const local = s.local[f.k], stored = s.values[f.k];
  const has = !!(local || stored), busy = s.uploading === f.k;
  const frame = has ? st.hasPhoto : [st.noPhoto, { borderColor: f.req ? "#B9A6FF" : C.grey }];
  return (
    <View style={st.tile}>
      <Press onPress={() => may && void ltPhoto(f.k)} label={(has ? "Retake " : "Take ") + f.l} touch={may ? "tap" : "none"} style={[st.photoBox, frame]}>
        {has ? <TestPhoto local={local} stored={stored} /> : (
          <View style={st.take}>
            {ic("camera", 28, C.violetInk)}
            <Txt s={14} w={700} c={C.violetInk}>{may ? "Take photo" : "No photo"}</Txt>
          </View>
        )}
        {busy && (
          <View style={st.sending}>
            <Txt s={12} w={700} c={C.white} center>Sending…</Txt>
          </View>
        )}
      </Press>
      <Txt s={14} w={700} c={C.ink2}>{f.l.replace(/ photo$/i, "")}{has && may && !busy ? <Bit w={600} c={C.violetInk}>{" · tap to retake"}</Bit> : null}</Txt>
    </View>
  );
}

function Choice({ f, s, may }: { f: LtField; s: LtEntry; may: boolean }) {
  return (
    <Card style={st.choiceCard}>
      <Txt s={16} w={700}>{f.l + (f.req ? "" : " (optional)")}</Txt>
      <View style={st.options}>
        {(f.opts ?? []).map((o) => {
          const on = s.values[f.k] === o;
          return (
            <Press key={o} onPress={() => may && setLt({ values: { ...s.values, [f.k]: o }, err: null })} label={o} touch={may ? "pick" : "none"} selected={on} style={[page.choice, { borderColor: on ? C.violet : C.line, backgroundColor: on ? C.violetTint2 : C.white }]}>
              <Txt s={16} w={700} c={on ? C.violetDeep : C.ink2}>{o}</Txt>
            </Press>
          );
        })}
      </View>
    </Card>
  );
}

/** A reading, typed on the keypad. */
function Reading({ f, s, may }: { f: LtField; s: LtEntry; may: boolean }) {
  const v = s.values[f.k] ? Number(s.values[f.k]) : null;
  const between = "Between " + f.min + " and " + f.max;
  const open = () => {
    if (!may) return;
    openKp({ l: f.l, unit: "", v, decimals: true, max: f.max ?? null, ...(f.max != null ? { maxL: between + "." } : {}), set: (n) => setLt({ values: { ...s.values, [f.k]: String(n) }, err: null }) });
  };
  return <CountField f={{ l: f.l + (f.req ? "" : " (optional)"), v, unit: "", open, ...(f.min != null && f.max != null ? { sub: between } : {}) }} />;
}

function LotFacts({ p }: { p: LtLot }) {
  const now = TONE[p.bucket];
  return (
    <Card style={st.card}>
      <Txt s={21} lh={26} w={700}>{p.item}</Txt>
      <Txt s={14} w={600} c={C.ink2} mono style={st.code}>{p.lot}</Txt>
      <Fact l="From" v={p.line} />
      {!!p.qty && <Fact l="Quantity" v={p.qty} />}
      <Fact l="Arrived" v={p.waiting ? p.waiting + " ago" : p.received.slice(0, 10)} c={p.late ? C.red : C.ink} />
      <Fact l="Now" v={now.l} c={now.fg} />
      {!!p.tester && <Fact l="Tested by" v={p.tester + (p.date ? " · " + p.date : "")} />}
    </Card>
  );
}

/** "Not verified", asked once more before it is done. */
function ConfirmFail({ p }: { p: LtLot }) {
  return (
    <Card style={st.confirm}>
      <Txt s={16} lh={22} w={700}>{"Mark " + p.item + " (" + p.lot + ") not verified? It stays held and is not used."}</Txt>
      <View style={st.two}>
        <Button kind="s" h={52} label="Keep it" onPress={() => setLt({ confirmFail: false })} style={st.one} />
        <Button kind="d" h={52} label="Not verified" onPress={() => void decideLt("unverify")} style={st.one} />
      </View>
    </Card>
  );
}

function OneLot({ s, p, kit }: { s: LtEntry; p: LtLot; kit: Kit }) {
  const toTest = p.bucket === "toTest", toVerify = p.bucket === "toVerify";
  const may = toTest ? kit.canRecord : p.bucket !== "verified" && kit.canEdit;
  const dirty = ltDirty();
  const need = p.fields.filter((f) => f.req && !s.values[f.k]);
  const canSave = may && !s.saving && !s.uploading && (toTest ? !need.length : dirty);
  const photos = p.fields.filter((f) => f.t === "photo");
  const readings = p.fields.filter((f) => f.t !== "photo");
  const verifyBlock = !kit.canVerify ? kit.verifyWhy : dirty ? "Save the evidence first." : p.missing.length ? "Evidence missing: " + p.missing.join(", ") : "";
  const saveWord = s.saving ? "Saving…" : s.uploading ? "Wait for the photo…" : toTest ? "Save test — send to the verifier" : dirty ? "Save evidence" : "Nothing changed";
  return (
    <Scroller inner={page.inner}>
      <Top picked />
      <LotFacts p={p} />
      <HeadingRow title="Tests" right={p.tests.length + (p.tests.length === 1 ? " test" : " tests")} />
      {p.tests.length ? (
        <View style={st.tags}>{p.tests.map((t) => <Pill key={t} l={t} bg={C.line2} fg={C.ink2} />)}</View>
      ) : (
        <Card style={st.card}>
          <Txt s={15} lh={21} c={C.mute}>This item has no tests on its Testing list. The office sets them in ERP → Masters → Raw materials.</Txt>
        </Card>
      )}
      {photos.length > 0 && <Heading>Photos</Heading>}
      {photos.length > 0 && <View style={st.photos}>{photos.map((f) => <PhotoTile key={f.k} f={f} s={s} may={may} />)}</View>}
      {readings.length > 0 && <Heading>Readings</Heading>}
      {readings.map((f) => (f.t === "select" ? <Choice key={f.k} f={f} s={s} may={may} /> : <Reading key={f.k} f={f} s={s} may={may} />))}
      {may && (
        <View style={st.remark}>
          <Txt s={15} c={C.mute}>Remark (optional)</Txt>
          <Field value={s.remark} onChange={(v) => setLt({ remark: v.slice(0, 1000), err: null })} maxLength={1000} placeholder="Anything the verifier should know" label="Remark" style={page.line} />
        </View>
      )}
      {!may && !!p.remark && !toTest && (
        <Card style={st.remarkCard}>
          <Txt s={15} lh={21} c={C.ink2}><Bit c={C.mute}>Remark · </Bit>{p.remark}</Txt>
        </Card>
      )}
      {toTest && may && need.length > 0 && <Notice t={"Still to record: " + need.map((f) => f.l.replace(/ photo$/i, " photo")).join(", ") + "."} />}
      {toVerify && p.missing.length > 0 && !dirty && <Notice t={"The verifier needs: " + p.missing.join(", ") + "."} tone="warn" />}
      {!may && p.bucket !== "verified" && <Notice t={toTest ? "Recording a test needs Lot testing in the ERP with Access." : "Changing the evidence needs Edit on Lot testing in the ERP."} />}
      {s.err && <Problem e={s.err} />}
      {may && <Button kind={canSave ? (toTest ? "p" : "s") : "off"} h={toTest ? 60 : 54} label={saveWord} onPress={() => void saveLt()} />}
      {(toVerify || p.bucket === "failed") && <Button kind={!verifyBlock && !s.saving ? "p" : "off"} label={s.saving ? "Saving…" : "Verify — release the lot"} onPress={() => !verifyBlock && void decideLt("verify")} />}
      {(toVerify || p.bucket === "verified") && kit.canVerify && !s.confirmFail && <Button kind="s" h={54} label={toVerify ? "Not verified" : "Mark not verified"} onPress={() => setLt({ confirmFail: true })} />}
      {s.confirmFail && <ConfirmFail p={p} />}
      {!kit.canVerify && toVerify && <Txt s={14} lh={20} c={C.mute} center>{"Waiting for the verifier. " + kit.verifyWhy}</Txt>}
    </Scroller>
  );
}

/* ---------------------------------------------------------------- the list */

const TABS: { t: LtEntry["tab"]; l: string; none: string }[] = [
  { t: "toTest", l: "To test", none: "Nothing to test. Chemical lots come here as they are received." },
  { t: "toVerify", l: "To verify", none: "Nothing waiting for the verifier." },
  { t: "decided", l: "Done this week", none: "No lot was decided in the last week." },
];

function tagsOf(l: LtLot): Tag[] {
  const tags = [TONE[l.bucket]];
  if (l.waiting) tags.push({ l: "Waiting " + l.waiting, bg: l.late ? C.redTint : C.line2, fg: l.late ? C.red : C.ink2 });
  if (l.bucket === "toVerify" && l.missing.length) tags.push({ l: "Evidence missing", bg: C.amberTint, fg: C.amber });
  return tags.concat(l.tests.map((t) => ({ l: t, bg: C.bg, fg: C.mute })));
}

const LtRow = memoRow(function LtRow({ l }: { l: LtLot }) {
  return <LotCard name={l.item} code={l.lot} line={l.line + (l.qty ? " · " + l.qty : "")} tags={tagsOf(l)} onPress={() => pickLt(l)} />;
});

function LotList({ s }: { s: LtEntry }) {
  const kit = s.kit;
  const lots = kit?.[s.tab] ?? [];
  const head = (
    <View style={st.head}>
      <Top picked={!!s.pick} />
      {s.err && <Problem e={s.err} />}
      {s.err && <Button kind="s" h={54} label="Try again" onPress={() => void loadLt()} />}
      {s.loading && !kit && !s.err && <Txt s={15} c={C.mute}>Loading…</Txt>}
      {kit && <View style={page.wrap}>{TABS.map(({ t, l }) => <Chip key={t} l={l} on={s.tab === t} n={kit[t].length} onPress={() => setLt({ tab: t })} />)}</View>}
      {s.tab !== "decided" && lots.length > 0 && <Txt s={13} c={C.mute}>Every lot waiting, oldest first</Txt>}
      {kit && !lots.length && <Blank lh={21}>{TABS.find((x) => x.t === s.tab)!.none}</Blank>}
    </View>
  );
  return <LongList items={lots} id={(l) => l.bucket + l.id} row={(l) => <LtRow l={l} />} gap={14} inner={page.list} head={head} />;
}

/** Chemical lots: tested, then verified, under the person's own ERP access. */
export function LotTestingScreen() {
  const s = useApp((x) => x.lt);
  if (!s) return <Scroller inner={page.inner}><Top picked={false} /></Scroller>;
  if (s.pick && s.saved) return <Answer p={s.pick} saved={s.saved} />;
  if (s.pick && s.kit) return <OneLot s={s} p={s.pick} kit={s.kit} />;
  return <LotList s={s} />;
}

const st = StyleSheet.create({
  head: { gap: 14 },
  card: { padding: 16 },
  code: { marginTop: 2 },
  msg: { marginTop: 12 },
  then: { marginTop: 6 },
  tags: { flexDirection: "row", flexWrap: "wrap", gap: 6 },
  /* Two to a row: 48% each, and what is left between them. */
  photos: { flexDirection: "row", flexWrap: "wrap", justifyContent: "space-between", rowGap: 12 },
  tile: { width: "48%", gap: 6 },
  photoBox: { width: "100%", height: 140, borderRadius: 14, overflow: "hidden", alignItems: "center", justifyContent: "center" },
  hasPhoto: { borderWidth: 1, borderColor: "#E1E4EA", backgroundColor: C.line2 },
  noPhoto: { borderWidth: 1.5, borderStyle: "dashed", backgroundColor: C.white },
  photo: { width: "100%", height: "100%" },
  take: { alignItems: "center", gap: 6 },
  sending: { position: "absolute", left: 0, right: 0, bottom: 0, paddingVertical: 4, backgroundColor: "rgba(26,30,40,0.6)" },
  choiceCard: { paddingVertical: 12, paddingHorizontal: 14, gap: 8 },
  options: { flexDirection: "row", gap: 8 },
  remark: { gap: 6 },
  remarkCard: { paddingVertical: 12, paddingHorizontal: 14 },
  confirm: { padding: 14, gap: 10, borderWidth: 2, borderColor: C.redLine },
  two: { flexDirection: "row", gap: 10 },
  one: { flex: 1 },
});
