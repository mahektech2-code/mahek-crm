import { DOWN, type Proc, type Task } from "@/lib/factory/types";
import type { ReactNode } from "react";
import { clock12 } from "@/lib/factory/time";
import { inDept, jobStatus, myDepts, nf, taskName, taskTarget } from "@/lib/factory/rules";
import { Btn, Div, Span } from "../web";
import { PC } from "../logic/constants";
import { Pill, artWell, btn, card } from "../kit";
import { decideReview, defaultAsg } from "../logic/head";
import { floor, myDept, myTasks, nowText, personInitials, personName, words } from "../logic/floor";
import { get, set } from "../state/store";
import { ic } from "../art";
import { Old, personAvatar } from "./legacy";
import { taskArt } from "./shared";
import { renderLorries } from "./lorry";

/* ---------------------------------------------------------------- the head's screens */
export function renderToday(): ReactNode {
  const st = get(), T = words(), db = floor(), now = nowText();
  /* A supervisor of several departments sees all of them, or the one picked at the top. */
  const dsel = myDept();
  const tasks = myTasks().filter((t) => inDept(st.me!, dsel, t.proc));
  const sum = <X,>(a: X[], f: (x: X) => number) => a.reduce((x, y) => x + f(y), 0);
  const by = (p: Proc) => tasks.filter((t) => t.proc === p);
  const mix = by("mixing"), fil = by("filling"), pk = by("packing"), ds = by("dispatch");
  const cans = fil.filter((t) => db.sku[t.item!]?.kind !== "drum"), drums = fil.filter((t) => db.sku[t.item!]?.kind === "drum");
  const dn = (a: Task[]) => a.filter((t) => t.status === "done");
  const pct = (a: number, b: number) => (b ? Math.round((a / b) * 100) : 0);
  const K = (l: string, icn: string, act: number, plan: number, unit: string, sub: string) => ({ l, icn, act, plan, unit, sub });
  const rej = sum(dn(fil), (t) => t.out?.rej || 0), fgood = sum(dn(cans), (t) => t.out?.good ?? 0);
  const mixPlan = sum(mix, (t) => (t.batches ?? 1) * (db.sfg[t.item!]?.batch ?? 0)), mixAct = sum(dn(mix), (t) => t.out?.good ?? 0);
  const kpis = [
    K("Mixing", "flask", mixAct, mixPlan, "litres of base", pct(mixAct, mixPlan) + "% of plan"),
    K("Filling", "fill", fgood, sum(cans, (t) => t.target ?? 0), "good cans", "+ " + nf(sum(dn(drums), (t) => t.out?.good ?? 0)) + " / " + nf(sum(drums, (t) => t.target ?? 0)) + " drums · " + rej + " rejected"),
    K("Packing", "box", sum(dn(pk), (t) => t.out?.good ?? 0), sum(pk, (t) => t.target ?? 0), "boxes", "Only full batches count as stock"),
    K("Dispatch", "truck", dn(ds).length, ds.length, "lorries loaded", Object.values(db.lorries ?? {}).filter((l) => !l.sent).length + " transports to load"),
  ];
  const status = (t: Task) => jobStatus(t, now, !!st.started[t.id]);
  const flags: [string, number, string, string, string][] = [["Late", tasks.filter((t) => status(t)[3] === "late").length, "late", "#FCECEC", "#B3261E"], ["To check", db.review.length, "review", "#FDF6E7", "#8A5C05"], ["Waiting to send", st.queue.filter((x) => x.status === "pending").length, "progress", "#F1ECFF", "#3D14A8"]];
  const filters: [string, string][] = [["all", "All"], ["late", "Late"], ["todo", "Not started"], ["progress", "Working"], ["done", "Done"], ["blocked", "Blocked"], ["Mixing", "Mixing"], ["Filling", "Filling"], ["Packing", "Packing"], ["Dispatch", "Dispatch"]];
  const PROC: Record<string, Proc> = { Mixing: "mixing", Filling: "filling", Packing: "packing", Dispatch: "dispatch" };
  /* Dispatch work comes from orders, so it is never given by hand. */
  const giveable = myDepts(st.me!).filter((p) => p !== "dispatch");
  const ORDER: Record<string, number> = { late: 0, progress: 1, todo: 2, blocked: 3, done: 4 };
  const list = tasks
    .filter((t) => st.hf === "all" || (PROC[st.hf] ? t.proc === PROC[st.hf] : status(t)[3] === st.hf))
    .sort((a, b) => ORDER[status(a)[3]] - ORDER[status(b)[3]] || (a.due > b.due ? 1 : -1));
  return (
    <>
      <Div style={{ flex: 1, minHeight: 0, overflowY: "auto", padding: "14px 16px 96px 16px", display: "flex", flexDirection: "column", gap: "12px" }}>
        <Div style={{ fontSize: "14px", color: "#6B7385" }}>{db.dateLine + " · " + db.loc + " · " + db.shift.split(" · ")[0] + " · now " + now}</Div>
        <Div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "10px" }}>
          {kpis.filter((k) => inDept(st.me!, dsel, PROC[k.l])).map((k) => (
            <Btn key={k.l} onClick={() => set({ hf: k.l })} style={{ ...card, padding: "14px", textAlign: "left", cursor: "pointer" }}>
              <Span style={{ display: "flex", alignItems: "center", gap: "6px", fontSize: "13px", fontWeight: 700, color: "#3D4453" }}>{ic(k.icn, 16)}{k.l}</Span>
              <Span style={{ display: "block", fontSize: "24px", lineHeight: "30px", fontWeight: 700, marginTop: "6px" }}>{nf(k.act)}<Span style={{ fontSize: "15px", fontWeight: 600, color: "#6B7385" }}>{" / " + nf(k.plan)}</Span></Span>
              <Span style={{ display: "block", fontSize: "13px", color: "#6B7385" }}>{k.unit}</Span>
              <Span style={{ display: "block", height: "6px", borderRadius: "3px", background: "#EDEFF3", marginTop: "8px", overflow: "hidden" }}><Span style={{ display: "block", height: "6px", width: Math.min(100, pct(k.act, Math.max(1, k.plan))) + "%", background: "#6835FB", borderRadius: "3px" }} /></Span>
              <Span style={{ display: "block", fontSize: "12px", color: "#6B7385", marginTop: "6px" }}>{k.sub}</Span>
            </Btn>
          ))}
        </Div>
        <Div style={{ display: "grid", gridTemplateColumns: "repeat(3,minmax(0,1fr))", gap: "8px" }}>
          {flags.map((f) => (
            <Btn key={f[0]} onClick={() => (f[2] === "review" ? set({ route: "review" }) : set({ hf: f[2] }))} style={{ padding: "10px 8px", borderRadius: "14px", border: "none", background: f[1] ? f[3] : "#F7F8FA", color: f[1] ? f[4] : "#6B7385", textAlign: "center", cursor: "pointer" }}>
              <Span style={{ display: "block", fontSize: "22px", fontWeight: 700 }}>{f[1]}</Span>
              <Span style={{ display: "block", fontSize: "12px", fontWeight: 600, lineHeight: "15px" }}>{f[0]}</Span>
            </Btn>
          ))}
        </Div>
        {renderLorries()}
        <Div style={{ display: "flex", gap: "8px", overflowX: "auto", paddingBottom: "2px" }}>
          {filters.map(([k, l]) => <Btn key={k} onClick={() => set({ hf: k })} style={{ height: "38px", padding: "0 14px", borderRadius: "19px", border: st.hf === k ? "none" : "1px solid #DDE1E8", background: st.hf === k ? "#1A1E28" : "#FFFFFF", color: st.hf === k ? "#FFFFFF" : "#3D4453", fontSize: "14px", fontWeight: 600, whiteSpace: "nowrap", cursor: "pointer", flex: "none" }}>{l}</Btn>)}
        </Div>
        {!list.length && <Div style={{ ...card, padding: "24px", textAlign: "center", fontSize: "15px", color: "#6B7385" }}>No jobs in this group.</Div>}
        {list.map((t) => {
          const js = status(t);
          const tm = t.team;
          return (
            <Btn key={t.id} onClick={() => set({ sheet: { type: "job", id: t.id } })} style={{ display: "flex", alignItems: "center", gap: "12px", width: "100%", padding: "12px", borderRadius: "18px", border: "1px solid " + (js[3] === "late" ? "#F6CFCF" : "#DDE1E8"), background: "#FFFFFF", cursor: "pointer", boxShadow: js[3] === "late" ? "inset 4px 0 0 #B3261E" : "none" }}>
              <Span style={artWell(54, 14)}>{taskArt(t, 46)}</Span>
              <Span style={{ flex: 1, minWidth: 0, textAlign: "left" }}>
                <Span style={{ display: "flex", marginBottom: "4px" }}><Pill l={js[0]} bg={js[1]} fg={js[2]} /></Span>
                <Span style={{ display: "block", fontSize: "15px", lineHeight: "20px", fontWeight: 700 }}>{taskName(db, t)}</Span>
                <Span style={{ display: "block", fontSize: "13px", color: "#6B7385", marginTop: "1px" }}>{(T as Record<string, string>)[t.proc] + " · " + t.id + " · " + (t.status === "done" ? nf(t.out?.good) + " " + t.out?.unit + " at " + clock12(t.out?.at) : taskTarget(db, t).split(" · ")[0] + " · due " + clock12(t.due))}</Span>
                <Span style={{ display: "block", fontSize: "13px", color: "#3D4453", marginTop: "1px" }}>{[tm.owner, tm.op, ...tm.helpers].filter(Boolean).map((k) => personName(k).split(" ")[0]).join(" · ") + (tm.helpers.length ? "" : " · no helper")}</Span>
              </Span>
            </Btn>
          );
        })}
      </Div>
      {giveable.length > 0 && <Btn onClick={() => set({ sheet: { type: "assign" }, asg: defaultAsg(dsel && (giveable as Proc[]).includes(dsel) ? dsel : giveable[0]) })} style={{ position: "absolute", right: "16px", bottom: "94px", height: "56px", padding: "0 20px", border: "none", borderRadius: "28px", background: "#6835FB", color: "#FFFFFF", fontSize: "16px", fontWeight: 700, display: "flex", alignItems: "center", gap: "8px", boxShadow: "0 8px 20px rgba(104,53,251,0.35)", cursor: "pointer", zIndex: 5 }}>{ic("plus", 22, "#FFFFFF")}Give a task</Btn>}
    </>
  );
}

