import { StyleSheet, View } from "react-native";
import { STEP_T } from "@/lib/factory/i18n";
import { batchLitres, isLorryTask, mayCancelTask, nf, recipeLines, stepCheck, stepsOf, taskName, taskTarget } from "@/lib/factory/rules";
import { clock12 } from "@/lib/factory/time";
import { type Draft, MIX_BATCH_MAX, MIX_BATCH_MIN, MIX_BATCH_STEP, type Task } from "@/lib/factory/types";
import { ic } from "../art";
import { refreshBoard } from "../logic/boxes";
import { NEW_LORRY } from "../logic/constants";
import { floor, langIndex, personInitials, personName, showToast, speak, words } from "../logic/floor";
import { openCancel, openRecipe, openReport, readBack, reviewVM, submit, useBatchSheet } from "../logic/job";
import { refreshLorry } from "../logic/lorry";
import type { Flow, PeopleSheet } from "../model";
import { get, set, useApp } from "../state/store";
import { ArtWell, Button, C, Card, IconTile, Notice, Press, Row, Scroller, StepSlide, Txt, ui } from "../ui";
import { FillBoxes, FillConfirm } from "./filling";
import { batchesField, CountField, FormStep } from "./job-form";
import { LorryStep, OnLorry } from "./lorry";
import { PersonAvatar, taskArt, wordFor } from "./shared";

/* ---------------------------------------------------------------- moving through a job */

/** Back one step; off the first one, the job is kept on the phone and closed. */
function goBack() {
  const st = get(), f = st.flow;
  if (!f) return;
  if (f.step > 0) return set({ flow: { ...f, step: f.step - 1 } });
  if (f.task.id.startsWith(NEW_LORRY)) return set({ flow: null });
  set({ flow: null, drafts: { ...st.drafts, [f.task.id]: f } });
  showToast("Saved on this phone. Tap Continue to come back.");
}

function goNext() {
  const st = get(), f = st.flow;
  if (!f) return;
  const t = f.task, steps = stepsOf(t), key = steps[f.step];
  const block = stepCheck(floor(), t, f.d, key);
  if (block) return showToast(block, "warn");
  if (key === "load" && t.id.startsWith(NEW_LORRY)) return showToast("Scan a box or lot label first.", "warn");
  if (key === "review") return void submit();
  const flow = { ...f, step: f.step + 1 };
  set({ flow, drafts: { ...st.drafts, [t.id]: flow } });
  if (steps[f.step + 1] === "load") void (isLorryTask(t) ? refreshLorry(t.item) : refreshBoard());
}

/** A step's name. A filling's first step asks about everything chosen, not the product alone. */
const stepName = (t: Task, key: string) => (t.proc === "filling" && key === "identify" ? STEP_T.fillok : STEP_T[key])[langIndex()];

/** The step, read out: what the job is, what to pour, or everything about to be sent. */
function readStep(f: Flow, key: string) {
  const db = floor(), t = f.task, name = stepName(t, key);
  if (key === "review") return speak(readBack(f));
  if (key === "identify" && t.proc === "filling") return speak(name + " " + readBack(f));
  if (key === "identify") return speak(taskName(db, t) + ". " + taskTarget(db, t));
  if (key === "materials") return speak(name + ". " + (f.d.rm ?? []).map((r) => db.rm[r.item]?.n + " " + nf(r.per * (f.d.batches ?? 1)) + " L").join(", "));
  speak(name);
}

/* ---------------------------------------------------------------- the job */

