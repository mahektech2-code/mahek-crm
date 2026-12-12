import type { CSSProperties, ReactNode } from "react";
import { type Draft, MIX_BATCH_MAX, MIX_BATCH_MIN, MIX_BATCH_STEP, type Task } from "@/lib/factory/types";
import { STEP_T } from "@/lib/factory/i18n";
import { batchLitres, clampBatches, isLorryTask, mayCancelTask, nf, recipeLines, stepBatches, stepCheck, stepsOf, taskName, taskTarget } from "@/lib/factory/rules";
import { clock12 } from "@/lib/factory/time";
import { Btn, Div, Span } from "../web";
import type { Flow, PeopleSheet } from "../model";
import { MsgBox, artWell, btn, card, mono, msg } from "../kit";
import { NEW_LORRY } from "../logic/constants";
import { fieldEl, stepForm } from "./job-form";
import { floor, langIndex, personInitials, personName, showToast, speak, words } from "../logic/floor";
import { get, set } from "../state/store";
import { ic } from "../art";
import { openCancel, openKp, openRecipe, openReport, readBack, reviewVM, setD, submit, useBatchSheet } from "../logic/job";
import { Old, personAvatar } from "./legacy";
import { taskArt } from "./shared";
import { refreshBoard } from "../logic/boxes";
import { refreshLorry } from "../logic/lorry";
import { renderLorryOn, stepLorry } from "./lorry";

