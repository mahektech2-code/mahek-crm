"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { Checkbox, Input, Select } from "@/components/ui/primitives";
import { useToast } from "@/components/ui/toast";
import { previewNotificationAudience, resetNotificationRule, saveNotificationRule } from "@/lib/actions/notification-rules";
import { NOTIFICATION_EVENTS } from "@/lib/notification-events";
import { extraId, tellsNobody, type EffectiveRule } from "@/lib/notification-events/rules";
import {
  AREA_LABELS,
  AREA_ORDER,
  LEVEL_LABELS,
  type AccessLevel,
  type ExtraAudience,
  type NotificationArea,
  type NotificationEventDef,
} from "@/lib/notification-events/types";
import { btnClass, Card, CardHead, Pill } from "../_shell/kit";

/* ---------------------------------------------------------------------------
 * WHO GETS WHAT — every kind of notification, and who it goes to.
 *
 * Two kinds of recipient, said apart on the screen because they behave apart:
 * the people the RECORD names (who took this order, the customer's sales
 * manager), which can be switched off but not invented; and people ADDED here
 * (platform admins, an app's managers, a named person, somebody's manager),
 * who are told only while they are active and hold the app the notification
 * opens. The record's own people cannot be previewed — there is no record —
 * so the preview names only the added ones.
 * ------------------------------------------------------------------------- */

export type RulesEditorProps = {
  rules: Record<string, EffectiveRule>;
  changed: Record<string, { by: string | null; at: string }>;
  people: { id: string; name: string }[];
  apps: { id: string; name: string }[];
};

const EVENTS = NOTIFICATION_EVENTS as readonly NotificationEventDef[];

function describeExtra(e: ExtraAudience, def: NotificationEventDef, people: Map<string, string>, apps: Map<string, string>): string {
  switch (e.kind) {
    case "admins":
      return "Platform admins";
    case "app":
      return `${apps.get(e.app) ?? e.app} · ${LEVEL_LABELS[e.minLevel].toLowerCase()}`;
    case "user":
      return people.get(e.userId) ?? "A person who has left";
    case "managerOf":
      return e.slot === "actor"
        ? "Manager of whoever did it"
        : `Manager of ${(def.slots.find((s) => s.key === e.slot)?.label ?? e.slot).replace(/^The /, "the ").replace(/^Who /, "who ")}`;
  }
}

export function RulesEditor({ rules, changed, people, apps }: RulesEditorProps) {
  const [q, setQ] = React.useState("");
  const [area, setArea] = React.useState<NotificationArea | "">("");
  const [onlyChanged, setOnlyChanged] = React.useState(false);
  const [open, setOpen] = React.useState<string | null>(null);

  const peopleById = React.useMemo(() => new Map(people.map((p) => [p.id, p.name])), [people]);
  const appsById = React.useMemo(() => new Map(apps.map((a) => [a.id, a.name])), [apps]);

  const needle = q.trim().toLowerCase();
  const shown = EVENTS.filter(
    (e) =>
      (!area || e.area === area) &&
      (!onlyChanged || changed[e.key]) &&
      (!needle || `${e.label} ${e.description} ${e.slots.map((s) => s.label).join(" ")}`.toLowerCase().includes(needle)),
  );
  const changedCount = Object.keys(changed).length;

  return (
    <div className="flex flex-col gap-[18px]">
      <Card>
        <div className="flex flex-wrap items-center gap-3 px-[18px] py-3.5">
          <Input
            type="search"
            placeholder="Search notifications or recipients"
            aria-label="Search notifications"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            className="w-[300px]"
          />
          <Select aria-label="Area" value={area} onChange={(e) => setArea(e.target.value as NotificationArea | "")}>
            <option value="">All areas</option>
            {AREA_ORDER.map((a) => (
              <option key={a} value={a}>
                {AREA_LABELS[a]}
              </option>
            ))}
          </Select>
          <Checkbox checked={onlyChanged} onChange={(e) => setOnlyChanged(e.target.checked)} label={`Only changed (${changedCount})`} className="text-ink" />
          <span className="flex-1" />
          <span className="text-xs text-muted">
            {EVENTS.length} kinds of notification. Each one goes to the people it was built to tell until you change it here.
          </span>
        </div>
      </Card>

      {AREA_ORDER.map((a) => {
        const list = shown.filter((e) => e.area === a);
        if (!list.length) return null;
        return (
          <Card key={a}>
            <CardHead title={AREA_LABELS[a]} actions={<Pill tone="muted">{list.length}</Pill>} />
            {list.map((e) => {
              const rule = rules[e.key];
              const told = e.slots.filter((s) => rule.slots[s.key]);
              const c = changed[e.key];
              return (
                <div key={e.key} className="border-b border-divider last:border-b-0">
                  <div className="flex flex-wrap items-start gap-3 px-[18px] py-3">
                    <div className="flex min-w-[260px] flex-1 flex-col gap-1">
                      <span className="flex items-center gap-2">
                        <b className="font-semibold text-ink">{e.label}</b>
                        {c ? (
                          <span title={`Changed${c.by ? ` by ${c.by}` : ""} on ${c.at}`}>
                            <Pill tone="brand">Changed</Pill>
                          </span>
                        ) : null}
                      </span>
                      <span className="text-xs text-muted">{e.description}</span>
                      <span className="mt-1 flex flex-wrap gap-1.5">
                        {told.map((s) => (
                          <Pill key={s.key} tone="info">
                            {s.label}
                          </Pill>
                        ))}
                        {rule.extras.map((x) => (
                          <Pill key={extraId(x)} tone="ok">
                            + {describeExtra(x, e, peopleById, appsById)}
                          </Pill>
                        ))}
                        {tellsNobody(e, rule) ? <Pill tone="danger">Nobody is told</Pill> : null}
                      </span>
                    </div>
                    <button
                      type="button"
                      className={btnClass(open === e.key ? "primary" : "plain", "sm")}
                      onClick={() => setOpen(open === e.key ? null : e.key)}
                      aria-expanded={open === e.key}
                    >
                      {open === e.key ? "Close" : "Change"}
                    </button>
                  </div>
                  {open === e.key ? (
                    <RuleForm
                      key={e.key}
                      def={e}
                      rule={rule}
                      isChanged={Boolean(c)}
                      people={people}
                      apps={apps}
                      peopleById={peopleById}
                      appsById={appsById}
                      onDone={() => setOpen(null)}
                    />
                  ) : null}
                </div>
              );
            })}
          </Card>
        );
      })}
      {shown.length === 0 ? <Card><div className="px-[18px] py-8 text-center text-muted">No notification matches.</div></Card> : null}
    </div>
  );
}