export function JobScreen() {
  const { f, db, onLorry, sending } = useApp((s) => ({ f: s.flow, db: s.db, onLorry: s.lorry.on, sending: s.sending, me: s.me, lang: s.lang }));
  if (!f || !db) return null;
  const t = f.task;
  if (onLorry && isLorryTask(t)) return <OnLorry t={t} />;
  const key = stepsOf(t)[f.step];
  return (
    <View style={st.page}>
      <JobHead f={f} k={key} />
      <StepSlide step={f.step}>
        <Scroller inner={st.body}>
          {key === "identify" ? <Identify t={t} d={f.d} /> : key === "team" ? <Team t={t} d={f.d} /> : key === "review" ? <Review f={f} /> : key === "fbox" ? <FillBoxes d={f.d} /> : key === "load" && isLorryTask(t) ? <LorryStep t={t} /> : <FormStep k={key} t={t} d={f.d} />}
        </Scroller>
      </StepSlide>
      <JobFoot t={t} k={key} block={stepCheck(db, t, f.d, key)} sending={sending} />
    </View>
  );
}

/** Which job this is, how far through it, and the step read aloud. */
function JobHead({ f, k }: { f: Flow; k: string }) {
  const T = words(), db = floor(), t = f.task, steps = stepsOf(t);
  return (
    <View style={st.head}>
      <Row gap={8}>
        <Press onPress={goBack} label={T.back}>
          <IconTile icon="back" size={48} bg={C.bg} color={C.ink} iconSize={24} />
        </Press>
        <View style={ui.grow}>
          <Txt s={13} c={C.mute}>{wordFor(t.proc) + " · " + (t.id.startsWith(NEW_LORRY) ? "Loading" : t.id)}</Txt>
          <Txt s={16} w={700} lines={1}>{taskName(db, t)}</Txt>
        </View>
        <Press onPress={() => readStep(f, k)} style={[ui.row, st.listen]}>
          {ic("speaker", 20, C.violetInk)}
          <Txt s={15} w={700} c={C.violetInk} style={ui.shrink}>{T.listen}</Txt>
        </Press>
      </Row>
      <View style={st.dots}>
        {steps.map((x, i) => <View key={x} style={[st.dot, { backgroundColor: i < f.step ? C.ink : i === f.step ? C.violet : C.line }]} />)}
      </View>
      <View style={st.title}>
        <Txt s={23} lh={28} w={700} style={ui.shrink}>{stepName(t, k)}</Txt>
        <Txt s={13} c={C.mute} lines={1} style={ui.shrink}>{f.step + 1 + " / " + steps.length}</Txt>
      </View>
    </View>
  );
}

/** The way on, and the one sentence that says what is still missing. */
function JobFoot({ t, k, block, sending }: { t: Task; k: string; block: string; sending: boolean }) {
  const T = words(), kind = block ? "off" : "p";
  return (
    <View style={st.foot}>
      {!!block && <Txt s={14} lh={20} w={600} c={C.amber} center style={{ marginBottom: 8 }}>{block}</Txt>}
      {k === "identify" ? (
        /* Both answers to "is this the right product?" sit together — the "no" was hidden in the scroll. */
        <View style={{ flexDirection: "row", gap: 10 }}>
          <Button kind="s" h={62} label={T.wrong} onPress={() => openReport(t)} style={{ flex: 1 }} />
          <Button kind={kind} h={62} label={T.yes} onPress={goNext} style={{ flex: 2 }} />
        </View>
      ) : (
        <Button kind={kind} h={62} label={k !== "review" ? T.next : sending ? T.sending : T.submit} onPress={goNext} />
      )}
    </View>
  );
}

/* ---------------------------------------------------------------- is this the right product? */

type Need = { l: string; v: string; c: string };

/** What the job asks for, in chips, and what has to be at hand before it starts. */
function needsOf(t: Task, d: Draft): { chips: string[]; title: string; rows: Need[] } {
  const db = floor(), due = "Due " + clock12(t.due);
  if (t.proc === "mixing") {
    const n = d.batches ?? t.batches ?? 1, own = !!d.ownRecipe, lines = recipeLines(db, t, d);
    return {
      chips: [n + " × " + nf(own ? batchLitres(lines) : db.sfg[t.item!].batch) + " L", due],
      title: (own ? "Your recipe" : "Batch sheet") + " · for " + n + " batch" + (n > 1 ? "es" : ""),
      rows: lines.map((r) => ({ l: db.rm[r.item]?.n ?? r.item, v: nf(r.per * n) + " L", c: db.rm[r.item]?.col ?? C.ink2 })),
    };
  }
  if (t.proc === "packing") {
    const b = db.box[t.item!], k = db.sku[b.sku];
    return {
      chips: [nf(t.target) + " boxes", b.cpb + " × " + k.size, due],
      title: "What you need",
      rows: [
        { l: "Filled cans", v: nf((t.target ?? 0) * b.cpb), c: k.col },
        { l: "Box type", v: b.type, c: "#A88A55" },
        { l: "One batch is", v: b.batch + " boxes", c: C.violet },
      ],
    };
  }
  return { chips: [], title: "", rows: [] };
}

