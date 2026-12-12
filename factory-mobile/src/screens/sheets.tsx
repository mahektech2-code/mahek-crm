import { Old } from "./legacy";
import type { CSSProperties, ReactNode } from "react";
import { DEPT_TINT, clampBatches, inDept, jobStatus, myDepts, nf, taskName, taskTarget, worksIn } from "@/lib/factory/rules";
import { MIX_BATCH_MAX, MIX_BATCH_MIN, MIX_BATCH_STEP, type Proc } from "@/lib/factory/types";
import { clock12 } from "@/lib/factory/time";
import { Btn, Div, Input, Span } from "../web";
import { MsgBox, btn, msg } from "../kit";
import { PC } from "../logic/constants";
import type { PeopleSheet, State } from "../model";
import { art, ic } from "../art";
import { call } from "../api";
import { defaultAsg, headCall } from "../logic/head";
import { fillSheet, packSheet, recipeSheet } from "./make-sheets";
import { floor, myDept, myTasks, nowText, personInitials, personName, pickDept, showToast, taskById, words } from "../logic/floor";
import { get, set } from "../state/store";
import { openKp, setD, startTask } from "../logic/job";
import { personAvatar } from "./legacy";

/* ---------------------------------------------------------------- sheets */
export function renderSheet(): ReactNode {
  const st = get(), T = words(), sh = st.sheet!;
  const close = () => set({ sheet: null });
  let title = "", sub = "", body: ReactNode = null, acts: { l: string; run: () => void; style: CSSProperties }[] = [];

  if (sh.type === "kp") {
    const v = sh.v;
    const n = v === "" ? null : Number(v);
    const err = n != null && sh.max != null && n > sh.max ? sh.maxL || "Maximum " + nf(sh.max) : "";
    title = sh.l;
    sub = sh.sub ?? "";
    body = (
      <Div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
        <Div style={{ display: "flex", alignItems: "center", gap: "10px", height: "80px", padding: "0 18px", borderRadius: "18px", border: "2px solid " + (err ? "#B3261E" : "#6835FB"), background: "#F7F4FF", cursor: "text" }}>
          <Input key={sh.l} value={v} onChange={(e) => set({ sheet: { ...sh, v: sh.decimals ? String(e.target.value).replace(/[^\d.]/g, "").replace(/(\..*)\./g, "$1").slice(0, 7) : String(e.target.value).replace(/[^\d]/g, "").slice(0, 6) } })} inputMode={sh.decimals ? "decimal" : "numeric"} autoFocus placeholder="0" aria-label={sh.l} style={{ flex: 1, minWidth: 0, border: "none", outline: "none", background: "transparent", fontSize: "40px", fontWeight: 700, color: "#1A1E28", textAlign: "right" }} />
          <Span style={{ fontSize: "18px", color: "#6B7385", flex: "none" }}>{sh.unit}</Span>
        </Div>
        {err && <Div style={{ fontSize: "15px", lineHeight: "21px", fontWeight: 700, color: "#B3261E", textAlign: "center" }}>{err}</Div>}
        {!!sh.quick?.length && (
          <Div style={{ display: "flex", gap: "8px", flexWrap: "wrap", justifyContent: "center" }}>
            {sh.quick.map((q) => <Btn key={q.l} onClick={() => set({ sheet: { ...sh, v: String(q.v) } })} style={{ height: "44px", padding: "0 16px", borderRadius: "22px", border: "1.5px solid #DDD2FF", background: "#F7F4FF", color: "#3D14A8", fontSize: "15px", fontWeight: 700, cursor: "pointer" }}>{q.l}</Btn>)}
          </Div>
        )}
      </Div>
    );
    acts = [
      { l: T.back, run: sh.back ?? close, style: { ...btn("s", 58), flex: 1 } },
      { l: T.ok, run: () => { if (err) return; if (n == null || (n <= 0 && !sh.allowZero)) return showToast("Enter a number more than 0"); set({ sheet: null }); sh.set(n); }, style: { ...btn(err || n == null ? "off" : "p", 58), flex: 2 } },
    ];
  }

  if (sh.type === "people") {
    const db = floor();
    const RL = { owner: "Who is in charge?", op: "Who ran the machine?", helpers: "Who helped? Choose all", ver: "Who checked the work?" };
    const pool = Object.keys(db.emp)
      .filter((k) => db.emp[k].area !== "head" || sh.role === "ver" || sh.role === "owner")
      .sort((a, b) => Number(worksIn(db.emp[b], sh.area)) - Number(worksIn(db.emp[a], sh.area)));
    title = RL[sh.role];
    sub = sh.multi ? "Tap everyone who helped. Tap again to remove." : "Tap one person.";
    body = (
      <>
        <Div style={{ display: "grid", gridTemplateColumns: "repeat(3,minmax(0,1fr))", gap: "10px" }}>
          {pool.map((k) => {
            const on = sh.sel.indexOf(k) > -1;
            return (
              <Btn key={k} onClick={() => set({ sheet: { ...sh, sel: sh.multi ? (on ? sh.sel.filter((z) => z !== k) : sh.sel.concat([k])) : [k] } })} style={{ position: "relative", background: on ? "#F7F4FF" : "#FFFFFF", border: on ? "3px solid #6835FB" : "1px solid #DDE1E8", borderRadius: "16px", padding: "12px 4px", display: "flex", flexDirection: "column", alignItems: "center", gap: "6px", cursor: "pointer", minHeight: "116px" }}>
                <Span style={personAvatar(k, 52)}>{personInitials(k)}</Span>
                <Span style={{ fontSize: "15px", fontWeight: 700, lineHeight: "18px", textAlign: "center" }}>{db.emp[k].n.split(" ")[0]}</Span>
                <Span style={{ fontSize: "11px", color: "#6B7385", lineHeight: "14px", textAlign: "center" }}>{db.emp[k].role.split(" · ")[0]}</Span>
                {on && <Span style={{ position: "absolute", top: "8px", right: "8px", width: "24px", height: "24px", borderRadius: "50%", background: "#6835FB", display: "flex", alignItems: "center", justifyContent: "center" }}>{ic("check", 18, "#FFFFFF")}</Span>}
              </Btn>
            );
          })}
        </Div>
        {Object.values(db.emp).some((e) => e.confirm) && <MsgBox m={msg("Some names are still being checked by HR.", "info")} />}
      </>
    );
    acts = [
      { l: T.back, run: close, style: { ...btn("s", 58), flex: 1 } },
      {
        l: T.ok,
        run: () => {
          const sel = sh.sel;
          if (!sh.multi && !sel.length && sh.role !== "ver") return;
          set({ sheet: null });
          if (sh.onDone) return sh.onDone(sel);
          setD((z) => { if (sh.role === "helpers") z.team.helpers = sel; else z.team[sh.role as "owner"] = sel[0] || null; });
        },
        style: { ...btn(sh.multi || sh.sel.length || sh.role === "ver" ? "p" : "off", 58), flex: 2 },
      },
    ];
  }

  if (sh.type === "tiles") {
    title = sh.title;
    sub = sh.sub ?? "";
    const empty = !sh.groups.some((g) => g.items.length);
    body = (
      <>
        {sh.groups.map((g, gi) => (
          <Div key={gi}>
            {g.title && <Div style={{ fontSize: "14px", fontWeight: 700, color: "#3D4453", marginBottom: "8px" }}>{g.title}</Div>}
            <Div style={{ display: "grid", gridTemplateColumns: "repeat(" + (g.cols || 2) + ",minmax(0,1fr))", gap: "10px" }}>
              {g.items.map((t) => (
                <Btn key={t.v} onClick={() => sh.pick(t.v)} style={{ padding: "12px 8px", borderRadius: "16px", border: "1px solid #DDE1E8", background: "#FFFFFF", cursor: "pointer", textAlign: "center" }}>
                  {t.art && <Span style={{ display: "flex", justifyContent: "center" }}>{t.art}</Span>}
                  <Span style={{ display: "block", fontSize: "15px", fontWeight: 700, lineHeight: "20px" }}>{t.l}</Span>
                  {t.sub && <Span style={{ display: "block", fontSize: "12px", color: "#6B7385", marginTop: "2px" }}>{t.sub}</Span>}
                </Btn>
              ))}
            </Div>
          </Div>
        ))}
        {empty && <MsgBox m={msg("Nothing is here. Ask the store team.", "warn")} />}
      </>
    );
    acts = [{ l: T.back, run: close, style: btn("s", 56) }];
  }

  if (sh.type === "reason") {
    title = sh.title;
    sub = sh.sub ?? "";
    body = (
      <Div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
        {sh.reasons.map((r) => <Btn key={r} onClick={() => set({ sheet: { ...sh, sel: r } })} style={{ minHeight: "58px", padding: "12px 16px", borderRadius: "14px", border: sh.sel === r ? "3px solid #6835FB" : "1px solid #DDE1E8", background: sh.sel === r ? "#F7F4FF" : "#FFFFFF", textAlign: "left", cursor: "pointer", fontSize: "15px", fontWeight: 700, lineHeight: "20px" }}>{r}</Btn>)}
      </Div>
    );
    acts = [
      { l: T.back, run: close, style: { ...btn("s", 58), flex: 1 } },
      { l: st.busy ? T.sending : sh.okL || "Send", run: () => { if (sh.sel && !st.busy) sh.done(sh.sel); }, style: { ...btn(sh.sel && !st.busy ? (sh.danger ? "d" : "p") : "off", 58), flex: 2 } },
    ];
  }

  if (sh.type === "dept") {
    const me = st.me!, cur = myDept();
    title = T.whichWork;
    sub = T.whichWorkSub;
    const row = (p: Proc | null) => {
      const on = cur === p;
      const n = myTasks().filter((t) => t.status !== "done" && inDept(me, p, t.proc)).length;
      const tint = p ? DEPT_TINT[p] : ["#F1ECFF", "#3D14A8"];
      return (
        <Btn key={p ?? "all"} onClick={() => pickDept(p)} style={{ display: "flex", alignItems: "center", gap: "14px", minHeight: "76px", padding: "12px 14px", borderRadius: "18px", border: on ? "3px solid #6835FB" : "1px solid #DDE1E8", background: on ? "#F7F4FF" : "#FFFFFF", textAlign: "left", cursor: "pointer" }}>
          <Span style={{ width: "52px", height: "52px", flex: "none", borderRadius: "14px", background: tint[0], color: tint[1], display: "flex", alignItems: "center", justifyContent: "center" }}>{ic(p ? PC[p] : "list", 28)}</Span>
          <Span style={{ flex: 1, minWidth: 0 }}>
            <Span style={{ display: "block", fontSize: "18px", lineHeight: "23px", fontWeight: 700 }}>{p ? (T as Record<string, string>)[p] : T.allWork}</Span>
            <Span style={{ display: "block", fontSize: "14px", color: n ? "#3D4453" : "#6B7385", marginTop: "2px" }}>{n ? n + " " + T.jobsOpen : T.noneOpen}</Span>
          </Span>
          {on && <Span style={{ width: "28px", height: "28px", flex: "none", borderRadius: "50%", background: "#6835FB", display: "flex", alignItems: "center", justifyContent: "center" }}>{ic("check", 18, "#FFFFFF")}</Span>}
        </Btn>
      );
    };
    body = (
      <>
        {row(null)}
        {myDepts(me).map((p) => row(p))}
      </>
    );
    acts = [{ l: T.back, run: close, style: btn("s", 56) }];
  }

  if (sh.type === "job") body = jobSheet(sh.id, (t, s, b, a) => { title = t; sub = s; acts = a; return b; });
  if (sh.type === "assign") body = assignSheet((t, s, b, a) => { title = t; sub = s; acts = a; return b; });
  if (sh.type === "fill") body = fillSheet(sh, (t, s, b, a) => { title = t; sub = s; acts = a; return b; });
  if (sh.type === "pack") body = packSheet(sh, (t, s, b, a) => { title = t; sub = s; acts = a; return b; });
  if (sh.type === "start") body = startSheet((t, s, b, a) => { title = t; sub = s; acts = a; return b; });
  if (sh.type === "recipe") body = recipeSheet(sh, (t, s, b, a) => { title = t; sub = s; acts = a; return b; });

  return (
    <Div onClick={close} style={{ position: "absolute", inset: 0, background: "rgba(14,16,22,0.5)", zIndex: 40, display: "flex", alignItems: "flex-end" }}>
      <Div onClick={(e) => e.stopPropagation()} role="dialog" aria-label={title} style={{ width: "100%", maxHeight: "92%", background: "#FFFFFF", borderRadius: "26px 26px 0 0", display: "flex", flexDirection: "column", animation: "fx-up 200ms cubic-bezier(0.2,0,0.2,1)" }}>
        <Div style={{ width: "44px", height: "5px", borderRadius: "3px", background: "#DDE1E8", margin: "10px auto 0 auto", flex: "none" }} />
        <Div style={{ padding: "12px 20px 6px 20px", flex: "none" }}>
          <Div style={{ fontSize: "21px", lineHeight: "27px", fontWeight: 700 }}>{title}</Div>
          {sub && <Div style={{ fontSize: "15px", lineHeight: "21px", color: "#6B7385", marginTop: "4px" }}>{sub}</Div>}
        </Div>
        <Div style={{ flex: 1, minHeight: 0, overflowY: "auto", padding: "8px 20px 14px 20px", display: "flex", flexDirection: "column", gap: "12px" }}>{body}</Div>
        {acts.length > 0 && (
          <Div style={{ flex: "none", padding: "12px 20px 18px 20px", borderTop: "1px solid #EDEFF3", display: "flex", gap: "10px" }}>
            {acts.map((a) => <Btn key={a.l} onClick={a.run} style={a.style}>{a.l}</Btn>)}
          </Div>
        )}
      </Div>
    </Div>
  );
}

