import { StyleSheet, View } from "react-native";
import { inDept, jobStatus, myDepts, nf, taskName, taskTarget } from "@/lib/factory/rules";
import { clock12 } from "@/lib/factory/time";
import { DOWN, type FactoryData, type Proc, type Task } from "@/lib/factory/types";
import { ic } from "../art";
import { refreshAll } from "../logic/app-update";
import { PC } from "../logic/constants";
import { floor, myDept, myTasks, nowText, personInitials, personName } from "../logic/floor";
import { decideReview, defaultAsg } from "../logic/head";
import { set, useApp } from "../state/store";
import { ArtWell, Button, C, Card, Grid, IconTile, LongList, memoRow, Pill, Press, Row, Scroller, shadow, Txt, Bit, ui } from "../ui";
import { Lorries } from "./lorry";
import { PersonAvatar, taskArt, wordFor } from "./shared";

/* ---------------------------------------------------------------- the head's screens */

const sum = <X,>(a: X[], f: (x: X) => number) => a.reduce((x, y) => x + f(y), 0);
const pct = (a: number, b: number) => (b ? Math.round((a / b) * 100) : 0);
const doneOf = (a: Task[]) => a.filter((t) => t.status === "done");
const good = (a: Task[]) => sum(doneOf(a), (t) => t.out?.good ?? 0);
const rejected = (a: Task[]) => sum(doneOf(a), (t) => t.out?.rej || 0);

/** The filters that are a kind of work rather than a status, and the work each names. */
const PROC: Record<string, Proc> = { Mixing: "mixing", Filling: "filling", Packing: "packing", Dispatch: "dispatch" };
const FILTERS: [string, string][] = [["all", "All"], ["late", "Late"], ["todo", "Not started"], ["progress", "Working"], ["done", "Done"], ["blocked", "Blocked"], ["Mixing", "Mixing"], ["Filling", "Filling"], ["Packing", "Packing"], ["Dispatch", "Dispatch"]];
const ORDER: Record<string, number> = { late: 0, progress: 1, todo: 2, blocked: 3, done: 4 };

type Kpi = { l: string; icon: string; act: number; plan: number; unit: string; sub: string };

/** The day so far, one card a department: made against planned. */
function dayCards(tasks: Task[], db: FactoryData): Kpi[] {
  const by = (p: Proc) => tasks.filter((t) => t.proc === p);
  const target = (a: Task[]) => sum(a, (t) => t.target ?? 0);
  const mix = by("mixing"), fil = by("filling"), pk = by("packing"), ds = by("dispatch");
  const isDrum = (t: Task) => db.sku[t.item!]?.kind === "drum";
  const cans = fil.filter((t) => !isDrum(t)), drums = fil.filter(isDrum);
  const mixPlan = sum(mix, (t) => (t.batches ?? 1) * (db.sfg[t.item!]?.batch ?? 0));
  return [
    { l: "Mixing", icon: "flask", act: good(mix), plan: mixPlan, unit: "litres of base", sub: pct(good(mix), mixPlan) + "% of plan" },
    { l: "Filling", icon: "fill", act: good(cans), plan: target(cans), unit: "good cans", sub: "+ " + nf(good(drums)) + " / " + nf(target(drums)) + " drums · " + rejected(fil) + " rejected" },
    { l: "Packing", icon: "box", act: good(pk), plan: target(pk), unit: "boxes", sub: "Only full batches count as stock" },
    { l: "Dispatch", icon: "truck", act: doneOf(ds).length, plan: ds.length, unit: "lorries loaded", sub: Object.values(db.lorries ?? {}).filter((l) => !l.sent).length + " transports to load" },
  ];
}

function KpiCard({ k }: { k: Kpi }) {
  return (
    <Press onPress={() => set({ hf: k.l })} style={[ui.card, { padding: 14 }]}>
      <Row gap={6}>
        {ic(k.icon, 16, C.ink2)}
        <Txt s={13} w={700} c={C.ink2} style={ui.shrink}>{k.l}</Txt>
      </Row>
      <Txt s={24} lh={30} w={700} style={{ marginTop: 6 }}>{nf(k.act)}<Bit s={15} w={600} c={C.mute}>{" / " + nf(k.plan)}</Bit></Txt>
      <Txt s={13} c={C.mute}>{k.unit}</Txt>
      <View style={st.track}><View style={[st.made, { width: `${Math.min(100, pct(k.act, Math.max(1, k.plan)))}%` }]} /></View>
      <Txt s={12} c={C.mute} style={{ marginTop: 6 }}>{k.sub}</Txt>
    </Press>
  );
}