type AddKind = "admins" | "app" | "managerOf" | "user";

function RuleForm({
  def,
  rule,
  isChanged,
  people,
  apps,
  peopleById,
  appsById,
  onDone,
}: {
  def: NotificationEventDef;
  rule: EffectiveRule;
  isChanged: boolean;
  people: { id: string; name: string }[];
  apps: { id: string; name: string }[];
  peopleById: Map<string, string>;
  appsById: Map<string, string>;
  onDone: () => void;
}) {
  const router = useRouter();
  const toast = useToast();
  const [slots, setSlots] = React.useState<Record<string, boolean>>(rule.slots);
  const [extras, setExtras] = React.useState<ExtraAudience[]>(rule.extras);
  const [kind, setKind] = React.useState<AddKind>("admins");
  const [app, setApp] = React.useState(apps[0]?.id ?? "");
  const [level, setLevel] = React.useState<AccessLevel>("manager");
  const [slot, setSlot] = React.useState<string>(def.slots[0]?.key ?? "actor");
  const [personQ, setPersonQ] = React.useState("");
  const [person, setPerson] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [preview, setPreview] = React.useState<{ names: string[]; total: number } | null>(null);

  const draft: EffectiveRule = { slots, extras };
  const matches = personQ.trim()
    ? people.filter((p) => p.name.toLowerCase().includes(personQ.trim().toLowerCase())).slice(0, 50)
    : people.slice(0, 50);

  const candidate = (): ExtraAudience | null => {
    if (kind === "admins") return { kind: "admins" };
    if (kind === "app") return app ? { kind: "app", app, minLevel: level } : null;
    if (kind === "managerOf") return { kind: "managerOf", slot };
    return person ? { kind: "user", userId: person } : null;
  };
  const add = () => {
    const c = candidate();
    if (!c || extras.some((x) => extraId(x) === extraId(c))) return;
    setExtras([...extras, c]);
    setPreview(null);
  };

  const save = async () => {
    setBusy(true);
    const r = await saveNotificationRule(def.key, { slots, extras });
    setBusy(false);
    toast.push(r.ok ? (r.message ?? "Saved") : r.error, r.ok ? "info" : "error");
    if (r.ok) {
      onDone();
      router.refresh();
    }
  };
  const reset = async () => {
    setBusy(true);
    const r = await resetNotificationRule(def.key);
    setBusy(false);
    toast.push(r.ok ? (r.message ?? "Reset") : r.error, r.ok ? "info" : "error");
    if (r.ok) {
      onDone();
      router.refresh();
    }
  };
  const look = async () => {
    setBusy(true);
    const r = await previewNotificationAudience(def.key, extras);
    setBusy(false);
    if (r.ok) setPreview(r.data);
    else toast.push(r.error, "error");
  };

  const managerOfAdded = extras.some((x) => x.kind === "managerOf");

  return (
    <div className="grid gap-5 border-t border-divider bg-canvas px-[18px] py-4 lg:grid-cols-2">
      <section className="flex flex-col gap-2">
        <h3 className="m-0 text-[13px] font-bold text-ink">People the record names</h3>
        <p className="m-0 text-xs text-muted">Filled in from the order, lead or request each time it happens.</p>
        {def.slots.map((s) => (
          <span key={s.key} title={s.locked ? "Always told: it is about them, so it cannot be switched off." : undefined}>
            <Checkbox
              checked={Boolean(slots[s.key])}
              disabled={s.locked}
              onChange={(ev) => setSlots({ ...slots, [s.key]: ev.target.checked })}
              className="text-ink"
              label={
                <>
                  {s.label}
                  {s.locked ? <Pill tone="muted">Always</Pill> : null}
                </>
              }
            />
          </span>
        ))}
      </section>

      <section className="flex flex-col gap-2">
        <h3 className="m-0 text-[13px] font-bold text-ink">Also tell</h3>
        <p className="m-0 text-xs text-muted">
          Only active people who hold the app the notification opens are told. Whoever did it is never told about their own act.
        </p>
        {extras.length ? (
          <div className="flex flex-wrap gap-1.5">
            {extras.map((x) => (
              <span key={extraId(x)} className="inline-flex items-center gap-1 rounded-full bg-success-soft py-0.5 pr-1 pl-2 text-xs font-semibold text-success">
                {describeExtra(x, def, peopleById, appsById)}
                <button
                  type="button"
                  aria-label={`Remove ${describeExtra(x, def, peopleById, appsById)}`}
                  className="cursor-pointer rounded-full px-1 hover:bg-white/60"
                  onClick={() => {
                    setExtras(extras.filter((y) => extraId(y) !== extraId(x)));
                    setPreview(null);
                  }}
                >
                  ✕
                </button>
              </span>
            ))}
          </div>
        ) : (
          <span className="text-xs text-muted">Nobody added.</span>
        )}

        <div className="flex flex-wrap items-center gap-2">
          <Select aria-label="Who to add" value={kind} onChange={(ev) => setKind(ev.target.value as AddKind)}>
            <option value="admins">Platform admins</option>
            <option value="app">Everyone holding an app</option>
            <option value="managerOf">Somebody&apos;s manager</option>
            <option value="user">A person</option>
          </Select>
          {kind === "app" ? (
            <>
              <Select aria-label="App" value={app} onChange={(ev) => setApp(ev.target.value)}>
                {apps.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name}
                  </option>
                ))}
              </Select>
              <Select aria-label="Level" value={level} onChange={(ev) => setLevel(ev.target.value as AccessLevel)}>
                {(Object.keys(LEVEL_LABELS) as AccessLevel[]).map((l) => (
                  <option key={l} value={l}>
                    {LEVEL_LABELS[l]}
                  </option>
                ))}
              </Select>
            </>
          ) : null}
          {kind === "managerOf" ? (
            <Select aria-label="Manager of" value={slot} onChange={(ev) => setSlot(ev.target.value)}>
              {def.slots.map((s) => (
                <option key={s.key} value={s.key}>
                  Manager of: {s.label}
                </option>
              ))}
              <option value="actor">Manager of: whoever did it</option>
            </Select>
          ) : null}
          {kind === "user" ? (
            <>
              <Input
                type="search"
                aria-label="Find a person"
                placeholder="Type a name"
                value={personQ}
                onChange={(ev) => setPersonQ(ev.target.value)}
                className="w-[160px]"
              />
              <Select aria-label="Person" value={person} onChange={(ev) => setPerson(ev.target.value)}>
                <option value="">Pick a person</option>
                {matches.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </Select>
            </>
          ) : null}
          <button
            type="button"
            className={btnClass("plain", "sm")}
            onClick={add}
            disabled={!candidate()}
            title={candidate() ? undefined : kind === "user" ? "Pick a person first" : "Pick an app first"}
          >
            Add
          </button>
        </div>

        <div className="flex flex-col gap-1">
          <button
            type="button"
            className={btnClass("plain", "sm") + " self-start"}
            onClick={look}
            disabled={busy || !extras.some((x) => x.kind !== "managerOf")}
            title={busy ? "Working…" : extras.some((x) => x.kind !== "managerOf") ? undefined : "Add somebody other than a manager first"}
          >
            Who does that add today?
          </button>
          {preview ? (
            <p className="m-0 text-xs text-body">
              {preview.total === 0
                ? "Nobody, today."
                : `${preview.total} ${preview.total === 1 ? "person" : "people"}: ${preview.names.join(", ")}${preview.total > preview.names.length ? "…" : ""}`}
              {managerOfAdded ? " Managers are found each time it happens, from the org chart." : ""}
            </p>
          ) : null}
        </div>
      </section>

      <div className="flex flex-wrap items-center gap-2 lg:col-span-2">
        {tellsNobody(def, draft) ? <Pill tone="danger">Nobody will be told about this</Pill> : null}
        <span className="flex-1" />
        {isChanged ? (
          <button type="button" className={btnClass("plain", "sm")} onClick={reset} disabled={busy} title={busy ? "Working…" : undefined}>
            Reset to how it was built
          </button>
        ) : null}
        <button type="button" className={btnClass("plain", "sm")} onClick={onDone} disabled={busy} title={busy ? "Working…" : undefined}>
          Cancel
        </button>
        <button type="button" className={btnClass("primary", "sm")} onClick={save} disabled={busy} title={busy ? "Working…" : undefined}>
          {busy ? "Saving…" : "Save"}
        </button>
      </div>
    </div>
  );
}