/** The short code under the picture: the base, the can, or the box and what is in it. */
function shortCode(t: Task): string {
  const db = floor(), b = db.box[t.item!];
  return db.sfg[t.item!]?.short ?? db.sku[t.item!]?.tag ?? (b ? b.cpb + "×" + db.sku[b.sku]?.tag : "");
}

function Identify({ t, d }: { t: Task; d: Draft }) {
  return t.proc === "filling" ? <><FillConfirm d={d} /><CancelJob t={t} /></> : <Product t={t} d={d} />;
}

/** A job started by mistake comes off the list here, by whoever may take it off. */
function CancelJob({ t }: { t: Task }) {
  const me = get().me;
  if (!me || !mayCancelTask(me, t)) return null;
  return (
    <Press onPress={() => openCancel(t)} style={st.cancel}>
      <Txt s={15} w={700} c={C.red} center>Cancel this job</Txt>
    </Press>
  );
}

function Product({ t, d }: { t: Task; d: Draft }) {
  const T = words(), db = floor();
  const { chips, title, rows } = needsOf(t, d);
  const mixing = t.proc === "mixing", own = mixing && !!d.ownRecipe;
  return (
    <>
      <Card style={st.product}>
        <ArtWell w={168} r={26}>{taskArt(t, 140)}</ArtWell>
        <Txt s={23} lh={28} w={700} center style={{ marginTop: 14 }}>{taskName(db, t)}</Txt>
        <Txt s={14} c={C.mute} mono center style={{ marginTop: 4 }}>{t.id + " · " + shortCode(t)}</Txt>
        <View style={st.chips}>
          {chips.map((c) => <Txt key={c} s={15} w={700} c={C.violetDeep} center style={st.chip}>{c}</Txt>)}
          {own && <Txt s={15} w={700} c={C.amber} center style={[st.chip, { backgroundColor: C.amberTint }]}>Own recipe</Txt>}
        </View>
      </Card>
      {rows.length > 0 && (
        <Card style={st.needs}>
          <Row gap={8} style={st.needsTitle}>
            <Txt s={13} w={600} c={C.mute} style={ui.shrink}>{title}</Txt>
            {own && <Txt s={12} w={700} c={C.amber} style={st.changed}>changed</Txt>}
          </Row>
          {rows.map((r) => (
            <Row key={r.l} gap={10} style={st.need}>
              <View style={[st.swatch, { backgroundColor: r.c }]} />
              <Txt style={{ flex: 1 }}>{r.l}</Txt>
              <Txt s={17} w={700} style={ui.shrink}>{r.v}</Txt>
            </Row>
          ))}
          {mixing && (
            <View style={st.recipes}>
              <RecipeButton icon="pen" label={own ? "Change" : "Use my own recipe"} onPress={() => openRecipe(recipeLines(db, t, d))} />
              {own && <RecipeButton icon="sync" label="Batch sheet" onPress={() => useBatchSheet(t)} />}
            </View>
          )}
        </Card>
      )}
      {/* The count lives here: the step that asked it ("How much was made") went in Oct 2026, and with it the only way to change it once a job was open. */}
      {mixing && <CountField f={batchesField(d.batches ?? t.batches ?? 1, MIX_BATCH_MIN + " to " + MIX_BATCH_MAX + ", in steps of " + MIX_BATCH_STEP + ". The materials change with it.")} />}
      {t.proc === "packing" && !!d.fromLot && <Notice tone="ok" t={"Started by you from " + d.fromLot + "."} />}
      <Txt s={19} w={700} center style={{ marginTop: 4 }}>{T.isRight}</Txt>
      <CancelJob t={t} />
    </>
  );
}

