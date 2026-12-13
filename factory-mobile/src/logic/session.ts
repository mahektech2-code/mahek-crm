import { ringNoMore } from "../native/push";
import { forgetPerson } from "../db/rows";
import { fetchFloor } from "./floor-sync";
import type { FactoryData, Proc, SubmitResult } from "@/lib/factory/types";
import type { Lang } from "@/lib/factory/i18n";
import { type Flow, type Net, type QItem, type State, load, save } from "../model";
import type { Me } from "../types";
import { NotReceived, call, dropSession } from "../api";
import { deviceReport } from "../device";
import { flushQueue } from "./job";
import { get, set } from "../state/store";
import { restore } from "../state/initial";
import { pumpOut } from "./lorry";
import { rt } from "../state/runtime";
import { showToast, words } from "./floor";


export function setNet(n: Net) {
  set({ net: n }, () => {
    if (n !== "offline") {
      void flushQueue();
      void pumpOut();
    }
  });
}

/* WHO THEY ARE comes back on every refresh, not only at sign-in. A manager
   changing somebody from in charge to helper, adding a department or taking
   one away used to reach this phone only on the next sign-in: the server
   already refused what the old role could no longer do, while the screen
   went on drawing it. The language stays the one chosen on this phone. */
export function refreshed(cur: State, fresh: Me | undefined, data: FactoryData): Pick<State, "db"> | Pick<State, "db" | "me" | "route" | "sheet"> {
  const was = cur.me;
  if (!fresh || !was || fresh.key !== was.key) return { db: data };
  const me: Me = { ...fresh, lang: was.lang };
  const r = cur.route;
  /* A screen the new role does not have is left for the role's own start. */
  const headOnly = r === "today" || r === "review" || r === "teams" || r === "machines";
  const lost =
    (headOnly && !me.head) ||
    (r === "home" && me.head) ||
    (r === "drum" && me.drums === false) ||
    (r === "lr" && !me.dispatch) ||
    (r === "qc" && me.qc === false) ||
    (r === "rt" && !me.reach) ||
    (r === "lot" && !me.lots) ||
    (r === "req" && !me.reqs?.length);
  return lost ? { db: data, me, route: me.head ? "today" : "home", sheet: null } : { db: data, me, route: r, sheet: cur.sheet };
}

export async function poll() {
  const st = get();
  if (!st.me || st.net === "offline" || st.sending || st.busy) return;
  if (st.queue.some((x) => x.status === "pending")) return void flushQueue();
  try {
    const r = await fetchFloor();
    if (r.ok) {
      set((cur) => refreshed(cur, r.me, r.data));
      void reportDevice();
    }
    else if (r.error === "signedOut") set({ me: null, db: null, signStep: "id" });
  } catch {
    setNet("offline");
  }
}

/** The phone describes itself for the Admin Console's Factory handsets page. A courtesy: it never fails anything. */
export async function reportDevice() {
  if (rt.noReport || Date.now() - rt.reportedAt < 5 * 60_000) return;
  rt.reportedAt = Date.now();
  try {
    await call("deviceReport", await deviceReport(get().queue, get().lang ?? null));
  } catch (e) {
    if (e instanceof NotReceived && e.message === "unknown-op") rt.noReport = true;
  }
}

/* ================================================================ sign in */
export function signedIn(me: Me, data: FactoryData, toast?: string) {
  const chosen = load<Lang | null>(null, "lang", null) ?? get().lang;
  if (chosen !== me.lang) void call("setLang", chosen);
  set({
    me: { ...me, lang: chosen },
    db: data,
    lang: chosen,
    pinFor: null,
    pin: "",
    otp: "",
    phone: "",
    signStep: "id",
    route: me.head ? "today" : "home",
    ...restore(me.key),
  }, () => {
    if (toast) showToast(toast);
    void flushQueue();
  });
}

export async function idNext() {
  const T = words();
  const p = get().phone;
  if (p.length !== 10) return set({ idErr: T.yourMobile });
  set({ busy: true });
  try {
    const r = await call("findPhone", p);
    if (!r.ok) return set({ idErr: r.error === "notFound" || r.error === "phone" ? T.notFound : r.error === "inactive" ? T.inactive : r.error });
    set({ pinFor: r.who, pin: "", pinErr: "", signStep: r.who.hasPin && !r.who.pinLocked ? "pin" : "otp" }, () => {
      if (!r.who.hasPin || r.who.pinLocked) void sendCode(true);
    });
  } catch {
    set({ idErr: "No network. Check the Wi-Fi and try again." });
  } finally {
    set({ busy: false });
  }
}