export function renderReview(): ReactNode {
  const db = floor();
  const K: Record<string, [string, string, string]> = { tolerance: ["Outside the limit", "#FDF6E7", "#8A5C05"], manual: ["Picked by photo", "#FDF6E7", "#8A5C05"], correction: ["Correction", "#EDF2FC", "#2B5CBF"], attribution: ["Team missing", "#F7F8FA", "#3D4453"], issue: ["Problem reported", "#FCECEC", "#B3261E"] };
  return (
    <Div style={{ flex: 1, minHeight: 0, overflowY: "auto", padding: "14px 16px 20px 16px", display: "flex", flexDirection: "column", gap: "12px" }}>
      <Div style={{ fontSize: "15px", lineHeight: "21px", color: "#3D4453" }}>Jobs the app could not accept on its own. Every decision needs a reason and is kept in the history.</Div>
      {!db.review.length && <Div style={{ ...card, padding: "28px 18px", textAlign: "center", fontSize: "16px", color: "#3D4453" }}>Nothing to check. Every job is within the rules.</Div>}
      {db.review.map((it) => {
        const k = K[it.kind] ?? K.issue;
        return (
          <Div key={it.id} style={{ ...card, padding: "14px" }}>
            <Pill l={k[0]} bg={k[1]} fg={k[2]} />
            <Div style={{ fontSize: "17px", lineHeight: "22px", fontWeight: 700, marginTop: "8px" }}>{it.title}</Div>
            <Div style={{ fontSize: "15px", lineHeight: "22px", color: "#1A1E28", marginTop: "4px" }}>{it.text}</Div>
            <Div style={{ fontSize: "13px", color: "#6B7385", marginTop: "6px" }}>{it.meta + " · " + it.task}</Div>
            <Div style={{ display: "flex", gap: "8px", marginTop: "12px" }}>
              {it.acts.map((a, i) => <Btn key={a} onClick={() => decideReview(it, a, i)} style={{ ...btn(i ? "s" : "p", 50), flex: 1, fontSize: "15px" }}>{a}</Btn>)}
            </Div>
          </Div>
        );
      })}
    </Div>
  );
}

