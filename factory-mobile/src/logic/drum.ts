import { NotReceived, trouble, call } from "../api";
import { get, set } from "../state/store";
import { openKp } from "./job";
import { openScan } from "./scan";
import { showToast } from "./floor";

/* ================================================================ empty drums */
export function openDrum() {
  set({ sheet: null, route: "drum", drum: null }, () => openScan("drum"));
}

export function drumWeight() {
  const d = get().drum;
  if (!d) return;
  openKp({
    l: "Weight of the empty drum", unit: "kg", v: d.kg, decimals: true,
    set: (v) => set({ drum: { ...d, kg: v, err: null, ask: null } }),
  });
}

export async function saveDrum(different?: boolean) {
  const d = get().drum;
  if (!d || d.saving) return;
  if (d.kg == null) return drumWeight();
  set({ drum: { ...d, saving: true, err: null } });
  try {
    const r = await call("emptyDrum", { code: d.lot.code, kg: d.kg, key: d.key, different: !!different });
    const now = get().drum ?? d;
    if (r.ok) {
      set({ drum: { ...now, saving: false, saved: r.drum, ask: null } });
      showToast(r.drum.label + " saved · " + r.drum.statusLabel);
      return;
    }
    if (r.kind === "confirm") return set({ drum: { ...now, saving: false, ask: r.text } });
    set({ drum: { ...now, saving: false, err: { title: r.title, text: r.text, fix: r.fix } } });
  } catch (e) {
    const now = get().drum ?? d;
    set({ drum: { ...now, saving: false, err: trouble(e, { title: "No network", text: "The drum is not saved yet.", fix: "Check the Wi-Fi and press Save again. It is safe — the drum will not be counted twice." }) } });
    if (!(e instanceof NotReceived)) throw e;
  }
}
