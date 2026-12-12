import { StyleSheet, View } from "react-native";
import { nf } from "@/lib/factory/rules";
import type { DrumEntry } from "../model";
import { drumWeight, saveDrum } from "../logic/drum";
import { words } from "../logic/floor";
import { openScan } from "../logic/scan";
import { set, useApp } from "../state/store";
import { Button, C, Card, IconTile, Press, Scroller, Txt, ui } from "../ui";
import { AnswerHead, Fact, page, PageTop, Problem } from "./page-parts";

const ofDrums = (n: number | null | undefined) => (n ? " of " + n : "");

function ScanDrum({ label }: { label: string }) {
  return (
    <Press onPress={() => openScan("drum")} style={[ui.row, st.scan]}>
      <IconTile icon="qr" size={68} radius={18} bg="rgba(255,255,255,0.14)" color={C.white} iconSize={40} />
      <View style={ui.grow}>
        <Txt s={22} lh={28} w={700} c={C.white}>{label}</Txt>
        <Txt s={15} c={C.violetLine} style={st.scanSub}>Scan it while the label can still be read</Txt>
      </View>
    </Press>
  );
}

/** Before the first scan: what to do, in the order it is done. */
function Start() {
  return (
    <>
      <ScanDrum label="Scan the empty drum" />
      <Card style={st.how}>
        <Txt s={15} lh={22} c={C.ink2}>When a drum is completely empty: scan its GRN label, weigh the empty drum, enter the weight and save. The GRN, supplier, material and lot come from the label. If the label is torn, keep the drum aside and tell the Production Head.</Txt>
      </Card>
    </>
  );
}

function Saved({ sv }: { sv: NonNullable<DrumEntry["saved"]> }) {
  const against = sv.varianceKg == null ? "No declared weight on the GRN" : (sv.varianceKg > 0 ? "+" : "") + nf(sv.varianceKg) + " kg";
  return (
    <>
      <Card style={st.card}>
        <AnswerHead ok plain title={sv.label + " saved"} sub={sv.statusLabel} />
        <Fact l="Material" v={sv.material} />
        <Fact l="Lot" v={sv.lotNo + (sv.seq ? " · drum " + sv.seq + ofDrums(sv.drums) : "")} />
        <Fact l="Supplier" v={sv.supplier} />
        <Fact l="Empty weight" v={nf(sv.actualKg) + " kg"} />
        <Fact l="Against the GRN" v={against} />
        {!!sv.reviewReason && (
          <View style={st.review}>
            <Txt s={15} lh={21} c={C.amber}>{"The Production Head will check it: " + sv.reviewReason + "."}</Txt>
          </View>
        )}
      </Card>
      <ScanDrum label="Scan the next drum" />
    </>
  );
}

/** The drum that was scanned, waiting for its weight. */
function Weigh({ d }: { d: DrumEntry }) {
  const l = d.lot, T = words(), none = d.kg == null;
  const owner = l.ownership === "returnable" ? "#2B5CBF" : l.ownership === "mahek" ? C.green : C.amber;
  return (
    <>
      <Card style={st.card}>
        <Txt s={21} lh={26} w={700}>{l.material}</Txt>
        <Txt s={14} w={600} c={C.ink2} mono style={st.lot}>{l.lotNo}</Txt>
        <Fact l="Supplier" v={l.supplier} />
        <Fact l="GRN" v={"PR " + l.pr} />
        <Fact l="This drum" v={"Drum " + l.nextSeq + ofDrums(l.drums)} />
        <Fact l="Belongs to" v={l.ownershipLabel} c={owner} />
        <Fact l="Declared empty weight" v={l.declaredKg == null ? "Not on the GRN" : nf(l.declaredKg) + " kg"} />
      </Card>
      <Press onPress={drumWeight} style={[ui.card, st.weight, { borderColor: none ? C.violet : C.line }]}>
        <View style={ui.shrink}>
          <Txt s={15} c={C.mute}>Weight of the empty drum</Txt>
          <Txt s={13} c={C.faint} style={st.lot}>{"Usually " + nf(d.limits.minKg) + "–" + nf(d.limits.maxKg) + " kg"}</Txt>
        </View>
        <Txt s={none ? 18 : 30} w={700} c={none ? C.violet : C.ink} style={st.figure}>{d.kg == null ? "Tap to enter" : nf(d.kg) + " kg"}</Txt>
      </Press>
      {!!d.ask && (
        <View style={st.ask}>
          <Txt s={16} lh={23} w={600} c={C.amber}>{d.ask}</Txt>
          <View style={[st.two, st.answers]}>
            <Button kind="s" h={54} label="No, same drum" onPress={() => set({ drum: null })} style={st.one} />
            <Button h={54} label="Yes, a different drum" onPress={() => void saveDrum(true)} style={st.one} />
          </View>
        </View>
      )}
      {d.err && <Problem e={d.err} />}
      {!d.ask && (
        <View style={st.two}>
          <Button kind="s" h={58} label={T.scanAgain} onPress={() => openScan("drum")} style={st.one} />
          <Button kind={none || d.saving ? "off" : "p"} h={58} label={d.saving ? "Saving…" : "Save empty drum"} onPress={() => void saveDrum()} style={st.wide} />
        </View>
      )}
    </>
  );
}

/** An empty drum: scanned, weighed and handed to the office. */
export function DrumScreen() {
  const { d } = useApp((s) => ({ d: s.drum, lang: s.lang }));
  return (
    <Scroller inner={page.inner}>
      <PageTop title="Empty drum entry" onBack={() => set({ route: "more", drum: null })} />
      {!d ? <Start /> : d.saved ? <Saved sv={d.saved} /> : <Weigh d={d} />}
    </Scroller>
  );
}

const st = StyleSheet.create({
  scan: { gap: 16, minHeight: 104, paddingVertical: 18, paddingHorizontal: 20, borderRadius: 20, backgroundColor: C.violet },
  scanSub: { marginTop: 4 },
  how: { padding: 14 },
  card: { padding: 16 },
  lot: { marginTop: 2 },
  review: { marginTop: 10, padding: 12, borderRadius: 12, backgroundColor: C.amberTint },
  weight: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", padding: 16, borderWidth: 2 },
  figure: { textAlign: "right", flexShrink: 1 },
  ask: { padding: 14, borderRadius: 14, borderWidth: 1, borderColor: C.amberLine, backgroundColor: C.amberTint },
  two: { flexDirection: "row", gap: 10 },
  answers: { marginTop: 12 },
  one: { flex: 1 },
  wide: { flex: 2 },
});