function RecipeButton({ icon, label, onPress }: { icon: string; label: string; onPress: () => void }) {
  return (
    <Press onPress={onPress} style={[ui.middle, st.recipe]}>
      {ic(icon, 18, C.violetDeep)}
      <Txt s={15} w={700} c={C.violetDeep} style={ui.shrink}>{label}</Txt>
    </Press>
  );
}

/* ---------------------------------------------------------------- who is working */

type Role = PeopleSheet["role"];

function Team({ t, d }: { t: Task; d: Draft }) {
  const T = words(), me = get().me;
  const idsOf = (role: Role) => (role === "helpers" ? d.team.helpers ?? [] : ([d.team[role as "owner"]].filter(Boolean) as string[]));
  /* A filling names who does what at the machine, three roles; the stored roles are the same ones. */
  const roles: { role: Role; l: string; hint?: string; must?: boolean; none?: string }[] = t.proc === "filling" ? [
    { role: "owner", l: "Refill", hint: "Who is doing the refill", must: true },
    { role: "op", l: "Machine operator", hint: "Who fixes the cap and the inner", must: true },
    { role: "helpers", l: "Helper", hint: "Add one or more", none: "No helpers — tap to add" },
  ] : [
    { role: "owner", l: "In charge", must: true },
    { role: "op", l: t.proc === "dispatch" ? "Lead loader" : "Machine operator", must: true },
    { role: "helpers", l: "Helpers", none: "No helpers — tap to add" },
    { role: "ver", l: "Checked by (optional)", none: "Nobody — tap to add" },
  ];
  return (
    <>
      {roles.map(({ role, l, hint, must, none }) => {
        const ids = idsOf(role);
        return (
          <Press key={role} onPress={() => set({ sheet: { type: "people", role, multi: role === "helpers", sel: ids.slice(), area: t.proc } })} style={[st.role, must && !ids.length && { borderColor: C.redLine }]}>
            <Row style={{ justifyContent: "space-between" }}>
              <View style={ui.shrink}>
                <Txt s={14} w={700} c={C.ink2}>{l}</Txt>
                {!!hint && <Txt s={13} c={C.mute} style={{ marginTop: 1 }}>{hint}</Txt>}
              </View>
              <Txt s={15} w={700} c={C.violetInk} style={ui.shrink}>{T.change}</Txt>
            </Row>
            <View style={st.people}>
              {ids.map((p) => (
                <Row key={p} gap={8} style={st.person}>
                  <PersonAvatar who={p} ini={personInitials(p)} size={36} />
                  <Txt w={600} style={ui.shrink}>{personName(p)}</Txt>
                </Row>
              ))}
              {!ids.length && <Txt s={15} w={600} c={must ? C.red : C.mute} style={st.nobody}>{must ? "Required — tap to choose" : none}</Txt>}
            </View>
          </Press>
        );
      })}
      <Txt s={13} lh={19} c={C.mute} style={{ paddingHorizontal: 4 }}>{"Saved by " + (me?.n ?? "") + ". The work counts once for the whole team."}</Txt>
    </>
  );
}

/* ---------------------------------------------------------------- check and send */

