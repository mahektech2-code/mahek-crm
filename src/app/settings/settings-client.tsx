"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { ChangePasswordDialog } from "@/components/shell/change-password-dialog";
import { Modal } from "@/components/ui/modal";
import { Button, cx } from "@/components/ui/primitives";
import { useToast } from "@/components/ui/toast";
import {
  confirmTwoFactorSetup,
  newTwoFactorCodes,
  startTwoFactorSetup,
  turnOffTwoFactor,
  type SetupStart,
} from "@/lib/actions/two-factor";
import { Row, Section } from "./parts";

export function ChangePasswordButton() {
  // Counted, so each opening is a fresh dialog. See AccountMenu, where this lived.
  const [open, setOpen] = React.useState(0);
  return (
    <>
      <Button variant="secondary" onClick={() => setOpen((n) => n + 1)}>
        Change password
      </Button>
      {open ? <ChangePasswordDialog key={open} onClose={() => setOpen(0)} /> : null}
    </>
  );
}

type Status = { since: string; lastUsed: string | null; codesLeft: number };
type Dialog =
  | { at: "prove"; goal: "phone" | "codes" | "off" }
  | { at: "scan"; setup: SetupStart }
  | { at: "codes"; codes: string[]; first: boolean };

const PROVE = {
  phone: { title: "Change phone", body: "Type the code from the phone that is connected now. Lost it? A recovery code works too.", go: "Continue" },
  codes: { title: "Get new recovery codes", body: "Type the code from your authenticator app. Your old recovery codes stop working.", go: "Get new codes" },
  off: {
    title: "Turn off 2FA",
    body: "Type the code from your authenticator app, or a recovery code. After that, your password or OTP alone signs you in.",
    go: "Turn off 2FA",
  },
} as const;

export function TwoFactorSection({ status, ready }: { status: Status | null; ready: boolean }) {
  const router = useRouter();
  const { push } = useToast();
  const [dialog, setDialog] = React.useState<Dialog | null>(null);
  const [busy, setBusy] = React.useState(false);

  function close() {
    setDialog(null);
    router.refresh();
  }

  async function begin() {
    setBusy(true);
    try {
      const r = await startTwoFactorSetup();
      if (r.ok) setDialog({ at: "scan", setup: r.data });
      else push(r.error);
    } finally {
      setBusy(false);
    }
  }

  /** Answers with what went wrong, or null once it has moved on. */
  async function prove(goal: "phone" | "codes" | "off", proof: string): Promise<string | null> {
    if (goal === "phone") {
      const r = await startTwoFactorSetup(proof);
      if (!r.ok) return r.error;
      setDialog({ at: "scan", setup: r.data });
    } else if (goal === "codes") {
      const r = await newTwoFactorCodes(proof);
      if (!r.ok) return r.error;
      setDialog({ at: "codes", codes: r.data.codes, first: false });
    } else {
      const r = await turnOffTwoFactor(proof);
      if (!r.ok) return r.error;
      push(r.message ?? "2FA is off.");
      close();
    }
    return null;
  }

  return (
    <Section
      title="Two-factor authentication (2FA)"
      badge={
        <span
          className={cx(
            "inline-flex h-6 items-center rounded-full px-2.5 text-xs font-semibold",
            status ? "bg-success-soft text-success" : "bg-divider text-body",
          )}
        >
          {status ? "On" : "Off"}
        </span>
      }
    >
      {status ? (
        <>
          <Row
            title="Authenticator app"
            sub={`Connected ${status.since}. ${status.lastUsed ? `Last used ${status.lastUsed}.` : "Not used to sign in yet."}`}
          >
            <Button variant="secondary" onClick={() => setDialog({ at: "prove", goal: "phone" })}>
              Change phone
            </Button>
            <Button variant="secondary" className="text-danger" onClick={() => setDialog({ at: "prove", goal: "off" })}>
              Turn off
            </Button>
          </Row>
          <Row title="Recovery codes" sub={`${status.codesLeft} of 8 left. Each one signs you in once if you lose your phone.`}>
            <Button variant="secondary" onClick={() => setDialog({ at: "prove", goal: "codes" })}>
              Get new codes
            </Button>
          </Row>
        </>
      ) : (
        <Row title="Authenticator app" sub="After your password or OTP, we also ask for a 6-digit code from an app on your phone.">
          <Button
            variant="primary"
            disabled={busy || !ready}
            title={ready ? undefined : "This server has no key to keep 2FA under yet. Tell your administrator."}
            onClick={() => void begin()}
          >
            {busy ? "One moment…" : "Set up 2FA"}
          </Button>
        </Row>
      )}

      {dialog?.at === "prove" ? (
        <ProveDialog key={dialog.goal} {...PROVE[dialog.goal]} danger={dialog.goal === "off"} onClose={close} onSubmit={(c) => prove(dialog.goal, c)} />
      ) : dialog?.at === "scan" ? (
        <ScanDialog setup={dialog.setup} onClose={close} onDone={(codes) => setDialog({ at: "codes", codes, first: true })} />
      ) : dialog?.at === "codes" ? (
        <CodesDialog codes={dialog.codes} first={dialog.first} onClose={close} />
      ) : null}
    </Section>
  );
}

