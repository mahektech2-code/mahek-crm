import * as Speech from "expo-speech";
import type { FactoryData, Proc, Task } from "@/lib/factory/types";
import { L, type Words } from "@/lib/factory/i18n";
import { activeDept, isOrderLoad } from "@/lib/factory/rules";
import { hhmm } from "@/lib/factory/time";
import { LANG_SPEECH, LI } from "./constants";
import { get, set } from "../state/store";
import { rt } from "../state/runtime";
import { save } from "../model";

/* ================================================================ helpers */
export function words(): Words {
  return L[get().lang];
}

export function langIndex() {
  return LI[get().lang];
}

export function nowText() {
  return get().clock || hhmm(new Date());
}

export function floor(): FactoryData {
  return get().db!;
}

export function personInitials(key: string) {
  const e = get().db?.emp[key];
  return e?.n ? e.n.split(" ").filter(Boolean).map((w) => w[0]).join("").slice(0, 2) : "?";
}

export function personName(key: string | null | undefined) {
  return key ? (get().db?.emp[key]?.n ?? "—") : "—";
}

/** `warn` for a refusal or an instruction — a tick there would read as done. */
export function showToast(t: string, tone: "ok" | "warn" = "ok") {
  clearTimeout(rt.tt);
  set({ toast: t, toastTone: tone });
  rt.tt = setTimeout(() => set({ toast: "" }), 3200);
}

export function speak(text: string) {
  try {
    void Speech.stop();
    Speech.speak(text, { language: LANG_SPEECH[get().lang], rate: 0.92 });
    showToast(words().listen + " · " + text.slice(0, 60) + (text.length > 60 ? "…" : ""));
  } catch {
    showToast("Audio is not available on this phone");
  }
}

/** Today's work, with anything still waiting in this phone's queue shown as waiting. */
/** The department the screen is showing, for somebody who works several; null is all of theirs. */
export function myDept(): Proc | null {
  const me = get().me;
  return me ? activeDept(me, get().dept) : null;
}

/** Switch the department the screens show. Remembered on this phone, per person. */
export function pickDept(d: Proc | null) {
  const me = get().me!;
  save(me.key, "dept", d);
  /* No toast: the pill and the chips already say which work is showing. */
  set({ dept: d, sheet: null, hf: "all" });
}

export function myTasks(): Task[] {
  const db = get().db;
  if (!db) return [];
  const waiting = new Set(get().queue.filter((x) => x.status === "pending").map((x) => x.flow.task.id));
  /* One-order loading jobs are an older page's; this page loads by lorry. */
  return db.tasks.filter((t) => !isOrderLoad(t)).map((t) => (waiting.has(t.id) && t.status !== "done" ? { ...t, status: "pending" } : t));
}

export function taskById(id: string) {
  return myTasks().find((t) => t.id === id);
}