export async function tryPin(q: string) {
  const T = words();
  if (q.length < 4) return set({ pinErr: T.enterPin });
  const who = get().pinFor;
  if (!who || get().busy) return;
  set({ busy: true });
  try {
    const r = await call("signInPin", who.key, q);
    if (!r.ok) {
      if (r.error === "noPin") return set({ signStep: "otp" }, () => void sendCode(true));
      /* The third wrong PIN shuts it: only the SMS code gets them in now. */
      if (r.error === "pinLocked") return set({ pin: "", pinErr: "", pinFor: { ...who, pinLocked: true }, signStep: "otp" }, () => void sendCode(true));
      return set({ pin: "", pinErr: r.error === "wrongPin" ? T.wrongPin + (r.left ? " " + r.left + " " + T.triesLeft + "." : "") : r.error === "inactive" ? T.inactive : r.error });
    }
    signedIn(r.me, r.data);
  } catch {
    set({ pinErr: "No network. Check the Wi-Fi and try again." });
  } finally {
    set({ busy: false });
  }
}

export async function sendCode(first = false) {
  const who = get().pinFor;
  if (!who) return;
  if (!first && get().otpT > 0) return;
  set({ otpT: 30, otp: "", otpErr: "", signStep: "otp" }, () => otpTick());
  try {
    const r = await call("sendCode", who.key);
    if (!r.ok) return set({ otpErr: r.error, otpT: 0 });
    set({ otpTo: r.sentTo });
    if (!first) showToast("New code sent");
  } catch {
    set({ otpErr: "No network. Check the Wi-Fi and try again.", otpT: 0 });
  }
}

export function otpTick() {
  clearInterval(rt.ot);
  rt.ot = setInterval(() => {
    const t = get().otpT - 1;
    set({ otpT: Math.max(0, t) });
    if (t <= 0) clearInterval(rt.ot);
  }, 1000);
}

export async function tryOtp(q: string) {
  if (q.length < 6) return set({ otpErr: "Enter all 6 numbers from the SMS." });
  const who = get().pinFor;
  if (!who || get().busy) return;
  set({ busy: true });
  try {
    const r = await call("verifyCode", who.key, q);
    if (!r.ok) return set({ otp: "", otpErr: r.error || "Wrong code. Check the SMS and try again." });
    /* In, but with no PIN worth the name: choose one before anything else. */
    set({ ...restore(r.me.key), me: r.me, db: r.data, signStep: "newpin", newPin: "", newPin1: "", pinErr: "" });
  } catch {
    set({ otpErr: "No network. Check the Wi-Fi and try again." });
  } finally {
    set({ busy: false });
  }
}

export async function tryNewPin(q: string) {
  if (q.length < 4) return set({ pinErr: "Use 4 numbers." });
  if (!get().newPin1) return set({ newPin1: q, newPin: "", pinErr: "" });
  if (q !== get().newPin1) return set({ newPin: "", newPin1: "", pinErr: "The two PINs are not the same. Start again." });
  set({ busy: true });
  try {
    const r = await call("setPin", q);
    if (!r.ok) return set({ newPin: "", newPin1: "", pinErr: r.error });
    signedIn(get().me!, get().db!, "Signed in · your new PIN is saved");
  } finally {
    set({ busy: false });
  }
}

/**
 * A shared station phone: the next person must not see this one's floor.
 * What is still waiting to send is NOT dropped — it stays under this
 * person's name and goes the next time they sign in on this phone. Before
 * leaving, it is given one more chance to go now.
 */
export async function signOut() {
  const me = get().me?.key;
  await flushQueue().catch(() => {});
  await ringNoMore();
  try {
    await call("signOut");
  } catch {}
  if (me) forgetPerson(me);
  rt.floor = null;
  dropSession();
  set({ me: null, db: null, sheet: null, route: "home", signStep: "id", flow: null, result: null, queue: [], drafts: {}, started: {}, results: {} });
}

export function pickLanguage() {
  const T = words();
  const LN: Record<Lang, string> = { en: "English", hi: "हिन्दी · Hindi", mr: "मराठी · Marathi" };
  set({
    sheet: {
      type: "reason", title: T.language, sub: "Buttons, steps and spoken help change to this language.", reasons: Object.values(LN), okL: T.ok, sel: LN[get().lang],
      done: (r) => {
        const k = (Object.keys(LN) as Lang[]).find((x) => LN[x] === r) ?? "en";
        save(null, "lang", k);
        void call("setLang", k);
        set({ lang: k, sheet: null });
        showToast(k === "en" ? "Language: English" : k === "hi" ? "भाषा: हिन्दी" : "भाषा: मराठी");
      },
    },
  });
}

export function askSignOut() {
  const T = words();
  const pendN = get().queue.filter((q) => q.status === "pending").length;
  if (pendN)
    return set({ sheet: { type: "reason", title: "Sign out with " + pendN + " job" + (pendN > 1 ? "s" : "") + " waiting?", sub: "It stays on this phone and sends later. No one else can change it.", reasons: ["Yes, sign out"], okL: T.signOut, danger: true, done: () => void signOut() } });
  void signOut();
}
