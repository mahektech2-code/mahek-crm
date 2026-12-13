import type { ReactNode } from "react";
import { StyleSheet, View, type StyleProp, type ViewStyle } from "react-native";
import type { Lang } from "@/lib/factory/i18n";
import { ic } from "../art";
import { words } from "../logic/floor";
import { openScan } from "../logic/scan";
import { idNext, sendCode, tryNewPin, tryOtp, tryPin } from "../logic/session";
import { save } from "../model";
import { get, set, useApp } from "../state/store";
import { Avatar, Button, C, Field, Press, Row, Txt, ui } from "../ui";

/** Each language: its code, its own name, its letter, and its name in English. */
const LANGS: [Lang, string, string, string][] = [["en", "English", "A", "Default"], ["hi", "हिन्दी", "हि", "Hindi"], ["mr", "मराठी", "म", "Marathi"]];

const digits = (v: string, most: number) => v.replace(/\D/g, "").slice(0, most);

/* ------------------------------------------------------------ parts */

/** Words that are pressed, with no box round them. */
function Link({ label, onPress, icon, h = 40, s = 15, w = 600, c = C.violetInk, style }: { label: string; onPress: () => void; icon?: string; h?: number; s?: number; w?: 600 | 700; c?: string; style?: StyleProp<ViewStyle> }) {
  return (
    <Press onPress={onPress} style={[ui.row, st.link, { height: h }, style]}>
      {icon ? ic(icon, 24, c) : null}
      <Txt s={s} w={w} c={c} center style={ui.shrink}>{label}</Txt>
    </Press>
  );
}

const Title = ({ children, style }: { children: ReactNode; style?: { marginTop: number } }) => <Txt s={26} lh={32} w={700} style={style}>{children}</Txt>;
const Says = ({ children }: { children: ReactNode }) => <Txt lh={23} c={C.mute} style={{ marginTop: 6 }}>{children}</Txt>;
/** Keeps its line when there is nothing wrong, so the buttons do not jump. */
const PinError = ({ children }: { children: string }) => <Txt s={15} w={600} c={C.red} style={st.pinErr}>{children}</Txt>;
const edge = (bad: boolean) => ({ borderColor: bad ? C.red : C.grey });

function Who({ at, ini, name, children }: { at: number; ini?: string; name?: string; children?: ReactNode }) {
  return (
    <Row gap={12}>
      <Avatar at={at} ini={ini ?? ""} size={52} />
      <View style={ui.grow}>
        <Txt s={18} w={700}>{name}</Txt>
        {children}
      </View>
    </Row>
  );
}

/* ------------------------------------------------------------ the steps */

function LanguageStep() {
  const { lang } = useApp((s) => ({ lang: s.lang }));
  return (
    <View style={[ui.fill, st.lang]}>
      <Title>Choose your language</Title>
      <Txt s={17} c={C.mute} style={{ marginTop: 4 }}>भाषा चुनें · भाषा निवडा</Txt>
      <View style={{ gap: 12, marginTop: 22 }}>
        {LANGS.map(([k, name, letter, sub]) => {
          const on = lang === k;
          return (
            <Press key={k} touch="pick" selected={on} onPress={() => set({ lang: k })} style={[ui.row, st.langRow, on && st.langOn]}>
              <View style={[ui.middle, st.letter, { backgroundColor: on ? C.violet : C.violetTint }]}>
                <Txt s={24} w={700} c={on ? C.white : C.violetInk} center>{letter}</Txt>
              </View>
              <View style={ui.grow}>
                <Txt s={22} w={700}>{name}</Txt>
                <Txt s={14} c={C.mute}>{sub}</Txt>
              </View>
              <View style={[st.radio, on && st.radioOn]} />
            </Press>
          );
        })}
      </View>
      <Button h={62} label={words().next} style={{ marginTop: "auto" }} onPress={() => { save(null, "lang", lang); set({ signStep: "id" }); }} />
    </View>
  );
}

