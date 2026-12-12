import { Old } from "./legacy";
import { Image, Pressable, View } from "react-native";
import { LR_PICK_MAX } from "@/lib/factory/types";
import type { ReactNode } from "react";
import { Btn, Div, Span } from "../web";
import type { LrEntry } from "../model";
import { MsgBox, btn, msg } from "../kit";
import { PhotoPreview } from "../photo-preview";
import { get, set } from "../state/store";
import { ic } from "../art";
import { lrSendTray, lrTrayCamera, lrTrayGallery, setLr } from "../logic/lr";
import { words } from "../logic/floor";

export function renderLrTray(l: LrEntry, errBox: ReactNode): ReactNode {
  const n = l.tray.length;
  const waiting = l.tray.filter((t) => t.state !== "up").length;
  const done = l.tray.filter((t) => t.state === "up").length;
  const full = n >= LR_PICK_MAX;
  const word = l.kind === "lr" ? (waiting === 1 ? "LR" : "LRs") : waiting === 1 ? "signed copy" : "signed copies";
  const seg = (on: boolean, label: string, run: () => void) => (
    <Btn onClick={run} style={{ flex: 1, height: "44px", borderRadius: "12px", border: "none", background: on ? "#FFFFFF" : "transparent", color: on ? "#1A1E28" : "#6B7385", fontSize: "15px", fontWeight: 700, boxShadow: on ? "0 1px 3px rgba(26,30,40,0.15)" : "none", cursor: "pointer" }}>{label}</Btn>
  );
  const addTile = (icn: string, label: string, run: () => void) => (
    <Pressable key={label} onPress={run} disabled={full || l.batchBusy} accessibilityRole="button" accessibilityLabel={label} style={{ width: "23.5%", aspectRatio: 0.75, borderRadius: 10, borderWidth: 1.5, borderStyle: "dashed", borderColor: "#C2C8D2", backgroundColor: "#FFFFFF", alignItems: "center", justifyContent: "center", opacity: full || l.batchBusy ? 0.4 : 1 }}>
      {ic(icn, 24, "#5223E0")}
    </Pressable>
  );
  return (
    <>
      <Div style={{ display: "flex", gap: "4px", padding: "4px", borderRadius: "16px", background: "#EDEFF3" }}>
        {seg(l.kind === "lr", "LR", () => setLr((x) => (x.batchBusy ? x : { ...x, kind: "lr" })))}
        {seg(l.kind === "signed_copy", "Signed copy", () => setLr((x) => (x.batchBusy ? x : { ...x, kind: "signed_copy" })))}
      </Div>
      <Span style={{ fontSize: "15px", fontWeight: 700, color: full ? "#8A5C05" : "#6B7385" }}>{n + " of " + LR_PICK_MAX}</Span>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
        {l.tray.map((t, i) => {
          const tone = t.state === "up" ? "#1D7A45" : t.state === "failed" ? "#B3261E" : t.state === "uploading" ? "#5223E0" : null;
          return (
            <Pressable key={t.uri} onPress={() => !l.batchBusy && setLr((x) => ({ ...x, preview: i }))} accessibilityRole="button" accessibilityLabel={"Photo " + (i + 1) + ", open"} style={{ width: "23.5%", aspectRatio: 0.75, borderRadius: 10, overflow: "hidden", backgroundColor: "#EDEFF3", borderWidth: tone === "#B3261E" ? 2 : 1, borderColor: tone === "#B3261E" ? "#B3261E" : "#E1E4EA" }}>
              <Image source={{ uri: t.uri }} style={{ width: "100%", height: "100%" }} resizeMode="cover" />
              {tone && (
                <View style={{ position: "absolute", right: 5, bottom: 5, width: 20, height: 20, borderRadius: 10, backgroundColor: tone, alignItems: "center", justifyContent: "center" }}>
                  {ic(t.state === "up" ? "check" : t.state === "failed" ? "alert" : "sync", 12, "#FFFFFF")}
                </View>
              )}
            </Pressable>
          );
        })}
        {!full && addTile("camera", "Camera", () => void lrTrayCamera())}
        {!full && addTile("photo", "Gallery", () => void lrTrayGallery())}
      </View>
      {l.batchMsg && <MsgBox m={msg(l.batchMsg, "ok")} />}
      {l.tray.some((t) => t.state === "failed") && !l.batchBusy && <MsgBox m={msg("Photos marked red did not go. They are kept — press Send to try again.", "warn")} />}
      {errBox}
      <Div style={{ flex: 1 }} />
      <Btn onClick={() => void lrSendTray()} style={btn(!n || l.batchBusy ? "off" : "p", 60)}>
        {l.batchBusy ? "Sending " + done + " of " + n + "…" : n ? "Send " + waiting + " " + word : "Add photos"}
      </Btn>
      {l.preview != null && l.tray[l.preview] ? (
        <PhotoPreview
          uris={l.tray.map((t) => t.uri)}
          at={l.preview}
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
      ) : null}
    </>
  );
}