/** Something to look at, coloured only when there is any of it. */
function Flag({ l, n, bg, fg, onPress }: { l: string; n: number; bg: string; fg: string; onPress: () => void }) {
  const c = n ? fg : C.mute;
  return (
    <Press onPress={onPress} style={[st.flag, { backgroundColor: n ? bg : C.bg }]}>
      <Txt s={22} w={700} c={c} center>{n}</Txt>
      <Txt s={12} lh={15} w={600} c={c} center>{l}</Txt>
    </Press>
  );
}

function Filters({ on }: { on: string }) {
  return (
    <Scroller horizontal inner={{ gap: 8, paddingBottom: 2 }}>
      {FILTERS.map(([k, l]) => (
        <Press key={k} touch="pick" selected={on === k} onPress={() => set({ hf: k })} style={[st.filter, on === k ? { backgroundColor: C.ink } : st.filterOff]}>
          <Txt s={14} w={600} c={on === k ? C.white : C.ink2} center lines={1}>{l}</Txt>
        </Press>
      ))}
    </Scroller>
  );
}

/** One job on the head's list. `now` and `started` are what its status is read from. */
const JobRow = memoRow(function JobRow({ t, db, now, started, lang }: { t: Task; db: FactoryData; now: string; started: boolean; lang: string }) {
  void lang; /* drawn again when the language changes */
  const [word, bg, fg, state] = jobStatus(t, now, started), tm = t.team;
  const what = t.status === "done" ? nf(t.out?.good) + " " + t.out?.unit + " at " + clock12(t.out?.at) : taskTarget(db, t).split(" · ")[0] + " · due " + clock12(t.due);
  const team = [tm.owner, tm.op, ...tm.helpers].filter(Boolean).map((k) => personName(k).split(" ")[0]).join(" · ");
  return (
    <Press onPress={() => set({ sheet: { type: "job", id: t.id } })} style={[ui.row, st.job, state === "late" && st.late]}>
      <ArtWell w={54} r={14}>{taskArt(t, 46)}</ArtWell>
      <View style={ui.grow}>
        <Pill l={word} bg={bg} fg={fg} style={{ marginBottom: 4 }} />
        <Txt s={15} lh={20} w={700}>{taskName(db, t)}</Txt>
        <Txt s={13} c={C.mute} style={{ marginTop: 1 }}>{wordFor(t.proc) + " · " + t.id + " · " + what}</Txt>
        <Txt s={13} c={C.ink2} style={{ marginTop: 1 }}>{team + (tm.helpers.length ? "" : " · no helper")}</Txt>
      </View>
    </Press>
  );
});

/** The Production Head's start: the day in numbers, then every job, the late ones first. */
export function TodayScreen() {
  const { me, hasDb, started, hf, unsent, refreshing, lang } = useApp((s) => ({ me: s.me, hasDb: !!s.db, db: s.db, dept: s.dept, queue: s.queue, started: s.started, hf: s.hf, unsent: s.queue.filter((x) => x.status === "pending").length, clock: s.clock, refreshing: s.refreshing, lang: s.lang }));
  if (!me || !hasDb) return null;
  const db = floor(), now = nowText();
  /* A supervisor of several departments sees all of them, or the one picked at the top. */
  const dsel = myDept();
  const tasks = myTasks().filter((t) => inDept(me, dsel, t.proc));
  const state = new Map(tasks.map((t) => [t.id, jobStatus(t, now, !!started[t.id])[3]]));
  const list = tasks
    .filter((t) => hf === "all" || (PROC[hf] ? t.proc === PROC[hf] : state.get(t.id) === hf))
    .sort((a, b) => ORDER[state.get(a.id)!] - ORDER[state.get(b.id)!] || (a.due > b.due ? 1 : -1));
  /* Dispatch work comes from orders, so it is never given by hand. */
  const giveable: Proc[] = myDepts(me).filter((p) => p !== "dispatch");
  const give = () => set({ sheet: { type: "assign" }, asg: defaultAsg(dsel && giveable.includes(dsel) ? dsel : giveable[0]) });
  return (
    <>
      <LongList
        items={list}
        id={(t) => t.id}
        gap={12}
        inner={st.today}
        pull={{ on: refreshing, run: () => void refreshAll() }}
        row={(t) => <JobRow t={t} db={db} now={now} started={!!started[t.id]} lang={lang} />}
        head={
          <View style={{ gap: 12 }}>
            <Txt s={14} c={C.mute}>{db.dateLine + " · " + db.loc + " · " + db.shift.split(" · ")[0] + " · now " + now}</Txt>
            <Grid cols={2} gap={10}>
              {dayCards(tasks, db).filter((k) => inDept(me, dsel, PROC[k.l])).map((k) => <KpiCard key={k.l} k={k} />)}
            </Grid>
            <Grid cols={3} gap={8}>
              {[
                <Flag key="late" l="Late" n={[...state.values()].filter((x) => x === "late").length} bg={C.redTint} fg={C.red} onPress={() => set({ hf: "late" })} />,
                <Flag key="check" l="To check" n={db.review.length} bg={C.amberTint} fg={C.amber} onPress={() => set({ route: "review" })} />,
                <Flag key="unsent" l="Waiting to send" n={unsent} bg={C.violetTint} fg={C.violetDeep} onPress={() => set({ hf: "progress" })} />,
              ]}
            </Grid>
            <Lorries />
            <Filters on={hf} />
          </View>
        }
        empty={<Card style={{ padding: 24 }}><Txt s={15} c={C.mute} center>No jobs in this group.</Txt></Card>}
      />
      {giveable.length > 0 && (
        <Press onPress={give} style={[ui.row, st.give]}>
          {ic("plus", 22, C.white)}
          <Txt w={700} c={C.white}>Give a task</Txt>
        </Press>
      )}
    </>
  );
}

