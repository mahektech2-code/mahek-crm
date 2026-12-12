import { Old } from "./legacy";
import type { CSSProperties, ReactNode } from "react";
import type { Lang } from "@/lib/factory/i18n";
import { Btn, Div, Input, Span } from "../web";
import { avStyle, btn } from "../kit";
import { get, set } from "../state/store";
import { ic } from "../art";
import { idNext, sendCode, tryNewPin, tryOtp, tryPin } from "../logic/session";
import { openScan } from "../logic/scan";
import { save } from "../model";
import { words } from "../logic/floor";

/* ---------------------------------------------------------------- sign in */
export function renderSignin(): ReactNode {
  const st = get(), T = words();
  const step = st.signStep;
  const LG: [Lang, string, string, string][] = [["en", "English", "A", "Default"], ["hi", "हिन्दी", "हि", "Hindi"], ["mr", "मराठी", "म", "Marathi"]];
  const p = st.phone;
  const ok10 = p.length === 10;
  const who = st.pinFor;
  const pinBox = (err: boolean, top: string): CSSProperties => ({ width: "100%", marginTop: top, height: "64px", padding: "0 16px", borderRadius: "14px", border: "1.5px solid " + (err ? "#B3261E" : "#C2C8D2"), background: "#FFFFFF", fontSize: "28px", fontWeight: 700, letterSpacing: "0.5em", color: "#1A1E28", outline: "none" });
  const head = (
    <Div style={{ display: "flex", alignItems: "center", gap: "12px" }}>
      <Span style={avStyle(who ? who.key.length : 0, 52)}>{who?.ini ?? "?"}</Span>
      <Span style={{ flex: 1, minWidth: 0 }}>
        <Span style={{ display: "block", fontSize: "18px", fontWeight: 700 }}>{who?.n}</Span>
        <Span style={{ display: "block", fontSize: "14px", color: "#6B7385" }}>{who?.ph ? "+91 " + who.ph.slice(0, 5) + " " + who.ph.slice(5) : ""}</Span>
      </Span>
      <Btn onClick={() => set({ pinFor: null, pin: "", signStep: "id" })} style={{ height: "40px", padding: "0 4px", border: "none", background: "transparent", color: "#5223E0", fontSize: "15px", fontWeight: 600, cursor: "pointer" }}>{T.change}</Btn>
    </Div>
  );
  return (
    <Div style={{ flex: 1, display: "flex", flexDirection: "column", minHeight: 0, background: "#FFFFFF" }}>
      <Div style={{ flex: "none", display: "flex", alignItems: "center", gap: "8px", padding: "20px 24px 0 24px" }}>
        <Span style={{ width: "22px", height: "22px", background: "#6835FB", borderRadius: "6px", display: "flex", alignItems: "center", justifyContent: "center" }}><Span style={{ width: "8px", height: "8px", background: "#C6FF34", borderRadius: "2px" }} /></Span>
        <Span style={{ fontSize: "15px", fontWeight: 700, letterSpacing: "0.02em", color: "#1A1E28" }}>MAHEK ONE</Span>
        <Span style={{ fontSize: "15px", color: "#6B7385" }}>Factory</Span>
      </Div>

      {step === "lang" && (
        <Div style={{ flex: 1, display: "flex", flexDirection: "column", padding: "24px 20px 20px 20px", minHeight: 0 }}>
          <Div style={{ fontSize: "26px", lineHeight: "32px", fontWeight: 700 }}>Choose your language</Div>
          <Div style={{ fontSize: "17px", color: "#6B7385", marginTop: "4px" }}>भाषा चुनें · भाषा निवडा</Div>
          <Div style={{ display: "flex", flexDirection: "column", gap: "12px", marginTop: "22px" }}>
            {LG.map(([k, l, sh, sub]) => {
              const on = st.lang === k;
              return (
                <Btn key={k} onClick={() => set({ lang: k })} style={{ display: "flex", alignItems: "center", gap: "14px", width: "100%", height: "84px", padding: "0 16px", borderRadius: "18px", border: on ? "3px solid #6835FB" : "1.5px solid #DDE1E8", background: on ? "#F7F4FF" : "#FFFFFF", cursor: "pointer" }}>
                  <Span style={{ width: "52px", height: "52px", borderRadius: "14px", background: on ? "#6835FB" : "#F1ECFF", color: on ? "#FFFFFF" : "#5223E0", fontSize: "24px", fontWeight: 700, display: "flex", alignItems: "center", justifyContent: "center", flex: "none" }}>{sh}</Span>
                  <Span style={{ flex: 1, textAlign: "left" }}>
                    <Span style={{ display: "block", fontSize: "22px", fontWeight: 700 }}>{l}</Span>
                    <Span style={{ display: "block", fontSize: "14px", color: "#6B7385" }}>{sub}</Span>
                  </Span>
                  <Span style={{ width: "24px", height: "24px", borderRadius: "50%", flex: "none", border: on ? "7px solid #6835FB" : "2px solid #C2C8D2", background: "#FFFFFF" }} />
                </Btn>
              );
            })}
          </Div>
          <Btn onClick={() => { save(null, "lang", st.lang); set({ signStep: "id" }); }} style={{ ...btn("p", 62), marginTop: "auto" }}>{T.next}</Btn>
        </Div>
      )}

      {step === "id" && (
        <Div style={{ flex: 1, display: "flex", flexDirection: "column", padding: "56px 24px 24px 24px", minHeight: 0 }}>
          <Div style={{ fontSize: "30px", lineHeight: "36px", fontWeight: 700, color: "#1A1E28" }}>{T.signIn}</Div>
          <Div style={{ fontSize: "16px", lineHeight: "23px", color: "#6B7385", marginTop: "6px" }}>{T.yourMobile}</Div>
          <Div style={{ display: "flex", alignItems: "center", gap: "12px", height: "64px", marginTop: "28px", padding: "0 16px", borderRadius: "14px", border: "1.5px solid " + (st.idErr ? "#B3261E" : "#C2C8D2"), background: "#FFFFFF" }}>
            <Span style={{ fontSize: "18px", fontWeight: 600, color: "#6B7385" }}>+91</Span>
            <Span style={{ width: "1px", height: "28px", background: "#DDE1E8" }} />
            <Input value={p} onChange={(e) => set({ phone: String(e.target.value).replace(/\D/g, "").slice(0, 10), idErr: "" })} onKeyDown={(e) => e.key === "Enter" && void idNext()} inputMode="numeric" autoComplete="tel" maxLength={10} placeholder="98502 20231" aria-label={T.yourMobile} style={{ flex: 1, minWidth: 0, height: "100%", border: "none", outline: "none", background: "transparent", fontSize: "24px", fontWeight: 600, letterSpacing: "0.03em", color: "#1A1E28" }} />
          </Div>
          {st.idErr && <Div style={{ fontSize: "15px", lineHeight: "21px", color: "#B3261E", fontWeight: 600, marginTop: "10px" }}>{st.idErr}</Div>}
          <Btn onClick={() => void idNext()} style={{ ...btn(ok10 && !st.busy ? "p" : "off", 58), marginTop: "16px" }}>{st.busy ? T.sending : T.cont}</Btn>
          <Btn onClick={() => openScan("badge")} style={{ height: "48px", marginTop: "8px", border: "none", background: "transparent", color: "#5223E0", fontSize: "16px", fontWeight: 600, display: "flex", alignItems: "center", justifyContent: "center", gap: "8px", cursor: "pointer" }}>{ic("badge", 24)}{T.scanBadge}</Btn>
          <Btn onClick={() => set({ signStep: "lang" })} style={{ marginTop: "auto", height: "40px", border: "none", background: "transparent", color: "#6B7385", fontSize: "14px", fontWeight: 600, display: "flex", alignItems: "center", justifyContent: "center", gap: "6px", cursor: "pointer" }}>{ic("globe", 18)}{T.language} · {LG.find((x) => x[0] === st.lang)?.[1]}</Btn>
        </Div>
      )}

      {step === "otp" && (
        <Div style={{ flex: 1, display: "flex", flexDirection: "column", padding: "28px 24px 20px 24px", minHeight: 0 }}>
          <Btn onClick={() => set({ signStep: who?.hasPin && !who.pinLocked ? "pin" : "id", otpErr: "" })} style={{ alignSelf: "flex-start", height: "40px", padding: "0 8px 0 0", border: "none", background: "transparent", color: "#5223E0", fontSize: "15px", fontWeight: 600, display: "flex", alignItems: "center", gap: "4px", cursor: "pointer" }}>{ic("back", 24)}{T.back}</Btn>
          <Div style={{ fontSize: "26px", lineHeight: "32px", fontWeight: 700, marginTop: "20px" }}>{T.smsCode}</Div>
          {who?.pinLocked && <Div style={{ fontSize: "15px", lineHeight: "21px", fontWeight: 600, color: "#B3261E", background: "#FCEEEE", borderRadius: "12px", padding: "10px 12px", marginTop: "10px" }}>{T.pinLocked}</Div>}
          <Div style={{ fontSize: "16px", lineHeight: "23px", color: "#6B7385", marginTop: "6px" }}>
            {(st.otpTo ? "We sent a 6-digit code to " + st.otpTo + "." : "We are sending a 6-digit code to your phone.") + (who?.hasPin ? " You will set a new PIN after this." : " You will choose your PIN after this.")}
          </Div>
          <Input value={st.otp} onChange={(e) => { const q = String(e.target.value).replace(/\D/g, "").slice(0, 6); set({ otp: q, otpErr: "" }); if (q.length === 6) void tryOtp(q); }} inputMode="numeric" autoComplete="one-time-code" maxLength={6} autoFocus placeholder="______" aria-label={T.smsCode} style={{ ...pinBox(!!st.otpErr, "24px"), letterSpacing: "0.4em" }} />
          {st.otpErr && <Div style={{ fontSize: "15px", lineHeight: "21px", fontWeight: 600, color: "#B3261E", marginTop: "10px" }}>{st.otpErr}</Div>}
          <Btn onClick={() => void tryOtp(st.otp)} style={{ ...btn(st.otp.length === 6 && !st.busy ? "p" : "off", 58), marginTop: "16px" }}>{T.cont}</Btn>
          <Btn onClick={() => void sendCode()} style={{ alignSelf: "center", marginTop: "8px", height: "44px", border: "none", background: "transparent", color: st.otpT > 0 ? "#9BA3B2" : "#5223E0", fontSize: "15px", fontWeight: 700, cursor: st.otpT > 0 ? "default" : "pointer" }}>{st.otpT > 0 ? T.resendIn + " 0:" + String(st.otpT).padStart(2, "0") : T.resend}</Btn>
        </Div>
      )}

      {step === "pin" && (
        <Div style={{ flex: 1, display: "flex", flexDirection: "column", padding: "28px 24px 20px 24px", minHeight: 0 }}>
          {head}
          <Div style={{ fontSize: "26px", lineHeight: "32px", fontWeight: 700, marginTop: "32px" }}>{T.enterPin}</Div>
          <Input type="password" value={st.pin} onChange={(e) => { const q = String(e.target.value).replace(/\D/g, "").slice(0, 4); set({ pin: q, pinErr: "" }); if (q.length === 4) void tryPin(q); }} inputMode="numeric" autoComplete="current-password" maxLength={4} autoFocus placeholder="••••" aria-label={T.enterPin} style={pinBox(!!st.pinErr, "18px")} />
          <Div style={{ minHeight: "22px", marginTop: "10px", fontSize: "15px", fontWeight: 600, color: "#B3261E" }}>{st.pinErr}</Div>
          <Btn onClick={() => void sendCode(true)} style={{ alignSelf: "flex-start", height: "40px", padding: 0, border: "none", background: "transparent", color: "#5223E0", fontSize: "15px", fontWeight: 600, cursor: "pointer" }}>{T.forgotPin}</Btn>
          <Btn onClick={() => void tryPin(st.pin)} style={{ ...btn(st.pin.length === 4 && !st.busy ? "p" : "off", 58), marginTop: "16px" }}>{T.signIn}</Btn>
          <Div style={{ flex: 1 }} />
        </Div>
      )}

      {step === "newpin" && (
        <Div style={{ flex: 1, display: "flex", flexDirection: "column", padding: "28px 24px 20px 24px", minHeight: 0 }}>
          <Div style={{ display: "flex", alignItems: "center", gap: "12px" }}>
            <Span style={avStyle(st.me ? st.me.key.length : 0, 52)}>{st.me?.ini}</Span>
            <Span style={{ flex: 1, minWidth: 0 }}><Span style={{ display: "block", fontSize: "18px", fontWeight: 700 }}>{st.me?.n}</Span></Span>
          </Div>
          <Div style={{ fontSize: "26px", lineHeight: "32px", fontWeight: 700, marginTop: "32px" }}>{st.newPin1 ? "Type the same PIN again" : "Choose a new PIN"}</Div>
          <Div style={{ fontSize: "16px", lineHeight: "23px", color: "#6B7385", marginTop: "6px" }}>4 numbers. You will type it every time you sign in.</Div>
          <Input key={st.newPin1 ? "again" : "first"} type="password" value={st.newPin} onChange={(e) => { const q = String(e.target.value).replace(/\D/g, "").slice(0, 4); set({ newPin: q, pinErr: "" }); if (q.length === 4) void tryNewPin(q); }} inputMode="numeric" autoComplete="new-password" maxLength={4} autoFocus placeholder="••••" aria-label="New PIN" style={pinBox(!!st.pinErr, "18px")} />
          <Div style={{ minHeight: "22px", marginTop: "10px", fontSize: "15px", fontWeight: 600, color: "#B3261E" }}>{st.pinErr}</Div>
          <Btn onClick={() => void tryNewPin(st.newPin)} style={{ ...btn(st.newPin.length === 4 && !st.busy ? "p" : "off", 58), marginTop: "16px" }}>{T.cont}</Btn>
          <Div style={{ flex: 1 }} />
        </Div>
      )}
    </Div>
  );
}

export const SignInScreen = () => <Old draw={renderSignin} />;
