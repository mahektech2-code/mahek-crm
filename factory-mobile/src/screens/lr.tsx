import { Image, StyleSheet, View } from "react-native";
import { LR_PICK_MAX } from "@/lib/factory/types";
import { ic } from "../art";
import { words } from "../logic/floor";
import { lrSendTray, lrTrayCamera, lrTrayGallery, setLr } from "../logic/lr";
import type { LrEntry } from "../model";
import { PhotoPreview } from "../photo-preview";
import { set, useApp } from "../state/store";
import { Button, C, IconTile, Notice, Press, Scroller, shadow, Txt, ui } from "../ui";
import { page, PageTop, Problem } from "./page-parts";

type Photo = LrEntry["tray"][number];

const home = () => set({ route: "more", lr: null });
const copies = (kind: LrEntry["kind"], n: number) => (kind === "lr" ? (n === 1 ? "LR" : "LRs") : n === 1 ? "signed copy" : "signed copies");

/** LR or signed copy. Not while the tray is going: the photos are sent as one kind. */
function KindSwitch({ kind }: { kind: LrEntry["kind"] }) {
  const side = (k: LrEntry["kind"], label: string) => {
    const on = kind === k;
    return (
      <Press onPress={() => setLr((x) => (x.batchBusy ? x : { ...x, kind: k }))} touch="pick" selected={on} style={[st.side, on && st.sideOn]}>
        <Txt s={15} w={700} c={on ? C.ink : C.mute} center>{label}</Txt>
      </Press>
    );
  };
  return (
    <View style={st.kinds}>
      {side("lr", "LR")}
      {side("signed_copy", "Signed copy")}
    </View>
  );
}

const STATE: Partial<Record<Photo["state"], { color: string; icon: string }>> = {
  up: { color: C.green, icon: "check" },
  failed: { color: C.red, icon: "alert" },
  uploading: { color: C.violetInk, icon: "sync" },
};

/** One photo in the tray, with how its upload is going. */
function TrayPhoto({ t, at, locked }: { t: Photo; at: number; locked: boolean }) {
  const now = STATE[t.state], failed = t.state === "failed";
  return (
    <Press onPress={() => !locked && setLr((x) => ({ ...x, preview: at }))} label={"Photo " + (at + 1) + ", open"} style={[st.photo, failed && st.photoFailed]}>
      <Image source={{ uri: t.uri }} style={st.image} resizeMode="cover" />
      {now && <View style={[ui.middle, st.state, { backgroundColor: now.color }]}>{ic(now.icon, 12, C.white)}</View>}
    </Press>
  );
}

function AddTile({ icon, label, onPress, off }: { icon: string; label: string; onPress: () => void; off: boolean }) {
  /* Faded from outside: a Press keeps the opacity for the finger. */
  return (
    <View style={[st.addBox, off && st.addOff]}>
      <Press onPress={onPress} disabled={off} label={label} style={[ui.middle, st.add]}>{ic(icon, 24, C.violetInk)}</Press>
    </View>
  );
}

/** A tray photo full screen: cropped, turned or taken out before it goes. */
function Preview({ l, at }: { l: LrEntry; at: number }) {
  return (
    <PhotoPreview
      uris={l.tray.map((t) => t.uri)}
      at={at}
      locked={l.batchBusy}
      onAt={(i) => setLr((x) => ({ ...x, preview: i }))}
      onReplace={(i, uri) => setLr((x) => ({ ...x, tray: x.tray.map((t, j) => (j === i ? { uri, fileId: null, state: "waiting" as const } : t)) }))}
      onRemove={(i) =>
        setLr((x) => {
          const tray = x.tray.filter((_, j) => j !== i);
          return { ...x, tray, preview: tray.length ? Math.min(i, tray.length - 1) : null };
        })
      }
      onClose={() => setLr((x) => ({ ...x, preview: null }))}
    />
  );
}

