import { hhmm } from "@/lib/factory/time";
import type { Lang } from "@/lib/factory/i18n";
import type { FactoryData, Proc, SubmitResult } from "@/lib/factory/types";
import { load, LORRY0, type Flow, type QItem, type State } from "../model";
import type { Me } from "../types";

/** What this phone remembers of a person's own work. */
export function restore(me: string) {
  return {
    queue: load<QItem[]>(me, "queue", []),
    drafts: load<Record<string, Flow>>(me, "drafts", {}),
    started: load<Record<string, 1>>(me, "started", {}),
    results: load<Record<string, SubmitResult>>(me, "results", {}),
    dept: load<Proc | null>(me, "dept", null),
  };
}

/**
 * THE APP OPENS ON WHAT THIS PHONE LAST SAW, with or without a network: the
 * person, their floor and their unsent work are all on the phone.
 */
export function initialState(): State {
  const me = load<Me | null>(null, "me", null);
  const data = me ? load<FactoryData | null>(me.key, "data", null) : null;
  const lang = load<Lang | null>(null, "lang", null);
  const signed = me && data ? me : null;
  return {
    lang: signed?.lang ?? lang ?? "en",
    me: signed,
    db: signed ? data : null,
    signStep: lang ? "id" : "lang",
    phone: "",
    idErr: "",
    otp: "",
    otpErr: "",
    otpT: 0,
    otpTo: "",
    pinFor: null,
    pin: "",
    pinErr: "",
    newPin: "",
    newPin1: "",
    route: signed?.head ? "today" : "home",
    dept: null,
    scan: null,
    flow: null,
    result: null,
    sheet: null,
    net: "online",
    toast: "",
    toastTone: "ok",
    play: null,
    hf: "all",
    asg: null,
    started: {},
    drafts: {},
    results: {},
    queue: [],
    sending: false,
    busy: false,
    clock: hhmm(new Date()),
    cam: "wait",
    drum: null,
    stock: null,
    qc: null,
    rt: null,
    lt: null,
    req: null,
    hist: null,
    board: null,
    lr: null,
    update: null,
    updPop: null,
    refreshing: false,
    lorry: LORRY0,
    ...(signed ? restore(signed.key) : null),
  };
}