/* ================================================================ upload LRs and signed copies
 * THE PHONE ONLY UPLOADS (0301). Pick LR or Signed copy, take or pick up to
 * LR_PICK_MAX photos, Send — nothing is typed and nothing is checked here.
 * The office reads, de-duplicates and attaches every copy on the Documents
 * desk. A photo may be cropped, rotated or taken out before it goes.
 * ------------------------------------------------------------------------- */
export function renderLr(): ReactNode {
  const st = get(), T = words(), l = st.lr;
  const home = () => set({ route: "more", lr: null });
  const head = (
    <Div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
      <Btn onClick={home} aria-label={T.back} style={{ width: "44px", height: "44px", borderRadius: "50%", border: "none", background: "#F1ECFF", display: "flex", alignItems: "center", justifyContent: "center", cursor: "pointer" }}>{ic("back", 22, "#5223E0")}</Btn>
      <Span style={{ fontSize: "20px", fontWeight: 700 }}>Upload</Span>
    </Div>
  );
  const page = (children: ReactNode) => <Div style={{ flex: 1, minHeight: 0, overflowY: "auto", padding: "16px", display: "flex", flexDirection: "column", gap: "14px" }}>{head}{children}</Div>;
  if (!l) return page(null);
  const errBox = l.err && (
    <Div style={{ padding: "14px", borderRadius: "14px", background: "#FCECEC" }}>
      <Div style={{ fontSize: "17px", fontWeight: 700, color: "#B3261E" }}>{l.err.title}</Div>
      <Div style={{ fontSize: "15px", lineHeight: "22px", color: "#1A1E28", marginTop: "6px" }}>{l.err.text}</Div>
      <Div style={{ fontSize: "15px", lineHeight: "22px", color: "#1A1E28", marginTop: "6px" }}><Span style={{ fontWeight: 700 }}>What to do: </Span>{l.err.fix}</Div>
    </Div>
  );
  if (l.sent) {
    const s = l.sent;
    return page(
      <>
        <Div style={{ flex: 1, display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: "14px", padding: "24px" }}>
          <Span style={{ width: "76px", height: "76px", borderRadius: "50%", background: "#E9F5EE", display: "flex", alignItems: "center", justifyContent: "center" }}>{ic("check", 40, "#1D7A45")}</Span>
          <Span style={{ fontSize: "21px", fontWeight: 700, textAlign: "center" }}>{s.n + " " + (s.kind === "lr" ? (s.n === 1 ? "LR" : "LRs") : s.n === 1 ? "signed copy" : "signed copies") + " sent"}</Span>
          <Span style={{ fontSize: "15px", color: "#6B7385", textAlign: "center" }}>The office checks them</Span>
        </Div>
        <Btn onClick={() => setLr((x) => ({ ...x, sent: null, batchMsg: null, err: null }))} style={btn("p", 58)}>Upload more</Btn>
        <Btn onClick={home} style={btn("s", 56)}>{T.done}</Btn>
      </>,
    );
  }
  return page(renderLrTray(l, errBox));
}

export const LrScreen = () => <Old draw={renderLr} />;