function PhoneStep() {
  const { phone, idErr, busy, lang } = useApp((s) => ({ phone: s.phone, idErr: s.idErr, busy: s.busy, lang: s.lang }));
  const T = words();
  return (
    <View style={[ui.fill, st.phone]}>
      <Txt s={30} lh={36} w={700}>{T.signIn}</Txt>
      <Says>{T.yourMobile}</Says>
      <Row gap={12} style={[st.phoneBox, edge(!!idErr)]}>
        <Txt s={18} w={600} c={C.mute}>+91</Txt>
        <View style={st.rule} />
        <Field kind="phone" value={phone} onChange={(v) => set({ phone: digits(v, 10), idErr: "" })} onEnter={() => void idNext()} maxLength={10} placeholder="98502 20231" label={T.yourMobile} style={st.phoneField} />
      </Row>
      {!!idErr && <Txt s={15} lh={21} w={600} c={C.red} style={{ marginTop: 10 }}>{idErr}</Txt>}
      <Button kind={phone.length === 10 && !busy ? "p" : "off"} h={58} label={busy ? T.sending : T.cont} onPress={() => void idNext()} style={{ marginTop: 16 }} />
      <Link icon="badge" label={T.scanBadge} h={48} s={16} onPress={() => openScan("badge")} style={{ marginTop: 8, gap: 8 }} />
      <Press onPress={() => set({ signStep: "lang" })} style={[ui.row, st.link, { height: 40, gap: 6, marginTop: "auto" }]}>
        {ic("globe", 18, C.mute)}
        {/* Three pieces, not one line: the gap falls between them. */}
        {[T.language, " · ", LANGS.find((x) => x[0] === lang)?.[1]].map((t, i) => <Txt key={i} s={14} w={600} c={C.mute} center style={ui.shrink}>{t}</Txt>)}
      </Press>
    </View>
  );
}

/** Counts down by itself, so a second passing does not draw the code being typed. */
function Resend() {
  const { left } = useApp((s) => ({ left: s.otpT, lang: s.lang }));
  const T = words(), wait = left > 0;
  return <Link label={wait ? T.resendIn + " 0:" + String(left).padStart(2, "0") : T.resend} h={44} w={700} c={wait ? C.faint : C.violetInk} onPress={() => void sendCode()} style={{ alignSelf: "center", marginTop: 8 }} />;
}

function CodeStep() {
  const { who, otp, otpErr, otpTo, busy } = useApp((s) => ({ who: s.pinFor, otp: s.otp, otpErr: s.otpErr, otpTo: s.otpTo, busy: s.busy, lang: s.lang }));
  const T = words();
  const typed = (v: string) => {
    const q = digits(v, 6);
    set({ otp: q, otpErr: "" });
    if (q.length === 6) void tryOtp(q);
  };
  return (
    <View style={[ui.fill, st.step]}>
      <Link icon="back" label={T.back} onPress={() => set({ signStep: who?.hasPin && !who.pinLocked ? "pin" : "id", otpErr: "" })} style={{ alignSelf: "flex-start", gap: 4, paddingRight: 8 }} />
      <Title style={{ marginTop: 20 }}>{T.smsCode}</Title>
      {who?.pinLocked && <Txt s={15} lh={21} w={600} c={C.red} style={st.locked}>{T.pinLocked}</Txt>}
      <Says>{(otpTo ? "We sent a 6-digit code to " + otpTo + "." : "We are sending a 6-digit code to your phone.") + (who?.hasPin ? " You will set a new PIN after this." : " You will choose your PIN after this.")}</Says>
      <Field kind="code" value={otp} onChange={typed} maxLength={6} autoFocus placeholder="______" label={T.smsCode} style={[st.pin, { marginTop: 24, letterSpacing: 11.2 }, edge(!!otpErr)]} />
      {!!otpErr && <Txt s={15} lh={21} w={600} c={C.red} style={{ marginTop: 10 }}>{otpErr}</Txt>}
      <Button kind={otp.length === 6 && !busy ? "p" : "off"} h={58} label={T.cont} onPress={() => void tryOtp(otp)} style={{ marginTop: 16 }} />
      <Resend />
    </View>
  );
}

function PinStep() {
  const { who, pin, pinErr, busy } = useApp((s) => ({ who: s.pinFor, pin: s.pin, pinErr: s.pinErr, busy: s.busy, lang: s.lang }));
  const T = words();
  const typed = (v: string) => {
    const q = digits(v, 4);
    set({ pin: q, pinErr: "" });
    if (q.length === 4) void tryPin(q);
  };
  return (
    <View style={[ui.fill, st.step]}>
      <Row gap={12}>
        <View style={ui.grow}>
          <Who at={who ? who.key.length : 0} ini={who?.ini ?? "?"} name={who?.n}>
            <Txt s={14} c={C.mute}>{who?.ph ? "+91 " + who.ph.slice(0, 5) + " " + who.ph.slice(5) : ""}</Txt>
          </Who>
        </View>
        <Link label={T.change} onPress={() => set({ pinFor: null, pin: "", signStep: "id" })} style={{ paddingHorizontal: 4 }} />
      </Row>
      <Title style={{ marginTop: 32 }}>{T.enterPin}</Title>
      <Field kind="secret" value={pin} onChange={typed} maxLength={4} autoFocus placeholder="••••" label={T.enterPin} style={[st.pin, edge(!!pinErr)]} />
      <PinError>{pinErr}</PinError>
      <Link label={T.forgotPin} onPress={() => void sendCode(true)} style={{ alignSelf: "flex-start" }} />
      <Button kind={pin.length === 4 && !busy ? "p" : "off"} h={58} label={T.signIn} onPress={() => void tryPin(pin)} style={{ marginTop: 16 }} />
    </View>
  );
}