function Review({ f }: { f: Flow }) {
  if (!get().me) return null;
  const rv = reviewVM(f);
  return (
    <>
      <Card style={st.what}>
        <ArtWell w={84} r={16}>{rv.art}</ArtWell>
        <View style={ui.grow}>
          <Txt s={19} lh={24} w={700}>{rv.name}</Txt>
          <Txt s={13} c={C.mute} mono style={{ marginTop: 2 }}>{rv.code}</Txt>
        </View>
      </Card>
      <Card style={st.rows}>
        {rv.rows.map((r, i) => (
          <View key={i} style={[st.row, { paddingVertical: 12 }]}>
            <Txt s={15} c={C.ink2} style={{ flex: 1 }}>{r.l}</Txt>
            <Txt s={18} w={700} style={st.value}>{r.v}</Txt>
          </View>
        ))}
      </Card>
      <Card style={st.rows}>
        {rv.team.map((r) => (
          <View key={r.l} style={[st.row, { paddingVertical: 11 }]}>
            <Txt s={14} c={C.mute} style={{ flex: 1 }}>{r.l}</Txt>
            <Txt w={600} style={st.value}>{r.v}</Txt>
          </View>
        ))}
      </Card>
      {rv.warns.map((m, i) => <Notice key={i} t={m.t} tone={m.tone} />)}
      <Txt s={12} lh={17} c={C.faint} center>{rv.key}</Txt>
    </>
  );
}

const st = StyleSheet.create({
  page: { flex: 1, minHeight: 0, backgroundColor: C.bg },
  body: { paddingTop: 14, paddingHorizontal: 16, paddingBottom: 20, gap: 12 },
  head: { flexShrink: 0, backgroundColor: C.white, borderBottomWidth: 1, borderBottomColor: C.line2, paddingTop: 6, paddingHorizontal: 12, paddingBottom: 12 },
  listen: { flexShrink: 0, height: 44, paddingHorizontal: 14, gap: 6, borderRadius: 22, borderWidth: 1, borderColor: C.violetLine, backgroundColor: C.violetTint },
  dots: { flexDirection: "row", gap: 5, marginTop: 12 },
  dot: { flex: 1, height: 6, borderRadius: 3 },
  title: { flexDirection: "row", alignItems: "baseline", justifyContent: "space-between", gap: 8, marginTop: 10 },
  foot: { flexShrink: 0, backgroundColor: C.white, borderTopWidth: 1, borderTopColor: C.line2, paddingTop: 10, paddingHorizontal: 16, paddingBottom: 16 },

  product: { padding: 20, alignItems: "center" },
  chips: { flexDirection: "row", flexWrap: "wrap", justifyContent: "center", gap: 8, marginTop: 14 },
  chip: { flexShrink: 1, backgroundColor: C.violetTint, borderRadius: 16, paddingVertical: 6, paddingHorizontal: 14 },
  needs: { paddingVertical: 4, paddingHorizontal: 16 },
  needsTitle: { justifyContent: "space-between", paddingTop: 10, paddingBottom: 4 },
  changed: { flexShrink: 1, backgroundColor: C.amberTint, borderRadius: 8, paddingVertical: 2, paddingHorizontal: 8 },
  need: { paddingVertical: 10, borderTopWidth: 1, borderTopColor: C.line3 },
  swatch: { width: 12, height: 12, borderRadius: 3, flexShrink: 0 },
  recipes: { flexDirection: "row", gap: 8, paddingTop: 4, paddingBottom: 14 },
  recipe: { flex: 1, flexDirection: "row", gap: 6, height: 46, borderRadius: 12, borderWidth: 1.5, borderColor: "#D9CCFF", backgroundColor: C.white },
  cancel: { alignSelf: "center", height: 44, paddingHorizontal: 16, justifyContent: "center" },

  role: { width: "100%", backgroundColor: C.white, borderWidth: 1, borderColor: C.line, borderRadius: 18, padding: 14, justifyContent: "center" },
  people: { flexDirection: "row", flexWrap: "wrap", gap: 8, marginTop: 10 },
  person: { flexShrink: 1, backgroundColor: C.bg, borderRadius: 28, paddingVertical: 4, paddingLeft: 4, paddingRight: 14 },
  nobody: { flexShrink: 1, paddingVertical: 8 },

  what: { padding: 14, flexDirection: "row", gap: 14, alignItems: "center" },
  rows: { paddingVertical: 2, paddingHorizontal: 16 },
  row: { flexDirection: "row", alignItems: "baseline", gap: 10, borderTopWidth: 1, borderTopColor: C.line3 },
  value: { flexShrink: 1, textAlign: "right" },
});
