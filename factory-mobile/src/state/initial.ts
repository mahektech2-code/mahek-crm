import { hhmm } from "@/lib/factory/time";
import type { Lang } from "@/lib/factory/i18n";
import type { Proc } from "@/lib/factory/types";
import { readDrafts, readFloor, readJobs, readResults, readStarted } from "../db/rows";
import { load, LORRY0, type State } from "../model";
import type { Me } from "../types";
import { rt } from "./runtime";

/** What this phone remembers of a person's own work. */
export function restore(me: string) {
  return {
    queue: readJobs(me),
    drafts: readDrafts(me),
    started: readStarted(me),
    results: readResults(me),
    dept: load<Proc | null>(me, "dept", null),
  };
}

/**
 * THE APP OPENS ON WHAT THIS PHONE LAST SAW, with or without a network: the
 * person, their floor and their unsent work are all on the phone.
 */
export function initialState(): State {
  const me = load<Me | null>(null, "me", null);
  const floor = me ? readFloor(me.key) : null;
  const data = floor?.data ?? null;
  if (floor && data) rt.floor = { parts: { ...data }, tags: floor.tags };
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