export function renderTeams(): ReactNode {
  const db = floor(), T = words(), tasks = myTasks();
  const sum = <X,>(a: X[], f: (x: X) => number) => a.reduce((x, y) => x + f(y), 0);
  return (
    <Div style={{ flex: 1, minHeight: 0, overflowY: "auto", padding: "14px 16px 20px 16px", display: "flex", flexDirection: "column", gap: "12px" }}>
      <Div style={{ display: "flex", gap: "10px", padding: "12px 14px", borderRadius: "14px", background: "#F1ECFF", color: "#3D14A8", fontSize: "14px", lineHeight: "20px", fontWeight: 600 }}>Each job is counted once for the team. A 1,000 L batch is 1,000 L for the mixing team — never 1,000 L for each of the three people.</Div>
      {(myDept() ? [myDept()!] : myDepts(get().me!)).map((p) => {
        const all = tasks.filter((t) => t.proc === p);
        const done = all.filter((t) => t.status === "done");
        const unit = { mixing: "litres", filling: "good cans + drums", packing: "boxes", dispatch: "orders checked" }[p];
        const out = sum(done, (t) => t.out?.good ?? 0), rej = sum(done, (t) => t.out?.rej || 0);
        const ppl: Record<string, { role: string; jobs: number; done: number }> = {};
        all.forEach((t) => {
          const add = (k: string | null, role: string) => {
            if (!k) return;
            ppl[k] = ppl[k] || { role, jobs: 0, done: 0 };
            ppl[k].jobs++;
            if (t.status === "done") ppl[k].done++;
          };
          add(t.team.owner, "Responsible");
          add(t.team.op, p === "dispatch" ? "Lead loader" : "Machine operator");
          t.team.helpers.forEach((h) => add(h, "Helper"));
        });
        return (
          <Div key={p} style={{ ...card, padding: "14px" }}>
            <Div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
              <Span style={{ width: "40px", height: "40px", borderRadius: "12px", background: "#F1ECFF", color: "#5223E0", display: "flex", alignItems: "center", justifyContent: "center", flex: "none" }}>{ic(PC[p], 22)}</Span>
              <Span style={{ flex: 1, minWidth: 0 }}>
                <Span style={{ display: "block", fontSize: "17px", fontWeight: 700 }}>{(T as Record<string, string>)[p]}</Span>
                <Span style={{ display: "block", fontSize: "13px", color: "#6B7385" }}>{done.length + " of " + all.length + " jobs done today"}</Span>
              </Span>
              <Span style={{ textAlign: "right", flex: "none", maxWidth: "42%" }}>
                <Span style={{ display: "block", fontSize: "22px", fontWeight: 700 }}>{nf(out)}</Span>
                <Span style={{ display: "block", fontSize: "12px", color: "#6B7385" }}>{unit}</Span>
              </Span>
            </Div>
            {p === "filling" && <Div style={{ fontSize: "13px", color: "#3D4453", marginTop: "8px" }}>{rej + " rejected · " + (out ? ((out / (out + rej)) * 100).toFixed(1) : "0") + "% accepted"}</Div>}
            <Div style={{ marginTop: "10px", borderTop: "1px solid #F3F4F7" }}>
              {Object.keys(ppl).map((k) => (
                <Div key={k} style={{ display: "flex", alignItems: "center", gap: "10px", padding: "10px 0", borderBottom: "1px solid #F3F4F7" }}>
                  <Span style={personAvatar(k, 36)}>{personInitials(k)}</Span>
                  <Span style={{ flex: 1, minWidth: 0 }}>
                    <Span style={{ display: "block", fontSize: "15px", lineHeight: "20px", fontWeight: 700 }}>{personName(k)}</Span>
                    <Span style={{ display: "block", fontSize: "13px", lineHeight: "18px", color: "#6B7385" }}>{ppl[k].role + (db.emp[k]?.confirm ? " · name to confirm" : "")}</Span>
                    <Span style={{ display: "block", fontSize: "13px", lineHeight: "18px", color: "#3D4453" }}>{"In " + ppl[k].done + " of " + ppl[k].jobs + " jobs · " + (db.hours[k] != null ? db.hours[k] + " h" : "no check-in")}</Span>
                  </Span>
                </Div>
              ))}
            </Div>
          </Div>
        );
      })}
    </Div>
  );
}