export function jobSheet(id: string, out: (title: string, sub: string, body: ReactNode, acts: { l: string; run: () => void; style: CSSProperties }[]) => ReactNode): ReactNode {
  const st = get(), T = words(), db = floor();
  const t = taskById(id);
  if (!t) return out("Job", "", <MsgBox m={msg("This job is not on today's list any more.", "warn")} />, [{ l: "Close", run: () => set({ sheet: null }), style: btn("s", 56) }]);
  const js = jobStatus(t, nowText(), !!st.started[t.id]);
  const tm = t.team;
  const done = t.status === "done";
  const pick = (role: PeopleSheet["role"], multi?: boolean) =>
    done ? undefined : () =>
      set({
        sheet: {
          type: "people", role, multi: !!multi, sel: multi ? tm.helpers.slice() : ([tm[role as "owner"]].filter(Boolean) as string[]), area: t.proc,
          onDone: (sel) => void headCall(call("changeTeam", t.id, role, sel), () => set({ sheet: { type: "job", id: t.id } })),
        },
      });
  const rows: { l: string; v: string; run?: () => void }[] = [{ l: "Target", v: taskTarget(db, t) }, { l: "Due", v: clock12(t.due) }];
  if (done) rows.push({ l: "Output", v: nf(t.out?.good) + " " + t.out?.unit + (t.out?.rej ? " · " + t.out.rej + " rejected" : "") }, { l: "Lot", v: t.out?.lot || "—" });
  rows.push({ l: "Responsible", v: personName(tm.owner), run: pick("owner") }, { l: t.proc === "dispatch" ? "Lead loader" : "Operator", v: personName(tm.op), run: pick("op") }, { l: "Helpers", v: tm.helpers.length ? tm.helpers.map((k) => personName(k)).join(", ") : "None", run: pick("helpers", true) });
  const audit = db.audit.filter((a) => a.task === t.id);
  const close = () => set({ sheet: null });
  const askCorrection = () =>
    set({
      sheet: {
        type: "reason", title: "What needs correcting?", sub: t.id + " · the saved record is not changed until this is approved.",
        reasons: ["Output count was wrong", "Rejected count was wrong", "Wrong team recorded", "Wrong lot recorded"], okL: "Send for approval",
        done: (rr) => {
          if (rr === "Rejected count was wrong" && t.proc === "filling") {
            const filled = (t.out?.good ?? 0) + (t.out?.rej ?? 0);
            return openKp({ l: "How many are really bad?", unit: t.out?.unit ?? "cans", v: t.out?.rej ?? 0, max: filled, maxL: "Cannot be more than filled", allowZero: true, set: (v) => void headCall(call("requestCorrection", t.id, rr, taskName(db, t), v), close) });
          }
          void headCall(call("requestCorrection", t.id, rr, taskName(db, t), null), close);
        },
      },
    });
  const body = (
    <>
      <Div style={{ background: "#F7F8FA", borderRadius: "16px", padding: "2px 14px" }}>
        {rows.map((r) => (
          <Btn key={r.l} onClick={r.run ?? (() => {})} style={{ display: "flex", alignItems: "center", gap: "10px", width: "100%", padding: "12px 0", border: "none", borderTop: "1px solid #EDEFF3", background: "transparent", cursor: r.run ? "pointer" : "default" }}>
            <Span style={{ flex: 1, fontSize: "14px", color: "#6B7385", textAlign: "left" }}>{r.l}</Span>
            <Span style={{ fontSize: "16px", fontWeight: 700, textAlign: "right" }}>{r.v}</Span>
            {r.run && <Span style={{ color: "#9BA3B2", display: "flex" }}>{ic("chev", 24)}</Span>}
          </Btn>
        ))}
      </Div>
      <MsgBox m={done ? msg("This job is saved in ERP. To change it, ask for a correction — the original stays in the history.", "info") : msg("You can change the team until the job is saved.", "info")} />
      <Div>
        <Div style={{ fontSize: "14px", fontWeight: 700, color: "#3D4453", marginBottom: "6px" }}>History · cannot be changed</Div>
        {!audit.length && <Div style={{ fontSize: "14px", color: "#6B7385", padding: "8px 0" }}>Nothing yet.</Div>}
        {audit.map((a, i) => (
          <Div key={i} style={{ display: "flex", gap: "10px", padding: "8px 0", borderTop: "1px solid #F3F4F7", fontSize: "14px", lineHeight: "20px" }}>
            <Span style={{ color: "#6B7385", width: "64px", flex: "none" }}>{clock12(a.at)}</Span>
            <Span style={{ flex: 1 }}><Span style={{ fontWeight: 700 }}>{a.who}</Span> · {a.t}</Span>
          </Div>
        ))}
      </Div>
    </>
  );
  return out(taskName(db, t), (T as Record<string, string>)[t.proc] + " · " + t.id + " · " + js[0], body, done ? [{ l: "Close", run: close, style: { ...btn("s", 56), flex: 1 } }, { l: "Ask for correction", run: askCorrection, style: { ...btn("p", 56), flex: 2, fontSize: "16px" } }] : [{ l: "Close", run: close, style: btn("s", 56) }]);
}

