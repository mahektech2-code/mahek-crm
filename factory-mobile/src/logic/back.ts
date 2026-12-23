import { get, set } from "../state/store";
import { ltBack } from "./lot-testing";
import { qcBack } from "./qc";
import { reqBack } from "./requirement";
import { rtBack } from "./reach";
import { scanInstead } from "./scan";
import { showToast } from "./floor";
import { stockBack } from "./stock";

/** The phone's back button walks back through what is open, the way the screen's own back does. */
export const onBack = () => {
  const st = get();
  if (st.sheet) return set({ sheet: null }), true;
  if (st.scan && st.scan.typed != null) {
    /* In Type mode Back steps back one: off a result to the box, off the box to the camera. */
    if (st.scan.res) return set({ scan: { ...st.scan, res: null } }), true;
    return scanInstead(), true;
  }
  if (st.scan) return set({ scan: null }), true;
  if (st.result && st.result.kind !== "sending") return set({ result: null, flow: null }), true;
  if (st.flow) {
    if (st.flow.step === 0) {
      set({ flow: null, drafts: { ...st.drafts, [st.flow.task.id]: st.flow } });
      showToast("Saved on this phone. Tap Continue to come back.");
    } else set({ flow: { ...st.flow, step: st.flow.step - 1 } });
    return true;
  }
  if (st.route === "stock" && st.stock) return stockBack(), true;
  if (st.route === "qc" && st.qc) return qcBack(), true;
  if (st.route === "rt" && st.rt) return rtBack(), true;
  if (st.route === "lot" && st.lt) return ltBack(), true;
  if (st.route === "req" && st.req) return reqBack(), true;
  if (st.route === "history" && st.hist?.open) return set({ hist: { ...st.hist, open: null } }), true;
  if (st.route === "history") return set({ route: "more", hist: null }), true;
  if (st.me && st.signStep !== "newpin" && st.route !== (st.me.head ? "today" : "home")) return set({ route: st.me.head ? "today" : "home" }), true;
  if (!st.me && (st.signStep === "pin" || st.signStep === "otp")) return set({ signStep: "id", pinFor: null }), true;
  return false;
};