export function renderMachines(): ReactNode {
  const st = get(), db = floor(), tasks = myTasks();
  const D = db.down;
  const keys = Object.keys(D);
  const tot = keys.reduce((a, k) => a + D[k], 0);
  const mx = Math.max(1, ...keys.map((k) => D[k]));
  const icon = (l: string) => (DOWN.find((x) => x[0] === l) || [0, "clock"])[1] as string;
  const fil = tasks.filter((t) => t.proc === "filling" && t.status === "done");
  const good = fil.reduce((a, t) => a + (t.out?.good ?? 0), 0), rej = fil.reduce((a, t) => a + (t.out?.rej || 0), 0);
  const pend = st.queue.filter((x) => x.status === "pending").length;
  const noHelp = tasks.filter((t) => t.status === "done" && !t.team.helpers.length).length;
  const row = (l: string, v: string, warn: boolean) => (
    <Div key={l} style={{ display: "flex", justifyContent: "space-between", gap: "10px", padding: "10px 0", borderTop: "1px solid #F3F4F7", fontSize: "15px" }}>
      <Span style={{ color: "#3D4453" }}>{l}</Span>
      <Span style={{ fontWeight: 700, color: warn ? "#8A5C05" : "#1A1E28" }}>{v}</Span>
    </Div>
  );
  const tol = db.review.filter((x) => x.kind === "tolerance").length;
  return (
    <Div style={{ flex: 1, minHeight: 0, overflowY: "auto", padding: "14px 16px 20px 16px", display: "flex", flexDirection: "column", gap: "12px" }}>
      <Div style={{ ...card, padding: "14px" }}>
        <Div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline" }}>
          <Span style={{ fontSize: "17px", fontWeight: 700 }}>Machine stops · this week</Span>
          <Span style={{ fontSize: "15px", fontWeight: 700 }}>{Math.floor(tot / 60) + " h " + (tot % 60) + " min"}</Span>
        </Div>
        <Div style={{ fontSize: "13px", color: "#6B7385", marginTop: "2px" }}>Biggest cause first. Planned cleaning is counted separately in ERP.</Div>
        <Div style={{ display: "flex", flexDirection: "column", gap: "10px", marginTop: "12px" }}>
          {!keys.length && <Div style={{ fontSize: "14px", color: "#6B7385" }}>No machine stops recorded this week.</Div>}
          {keys.sort((a, b) => D[b] - D[a]).map((l) => (
            <Div key={l}>
              <Div style={{ display: "flex", justifyContent: "space-between", fontSize: "14px" }}>
                <Span style={{ display: "flex", alignItems: "center", gap: "6px", fontWeight: 600 }}>{ic(icon(l), 16)}{l}</Span>
                <Span style={{ fontWeight: 700 }}>{D[l] + " min"}</Span>
              </Div>
              <Div style={{ height: "10px", borderRadius: "5px", background: "#EDEFF3", marginTop: "5px", overflow: "hidden" }}><Div style={{ height: "10px", width: Math.round((D[l] / mx) * 100) + "%", background: l === "Breakdown" || l === "Power cut" ? "#B3261E" : "#6835FB", borderRadius: "5px" }} /></Div>
            </Div>
          ))}
        </Div>
      </Div>
      <Div style={{ ...card, padding: "4px 14px" }}>
        <Div style={{ fontSize: "17px", fontWeight: 700, padding: "10px 0 4px 0" }}>Quality · today</Div>
        {row("Filling · accepted", good + rej ? ((good / (good + rej)) * 100).toFixed(1) + "%" : "—", false)}
        {row("Filling · rejected", nf(rej) + " cans", rej > 0)}
        {row("Mixing outside limit", tol + " batch", tol > 0)}
      </Div>
      <Div style={{ ...card, padding: "4px 14px" }}>
        <Div style={{ fontSize: "17px", fontWeight: 700, padding: "10px 0 4px 0" }}>Data checks</Div>
        {row("Waiting to send", String(pend), pend > 0)}
        {row("Double taps blocked", String(db.dup), false)}
        {row("Corrections", String(db.corr), false)}
        {row("Jobs with no helper", String(noHelp), noHelp > 0)}
        {row("Picked by photo", String(db.review.filter((x) => x.kind === "manual").length), false)}
      </Div>
    </Div>
  );
}

export const TodayScreen = () => <Old draw={renderToday} />;
export const ReviewScreen = () => <Old draw={renderReview} />;
export const TeamsScreen = () => <Old draw={renderTeams} />;
export const MachinesScreen = () => <Old draw={renderMachines} />;
