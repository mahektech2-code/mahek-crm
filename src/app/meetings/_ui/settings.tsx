"use client";

import { CardGrid } from "@/components/ui/card-grid";
import { useState } from "react";
import { useRouter } from "next/navigation";
import { useToast } from "@/components/ui/toast";
import { saveMeetingSettings, type MeetingSettings } from "@/lib/actions/meetings";
import { PageHead } from "./kit";

const PROVIDERS = [
  { key: "anthropic", name: "Anthropic · Claude", note: "Reads long Hindi, Marathi and English transcripts well; cites the line each task came from." },
  { key: "openai", name: "OpenAI · GPT", note: "The fallback when the other has no key or does not answer." },
] as const;

const MODELS = { anthropic: ["claude-sonnet-5-5", "claude-opus-5-5", "claude-haiku-5-5"], openai: ["gpt-5-mini", "gpt-5", "gpt-5-nano"] };

export function SettingsScreen({ canEdit, keys, initial }: { canEdit: boolean; keys: Record<"anthropic" | "openai", boolean>; initial: MeetingSettings }) {
  const router = useRouter();
  const toast = useToast();
  const [s, setS] = useState<MeetingSettings>(initial);
  const [busy, setBusy] = useState(false);
  const dirty = JSON.stringify(s) !== JSON.stringify(initial);
  const why = canEdit ? undefined : "Only a Meetings admin can change these";
  const model = s.provider === "openai" ? s.openaiModel : s.anthropicModel;

  async function save() {
    setBusy(true);
    const r = await saveMeetingSettings(s);
    setBusy(false);
    if (!r.ok) return toast.push(r.error, "error");
    toast.push("Saved");
    for (const w of r.data.warnings) toast.push(w);
    router.refresh();
  }

  return (
    <>
      <PageHead title="AI & settings" sub="How meetings are read and how suggestions reach Tasks. Only a Meetings admin changes these.">
        {canEdit ? (
          <>
            <button className="btn" disabled={!dirty || busy} onClick={() => setS(initial)}>
              Discard
            </button>
            <button className="btn pri" disabled={!dirty || busy} onClick={save}>
              {busy ? <span className="spin" /> : null}Save
            </button>
          </>
        ) : null}
      </PageHead>
      <div style={{ display: "grid", gap: 16, maxWidth: 920 }}>
        <section className="card" style={{ padding: "18px 20px" }}>
          <h2 style={{ margin: "0 0 4px", fontSize: 15, fontWeight: 700, color: "#0f1b33" }}>Which AI reads the meetings</h2>
          <div style={{ fontSize: 13, color: "#5e6b85", marginBottom: 14 }}>The keys are held on the server under Admin Console → Integrations; this screen only chooses. If the chosen one fails, the other is tried.</div>
          <CardGrid min={240} gap="gap-2.5" className="mb-3.5">
            {PROVIDERS.map((p) => {
              const on = s.provider === p.key;
              return (
                <button
                  key={p.key}
                  disabled={!canEdit}
                  title={why}
                  onClick={() => setS({ ...s, provider: p.key })}
                  style={{ textAlign: "left", padding: "12px 14px", borderRadius: 9, border: `1.5px solid ${on ? "#6835fb" : "#dce3ee"}`, background: on ? "#f7f5fe" : "#fff", font: "inherit", opacity: 1 }}
                >
                  <span style={{ display: "flex", alignItems: "center", gap: 8 }}>
                    <span style={{ width: 16, height: 16, borderRadius: "50%", border: on ? "5px solid #6835fb" : "2px solid #c9d3e2", boxSizing: "border-box", flex: "none" }} />
                    <span style={{ fontWeight: 700, color: "#0f1b33" }}>{p.name}</span>
                    <span className={keys[p.key] ? "bd b-ok" : "bd b-red"} style={{ marginLeft: "auto", height: 20, fontSize: 11 }}>
                      {keys[p.key] ? "Key set" : "No key"}
                    </span>
                  </span>
                  <span style={{ display: "block", fontSize: 12.5, color: "#5e6b85", marginTop: 4, paddingLeft: 24 }}>{p.note}</span>
                </button>
              );
            })}
          </CardGrid>
          {!keys.anthropic && !keys.openai ? (
            <div style={{ padding: "10px 12px", borderRadius: 7, background: "#fdf3dc", color: "#8a5c05", fontSize: 13, marginBottom: 12 }}>
              Neither key is set, so meetings are saved but cannot be read. Add one under Admin Console → Integrations.
            </div>
          ) : null}
          <div style={{ display: "flex", flexWrap: "wrap", gap: 12 }}>
            <label style={{ flex: "1 1 240px" }}>
              <span className="fl">Model</span>
              <input
                className="ctl mono"
                list={`models-${s.provider}`}
                value={model}
                disabled={!canEdit}
                title={why}
                onChange={(e) => setS(s.provider === "openai" ? { ...s, openaiModel: e.target.value } : { ...s, anthropicModel: e.target.value })}
              />
              <datalist id={`models-${s.provider}`}>
                {MODELS[s.provider].map((m) => (
                  <option key={m} value={m} />
                ))}
              </datalist>
            </label>
            <label style={{ flex: "1 1 240px" }}>
              <span className="fl">Languages in the notes</span>
              <input className="ctl" disabled value="Any — English, Hindi and Marathi mixed" />
            </label>
          </div>
        </section>
        <section className="card" style={{ padding: "6px 20px" }}>
          <div style={{ display: "flex", gap: 16, alignItems: "center", padding: "14px 0", borderBottom: "1px solid #eef2f7" }}>
            <div style={{ flex: 1 }}>
              <div style={{ fontWeight: 600, color: "#0f1b33" }}>Read meetings with AI</div>
              <div style={{ fontSize: 12.5, color: "#5e6b85" }}>Off, a meeting is saved as written: its transcript and files, no summary and no suggested tasks.</div>
            </div>
            <button role="switch" aria-checked={s.enabled} aria-label="Read meetings with AI" className={`sw${s.enabled ? " on" : ""}`} disabled={!canEdit} title={why} onClick={() => setS({ ...s, enabled: !s.enabled })}>
              <span />
            </button>
          </div>
          <div style={{ display: "flex", gap: 16, alignItems: "center", padding: "14px 0" }}>
            <div style={{ flex: 1 }}>
              <div style={{ fontWeight: 600, color: "#0f1b33" }}>Suggestions never become tasks on their own</div>
              <div style={{ fontSize: 12.5, color: "#5e6b85" }}>Every suggestion waits in Tasks › Suggested until whoever logged the meeting, or a Meetings admin, adds it. This is not a setting.</div>
            </div>
            <span className="bd b-ok">Always</span>
          </div>
        </section>
        <section className="card" style={{ padding: "18px 20px" }}>
          <h2 style={{ margin: "0 0 10px", fontSize: 15, fontWeight: 700, color: "#0f1b33" }}>Defaults for a suggested task</h2>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 12 }}>
            <label style={{ flex: "1 1 200px" }}>
              <span className="fl">Due, when the meeting gives no date</span>
              <select className="ctl" value={s.dueDays} disabled={!canEdit} title={why} onChange={(e) => setS({ ...s, dueDays: Number(e.target.value) })}>
                {[0, 1, 2, 3, 5, 7, 14].map((n) => (
                  <option key={n} value={n}>
                    {n === 0 ? "The day of the meeting" : n === 1 ? "The day after the meeting" : n === 7 ? "1 week after the meeting" : n === 14 ? "2 weeks after the meeting" : `${n} days after the meeting`}
                  </option>
                ))}
              </select>
            </label>
            <label style={{ flex: "1 1 200px" }}>
              <span className="fl">Priority, when nobody said</span>
              <select className="ctl" value={s.priority} disabled={!canEdit} title={why} onChange={(e) => setS({ ...s, priority: e.target.value })}>
                <option value="low">Low</option>
                <option value="normal">Normal</option>
                <option value="high">High</option>
              </select>
            </label>
            <label style={{ flex: "1 1 200px" }}>
              <span className="fl">Who can add suggestions</span>
              <input className="ctl" disabled value="Meetings admins and the meeting’s owner" />
            </label>
          </div>
        </section>
      </div>
    </>
  );
}