export function startSheet(out: (title: string, sub: string, body: ReactNode, acts: { l: string; run: () => void; style: CSSProperties }[]) => ReactNode): ReactNode {
  const st = get(), T = words(), db = floor();
  const a = st.asg && st.asg.proc === "mixing" ? st.asg : defaultAsg("mixing");
  const bases = Object.keys(db.sfg).filter((k) => db.sfg[k].recipe.length);
  const tile = (on: boolean): CSSProperties => ({ padding: "10px 6px", borderRadius: "14px", border: on ? "3px solid #6835FB" : "1px solid #DDE1E8", background: on ? "#F7F4FF" : "#FFFFFF", cursor: "pointer", textAlign: "center" });
  const sf = db.sfg[a.item];
  const start = async () => {
    if (st.busy || !sf) return;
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
  };
  const body = (
    <>
      <Div>
        <Div style={{ fontSize: "14px", fontWeight: 700, color: "#3D4453", marginBottom: "8px" }}>Base</Div>
        <Div style={{ display: "grid", gridTemplateColumns: "repeat(2,minmax(0,1fr))", gap: "8px" }}>
          {bases.map((k) => (
            <Btn key={k} onClick={() => set({ asg: { ...a, item: k } })} style={tile(a.item === k)}>
              <Span style={{ display: "flex", justifyContent: "center" }}>{art("tank", db.sfg[k].col, db.sfg[k].short, 48)}</Span>
              <Span style={{ display: "block", fontSize: "15px", fontWeight: 700, lineHeight: "20px" }}>{db.sfg[k].short + " base"}</Span>
            </Btn>
          ))}
        </Div>
      </Div>
      {!bases.length && <MsgBox m={msg("No base has a recipe in the ERP yet. Ask the office to add one in ERP → Recipes.", "warn")} />}
      <Div style={{ background: "#F7F8FA", borderRadius: "16px", padding: "2px 14px" }}>
        <Btn onClick={() => openKp({ l: "How many batches?", sub: MIX_BATCH_MIN + " to " + MIX_BATCH_MAX + ", in steps of " + MIX_BATCH_STEP + " — 1.5 is one and a half.", unit: "batches", v: a.qty, max: MIX_BATCH_MAX, decimals: true, set: (v) => set({ sheet: { type: "start" }, asg: { ...a, qty: clampBatches(v) } }) })} style={{ display: "flex", alignItems: "center", gap: "10px", width: "100%", padding: "12px 0", border: "none", background: "transparent", cursor: "pointer" }}>
          <Span style={{ flex: 1, fontSize: "14px", color: "#6B7385", textAlign: "left" }}>How many</Span>
          <Span style={{ fontSize: "16px", fontWeight: 700, textAlign: "right" }}>{nf(a.qty) + " batches"}</Span>
          <Span style={{ color: "#9BA3B2", display: "flex" }}>{ic("chev", 24)}</Span>
        </Btn>
      </Div>
      {sf && <MsgBox m={msg(nf(a.qty) + " × " + nf(sf.batch) + " L of " + sf.n + ", from its batch sheet. You can change the recipe on the job\u2019s first step.", "info")} />}
    </>
  );
  return out("Start a mixing batch", "You will be in charge of it. Change the team on the job.", body, [
    { l: T.back, run: () => set({ sheet: null }), style: { ...btn("s", 58), flex: 1 } },
    { l: st.busy ? T.sending : "Start batch", run: () => void start(), style: { ...btn(sf && !st.busy ? "p" : "off", 58), flex: 2 } },
  ]);
}