/* ---------------------------------------------------------------- the job */
export function renderFlow(): ReactNode {
  const st = get(), T = words(), f = st.flow!, t = f.task, d = f.d, db = floor();
  if (st.lorry.on && isLorryTask(t)) return renderLorryOn();
  const steps = stepsOf(t);
  const key = steps[f.step];
  const li = langIndex();
  const block = stepCheck(db, t, d, key);
  const back = () => {
    if (f.step === 0) {
      if (t.id.startsWith(NEW_LORRY)) return set({ flow: null });
      set({ flow: null, drafts: { ...st.drafts, [t.id]: f } });
      showToast("Saved on this phone. Tap Continue to come back.");
    } else set({ flow: { ...f, step: f.step - 1 } });
  };
  const next = () => {
    if (block) return showToast(block, "warn");
    if (key === "load" && t.id.startsWith(NEW_LORRY)) return showToast("Scan a box or lot label first.", "warn");
    if (key === "review") return void submit();
    const flow = { ...f, step: f.step + 1 };
    set({ flow, drafts: { ...st.drafts, [t.id]: flow } });
    if (steps[f.step + 1] === "load") void (isLorryTask(t) ? refreshLorry(t.item) : refreshBoard());
  };
  const say: Record<string, string> = {
    identify: taskName(db, t) + ". " + taskTarget(db, t),
    team: STEP_T.team[li],
    materials: STEP_T.materials[li] + ". " + (d.rm ?? []).map((r) => db.rm[r.item]?.n + " " + nf(r.per * (d.batches ?? 1)) + " L").join(", "),
  };
  const listen = () => speak(key === "review" ? readBack(f) : say[key] || STEP_T[key][li]);
  const nextL = key === "review" ? T.submit : key === "identify" ? T.yes : T.next;
  return (
    <Div style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column", background: "#F7F8FA" }}>
      <Div style={{ flex: "none", background: "#FFFFFF", borderBottom: "1px solid #EDEFF3", padding: "6px 12px 12px 12px" }}>
        <Div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
          <Btn onClick={back} aria-label={T.back} style={{ width: "48px", height: "48px", borderRadius: "50%", border: "none", background: "#F7F8FA", display: "flex", alignItems: "center", justifyContent: "center", cursor: "pointer", flex: "none" }}>{ic("back", 24)}</Btn>
          <Span style={{ flex: 1, minWidth: 0 }}>
            <Span style={{ display: "block", fontSize: "13px", color: "#6B7385" }}>{(T as Record<string, string>)[t.proc] + " · " + (t.id.startsWith(NEW_LORRY) ? "Loading" : t.id)}</Span>
            <Span style={{ display: "block", fontSize: "16px", fontWeight: 700, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{taskName(db, t)}</Span>
          </Span>
          <Btn onClick={listen} style={{ height: "44px", padding: "0 14px", borderRadius: "22px", border: "1px solid #DDD2FF", background: "#F1ECFF", color: "#5223E0", fontSize: "15px", fontWeight: 700, display: "flex", gap: "6px", alignItems: "center", cursor: "pointer", flex: "none" }}>{ic("speaker", 20)}{T.listen}</Btn>
        </Div>
        <Div style={{ display: "flex", gap: "5px", marginTop: "12px" }}>
          {steps.map((k, i) => <Span key={k} style={{ flex: 1, height: "6px", borderRadius: "3px", background: i < f.step ? "#1A1E28" : i === f.step ? "#6835FB" : "#DDE1E8" }} />)}
        </Div>
        <Div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", gap: "8px", marginTop: "10px" }}>
          <Span style={{ fontSize: "23px", lineHeight: "28px", fontWeight: 700 }}>{STEP_T[key][li]}</Span>
          <Span style={{ fontSize: "13px", color: "#6B7385", whiteSpace: "nowrap" }}>{f.step + 1 + " / " + steps.length}</Span>
        </Div>
      </Div>
      <Div style={{ flex: 1, minHeight: 0, overflowY: "auto", padding: "14px 16px 20px 16px", display: "flex", flexDirection: "column", gap: "12px" }}>
        {key === "identify" && stepIdentify(t, d)}
        {key === "team" && stepTeam(t, d)}
        {key === "review" && stepReview(f)}
        {key !== "identify" && key !== "team" && key !== "review" && (key === "load" && isLorryTask(t) ? stepLorry(t) : stepForm(key, t, d))}
      </Div>
      <Div style={{ flex: "none", background: "#FFFFFF", borderTop: "1px solid #EDEFF3", padding: "10px 16px 16px 16px" }}>
        {block && <Div style={{ fontSize: "14px", lineHeight: "20px", color: "#8A5C05", fontWeight: 600, marginBottom: "8px", textAlign: "center" }}>{block}</Div>}
        {key === "identify" ? (
          /* Both answers to "is this the right product?" sit together — the "no" was hidden in the scroll. */
          <Div style={{ display: "flex", gap: "10px" }}>
            <Btn onClick={() => openReport(t)} style={{ ...btn("s", 62), flex: 1 }}>{T.wrong}</Btn>
            <Btn onClick={next} style={{ ...btn(block ? "off" : "p", 62), flex: 2 }}>{nextL}</Btn>
          </Div>
        ) : (
          <Btn onClick={next} style={btn(block ? "off" : "p", 62)}>{key === "review" && st.sending ? T.sending : nextL}</Btn>
        )}
      </Div>
    </Div>
  );
}

export function stepIdentify(t: Task, d?: Draft): ReactNode {
  const T = words(), db = floor(), me = get().me;
  let chips: string[] = [], rows: { l: string; v: string; c: string }[] = [], rowsTitle = "";
  let own = false, mixLines: { item: string; per: number }[] = [];
  const recipeBtn: CSSProperties = { flex: 1, height: "46px", borderRadius: "12px", border: "1.5px solid #D9CCFF", background: "#FFFFFF", color: "#3D14A8", fontSize: "15px", fontWeight: 700, display: "flex", alignItems: "center", justifyContent: "center", gap: "6px", cursor: "pointer" };
  if (t.proc === "mixing") {
    const sf = db.sfg[t.item!];
    const nb = d?.batches ?? t.batches ?? 1;
    own = !!d?.ownRecipe;
    mixLines = recipeLines(db, t, d);
    chips = [nb + " × " + nf(own ? batchLitres(mixLines) : sf.batch) + " L", "Due " + clock12(t.due)];
    rowsTitle = (own ? "Your recipe" : "Batch sheet") + " · for " + nb + " batch" + (nb > 1 ? "es" : "");
    rows = mixLines.map((r) => ({ l: db.rm[r.item]?.n ?? r.item, v: nf(r.per * nb) + " L", c: db.rm[r.item]?.col ?? "#3D4453" }));
  }
  if (t.proc === "filling") {
    const k = db.sku[t.item!];
    chips = [nf(t.target) + " " + (k.kind === "drum" ? "drums" : "cans"), k.size, "Due " + clock12(t.due)];
    rowsTitle = "What you need";
    rows = [{ l: "Base liquid", v: nf((t.target ?? 0) * k.l) + " L", c: db.sfg[k.sfg]?.col ?? "#2B5CBF" }, { l: db.pm[k.pm] ?? "Empty cans", v: nf(t.target), c: "#9BA3B2" }];
  }
  if (t.proc === "packing") {
    const b = db.box[t.item!], k = db.sku[b.sku];
    chips = [nf(t.target) + " boxes", b.cpb + " × " + k.size, "Due " + clock12(t.due)];
    rowsTitle = "What you need";
    rows = [{ l: "Filled cans", v: nf((t.target ?? 0) * b.cpb), c: k.col }, { l: "Box type", v: b.type, c: "#A88A55" }, { l: "One batch is", v: b.batch + " boxes", c: "#6835FB" }];
  }
  return (
    <Div style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
      <Div style={{ ...card, padding: "20px", display: "flex", flexDirection: "column", alignItems: "center", textAlign: "center" }}>
        <Span style={artWell(168, 26)}>{taskArt(t, 140)}</Span>
        <Div style={{ fontSize: "23px", lineHeight: "28px", fontWeight: 700, marginTop: "14px" }}>{taskName(db, t)}</Div>
        <Div style={{ ...mono, fontSize: "14px", color: "#6B7385", marginTop: "4px" }}>{t.id + " · " + (db.sfg[t.item!]?.short ?? db.sku[t.item!]?.tag ?? (db.box[t.item!] ? db.box[t.item!].cpb + "×" + db.sku[db.box[t.item!].sku]?.tag : ""))}</Div>
        <Div style={{ display: "flex", gap: "8px", marginTop: "14px", flexWrap: "wrap", justifyContent: "center" }}>
          {chips.map((c) => <Span key={c} style={{ background: "#F1ECFF", color: "#3D14A8", borderRadius: "16px", padding: "6px 14px", fontSize: "15px", fontWeight: 700 }}>{c}</Span>)}
          {own && <Span style={{ background: "#FDF6E7", color: "#8A5C05", borderRadius: "16px", padding: "6px 14px", fontSize: "15px", fontWeight: 700 }}>Own recipe</Span>}
        </Div>
      </Div>
      {rows.length > 0 && (
        <Div style={{ ...card, padding: "4px 16px" }}>
          <Div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px", padding: "10px 0 4px 0" }}>
            <Span style={{ fontSize: "13px", fontWeight: 600, color: "#6B7385" }}>{rowsTitle}</Span>
            {own && <Span style={{ fontSize: "12px", fontWeight: 700, color: "#8A5C05", background: "#FDF6E7", borderRadius: "8px", padding: "2px 8px" }}>changed</Span>}
          </Div>
          {rows.map((r) => (
            <Div key={r.l} style={{ display: "flex", alignItems: "center", gap: "10px", padding: "10px 0", borderTop: "1px solid #F3F4F7" }}>
              <Span style={{ width: "12px", height: "12px", borderRadius: "3px", flex: "none", background: r.c }} />
              <Span style={{ flex: 1, fontSize: "16px" }}>{r.l}</Span>
              <Span style={{ fontSize: "17px", fontWeight: 700 }}>{r.v}</Span>
            </Div>
          ))}
          {t.proc === "mixing" && d && (
            <Div style={{ display: "flex", gap: "8px", padding: "4px 0 14px 0" }}>
              <Btn onClick={() => openRecipe(mixLines)} style={recipeBtn}>{ic("pen", 18, "#3D14A8")}{own ? "Change" : "Use my own recipe"}</Btn>
              {own && <Btn onClick={() => useBatchSheet(t)} style={recipeBtn}>{ic("sync", 18, "#3D14A8")}Batch sheet</Btn>}
            </Div>
          )}
        </Div>
      )}
      {/* The count lives here: the step that asked it ("How much was made") went in Oct 2026, and with it the only way to change it once a job was open. */}
      {t.proc === "mixing" && d && fieldEl({
        l: "Number of batches",
        v: d.batches ?? t.batches ?? 1,
        unit: (d.batches ?? t.batches ?? 1) > 1 ? "batches" : "batch",
        open: () => openKp({ l: "Number of batches", unit: "", v: d.batches ?? t.batches ?? 1, max: MIX_BATCH_MAX, decimals: true, set: (v) => setD((z) => { z.batches = clampBatches(v); }) }),
        step: true,
        minus: () => setD((z) => { z.batches = stepBatches(z.batches, -1); }),
        plus: () => setD((z) => { z.batches = stepBatches(z.batches, 1); }),
        sub: MIX_BATCH_MIN + " to " + MIX_BATCH_MAX + ", in steps of " + MIX_BATCH_STEP + ". The materials change with it.",
      })}
      {(t.proc === "filling" || t.proc === "packing") && d?.fromLot && <MsgBox m={msg("Started by you from " + d.fromLot + ".", "ok")} />}
      <Div style={{ fontSize: "19px", fontWeight: 700, textAlign: "center", marginTop: "4px" }}>{T.isRight}</Div>
      {d && me && mayCancelTask(me, t) && (
        <Btn onClick={() => openCancel(t)} style={{ alignSelf: "center", height: "44px", padding: "0 16px", border: "none", background: "transparent", color: "#B3261E", fontSize: "15px", fontWeight: 700, cursor: "pointer" }}>Cancel this job</Btn>
      )}
    </Div>
  );
}

export function stepTeam(t: Task, d: Draft): ReactNode {
  const T = words(), me = get().me!;
  const pick = (role: PeopleSheet["role"], multi: boolean) =>
    set({ sheet: { type: "people", role, multi, sel: multi ? (d.team.helpers || []).slice() : [d.team[role as "owner"]].filter(Boolean) as string[], area: t.proc } });
  const G: [PeopleSheet["role"], string, boolean, boolean][] = [["owner", "In charge", false, true], ["op", t.proc === "dispatch" ? "Lead loader" : "Machine operator", false, true], ["helpers", "Helpers", true, false], ["ver", "Checked by (optional)", false, false]];
  return (
    <Div style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
      {G.map(([k, l, multi, req]) => {
        const ids = k === "helpers" ? d.team.helpers : ([d.team[k as "owner"]].filter(Boolean) as string[]);
        return (
          <Btn key={k} onClick={() => pick(k, multi)} style={{ background: "#FFFFFF", border: "1px solid " + (req && !ids.length ? "#F6CFCF" : "#DDE1E8"), borderRadius: "18px", padding: "14px", textAlign: "left", cursor: "pointer", display: "block", width: "100%" }}>
            <Span style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <Span style={{ fontSize: "14px", fontWeight: 700, color: "#3D4453" }}>{l}</Span>
              <Span style={{ fontSize: "15px", fontWeight: 700, color: "#5223E0" }}>{T.change}</Span>
            </Span>
            <Span style={{ display: "flex", gap: "8px", flexWrap: "wrap", marginTop: "10px" }}>
              {ids.map((p) => (
                <Span key={p} style={{ display: "flex", alignItems: "center", gap: "8px", background: "#F7F8FA", borderRadius: "28px", padding: "4px 14px 4px 4px" }}>
                  <Span style={personAvatar(p, 36)}>{personInitials(p)}</Span>
                  <Span style={{ fontSize: "16px", fontWeight: 600 }}>{personName(p)}</Span>
                </Span>
              ))}
              {!ids.length && <Span style={{ fontSize: "15px", fontWeight: 600, color: req ? "#B3261E" : "#6B7385", padding: "8px 0" }}>{req ? "Required — tap to choose" : k === "helpers" ? "No helpers — tap to add" : "Nobody — tap to add"}</Span>}
            </Span>
          </Btn>
        );
      })}
      <Div style={{ fontSize: "13px", lineHeight: "19px", color: "#6B7385", padding: "0 4px" }}>{"Saved by " + me.n + ". The work counts once for the whole team."}</Div>
    </Div>
  );
}

export function stepReview(f: Flow): ReactNode {
  const rv = reviewVM(f);
  return (
    <Div style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
      <Div style={{ ...card, padding: "14px", display: "flex", gap: "14px", alignItems: "center" }}>
        <Span style={artWell(84, 16)}>{rv.art}</Span>
        <Span style={{ flex: 1, minWidth: 0 }}>
          <Span style={{ display: "block", fontSize: "19px", lineHeight: "24px", fontWeight: 700 }}>{rv.name}</Span>
          <Span style={{ display: "block", ...mono, fontSize: "13px", color: "#6B7385", marginTop: "2px" }}>{rv.code}</Span>
        </Span>
      </Div>
      <Div style={{ ...card, padding: "2px 16px" }}>
        {rv.rows.map((r, i) => (
          <Div key={i} style={{ display: "flex", alignItems: "baseline", gap: "10px", padding: "12px 0", borderTop: "1px solid #F3F4F7" }}>
            <Span style={{ flex: 1, fontSize: "15px", color: "#3D4453" }}>{r.l}</Span>
            <Span style={{ fontSize: "18px", fontWeight: 700, textAlign: "right" }}>{r.v}</Span>
          </Div>
        ))}
      </Div>
      <Div style={{ ...card, padding: "2px 16px" }}>
        {rv.team.map((r) => (
          <Div key={r.l} style={{ display: "flex", alignItems: "baseline", gap: "10px", padding: "11px 0", borderTop: "1px solid #F3F4F7" }}>
            <Span style={{ flex: 1, fontSize: "14px", color: "#6B7385" }}>{r.l}</Span>
            <Span style={{ fontSize: "16px", fontWeight: 600, textAlign: "right" }}>{r.v}</Span>
          </Div>
        ))}
      </Div>
      {rv.warns.map((m, i) => <MsgBox key={i} m={m} />)}
      <Div style={{ fontSize: "12px", lineHeight: "17px", color: "#9BA3B2", textAlign: "center" }}>{rv.key}</Div>
    </Div>
  );
}

export const JobScreen = () => <Old draw={renderFlow} />;
