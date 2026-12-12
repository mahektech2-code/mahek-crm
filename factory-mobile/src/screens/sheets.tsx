import type { ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import { clampBatches, DEPT_TINT, inDept, jobStatus, myDepts, nf, taskName, taskTarget, worksIn } from "@/lib/factory/rules";
import { clock12 } from "@/lib/factory/time";
import { MIX_BATCH_MAX, MIX_BATCH_MIN, MIX_BATCH_STEP, type FactoryData, type Proc, type Task } from "@/lib/factory/types";
import type { ArtKind } from "../art";
import { call } from "../api";
import { PC } from "../logic/constants";
import { floor, myDept, myTasks, nowText, personInitials, personName, pickDept, showToast, taskById, words } from "../logic/floor";
import { defaultAsg, headCall } from "../logic/head";
import { openKp, setD, startTask } from "../logic/job";
import type { KpSheet, PeopleSheet, Sheet, State, TilesSheet } from "../model";
import { get, set, useApp } from "../state/store";
import { Bit, C, Field, Grid, IconTile, memoRow, Notice, Press, Row, Txt, ui } from "../ui";
import { FillSheet, PackSheet, RecipeSheet } from "./make-sheets";
import { PersonAvatar, wordFor } from "./shared";
import { Ask, ChoiceTile, closeSheet, Line, Lines, SheetFrame, SheetStage, useSheet } from "./sheet-frame";

/* ------------------------------------------------------------ a number */

/** What the pad holds: the number, and what is wrong with it. */
function readKp(sh: KpSheet) {
  const n = sh.v === "" ? null : Number(sh.v);
  return { n, err: n != null && sh.max != null && n > sh.max ? sh.maxL || "Maximum " + nf(sh.max) : "" };
}
const openPad = (s: State) => (s.sheet?.type === "kp" ? s.sheet : null);

function typeNumber(text: string) {
  const sh = openPad(get());
  if (!sh) return;
  const v = sh.decimals ? text.replace(/[^\d.]/g, "").replace(/(\..*)\./g, "$1").slice(0, 7) : text.replace(/[^\d]/g, "").slice(0, 6);
  set({ sheet: { ...sh, v } });
}

function saveNumber() {
  const sh = openPad(get());
  if (!sh) return;
  const { n, err } = readKp(sh);
  if (err) return;
  if (n == null || (n <= 0 && !sh.allowZero)) return showToast("Enter a number more than 0");
  set({ sheet: null });
  sh.set(n);
}

/** The number itself. It listens for itself, so a digit draws this box and nothing else. */
function KpNumber() {
  const { v, l, unit, decimals, bad } = useApp((s) => {
    const sh = openPad(s);
    return { v: sh?.v ?? "", l: sh?.l, unit: sh?.unit, decimals: sh?.decimals, bad: !!sh && !!readKp(sh).err };
  });
  return (
    <Row gap={10} style={[st.pad, bad && { borderColor: C.red }]}>
      <Field kind={decimals ? "decimal" : "number"} value={v} onChange={typeNumber} autoFocus placeholder="0" label={l} style={st.padField} />
      <Txt s={18} c={C.mute} style={{ flexShrink: 0 }}>{unit}</Txt>
    </Row>
  );
}

function KpError() {
  const { err } = useApp((s) => {
    const sh = openPad(s);
    return { err: sh ? readKp(sh).err : "" };
  });
  return err ? <Txt s={15} lh={21} w={700} c={C.red} center>{err}</Txt> : null;
}

function NumberSheet() {
  /* Everything but the digits; `ready` changes only when OK may or may not be pressed. */
  const p = useApp((s) => {
    const sh = openPad(s);
    if (!sh) return null;
    const { n, err } = readKp(sh);
    return { l: sh.l, sub: sh.sub, quick: sh.quick, back: sh.back, ready: !err && n != null, lang: s.lang };
  });
  if (!p) return null;
  const T = words();
  return (
    <SheetFrame title={p.l} sub={p.sub} acts={[{ l: T.back, run: p.back ?? closeSheet, flex: 1 }, { l: T.ok, run: saveNumber, kind: p.ready ? "p" : "off", flex: 2 }]}>
      <View style={{ gap: 10 }}>
        <KpNumber key={p.l} />
        <KpError />
        {!!p.quick?.length && (
          <View style={st.quicks}>
            {p.quick.map((q) => (
              <Press key={q.l} touch="pick" onPress={() => typeQuick(q.v)} style={st.quick}>
                <Txt s={15} w={700} c={C.violetDeep} center>{q.l}</Txt>
              </Press>
            ))}
          </View>
        )}
      </View>
    </SheetFrame>
  );
}

const typeQuick = (v: number) => set((s) => (s.sheet?.type === "kp" ? { sheet: { ...s.sheet, v: String(v) } } : null));

/* ------------------------------------------------------------ people */

const WHO_FILLS = { owner: "Who is doing the refill?", op: "Who fixes the cap and the inner?", helpers: "Who helped? Choose all", ver: "Who checked the work?" };
const WHO = { owner: "Who is in charge?", op: "Who ran the machine?", helpers: "Who helped? Choose all", ver: "Who checked the work?" };

const pickPerson = (k: string) =>
  set((s) => {
    const sh = s.sheet;
    if (sh?.type !== "people") return null;
    return { sheet: { ...sh, sel: !sh.multi ? [k] : sh.sel.includes(k) ? sh.sel.filter((z) => z !== k) : [...sh.sel, k] } };
  });

const PersonTile = memoRow(function PersonTile({ who, name, role, on }: { who: string; name: string; role: string; on: boolean }) {
  return (
    <Press touch="pick" selected={on} onPress={() => pickPerson(who)} style={[st.person, on && st.chosen]}>
      <PersonAvatar who={who} ini={personInitials(who)} size={52} />
      <Txt s={15} lh={18} w={700} center>{name}</Txt>
      <Txt s={11} lh={14} c={C.mute} center>{role}</Txt>
      {on && <IconTile icon="check" size={24} bg={C.violet} color={C.white} iconSize={18} style={st.personTick} />}
    </Press>
  );
});

/** Asked of a sheet that can be answered: one person, several, or nobody for the check. */
const peopleReady = (sh: PeopleSheet) => sh.multi || sh.sel.length > 0 || sh.role === "ver";

function savePeople() {
  const sh = get().sheet;
  if (sh?.type !== "people" || !peopleReady(sh)) return;
  const sel = sh.sel;
  set({ sheet: null });
  if (sh.onDone) return sh.onDone(sel);
  setD((z) => {
    if (sh.role === "helpers") z.team.helpers = sel;
    else z.team[sh.role] = sel[0] || null;
  });
}

function PeoplePicker() {
  const sh = useSheet("people");
  const { emp } = useApp((s) => ({ emp: s.db?.emp, lang: s.lang }));
  if (!sh || !emp) return null;
  const T = words();
  const pool = Object.keys(emp)
    .filter((k) => emp[k].area !== "head" || sh.role === "ver" || sh.role === "owner")
    .sort((a, b) => Number(worksIn(emp[b], sh.area)) - Number(worksIn(emp[a], sh.area)));
  return (
    <SheetFrame
      title={(sh.area === "filling" ? WHO_FILLS : WHO)[sh.role]}
      sub={sh.multi ? "Tap everyone who helped. Tap again to remove." : "Tap one person."}
      acts={[{ l: T.back, run: closeSheet, flex: 1 }, { l: T.ok, run: savePeople, kind: peopleReady(sh) ? "p" : "off", flex: 2 }]}
    >
      <Grid cols={3} gap={10}>
        {pool.map((k) => <PersonTile key={k} who={k} name={emp[k].n.split(" ")[0]} role={emp[k].role.split(" · ")[0]} on={sh.sel.includes(k)} />)}
      </Grid>
      {Object.values(emp).some((e) => e.confirm) && <Notice t="Some names are still being checked by HR." />}
    </SheetFrame>
  );
}

/* ------------------------------------------------------------ pick one, and pressing it is the answer */

function Tile({ t, pick }: { t: TilesSheet["groups"][number]["items"][number]; pick: (v: string) => void }) {
  return (
    <Press touch="pick" onPress={() => pick(t.v)} style={st.tile}>
      {!!t.art && <View style={{ alignItems: "center" }}>{t.art}</View>}
      <Txt s={15} lh={20} w={700} center>{t.l}</Txt>
      {!!t.sub && <Txt s={12} c={C.mute} center style={{ marginTop: 2 }}>{t.sub}</Txt>}
    </Press>
  );
}

function TilesPicker() {
  const sh = useSheet("tiles");
  if (!sh) return null;
  return (
    <SheetFrame title={sh.title} sub={sh.sub} acts={[{ l: words().back, run: closeSheet, h: 56 }]}>
      {sh.groups.map((g, i) => (
        <View key={i}>
          {!!g.title && <Ask>{g.title}</Ask>}
          <Grid cols={g.cols || 2} gap={10}>{g.items.map((t) => <Tile key={t.v} t={t} pick={sh.pick} />)}</Grid>
        </View>
      ))}
      {!sh.groups.some((g) => g.items.length) && <Notice tone="warn" t="Nothing is here. Ask the store team." />}
    </SheetFrame>
  );
}

/* ------------------------------------------------------------ a reason */

function ReasonPicker() {
  const sh = useSheet("reason");
  const { busy } = useApp((s) => ({ busy: s.busy, lang: s.lang }));
  if (!sh) return null;
  const T = words(), { sel } = sh;
  return (
    <SheetFrame
      title={sh.title}
      sub={sh.sub}
      acts={[
        { l: T.back, run: closeSheet, flex: 1 },
        { l: busy ? T.sending : sh.okL || "Send", run: () => { if (sel && !busy) sh.done(sel); }, kind: !sel || busy ? "off" : sh.danger ? "d" : "p", flex: 2 },
      ]}
    >
      <View style={{ gap: 8 }}>
        {sh.reasons.map((r) => (
          <Press key={r} touch="pick" selected={sel === r} onPress={() => set({ sheet: { ...sh, sel: r } })} style={[st.reason, sel === r && st.chosen]}>
            <Txt s={15} lh={20} w={700}>{r}</Txt>
          </Press>
        ))}
      </View>
    </SheetFrame>
  );
}

/* ------------------------------------------------------------ which department */

function DeptRow({ p, on, open }: { p: Proc | null; on: boolean; open: number }) {
  const T = words(), [bg, fg] = p ? DEPT_TINT[p] : [C.violetTint, C.violetDeep];
  return (
    <Press touch="pick" selected={on} onPress={() => pickDept(p)} style={[ui.row, st.dept, on && st.chosen]}>
      <IconTile icon={p ? PC[p] : "list"} size={52} radius={14} bg={bg} color={fg} iconSize={28} />
      <View style={ui.grow}>
        <Txt s={18} lh={23} w={700}>{p ? wordFor(p) : T.allWork}</Txt>
        <Txt s={14} c={open ? C.ink2 : C.mute} style={{ marginTop: 2 }}>{open ? open + " " + T.jobsOpen : T.noneOpen}</Txt>
      </View>
      {on && <IconTile icon="check" size={28} bg={C.violet} color={C.white} iconSize={18} />}
    </Press>
  );
}

function DeptPicker() {
  const { me } = useApp((s) => ({ me: s.me, db: s.db, dept: s.dept, queue: s.queue, lang: s.lang }));
  if (!me) return null;
  const T = words(), cur = myDept();
  const left = myTasks().filter((t) => t.status !== "done");
  return (
    <SheetFrame title={T.whichWork} sub={T.whichWorkSub} acts={[{ l: T.back, run: closeSheet, h: 56 }]}>
      {[null, ...myDepts(me)].map((p) => <DeptRow key={p ?? "all"} p={p} on={cur === p} open={left.filter((t) => inDept(me, p, t.proc)).length} />)}
    </SheetFrame>
  );
}

/* ------------------------------------------------------------ one job, for the head */

/** Change who is on a job; the office has it at once, and the job's sheet comes back. */
function changeTeam(t: Task, role: PeopleSheet["role"]) {
  const multi = role === "helpers";
  const sel = role === "helpers" ? t.team.helpers.slice() : [t.team[role]].filter((x): x is string => !!x);
  set({
    sheet: {
      type: "people", role, multi, sel, area: t.proc,
      onDone: (s) => void headCall(call("changeTeam", t.id, role, s), () => set({ sheet: { type: "job", id: t.id } })),
    },
  });
}

function askCorrection(t: Task) {
  const send = (why: string, count: number | null) => void headCall(call("requestCorrection", t.id, why, taskName(floor(), t), count), closeSheet);
  set({
    sheet: {
      type: "reason", title: "What needs correcting?", sub: t.id + " · the saved record is not changed until this is approved.",
      reasons: ["Output count was wrong", "Rejected count was wrong", "Wrong team recorded", "Wrong lot recorded"], okL: "Send for approval",
      done: (why) => {
        if (why !== "Rejected count was wrong" || t.proc !== "filling") return send(why, null);
        openKp({
          l: "How many are really bad?", unit: t.out?.unit ?? "cans", v: t.out?.rej ?? 0,
          max: (t.out?.good ?? 0) + (t.out?.rej ?? 0), maxL: "Cannot be more than filled", allowZero: true,
          set: (v) => send(why, v),
        });
      },
    },
  });
}

/** What was done to a job, by whom and when. */
function JobPast({ id, db }: { id: string; db: FactoryData }) {
  const past = db.audit.filter((a) => a.task === id);
  return (
    <View>
      <Txt s={14} w={700} c={C.ink2} style={{ marginBottom: 6 }}>History · cannot be changed</Txt>
      {!past.length && <Txt s={14} c={C.mute} style={{ paddingVertical: 8 }}>Nothing yet.</Txt>}
      {past.map((a, i) => (
        <View key={i} style={st.past}>
          <Txt s={14} lh={20} c={C.mute} style={st.pastAt}>{clock12(a.at)}</Txt>
          <Txt s={14} lh={20} style={{ flex: 1 }}><Bit w={700}>{a.who}</Bit>{" · " + a.t}</Txt>
        </View>
      ))}
    </View>
  );
}

function JobSheet() {
  const sh = useSheet("job");
  const { db, started } = useApp((s) => ({ db: s.db, queue: s.queue, started: s.started, clock: s.clock, lang: s.lang }));
  if (!sh || !db) return null;
  const t = taskById(sh.id);
  if (!t) {
    return (
      <SheetFrame title="Job" acts={[{ l: "Close", run: closeSheet, h: 56 }]}>
        <Notice tone="warn" t="This job is not on today's list any more." />
      </SheetFrame>
    );
  }
  const tm = t.team, done = t.status === "done";
  const change = (role: PeopleSheet["role"]) => (done ? undefined : () => changeTeam(t, role));
  return (
    <SheetFrame
      title={taskName(db, t)}
      sub={wordFor(t.proc) + " · " + t.id + " · " + jobStatus(t, nowText(), !!started[t.id])[0]}
      acts={done ? [{ l: "Close", run: closeSheet, h: 56, flex: 1 }, { l: "Ask for correction", run: () => askCorrection(t), kind: "p", h: 56, s: 16, flex: 2 }] : [{ l: "Close", run: closeSheet, h: 56 }]}
    >
      <Lines>
        <Line rule l="Target" v={taskTarget(db, t)} />
        <Line rule l="Due" v={clock12(t.due)} />
        {done && <Line rule l="Output" v={nf(t.out?.good) + " " + t.out?.unit + (t.out?.rej ? " · " + t.out.rej + " rejected" : "")} />}
        {done && <Line rule l="Lot" v={t.out?.lot || "—"} />}
        <Line rule l="Responsible" v={personName(tm.owner)} run={change("owner")} />
        <Line rule l={t.proc === "dispatch" ? "Lead loader" : "Operator"} v={personName(tm.op)} run={change("op")} />
        <Line rule l="Helpers" v={tm.helpers.length ? tm.helpers.map((k) => personName(k)).join(", ") : "None"} run={change("helpers")} />
      </Lines>
      <Notice t={done ? "This job is saved in ERP. To change it, ask for a correction — the original stays in the history." : "You can change the team until the job is saved."} />
      <JobPast id={t.id} db={db} />
    </SheetFrame>
  );
}

/* ------------------------------------------------------------ starting a batch, and giving a task */

type Asg = NonNullable<State["asg"]>;
/** The batch being started, or the first base there is. */
const startAsg = (): Asg => {
  const a = get().asg;
  return a?.proc === "mixing" ? a : defaultAsg("mixing");
};
/** The task being given, or the first work of theirs there is. */
const giveAsg = (): Asg => get().asg ?? defaultAsg(myDepts(get().me!).find((p) => p !== "dispatch") ?? "mixing");

const pickBase = (item: string) => set({ asg: { ...startAsg(), item } });
const pickWork = (k: string) => set({ asg: defaultAsg(k as Proc) });
const pickItem = (item: string) => set({ asg: { ...giveAsg(), item } });
const pickDue = (due: string) => set({ asg: { ...giveAsg(), due } });

const BATCH_RANGE = MIX_BATCH_MIN + " to " + MIX_BATCH_MAX + ", in steps of " + MIX_BATCH_STEP;

async function startBatch() {
  const a = startAsg();
  if (get().busy || !floor().sfg[a.item]) return;
  set({ busy: true });
  try {
    const r = await call("startBatch", { item: a.item, qty: a.qty });
    if (!r.ok) return showToast(r.error);
    set({ db: r.data, sheet: null }, () => startTask(r.id, { batches: a.qty }));
  } catch {
    showToast("No network. Try again when it is back.");
  } finally {
    set({ busy: false });
  }
}

const basesOf = (db: FactoryData) => Object.keys(db.sfg).filter((k) => db.sfg[k].recipe.length);

function StartSheet() {
  const { db, busy } = useApp((s) => ({ db: s.db, asg: s.asg, busy: s.busy, lang: s.lang }));
  if (!db) return null;
  const T = words(), a = startAsg(), sf = db.sfg[a.item], bases = basesOf(db);
  const askQty = () =>
    openKp({ l: "How many batches?", sub: BATCH_RANGE + " — 1.5 is one and a half.", unit: "batches", v: a.qty, max: MIX_BATCH_MAX, decimals: true, set: (v) => set({ sheet: { type: "start" }, asg: { ...a, qty: clampBatches(v) } }) });
  return (
    <SheetFrame
      title="Start a mixing batch"
      sub="You will be in charge of it. Change the team on the job."
      acts={[{ l: T.back, run: closeSheet, flex: 1 }, { l: busy ? T.sending : "Start batch", run: () => void startBatch(), kind: sf && !busy ? "p" : "off", flex: 2 }]}
    >
      <View>
        <Ask>Base</Ask>
        <Grid cols={2} gap={8}>
          {bases.map((k) => <ChoiceTile key={k} v={k} l={db.sfg[k].short + " base"} kind="tank" col={db.sfg[k].col} tag={db.sfg[k].short} on={a.item === k} onPick={pickBase} />)}
        </Grid>
      </View>
      {!bases.length && <Notice tone="warn" t="No base has a recipe in the ERP yet. Ask the office to add one in ERP → Recipes." />}
      <Lines><Line l="How many" v={nf(a.qty) + " batches"} run={askQty} /></Lines>
      {sf && <Notice t={nf(a.qty) + " × " + nf(sf.batch) + " L of " + sf.n + ", from its batch sheet. You can change the recipe on the job’s first step."} />}
    </SheetFrame>
  );
}

type Item = { v: string; l: string; kind: ArtKind; col?: string; tag?: string };
/** What a kind of work can make. */
function itemsOf(proc: Proc, db: FactoryData): Item[] {
  if (proc === "mixing") return basesOf(db).map((k) => ({ v: k, l: db.sfg[k].short + " base", kind: "tank", col: db.sfg[k].col, tag: db.sfg[k].short }));
  if (proc === "filling") return Object.entries(db.sku).map(([v, k]) => ({ v, l: k.n.replace("Mahek ", "") + " " + k.size, kind: k.kind, col: k.col, tag: k.tag }));
  return Object.entries(db.box).map(([v, b]) => ({ v, l: db.sku[b.sku].size + " × " + b.cpb, kind: "box", col: db.sku[b.sku].col, tag: b.cpb + "×" + db.sku[b.sku].tag }));
}

function Choices({ ask, cols, children }: { ask: string; cols: number; children: ReactNode[] }) {
  return (
    <View>
      <Ask>{ask}</Ask>
      <Grid cols={cols} gap={8}>{children}</Grid>
    </View>
  );
}

function sendTask() {
  const a = giveAsg();
  if (get().busy || !a.item) return;
  void headCall(call("assign", a), () => set({ sheet: null, hf: "all" }));
}

const WORK: [Proc, string][] = [["mixing", "flask"], ["filling", "fill"], ["packing", "box"]];
const DUE = ["12:00", "14:00", "16:00", "18:00"];

function AssignSheet() {
  const { me, db, busy } = useApp((s) => ({ me: s.me, db: s.db, asg: s.asg, busy: s.busy, lang: s.lang }));
  if (!me || !db) return null;
  const T = words(), a = giveAsg(), mixing = a.proc === "mixing", items = itemsOf(a.proc, db), tm = db.teams[a.proc];
  const unit = mixing ? "batches" : a.proc === "filling" ? (db.sku[a.item]?.kind === "drum" ? "drums" : "cans") : "boxes";
  const team = [tm.owner, tm.op, ...tm.helpers].filter(Boolean).map((k) => personName(k).split(" ")[0]).join(", ");
  const askQty = () =>
    openKp({
      l: "How many " + unit + "?", unit, v: a.qty, max: mixing ? MIX_BATCH_MAX : 5000, decimals: mixing,
      ...(mixing ? { sub: BATCH_RANGE + "." } : {}),
      set: (v) => set({ sheet: { type: "assign" }, asg: { ...giveAsg(), qty: mixing ? clampBatches(v) : v } }),
    });
  return (
    <SheetFrame
      title="Give a task"
      sub="It appears on the team’s phones straight away."
      acts={[{ l: T.back, run: closeSheet, flex: 1 }, { l: busy ? T.sending : "Send task", run: sendTask, kind: a.item && !busy ? "p" : "off", flex: 2 }]}
    >
      <Choices ask="Work" cols={3}>{WORK.filter(([k]) => myDepts(me).includes(k)).map(([k, icon]) => <ChoiceTile key={k} v={k} l={wordFor(k)} icon={icon} on={a.proc === k} onPick={pickWork} />)}</Choices>
      <Choices ask="Product" cols={2}>{items.map((x) => <ChoiceTile key={x.v} {...x} on={a.item === x.v} onPick={pickItem} />)}</Choices>
      {!items.length && <Notice tone="warn" t="Nothing is set up for this work in the ERP yet." />}
      <Choices ask="Due by" cols={4}>{DUE.map((d) => <ChoiceTile key={d} v={d} l={clock12(d)} h={48} on={a.due === d} onPick={pickDue} />)}</Choices>
      <Lines>
        <Line l="How many" v={nf(a.qty) + " " + unit} run={askQty} />
        <Line rule l="Team" v={team || "Nobody set — change it on the job"} />
      </Lines>
      {mixing && db.sfg[a.item] && <Notice t={"Uses the approved batch sheet for " + db.sfg[a.item].n + ". The formula cannot be changed here."} />}
    </SheetFrame>
  );
}

/* ------------------------------------------------------------ whichever is open */

const SHEETS: Record<Sheet["type"], () => ReactNode> = {
  kp: NumberSheet, people: PeoplePicker, tiles: TilesPicker, reason: ReasonPicker, dept: DeptPicker,
  job: JobSheet, assign: AssignSheet, start: StartSheet, fill: FillSheet, pack: PackSheet, recipe: RecipeSheet,
};

export function Sheets() {
  const { type } = useApp((s) => ({ type: s.sheet?.type }));
  if (!type) return null;
  const Open = SHEETS[type];
  return <SheetStage><Open /></SheetStage>;
}

const st = StyleSheet.create({
  pad: { height: 80, paddingHorizontal: 18, borderRadius: 18, borderWidth: 2, borderColor: C.violet, backgroundColor: C.violetTint2 },
  padField: { flex: 1, minWidth: 0, fontSize: 40, fontWeight: "700", textAlign: "right" },
  quicks: { flexDirection: "row", flexWrap: "wrap", justifyContent: "center", gap: 8 },
  quick: { height: 44, paddingHorizontal: 16, borderRadius: 22, borderWidth: 1.5, borderColor: C.violetLine, backgroundColor: C.violetTint2, justifyContent: "center" },
  /** The one picked out of several. */
  chosen: { borderWidth: 3, borderColor: C.violet, backgroundColor: C.violetTint2 },
  person: { minHeight: 116, paddingVertical: 12, paddingHorizontal: 4, gap: 6, alignItems: "center", borderRadius: 16, borderWidth: 1, borderColor: C.line, backgroundColor: C.white },
  personTick: { position: "absolute", top: 8, right: 8 },
  tile: { paddingVertical: 12, paddingHorizontal: 8, borderRadius: 16, borderWidth: 1, borderColor: C.line, backgroundColor: C.white },
  reason: { minHeight: 58, paddingVertical: 12, paddingHorizontal: 16, borderRadius: 14, borderWidth: 1, borderColor: C.line, backgroundColor: C.white, justifyContent: "center" },
  dept: { gap: 14, minHeight: 76, paddingVertical: 12, paddingHorizontal: 14, borderRadius: 18, borderWidth: 1, borderColor: C.line, backgroundColor: C.white },
  past: { flexDirection: "row", gap: 10, paddingVertical: 8, borderTopWidth: 1, borderTopColor: C.line3 },
  pastAt: { width: 64, flexShrink: 0 },
});