export function assignSheet(out: (title: string, sub: string, body: ReactNode, acts: { l: string; run: () => void; style: CSSProperties }[]) => ReactNode): ReactNode {
  const st = get(), T = words(), db = floor();
  const a = st.asg ?? defaultAsg(myDepts(st.me!).find((p) => p !== "dispatch") ?? "mixing");
  const patch = (p: Partial<NonNullable<State["asg"]>>) => set({ asg: { ...a, ...p } });
  const PR = ([["mixing", "flask"], ["filling", "fill"], ["packing", "box"]] as [Proc, string][]).filter(([k]) => myDepts(st.me!).includes(k));
  const items =
    a.proc === "mixing" ? Object.keys(db.sfg).filter((k) => db.sfg[k].recipe.length).map((k) => ({ v: k, l: db.sfg[k].short + " base", art: art("tank", db.sfg[k].col, db.sfg[k].short, 48) }))
    : a.proc === "filling" ? Object.keys(db.sku).map((k) => ({ v: k, l: db.sku[k].n.replace("Mahek ", "") + " " + db.sku[k].size, art: art(db.sku[k].kind, db.sku[k].col, db.sku[k].tag, 48) }))
    : Object.keys(db.box).map((k) => ({ v: k, l: db.sku[db.box[k].sku].size + " × " + db.box[k].cpb, art: art("box", db.sku[db.box[k].sku].col, db.box[k].cpb + "×" + db.sku[db.box[k].sku].tag, 48) }));
  const tile = (on: boolean, extra?: CSSProperties): CSSProperties => ({ padding: "10px 6px", borderRadius: "14px", border: on ? "3px solid #6835FB" : "1px solid #DDE1E8", background: on ? "#F7F4FF" : "#FFFFFF", cursor: "pointer", textAlign: "center", ...(extra ?? {}) });
  const unit = a.proc === "mixing" ? "batches" : a.proc === "filling" ? (db.sku[a.item]?.kind === "drum" ? "drums" : "cans") : "boxes";
  const tm = db.teams[a.proc];
  const teamL = [tm.owner, tm.op, ...tm.helpers].filter(Boolean).map((k) => personName(k).split(" ")[0]).join(", ") || "Nobody set — change it on the job";
  const g = (title: string, cols: number, its: { k: string; l: string; art?: ReactNode; on: boolean; pick: () => void; extra?: CSSProperties }[]) => (
    <Div key={title}>
      <Div style={{ fontSize: "14px", fontWeight: 700, color: "#3D4453", marginBottom: "8px" }}>{title}</Div>
      <Div style={{ display: "grid", gridTemplateColumns: "repeat(" + cols + ",minmax(0,1fr))", gap: "8px" }}>
        {its.map((t) => (
          <Btn key={t.k} onClick={t.pick} style={tile(t.on, t.extra)}>
            {t.art && <Span style={{ display: "flex", justifyContent: "center" }}>{t.art}</Span>}
            <Span style={{ display: "block", fontSize: "15px", fontWeight: 700, lineHeight: "20px" }}>{t.l}</Span>
          </Btn>
        ))}
      </Div>
    </Div>
  );
  const body = (
    <>
      {g("Work", 3, PR.map(([k, icn]) => ({ k, l: (T as Record<string, string>)[k], art: ic(icn, 26), on: a.proc === k, pick: () => set({ asg: defaultAsg(k) }), extra: { display: "flex", flexDirection: "column", alignItems: "center", gap: "6px" } })))}
      {g("Product", 2, items.map((it) => ({ k: it.v, l: it.l, art: it.art, on: a.item === it.v, pick: () => patch({ item: it.v }) })))}
      {!items.length && <MsgBox m={msg("Nothing is set up for this work in the ERP yet.", "warn")} />}
      {g("Due by", 4, ["12:00", "14:00", "16:00", "18:00"].map((d) => ({ k: d, l: clock12(d), on: a.due === d, pick: () => patch({ due: d }), extra: { height: "48px" } })))}
      <Div style={{ background: "#F7F8FA", borderRadius: "16px", padding: "2px 14px" }}>
        <Btn onClick={() => openKp({ l: "How many " + unit + "?", unit, v: a.qty, max: a.proc === "mixing" ? MIX_BATCH_MAX : 5000, decimals: a.proc === "mixing", ...(a.proc === "mixing" ? { sub: MIX_BATCH_MIN + " to " + MIX_BATCH_MAX + ", in steps of " + MIX_BATCH_STEP + "." } : {}), set: (v) => set({ sheet: { type: "assign" }, asg: { ...get().asg!, qty: a.proc === "mixing" ? clampBatches(v) : v } }) })} style={{ display: "flex", alignItems: "center", gap: "10px", width: "100%", padding: "12px 0", border: "none", background: "transparent", cursor: "pointer" }}>
          <Span style={{ flex: 1, fontSize: "14px", color: "#6B7385", textAlign: "left" }}>How many</Span>
          <Span style={{ fontSize: "16px", fontWeight: 700, textAlign: "right" }}>{nf(a.qty) + " " + unit}</Span>
          <Span style={{ color: "#9BA3B2", display: "flex" }}>{ic("chev", 24)}</Span>
        </Btn>
        <Div style={{ display: "flex", alignItems: "center", gap: "10px", width: "100%", padding: "12px 0", borderTop: "1px solid #EDEFF3" }}>
          <Span style={{ flex: 1, fontSize: "14px", color: "#6B7385", textAlign: "left" }}>Team</Span>
          <Span style={{ fontSize: "16px", fontWeight: 700, textAlign: "right" }}>{teamL}</Span>
        </Div>
      </Div>
      {a.proc === "mixing" && db.sfg[a.item] && <MsgBox m={msg("Uses the approved batch sheet for " + db.sfg[a.item].n + ". The formula cannot be changed here.", "info")} />}
    </>
  );
  return out("Give a task", "It appears on the team’s phones straight away.", body, [
    { l: T.back, run: () => set({ sheet: null }), style: { ...btn("s", 58), flex: 1 } },
    {
      l: st.busy ? T.sending : "Send task",
      run: () => {
        if (st.busy || !a.item) return;
        void headCall(call("assign", a), () => set({ sheet: null, hf: "all" }));
      },
      style: { ...btn(a.item && !st.busy ? "p" : "off", 58), flex: 2 },
    },
  ]);
}

export const Sheets = () => <Old draw={renderSheet} />;