function Tray({ l }: { l: LrEntry }) {
  const n = l.tray.length, full = n >= LR_PICK_MAX, busy = l.batchBusy;
  const done = l.tray.filter((t) => t.state === "up").length;
  const waiting = n - done;
  return (
    <>
      <KindSwitch kind={l.kind} />
      <Txt s={15} w={700} c={full ? C.amber : C.mute}>{n + " of " + LR_PICK_MAX}</Txt>
      <View style={st.tray}>
        {l.tray.map((t, i) => <TrayPhoto key={t.uri} t={t} at={i} locked={busy} />)}
        {!full && <AddTile icon="camera" label="Camera" onPress={() => void lrTrayCamera()} off={busy} />}
        {!full && <AddTile icon="photo" label="Gallery" onPress={() => void lrTrayGallery()} off={busy} />}
      </View>
      {!!l.batchMsg && <Notice t={l.batchMsg} tone="ok" />}
      {l.tray.some((t) => t.state === "failed") && !busy && <Notice t="Photos marked red did not go. They are kept — press Send to try again." tone="warn" />}
      {l.err && <Problem e={l.err} />}
      <Button kind={!n || busy ? "off" : "p"} label={busy ? "Sending " + done + " of " + n + "…" : n ? "Send " + waiting + " " + copies(l.kind, waiting) : "Add photos"} onPress={() => void lrSendTray()} style={st.send} />
      {l.preview != null && l.tray[l.preview] ? <Preview l={l} at={l.preview} /> : null}
    </>
  );
}

function Sent({ s }: { s: NonNullable<LrEntry["sent"]> }) {
  return (
    <>
      <View style={st.sent}>
        <IconTile icon="check" size={76} bg={C.greenTint} color={C.green} iconSize={40} />
        <Txt s={21} w={700} center>{s.n + " " + copies(s.kind, s.n) + " sent"}</Txt>
        <Txt s={15} c={C.mute} center>The office checks them</Txt>
      </View>
      <Button h={58} label="Upload more" onPress={() => setLr((x) => ({ ...x, sent: null, batchMsg: null, err: null }))} />
      <Button kind="s" h={56} label={words().done} onPress={home} />
    </>
  );
}

/* ================================================================ upload LRs and signed copies
 * THE PHONE ONLY UPLOADS (0301). Pick LR or Signed copy, take or pick up to
 * LR_PICK_MAX photos, Send — nothing is typed and nothing is checked here.
 * The office reads, de-duplicates and attaches every copy on the Documents
 * desk. A photo may be cropped, rotated or taken out before it goes.
 * ------------------------------------------------------------------------- */
export function LrScreen() {
  const { l } = useApp((s) => ({ l: s.lr, lang: s.lang }));
  return (
    <Scroller inner={page.inner}>
      <PageTop title="Upload" onBack={home} />
      {l && (l.sent ? <Sent s={l.sent} /> : <Tray l={l} />)}
    </Scroller>
  );
}

const TILE = { width: "23.5%", aspectRatio: 0.75 } as const;

const st = StyleSheet.create({
  kinds: { flexDirection: "row", gap: 4, padding: 4, borderRadius: 16, backgroundColor: C.line2 },
  /* Always a colour: see `tabIcon` in shell.tsx. */
  side: { flex: 1, height: 44, borderRadius: 12, justifyContent: "center", backgroundColor: C.line2 },
  sideOn: { backgroundColor: C.white, ...shadow("rgba(26,30,40,0.15)", 1, 3) },
  tray: { flexDirection: "row", flexWrap: "wrap", gap: 6 },
  photo: { ...TILE, borderRadius: 10, overflow: "hidden", backgroundColor: C.line2, borderWidth: 1, borderColor: "#E1E4EA" },
  photoFailed: { borderWidth: 2, borderColor: C.red },
  image: { width: "100%", height: "100%" },
  state: { position: "absolute", right: 5, bottom: 5, width: 20, height: 20, borderRadius: 10 },
  addBox: TILE,
  addOff: { opacity: 0.4 },
  add: { flex: 1, borderRadius: 10, borderWidth: 1.5, borderStyle: "dashed", borderColor: C.grey, backgroundColor: C.white },
  /* Set a little apart from what is above it, as a button that sends is. */
  send: { marginTop: 14 },
  sent: { alignItems: "center", gap: 14, padding: 24 },
});