type Review = FactoryData["review"][number];
const REVIEW: Record<string, [string, string, string]> = {
  tolerance: ["Outside the limit", C.amberTint, C.amber],
  manual: ["Picked by photo", C.amberTint, C.amber],
  correction: ["Correction", "#EDF2FC", "#2B5CBF"],
  attribution: ["Team missing", C.bg, C.ink2],
  issue: ["Problem reported", C.redTint, C.red],
};

const ReviewCard = memoRow(function ReviewCard({ it }: { it: Review }) {
  const [word, bg, fg] = REVIEW[it.kind] ?? REVIEW.issue;
  return (
    <Card style={{ padding: 14 }}>
      <Pill l={word} bg={bg} fg={fg} />
      <Txt s={17} lh={22} w={700} style={{ marginTop: 8 }}>{it.title}</Txt>
      <Txt s={15} lh={22} style={{ marginTop: 4 }}>{it.text}</Txt>
      <Txt s={13} c={C.mute} style={{ marginTop: 6 }}>{it.meta + " · " + it.task}</Txt>
      <View style={{ flexDirection: "row", gap: 8, marginTop: 12 }}>
        {it.acts.map((a, i) => <Button key={a} kind={i ? "s" : "p"} h={50} s={15} label={a} onPress={() => decideReview(it, a, i)} style={{ flex: 1 }} />)}
      </View>
    </Card>
  );
});

export function ReviewScreen() {
  const { review } = useApp((s) => ({ review: s.db?.review }));
  if (!review) return null;
  return (
    <LongList
      items={review}
      id={(it) => String(it.id)}
      gap={12}
      inner={st.list}
      row={(it) => <ReviewCard it={it} />}
      head={<Txt s={15} lh={21} c={C.ink2}>Jobs the app could not accept on its own. Every decision needs a reason and is kept in the history.</Txt>}
      empty={<Card style={{ paddingVertical: 28, paddingHorizontal: 18 }}><Txt c={C.ink2} center>Nothing to check. Every job is within the rules.</Txt></Card>}
    />
  );
}

const UNIT: Record<Proc, string> = { mixing: "litres", filling: "good cans + drums", packing: "boxes", dispatch: "orders checked" };
type Share = { role: string; jobs: number; done: number };

/** Everybody on a department's jobs today: the first role each was given, and how many of their jobs are done. */
function shares(all: Task[], p: Proc) {
  const ppl: Record<string, Share> = {};
  const add = (t: Task, k: string | null, role: string) => {
    if (!k) return;
    ppl[k] = ppl[k] || { role, jobs: 0, done: 0 };
    ppl[k].jobs++;
    if (t.status === "done") ppl[k].done++;
  };
  for (const t of all) {
    add(t, t.team.owner, "Responsible");
    add(t, t.team.op, p === "dispatch" ? "Lead loader" : "Machine operator");
    for (const h of t.team.helpers) add(t, h, "Helper");
  }
  return Object.entries(ppl);
}

