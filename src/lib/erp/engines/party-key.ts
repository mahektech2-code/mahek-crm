/*
 * THE ERP ORDER FORMS NAME A PARTY BY ITS NAME, and two records may carry one
 * name. Those, and only those, are told apart by their town, so what is picked
 * is what is saved. A name nobody shares is left exactly as it is. PURE.
 */

/** id → the label a shared-named party is offered and sent as. Unshared names are not in the map. */
export function sharedNameLabels(rows: { id: string; name: string; city: string | null }[]): Map<string, string> {
  const byName = new Map<string, typeof rows>();
  for (const r of rows) byName.set(r.name, [...(byName.get(r.name) ?? []), r]);
  const out = new Map<string, string>();
  const taken = new Set(byName.keys());
  for (const [name, same] of byName) {
    if (same.length < 2) continue;
    /* By id, so one record keeps one label between drawing the form and saving it. */
    for (const r of [...same].sort((a, b) => a.id.localeCompare(b.id))) {
      const base = `${name} · ${r.city?.trim() || "city not recorded"}`;
      let label = base;
      for (let n = 2; taken.has(label); n++) label = `${base} (${n})`;
      taken.add(label);
      out.set(r.id, label);
    }
  }
  return out;
}