/** One code box, its error under it, and the button that sends it. */
function useCodeForm(onSubmit: (code: string) => Promise<string | null>) {
  const [code, setCode] = React.useState("");
  const [error, setError] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);
  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const wrong = await onSubmit(code);
      if (wrong) setError(wrong);
    } catch {
      setError("That did not go through. Check your internet and try again.");
    } finally {
      setBusy(false);
    }
  }
  return { code, setCode, error, busy, submit };
}

const FIELD =
  "h-12 w-full rounded-[6px] border bg-surface px-3.5 text-xl font-medium text-ink outline-none placeholder:text-line-strong focus:border-brand";

function ProveDialog({
  title,
  body,
  go,
  danger,
  onClose,
  onSubmit,
}: {
  title: string;
  body: string;
  go: string;
  danger: boolean;
  onClose: () => void;
  onSubmit: (code: string) => Promise<string | null>;
}) {
  const f = useCodeForm(onSubmit);
  const ready = f.code.replace(/[\s-]/g, "").length >= 6;
  return (
    <Modal open onClose={onClose} title={title} width={440}>
      <form onSubmit={(e) => void f.submit(e)}>
        <p className="text-sm leading-[21px] text-body">{body}</p>
        <label className="mt-4 block">
          <span className="mb-1 block text-xs font-medium tracking-[0.04em] text-muted uppercase">Code</span>
          <input
            autoFocus
            autoComplete="one-time-code"
            value={f.code}
            maxLength={12}
            onChange={(e) => f.setCode(e.target.value.toUpperCase())}
            className={cx(FIELD, "tracking-[0.12em]", f.error ? "border-danger" : "border-line")}
          />
        </label>
        {f.error ? <p role="alert" className="mt-1.5 text-[13px] text-danger">{f.error}</p> : null}
        <div className="mt-5 flex justify-end gap-2.5">
          <Button type="button" variant="secondary" onClick={onClose}>
            {danger ? "Keep it on" : "Cancel"}
          </Button>
          <Button type="submit" variant={danger ? "danger" : "primary"} disabled={f.busy || !ready} title={ready ? undefined : "Type the code first"}>
            {f.busy ? "Checking…" : go}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

function ScanDialog({ setup, onClose, onDone }: { setup: SetupStart; onClose: () => void; onDone: (codes: string[]) => void }) {
  const f = useCodeForm(async (code) => {
    const r = await confirmTwoFactorSetup(code);
    if (!r.ok) return r.error;
    onDone(r.data.codes);
    return null;
  });
  const { size, path } = setup.qr;
  const ready = f.code.length === 6;
  return (
    <Modal open onClose={onClose} title="Set up 2FA" width={560}>
      <form onSubmit={(e) => void f.submit(e)}>
        <ol className="m-0 flex list-none flex-col gap-5 p-0">
          <Step n={1} title="Open an authenticator app on your phone">
            <p className="mt-0.5 text-sm leading-[21px] text-muted">
              Google Authenticator, Microsoft Authenticator or Authy. All are free.
            </p>
          </Step>
          <Step n={2} title="Scan this QR code with it">
            <div className="mt-2.5 flex flex-wrap items-center gap-5">
              {/* Four modules of white all round: a phone will not read a code without them. */}
              <svg
                role="img"
                aria-label="QR code for the authenticator app"
                width={176}
                height={176}
                viewBox={`-4 -4 ${size + 8} ${size + 8}`}
                shapeRendering="crispEdges"
                className="flex-none rounded-[6px] border border-line bg-white"
              >
                <path d={path} fill="#161616" />
              </svg>
              <div className="min-w-0 flex-[1_1_200px] text-sm leading-[21px] text-muted">
                Can&rsquo;t scan? Type this key into the app:
                <div className="mt-1.5 font-mono text-[14px] leading-6 font-medium text-ink">{setup.key}</div>
                <CopyButton text={setup.key.replace(/ /g, "")} label="Copy key" className="mt-2.5" />
              </div>
            </div>
          </Step>
          <Step n={3} title="Type the code the app shows">
            <input
              autoFocus
              aria-label="6-digit code"
              inputMode="numeric"
              autoComplete="one-time-code"
              placeholder="000000"
              value={f.code}
              onChange={(e) => f.setCode(e.target.value.replace(/\D/g, "").slice(0, 6))}
              className={cx(FIELD, "mt-2.5 max-w-[260px] tracking-[0.3em]", f.error ? "border-danger" : "border-line")}
            />
            {f.error ? <p role="alert" className="mt-1.5 text-[13px] text-danger">{f.error}</p> : null}
          </Step>
        </ol>
        <div className="mt-6 flex justify-end gap-2.5">
          <Button type="button" variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" disabled={f.busy || !ready} title={ready ? undefined : "Type the 6-digit code first"}>
            {f.busy ? "Checking…" : "Turn on 2FA"}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

function Step({ n, title, children }: { n: number; title: string; children: React.ReactNode }) {
  return (
    <li className="flex gap-3.5">
      <span className="flex h-6 w-6 flex-none items-center justify-center rounded-full bg-brand-soft text-[13px] font-bold text-brand-hover">{n}</span>
      <div className="min-w-0 flex-1">
        <div className="text-[15px] leading-6 font-medium text-ink">{title}</div>
        {children}
      </div>
    </li>
  );
}

/** Shown once and never again, so it closes only by saying they are saved. */
function CodesDialog({ codes, first, onClose }: { codes: string[]; first: boolean; onClose: () => void }) {
  const [saved, setSaved] = React.useState(false);
  const text = `MahekOne recovery codes\nEach one signs you in once.\n\n${codes.join("\n")}\n`;

  function download() {
    const url = URL.createObjectURL(new Blob([text], { type: "text/plain" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = "mahekone-recovery-codes.txt";
    a.click();
    URL.revokeObjectURL(url);
  }

  function print() {
    const w = window.open("", "_blank", "width=480,height=560");
    if (!w) return;
    const pre = w.document.createElement("pre");
    pre.style.font = "18px/1.7 monospace";
    pre.textContent = text;
    w.document.body.append(pre);
    w.print();
    w.close();
  }

  return (
    <Modal open onClose={() => (saved ? onClose() : undefined)} title={first ? "2FA is on" : "Your new recovery codes"} width={520}>
      <p className="text-[15px] leading-[23px] text-body">
        Save these recovery codes. If you lose your phone, one of them signs you in instead. Each works once, and we won&rsquo;t show them again.
      </p>
      <div className="mt-4 grid grid-cols-2 gap-x-6 gap-y-2.5 rounded-[6px] border border-line bg-canvas px-6 py-4 font-mono text-base font-medium text-ink">
        {codes.map((c) => (
          <span key={c}>{c}</span>
        ))}
      </div>
      <div className="mt-3 flex flex-wrap gap-2.5">
        <CopyButton text={codes.join("\n")} label="Copy" />
        <Button variant="secondary" onClick={download}>
          Download
        </Button>
        <Button variant="secondary" onClick={print}>
          Print
        </Button>
      </div>
      <div className="mt-4 flex items-center justify-between gap-3">
        <label className="flex cursor-pointer items-center gap-2.5 text-[15px] text-ink">
          <input type="checkbox" checked={saved} onChange={(e) => setSaved(e.target.checked)} className="h-[17px] w-[17px] accent-[#6835FB]" />
          I have saved these codes
        </label>
        <Button variant="primary" disabled={!saved} title={saved ? undefined : "Tick that you have saved the codes"} onClick={onClose}>
          Done
        </Button>
      </div>
    </Modal>
  );
}

function CopyButton({ text, label, className }: { text: string; label: string; className?: string }) {
  const [said, setSaid] = React.useState(label);
  return (
    <Button
      type="button"
      variant="secondary"
      className={className}
      onClick={() =>
        void navigator.clipboard.writeText(text).then(
          () => setSaid("Copied"),
          () => setSaid("Could not copy"),
        )
      }
    >
      {said}
    </Button>
  );
}