/** A new PIN, typed twice. Also opened from Settings, so there is somebody signed in. */
function NewPinStep() {
  const { me, again, pin, pinErr, busy } = useApp((s) => ({ me: s.me, again: !!s.newPin1, pin: s.newPin, pinErr: s.pinErr, busy: s.busy, lang: s.lang }));
  const typed = (v: string) => {
    const q = digits(v, 4);
    set({ newPin: q, pinErr: "" });
    if (q.length === 4) void tryNewPin(q);
  };
  return (
    <View style={[ui.fill, st.step]}>
      <Who at={me ? me.key.length : 0} ini={me?.ini} name={me?.n} />
      <Title style={{ marginTop: 32 }}>{again ? "Type the same PIN again" : "Choose a new PIN"}</Title>
      <Says>4 numbers. You will type it every time you sign in.</Says>
      <Field key={again ? "again" : "first"} kind="secret" value={pin} onChange={typed} maxLength={4} autoFocus placeholder="••••" label="New PIN" style={[st.pin, edge(!!pinErr)]} />
      <PinError>{pinErr}</PinError>
      <Button kind={pin.length === 4 && !busy ? "p" : "off"} h={58} label={words().cont} onPress={() => void tryNewPin(get().newPin)} style={{ marginTop: 16 }} />
    </View>
  );
}

const STEPS = { lang: LanguageStep, id: PhoneStep, otp: CodeStep, pin: PinStep, newpin: NewPinStep };

export function SignInScreen() {
  const { step } = useApp((s) => ({ step: s.signStep }));
  const Step = STEPS[step];
  return (
    <View style={[ui.fill, { backgroundColor: C.white }]}>
      <Row gap={8} style={st.brand}>
        <View style={[ui.middle, st.mark]}><View style={st.dot} /></View>
        <Txt s={15} w={700} ls={0.3}>MAHEK ONE</Txt>
        <Txt s={15} c={C.mute}>Factory</Txt>
      </Row>
      <Step />
    </View>
  );
}

const st = StyleSheet.create({
  brand: { flexShrink: 0, paddingTop: 20, paddingHorizontal: 24 },
  mark: { width: 22, height: 22, borderRadius: 6, backgroundColor: C.violet },
  dot: { width: 8, height: 8, borderRadius: 2, backgroundColor: C.lime },
  lang: { paddingTop: 24, paddingHorizontal: 20, paddingBottom: 20 },
  langRow: { gap: 14, width: "100%", height: 84, paddingHorizontal: 16, borderRadius: 18, borderWidth: 1.5, borderColor: C.line, backgroundColor: C.white },
  langOn: { borderWidth: 3, borderColor: C.violet, backgroundColor: C.violetTint2 },
  letter: { width: 52, height: 52, borderRadius: 14 },
  radio: { width: 24, height: 24, borderRadius: 12, flexShrink: 0, borderWidth: 2, borderColor: C.grey, backgroundColor: C.white },
  radioOn: { borderWidth: 7, borderColor: C.violet },
  phone: { paddingTop: 56, paddingHorizontal: 24, paddingBottom: 24 },
  phoneBox: { height: 64, marginTop: 28, paddingHorizontal: 16, borderRadius: 14, borderWidth: 1.5, backgroundColor: C.white },
  rule: { width: 1, height: 28, backgroundColor: C.line },
  phoneField: { flex: 1, minWidth: 0, height: "100%", fontSize: 24, fontWeight: "600", letterSpacing: 0.72 },
  link: { justifyContent: "center" },
  step: { paddingTop: 28, paddingHorizontal: 24, paddingBottom: 20 },
  pin: { width: "100%", height: 64, marginTop: 18, paddingHorizontal: 16, borderRadius: 14, borderWidth: 1.5, backgroundColor: C.white, fontSize: 28, fontWeight: "700", letterSpacing: 14 },
  pinErr: { minHeight: 22, marginTop: 10 },
  locked: { marginTop: 10, paddingVertical: 10, paddingHorizontal: 12, borderRadius: 12, backgroundColor: "#FCEEEE", overflow: "hidden" },
});
