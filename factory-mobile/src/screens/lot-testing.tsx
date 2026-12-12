import { Old } from "./legacy";
import type { CSSProperties, ReactNode } from "react";
import { Image } from "react-native";
import type { LtField, LtLot } from "@/lib/factory/types";
import { Btn, Div, Input, Span } from "../web";
import type { LtEntry } from "../model";
import { MsgBox, Pill, btn, card, mono, msg } from "../kit";
import { SITE, sessionHeaders } from "../api";
import { decideLt, loadLt, ltBack, ltDirty, ltInputEl, ltPhoto, pickLt, saveLt, setLt } from "../logic/lot-testing";
import { fieldEl } from "./job-form";
import { get } from "../state/store";
import { ic } from "../art";
import { openKp } from "../logic/job";
import { words } from "../logic/floor";

/** A test photo on screen: the one just taken, from this phone, or one already on the test. */
export function ltImg(k: string): ReactNode {
  const s = get().lt!;
  const uri = s.local[k] ?? (s.values[k] ? SITE + "/api/factory/photo/" + s.values[k] : null);
  if (!uri) return null;
  return <Image source={s.local[k] ? { uri } : { uri, headers: sessionHeaders() }} style={{ width: "100%", height: "100%" }} resizeMode="cover" />;
}

export function renderLot(): ReactNode {
  const st = get(), T = words(), s = st.lt;
  const fact = (l: string, v: string, tone?: string) => (
    <Div key={l} style={{ display: "flex", justifyContent: "space-between", gap: "12px", padding: "10px 0", borderBottom: "1px solid #EDEFF3" }}>
      <Span style={{ fontSize: "15px", color: "#6B7385" }}>{l}</Span>
      <Span style={{ fontSize: "15px", fontWeight: 700, color: tone ?? "#1A1E28", textAlign: "right", flex: 1 }}>{v}</Span>
    </Div>
  );
  const errBox = (e: { title: string; text: string; fix: string }) => (
    <Div style={{ padding: "14px", borderRadius: "14px", background: "#FCECEC" }}>
      <Div style={{ fontSize: "17px", fontWeight: 700, color: "#B3261E" }}>{e.title}</Div>
      <Div style={{ fontSize: "15px", lineHeight: "22px", color: "#1A1E28", marginTop: "6px" }}>{e.text}</Div>
      <Div style={{ fontSize: "15px", lineHeight: "22px", color: "#1A1E28", marginTop: "6px" }}><Span style={{ fontWeight: 700 }}>What to do: </Span>{e.fix}</Div>
    </Div>
  );
  const round = { width: "44px", height: "44px", borderRadius: "50%", border: "none", background: "#F1ECFF", display: "flex", alignItems: "center", justifyContent: "center", cursor: "pointer" } as CSSProperties;
  const head = (
    <Div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
      <Btn onClick={() => ltBack()} aria-label={T.back} style={round}>{ic("back", 22, "#5223E0")}</Btn>
      <Span style={{ flex: 1 }}>
        <Span style={{ display: "block", fontSize: "20px", fontWeight: 700 }}>Lot testing</Span>
        <Span style={{ display: "block", fontSize: "13px", color: "#6B7385" }}>Chemical lots that came in, tested before use</Span>
      </Span>
      {!s?.pick && <Btn onClick={() => void loadLt()} aria-label="Refresh" style={round}>{ic("sync", 22, "#5223E0")}</Btn>}
    </Div>
  );
  /* The page scrolls; the column inside it never shrinks its rows to fit. */
  const wrap = (kids: ReactNode) => (
    <Div style={{ flex: 1, minHeight: 0, overflowY: "auto", padding: "16px" }}>
      <Div style={{ display: "flex", flexDirection: "column", gap: "14px" }}>{head}{kids}</Div>
      {ltInputEl()}
    </Div>
  );
  if (!s) return wrap(null);
  const kit = s.kit;
  const TONE: Record<LtLot["bucket"], { bg: string; fg: string; l: string }> = {
    toTest: { bg: "#FDF6E7", fg: "#8A5C05", l: "To test" },
    toVerify: { bg: "#E8F1FD", fg: "#1A5BB5", l: "To verify" },
    verified: { bg: "#E9F5EE", fg: "#1D7A45", l: "Verified" },
    failed: { bg: "#FCECEC", fg: "#B3261E", l: "Not verified" },
  };
  const tags = (tests: string[]) => <Div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>{tests.map((t) => <Pill key={t} l={t} bg="#EDEFF3" fg="#3D4453" />)}</Div>;
  const p = s.pick;

  /* ---- the answer */
  if (p && s.saved) {
    const ok = s.saved.tone === "ok";
    const next = s.saved.title === "Test saved" || s.saved.title === "Evidence saved" ? "It waits for the verifier now. It cannot be used until it is verified." : ok ? "The lot is released. It is on the purchase register now." : "The lot stays held. The office will see it under Failed.";
    return wrap(
      <>
        <Div style={{ ...card, padding: "16px", border: "2px solid " + (ok ? "#BFE3CC" : "#F6CFCF") }}>
          <Div style={{ display: "flex", alignItems: "center", gap: "12px" }}>
            <Span style={{ width: "52px", height: "52px", flex: "none", borderRadius: "50%", background: ok ? "#E9F5EE" : "#FCECEC", display: "flex", alignItems: "center", justifyContent: "center" }}>{ic(ok ? "check" : "alert", 28, ok ? "#1D7A45" : "#B3261E")}</Span>
            <Span style={{ flex: 1 }}>
              <Span style={{ display: "block", fontSize: "22px", fontWeight: 700, color: ok ? "#1D7A45" : "#B3261E" }}>{s.saved.title}</Span>
              <Span style={{ display: "block", fontSize: "15px", color: "#6B7385" }}>{p.item + " · " + p.lot}</Span>
            </Span>
          </Div>
          <Div style={{ marginTop: "12px", fontSize: "15px", lineHeight: "21px", color: "#3D4453" }}>{s.saved.msg}</Div>
          <Div style={{ marginTop: "6px", fontSize: "14px", lineHeight: "20px", color: "#6B7385" }}>{next}</Div>
        </Div>
        <Btn onClick={() => ltBack()} style={btn("p", 58)}>Test the next lot</Btn>
      </>,
    );
  }

  /* ---- one lot */
  if (p && kit) {
    const tt = TONE[p.bucket];
    const may = p.bucket === "toTest" ? kit.canRecord : p.bucket !== "verified" && kit.canEdit;
    const dirty = ltDirty();
    const need = p.fields.filter((f) => f.req && !s.values[f.k]);
    const canSave = may && !s.saving && !s.uploading && (p.bucket === "toTest" ? !need.length : dirty);
    const photos = p.fields.filter((f) => f.t === "photo");
    const readings = p.fields.filter((f) => f.t !== "photo");
    const choice = (k: string, o: string) => {
      const on = s.values[k] === o;
      return (
        <Btn key={o} onClick={() => may && setLt({ values: { ...s.values, [k]: o }, err: null })} aria-label={o} aria-pressed={on} style={{ flex: 1, height: "48px", borderRadius: "12px", border: "2px solid " + (on ? "#6835FB" : "#DDE1E8"), background: on ? "#F7F4FF" : "#FFFFFF", color: on ? "#3D14A8" : "#3D4453", fontSize: "16px", fontWeight: 700, cursor: may ? "pointer" : "default", display: "flex", alignItems: "center", justifyContent: "center" }}>{o}</Btn>
      );
    };
    const reading = (f: LtField) =>
      f.t === "select" ? (
        <Div key={f.k} style={{ ...card, padding: "12px 14px", display: "flex", flexDirection: "column", gap: "8px" }}>
          <Span style={{ fontSize: "16px", fontWeight: 700 }}>{f.l + (f.req ? "" : " (optional)")}</Span>
          <Div style={{ display: "flex", gap: "8px" }}>{(f.opts ?? []).map((o) => choice(f.k, o))}</Div>
        </Div>
      ) : (
        fieldEl({
          l: f.l + (f.req ? "" : " (optional)"),
          v: s.values[f.k] ? Number(s.values[f.k]) : null,
          unit: "",
          open: () => may && openKp({ l: f.l, unit: "", v: s.values[f.k] ? Number(s.values[f.k]) : null, decimals: true, max: f.max ?? null, ...(f.max != null ? { maxL: "Between " + f.min + " and " + f.max + "." } : {}), set: (v) => setLt({ values: { ...s.values, [f.k]: String(v) }, err: null }) }),
          ...(f.min != null && f.max != null ? { sub: "Between " + f.min + " and " + f.max } : {}),
        })
      );
    const tile = (f: LtField) => {
      const has = !!(s.local[f.k] || s.values[f.k]);
      const busy = s.uploading === f.k;
      return (
        <Div key={f.k} style={{ width: "48%", display: "flex", flexDirection: "column", gap: "6px" }}>
          <Btn onClick={() => may && void ltPhoto(f.k)} aria-label={(has ? "Retake " : "Take ") + f.l} style={{ width: "100%", height: "140px", borderRadius: "14px", overflow: "hidden", padding: "0", border: has ? "1px solid #E1E4EA" : "1.5px dashed " + (f.req ? "#B9A6FF" : "#C2C8D2"), background: has ? "#EDEFF3" : "#FFFFFF", cursor: may ? "pointer" : "default", display: "flex", alignItems: "center", justifyContent: "center", position: "relative" }}>
            {has ? ltImg(f.k) : <Span style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: "6px" }}>{ic("camera", 28, "#5223E0")}<Span style={{ fontSize: "14px", fontWeight: 700, color: "#5223E0" }}>{may ? "Take photo" : "No photo"}</Span></Span>}
            {busy && <Span style={{ position: "absolute", left: "0", right: "0", bottom: "0", padding: "4px 0", background: "rgba(26,30,40,0.6)", color: "#FFFFFF", fontSize: "12px", fontWeight: 700, textAlign: "center" }}>Sending…</Span>}
          </Btn>
          <Span style={{ fontSize: "14px", fontWeight: 700, color: "#3D4453" }}>{f.l.replace(/ photo$/i, "")}{has && may && !busy ? <Span style={{ fontWeight: 600, color: "#5223E0" }}>{" · tap to retake"}</Span> : null}</Span>
        </Div>
      );
    };
    const inputStyle: CSSProperties = { width: "100%", height: "48px", minHeight: "48px", boxSizing: "border-box", border: "1.5px solid #DDE1E8", borderRadius: "12px", padding: "0 12px", fontSize: "17px", color: "#1A1E28", background: "#FFFFFF" };
    const verifyBlock = !kit.canVerify ? kit.verifyWhy : dirty ? "Save the evidence first." : p.missing.length ? "Evidence missing: " + p.missing.join(", ") : "";
    return wrap(
      <>
        <Div style={{ ...card, padding: "16px" }}>
          <Span style={{ display: "block", fontSize: "21px", lineHeight: "26px", fontWeight: 700 }}>{p.item}</Span>
          <Span style={{ display: "block", ...mono, fontSize: "14px", fontWeight: 600, color: "#3D4453", marginTop: "2px" }}>{p.lot}</Span>
          {fact("From", p.line)}
          {!!p.qty && fact("Quantity", p.qty)}
          {fact("Arrived", p.waiting ? p.waiting + " ago" : p.received.slice(0, 10), p.late ? "#B3261E" : undefined)}
          {fact("Now", tt.l, tt.fg)}
          {!!p.tester && fact("Tested by", p.tester + (p.date ? " · " + p.date : ""))}
        </Div>
        <Div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between" }}>
          <Span style={{ fontSize: "18px", fontWeight: 700 }}>Tests</Span>
          <Span style={{ fontSize: "14px", color: "#6B7385" }}>{p.tests.length + (p.tests.length === 1 ? " test" : " tests")}</Span>
        </Div>
        {p.tests.length ? tags(p.tests) : <Div style={{ ...card, padding: "16px", fontSize: "15px", lineHeight: "21px", color: "#6B7385" }}>This item has no tests on its Testing list. The office sets them in ERP → Masters → Raw materials.</Div>}
        {photos.length > 0 && <Span style={{ fontSize: "18px", fontWeight: 700 }}>Photos</Span>}
        {photos.length > 0 && <Div style={{ display: "flex", flexWrap: "wrap", gap: "12px 4%" }}>{photos.map(tile)}</Div>}
        {readings.length > 0 && <Span style={{ fontSize: "18px", fontWeight: 700 }}>Readings</Span>}
        {readings.map(reading)}
        {may && (
          <Div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
            <Span style={{ fontSize: "15px", color: "#6B7385" }}>Remark (optional)</Span>
            <Input value={s.remark} onChange={(e) => setLt({ remark: String(e.target.value).slice(0, 1000), err: null })} maxLength={1000} placeholder="Anything the verifier should know" aria-label="Remark" style={inputStyle} />
          </Div>
        )}
        {!may && !!p.remark && p.bucket !== "toTest" && <Div style={{ ...card, padding: "12px 14px", fontSize: "15px", lineHeight: "21px", color: "#3D4453" }}><Span style={{ color: "#6B7385" }}>Remark · </Span>{p.remark}</Div>}
        {p.bucket === "toTest" && may && need.length > 0 && <MsgBox m={msg("Still to record: " + need.map((f) => f.l.replace(/ photo$/i, " photo")).join(", ") + ".", "info")} />}
        {p.bucket === "toVerify" && p.missing.length > 0 && !dirty && <MsgBox m={msg("The verifier needs: " + p.missing.join(", ") + ".", "warn")} />}
        {!may && p.bucket !== "verified" && <MsgBox m={msg(p.bucket === "toTest" ? "Recording a test needs Lot testing in the ERP with Access." : "Changing the evidence needs Edit on Lot testing in the ERP.", "info")} />}
        {s.err && errBox(s.err)}
        {may && <Btn onClick={() => void saveLt()} style={btn(canSave ? (p.bucket === "toTest" ? "p" : "s") : "off", p.bucket === "toTest" ? 60 : 54)}>{s.saving ? "Saving…" : s.uploading ? "Wait for the photo…" : p.bucket === "toTest" ? "Save test — send to the verifier" : dirty ? "Save evidence" : "Nothing changed"}</Btn>}
        {(p.bucket === "toVerify" || p.bucket === "failed") && (
          <Btn onClick={() => !verifyBlock && void decideLt("verify")} style={btn(!verifyBlock && !s.saving ? "p" : "off", 60)}>{s.saving ? "Saving…" : "Verify — release the lot"}</Btn>
        )}
        {p.bucket === "verified" && kit.canVerify && !s.confirmFail && <Btn onClick={() => setLt({ confirmFail: true })} style={btn("s", 54)}>Mark not verified</Btn>}
        {p.bucket === "toVerify" && kit.canVerify && !s.confirmFail && <Btn onClick={() => setLt({ confirmFail: true })} style={btn("s", 54)}>Not verified</Btn>}
        {s.confirmFail && (
          <Div style={{ ...card, padding: "14px", display: "flex", flexDirection: "column", gap: "10px", border: "2px solid #F6CFCF" }}>
            <Span style={{ fontSize: "16px", lineHeight: "22px", fontWeight: 700 }}>{"Mark " + p.item + " (" + p.lot + ") not verified? It stays held and is not used."}</Span>
            <Div style={{ display: "flex", gap: "10px" }}>
              <Btn onClick={() => setLt({ confirmFail: false })} style={{ ...btn("s", 52), flex: 1 }}>Keep it</Btn>
              <Btn onClick={() => void decideLt("unverify")} style={{ ...btn("d", 52), flex: 1 }}>Not verified</Btn>
            </Div>
          </Div>
        )}
        {!kit.canVerify && p.bucket === "toVerify" && <Div style={{ fontSize: "14px", lineHeight: "20px", color: "#6B7385", textAlign: "center" }}>{"Waiting for the verifier. " + kit.verifyWhy}</Div>}
      </>,
    );
  }

  /* ---- the list */
  const row = (l: LtLot) => {
    const tt = TONE[l.bucket];
    return (
      <Btn key={l.bucket + l.id} onClick={() => pickLt(l)} style={{ ...card, padding: "14px 16px", display: "flex", flexDirection: "column", alignItems: "stretch", gap: "6px", textAlign: "left", cursor: "pointer" }}>
        <Div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
          <Span style={{ fontSize: "17px", fontWeight: 700, flex: 1 }}>{l.item}</Span>
          <Span style={{ ...mono, fontSize: "13px", color: "#6B7385" }}>{l.lot}</Span>
        </Div>
        <Span style={{ fontSize: "14px", color: "#3D4453" }}>{l.line + (l.qty ? " · " + l.qty : "")}</Span>
        <Div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
          <Pill l={tt.l} bg={tt.bg} fg={tt.fg} />
          {l.waiting && <Pill l={"Waiting " + l.waiting} bg={l.late ? "#FCECEC" : "#EDEFF3"} fg={l.late ? "#B3261E" : "#3D4453"} />}
          {l.bucket === "toVerify" && l.missing.length > 0 && <Pill l="Evidence missing" bg="#FDF6E7" fg="#8A5C05" />}
          {l.tests.map((t) => <Pill key={t} l={t} bg="#F7F8FA" fg="#6B7385" />)}
        </Div>
      </Btn>
    );
  };
  const lists = { toTest: kit?.toTest ?? [], toVerify: kit?.toVerify ?? [], decided: kit?.decided ?? [] };
  const tab = (t: LtEntry["tab"], l: string) => {
    const on = s.tab === t;
    return <Btn key={t} onClick={() => setLt({ tab: t })} aria-pressed={on} style={{ padding: "10px 14px", borderRadius: "18px", border: "none", background: on ? "#6835FB" : "#F1ECFF", color: on ? "#FFFFFF" : "#5223E0", fontSize: "15px", fontWeight: 600, cursor: "pointer", display: "flex", alignItems: "center", gap: "6px" }}>{l}<Span style={{ padding: "0 6px", borderRadius: "10px", lineHeight: "20px", fontSize: "12px", background: on ? "rgba(255,255,255,0.25)" : "#FFFFFF" }}>{String(lists[t].length)}</Span></Btn>;
  };
  const EMPTY: Record<LtEntry["tab"], string> = {
    toTest: "Nothing to test. Chemical lots come here as they are received.",
    toVerify: "Nothing waiting for the verifier.",
    decided: "No lot was decided in the last week.",
  };
  return wrap(
    <>
      {s.err && errBox(s.err)}
      {s.err && <Btn onClick={() => void loadLt()} style={btn("s", 54)}>Try again</Btn>}
      {s.loading && !kit && !s.err && <Div style={{ fontSize: "15px", color: "#6B7385" }}>Loading…</Div>}
      {kit && (
        <>
          <Div style={{ display: "flex", flexWrap: "wrap", gap: "8px" }}>
            {tab("toTest", "To test")}
            {tab("toVerify", "To verify")}
            {tab("decided", "Done this week")}
          </Div>
          {s.tab !== "decided" && lists[s.tab].length > 0 && <Span style={{ fontSize: "13px", color: "#6B7385" }}>Every lot waiting, oldest first</Span>}
          {lists[s.tab].length ? lists[s.tab].map(row) : <Div style={{ ...card, padding: "20px", fontSize: "15px", lineHeight: "21px", color: "#6B7385", textAlign: "center" }}>{EMPTY[s.tab]}</Div>}
        </>
      )}
    </>,
  );
}

export const LotTestingScreen = () => <Old draw={renderLot} />;