function TeamPerson({ who, x, db }: { who: string; x: Share; db: FactoryData }) {
  return (
    <Row gap={10} style={st.person}>
      <PersonAvatar who={who} ini={personInitials(who)} size={36} />
      <View style={ui.grow}>
        <Txt s={15} lh={20} w={700}>{personName(who)}</Txt>
        <Txt s={13} lh={18} c={C.mute}>{x.role + (db.emp[who]?.confirm ? " · name to confirm" : "")}</Txt>
        <Txt s={13} lh={18} c={C.ink2}>{"In " + x.done + " of " + x.jobs + " jobs · " + (db.hours[who] != null ? db.hours[who] + " h" : "no check-in")}</Txt>
      </View>
    </Row>
  );
}

function TeamCard({ p, all, db }: { p: Proc; all: Task[]; db: FactoryData }) {
  const out = good(all), rej = rejected(all);
  return (
    <Card style={{ padding: 14 }}>
      <Row gap={10}>
        <IconTile icon={PC[p]} size={40} radius={12} bg={C.violetTint} color={C.violetInk} iconSize={22} />
        <View style={ui.grow}>
          <Txt s={17} w={700}>{wordFor(p)}</Txt>
          <Txt s={13} c={C.mute}>{doneOf(all).length + " of " + all.length + " jobs done today"}</Txt>
        </View>
        <View style={{ flexShrink: 0, maxWidth: "42%" }}>
          <Txt s={22} w={700} style={st.right}>{nf(out)}</Txt>
          <Txt s={12} c={C.mute} style={st.right}>{UNIT[p]}</Txt>
        </View>
      </Row>
      {p === "filling" && <Txt s={13} c={C.ink2} style={{ marginTop: 8 }}>{rej + " rejected · " + (out ? ((out / (out + rej)) * 100).toFixed(1) : "0") + "% accepted"}</Txt>}
      <View style={{ marginTop: 10, borderTopWidth: 1, borderTopColor: C.line3 }}>
        {shares(all, p).map(([k, x]) => <TeamPerson key={k} who={k} x={x} db={db} />)}
      </View>
    </Card>
  );
}

export function TeamsScreen() {
  const { me, db } = useApp((s) => ({ me: s.me, db: s.db, dept: s.dept, queue: s.queue, lang: s.lang }));
  if (!me || !db) return null;
  const tasks = myTasks(), one = myDept();
  return (
    <Scroller inner={st.page}>
      <View style={st.once}>
        <Txt s={14} lh={20} w={600} c={C.violetDeep}>Each job is counted once for the team. A 1,000 L batch is 1,000 L for the mixing team — never 1,000 L for each of the three people.</Txt>
      </View>
      {(one ? [one] : myDepts(me)).map((p) => <TeamCard key={p} p={p} all={tasks.filter((t) => t.proc === p)} db={db} />)}
    </Scroller>
  );
}

/** One cause of stopping, and how it stands beside the biggest. */
function Stop({ l, min, most }: { l: string; min: number; most: number }) {
  const icon = DOWN.find((x) => x[0] === l)?.[1] ?? "clock";
  return (
    <View>
      <View style={{ flexDirection: "row", justifyContent: "space-between" }}>
        <Row gap={6} style={ui.shrink}>
          {ic(icon, 16, C.ink)}
          <Txt s={14} w={600} style={ui.shrink}>{l}</Txt>
        </Row>
        <Txt s={14} w={700} style={ui.shrink}>{min + " min"}</Txt>
      </View>
      <View style={st.stopTrack}>
        <View style={{ height: 10, width: `${Math.round((min / most) * 100)}%`, borderRadius: 5, backgroundColor: l === "Breakdown" || l === "Power cut" ? C.red : C.violet }} />
      </View>
    </View>
  );
}

function Fact({ l, v, warn }: { l: string; v: string; warn?: boolean }) {
  return (
    <View style={st.fact}>
      <Txt s={15} c={C.ink2} style={ui.shrink}>{l}</Txt>
      <Txt s={15} w={700} c={warn ? C.amber : C.ink} style={ui.shrink}>{v}</Txt>
    </View>
  );
}

