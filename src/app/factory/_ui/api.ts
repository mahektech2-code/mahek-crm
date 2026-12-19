/* ---------------------------------------------------------------------------
 * How the phone talks to the server: by op NAME, over one URL that every
 * build answers (`/api/factory/rpc`). Never a server action — their ids
 * change on every deploy, and a station phone keeps its page for days.
 *
 * Two outcomes only. A value, or `NotReceived`: no network, a server that
 * did not answer, a 5xx. The second is never an error to show anybody — it
 * means "keep it and send again", and the caller does exactly that.
 * ------------------------------------------------------------------------- */
import type * as Actions from "@/lib/actions/factory";

type Ops = {
  findPhone: typeof Actions.factoryFindPhone;
  findBadge: typeof Actions.factoryFindBadge;
  signInPin: typeof Actions.factorySignInPin;
  sendCode: typeof Actions.factorySendCode;
  verifyCode: typeof Actions.factoryVerifyCode;
  setPin: typeof Actions.factorySetPin;
  setLang: typeof Actions.factorySetLang;
  signOut: typeof Actions.factorySignOut;
  bootstrap: typeof Actions.factoryBootstrap;
  submit: typeof Actions.factorySubmit;
  assign: typeof Actions.factoryAssign;
  changeTeam: typeof Actions.factoryChangeTeam;
  reportProblem: typeof Actions.factoryReportProblem;
  cancelTask: typeof Actions.factoryCancelTask;
  lotKit: typeof Actions.factoryLotKit;
  lotSave: typeof Actions.factoryLotSave;
  lotDecide: typeof Actions.factoryLotDecide;
  requestCorrection: typeof Actions.factoryRequestCorrection;
  decide: typeof Actions.factoryDecide;
  drumLookup: typeof Actions.factoryDrumLookup;
  emptyDrum: typeof Actions.factoryEmptyDrum;
  stockKit: typeof Actions.factoryStockKit;
  history: typeof Actions.factoryHistory;
  stockCheck: typeof Actions.factoryStockCheck;
  countSave: typeof Actions.factoryCountSave;
  checkReason: typeof Actions.factoryCheckReason;
  qcKit: typeof Actions.factoryQcKit;
  qcDecide: typeof Actions.factoryQcDecide;
  reachKit: typeof Actions.factoryReachKit;
  reachMark: typeof Actions.factoryReachMark;
  reachAsk: typeof Actions.factoryReachAsk;
  startBatch: typeof Actions.factoryStartBatch;
  startFill: typeof Actions.factoryStartFill;
  startPack: typeof Actions.factoryStartPack;
  reqKit: typeof Actions.factoryReqKit;
  reqRaise: typeof Actions.factoryReqRaise;
  reqCancel: typeof Actions.factoryReqCancel;
  scanBox: typeof Actions.factoryScanBox;
  lorryBoard: typeof Actions.factoryLorryBoard;
  lorryScan: typeof Actions.factoryLorryScan;
  lorryUnload: typeof Actions.factoryLorryUnload;
  lorryOverride: typeof Actions.factoryLorryOverride;
  lorryDecide: typeof Actions.factoryLorryDecide;
  lorryFind: typeof Actions.factoryLorryFind;
};

/** The answer never came back usable; `server` is true when the server itself failed rather than the network (factory-mobile/src/api.ts). */
export class NotReceived extends Error {
  readonly server: boolean;
  constructor(why: string, server = false) {
    super(why);
    this.server = server;
  }
}

/** A screen's "No network" message, unless the server is what failed — then it says so, and does not send a worker to check Wi-Fi that is fine. */
export function trouble<const T extends { title: string; text: string; fix: string }>(e: unknown, net: T): T {
  if (e instanceof NotReceived && e.server)
    return { ...net, title: "The server had a problem", fix: "It is not your network. Try again in a minute — nothing is saved twice. If it keeps happening, tell the office." };
  return net;
}

/** The build this page was made from — compared with the one the server answers in. */
export const PAGE_BUILD = process.env.FACTORY_BUILD ?? "dev";

let onBuild: ((b: string) => void) | null = null;
/** Told when the server is a newer build than this page. */
export function watchBuild(fn: (b: string) => void) {
  onBuild = fn;
}

export async function call<K extends keyof Ops>(op: K, ...args: Parameters<Ops[K]>): Promise<Awaited<ReturnType<Ops[K]>>> {
  let r: Response;
  try {
    const ctl = new AbortController();
    /* A weak link that never answers must not hold a worker's screen: past
       this the send is treated as not received, and the queue keeps it. */
    const t = setTimeout(() => ctl.abort(), 25_000);
    r = await fetch("/api/factory/rpc", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ op, args }),
      cache: "no-store",
      credentials: "same-origin",
      signal: ctl.signal,
    });
    clearTimeout(t);
  } catch {
    throw new NotReceived("network");
  }
  const build = r.headers.get("x-factory-build");
  if (build && build !== PAGE_BUILD && onBuild) onBuild(build);
  if (r.status >= 500) throw new NotReceived("server " + r.status, true);
  if (r.status === 408 || r.status === 429) throw new NotReceived("server " + r.status);
  let j: { value?: unknown; error?: string };
  try {
    j = await r.json();
  } catch {
    throw new NotReceived("unreadable", true);
  }
  if (!r.ok) throw new NotReceived(j.error ?? "status " + r.status);
  return j.value as Awaited<ReturnType<Ops[K]>>;
}