export function MachinesScreen() {
  const { db, unsent } = useApp((s) => ({ db: s.db, queue: s.queue, unsent: s.queue.filter((x) => x.status === "pending").length }));
  if (!db) return null;
  const tasks = myTasks(), down = db.down;
  const stops = Object.keys(down).sort((a, b) => down[b] - down[a]);
  const total = sum(stops, (k) => down[k]), most = Math.max(1, ...stops.map((k) => down[k]));
  const fil = tasks.filter((t) => t.proc === "filling"), ok = good(fil), rej = rejected(fil);
  const noHelp = doneOf(tasks).filter((t) => !t.team.helpers.length).length;
  const outside = db.review.filter((x) => x.kind === "tolerance").length;
  return (
    <Scroller inner={st.page}>
      <Card style={{ padding: 14 }}>
        <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "baseline" }}>
          <Txt s={17} w={700} style={ui.shrink}>Machine stops · this week</Txt>
          <Txt s={15} w={700} style={ui.shrink}>{Math.floor(total / 60) + " h " + (total % 60) + " min"}</Txt>
        </View>
        <Txt s={13} c={C.mute} style={{ marginTop: 2 }}>Biggest cause first. Planned cleaning is counted separately in ERP.</Txt>
        <View style={{ gap: 10, marginTop: 12 }}>
          {!stops.length && <Txt s={14} c={C.mute}>No machine stops recorded this week.</Txt>}
          {stops.map((l) => <Stop key={l} l={l} min={down[l]} most={most} />)}
        </View>
      </Card>
      <Card style={st.facts}>
        <Txt s={17} w={700} style={st.factsHead}>Quality · today</Txt>
        <Fact l="Filling · accepted" v={ok + rej ? ((ok / (ok + rej)) * 100).toFixed(1) + "%" : "—"} />
        <Fact l="Filling · rejected" v={nf(rej) + " cans"} warn={rej > 0} />
        <Fact l="Mixing outside limit" v={outside + " batch"} warn={outside > 0} />
      </Card>
      <Card style={st.facts}>
        <Txt s={17} w={700} style={st.factsHead}>Data checks</Txt>
        <Fact l="Waiting to send" v={String(unsent)} warn={unsent > 0} />
        <Fact l="Double taps blocked" v={String(db.dup)} />
        <Fact l="Corrections" v={String(db.corr)} />
        <Fact l="Jobs with no helper" v={String(noHelp)} warn={noHelp > 0} />
        <Fact l="Picked by photo" v={String(db.review.filter((x) => x.kind === "manual").length)} />
      </Card>
    </Scroller>
  );
}

const st = StyleSheet.create({
  page: { paddingTop: 14, paddingHorizontal: 16, paddingBottom: 20, gap: 12 },
  /* A LongList puts the gap between its rows itself. */
  list: { paddingTop: 14, paddingHorizontal: 16, paddingBottom: 20 },
  /* Room under the last job for the Give a task button. */
  today: { paddingTop: 14, paddingHorizontal: 16, paddingBottom: 96 },
  track: { height: 6, borderRadius: 3, backgroundColor: C.line2, marginTop: 8, overflow: "hidden" },
  made: { height: 6, backgroundColor: C.violet, borderRadius: 3 },
  flag: { paddingVertical: 10, paddingHorizontal: 8, borderRadius: 14 },
  filter: { height: 38, paddingHorizontal: 14, borderRadius: 19, flexShrink: 0, justifyContent: "center" },
  filterOff: { borderWidth: 1, borderColor: C.line, backgroundColor: C.white },
  job: { gap: 12, width: "100%", padding: 12, borderRadius: 18, borderWidth: 1, borderColor: C.line, backgroundColor: C.white },
  late: { borderColor: C.redLine, borderLeftWidth: 4, borderLeftColor: C.red },
  /* Measured from the foot of the page, which stands on the bottom bar. */
  give: { position: "absolute", right: 16, bottom: 16, zIndex: 5, gap: 8, height: 56, paddingHorizontal: 20, borderRadius: 28, backgroundColor: C.violet, ...shadow("rgba(104,53,251,0.35)", 8, 20) },
  once: { paddingVertical: 12, paddingHorizontal: 14, borderRadius: 14, backgroundColor: C.violetTint },
  person: { paddingVertical: 10, borderBottomWidth: 1, borderBottomColor: C.line3 },
  right: { textAlign: "right" },
  stopTrack: { height: 10, borderRadius: 5, backgroundColor: C.line2, marginTop: 5, overflow: "hidden" },
  fact: { flexDirection: "row", justifyContent: "space-between", gap: 10, paddingVertical: 10, borderTopWidth: 1, borderTopColor: C.line3 },
  facts: { paddingVertical: 4, paddingHorizontal: 14 },
  factsHead: { paddingTop: 10, paddingBottom: 4 },
});
