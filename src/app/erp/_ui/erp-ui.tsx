"use client";

import { resultError } from "./use-act";
import { Fragment, createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Button, Callout, cx, SectionLabel, Td, Th, Tr, buttonClass } from "@/components/ui/primitives";
import { labelClass, LinkButton } from "./look";
import { ConfirmDialog, Modal } from "@/components/ui/overlays";
import { DialogBody, DialogTitle, DialogFooter, DialogHeader, ErpDialog, StepBar } from "./dialog";
import { pageOfError, planPages, plural } from "./form-pages";
import { useToast } from "@/components/ui/toast";
import type { ActionSpec, BulkSpec, FieldSpec, FormSpec, PromptSpec, ToolResult, ToolSpec } from "@/lib/erp/ui";
import { gracePreviewLines, typedMinutes } from "@/lib/hrms/grace";
import { fd, fillOf, refillOf, impactPart, inr, inrRate, resolveField, whenHolds } from "@/lib/erp/ui";
import { runCalc } from "@/lib/erp/calc";
import "@/lib/erp/calcs";
import type { Result } from "@/lib/result";
import { Field, PhotoTile } from "./field";
import { checkField, optsFor } from "./form-check";
import { GrnDialog } from "./grn-dialog";
import { GrnReview } from "./grn-review";
import { grnReview } from "@/lib/erp/engines/grn-review";
import { ShareDialog } from "./share-dialog";
import { ImpactDialog } from "@/components/ui/impact-dialog";
import { IMPACT_FIELD } from "@/lib/impact/types";
import { impactBatchKey } from "@/lib/impact/batch-key";
import { CardGrid } from "@/components/ui/card-grid";
import { LineTable } from "./line-table";
import { ErpVoice } from "./voice";
import { ERP_KIT, KitContext, safeKit, useKit, type ScreenKit } from "./kit";
import { formSub, promptSub } from "./quiet-copy";
import { DuplicateDialog } from "@/components/orders/duplicate-dialog";
import { reportSameOrderAction } from "@/lib/actions/order-duplicate";
import type { DuplicateFound } from "@/lib/erp/order-hub";
import { erpPartyLookalikes } from "@/lib/actions/erp";
import { usePartyConfirm } from "@/components/ui/use-party-confirm";

/* ---------------------------------------------------------------------------
 * The ERP's overlays, held once for the whole app: the form dialog, the prompt
 * dialog and the confirm dialog. Screens ask for them through `useErpUi()`.
 *
 * The prompt, the confirm and the toast are the CRM's own (`Modal`,
 * `ConfirmDialog`), because a confirmation that looks different in two apps of
 * one suite reads as two different kinds of question. The form is the ERP's
 * `ErpDialog` — a wide dialog of pages (`form-pages.ts`) — because an ERP
 * document runs to twenty fields and a line table, which no side drawer held.
 * ------------------------------------------------------------------------- */

type Confirm = { msg: string; fn: () => void };
type PromptState = { spec: PromptSpec; done: (v: Record<string, string>) => Promise<Result<unknown> | void> };

type Ui = {
  toast: (t: string, tone?: "info" | "error") => void;
  confirm: (msg: string, fn: () => void) => void;
  prompt: (spec: PromptSpec, done: (v: Record<string, string>) => Promise<Result<unknown> | void>) => void;
  openForm: (spec: FormSpec) => void;
  /** Opens a form the server has to build: the window now, its fields when they land. */
  askForm: (label: string, ask: () => Promise<Result<FormSpec>>, shape?: (f: FormSpec) => FormSpec) => void;
  /** Runs a record action: confirm → prompt/form → server → toast → refresh. */
  act: (screen: string, a: ActionSpec, recordId: string, after?: () => void) => void;
  bulk: (screen: string, b: BulkSpec, ids: string[], after?: () => void) => void;
  /** Runs a header tool: confirm → prompt → server → toast, and its dialog if it answered with one. */
  tool: (screen: string, t: ToolSpec) => void;
};

const Ctx = createContext<Ui | null>(null);

export function useErpUi(): Ui {
  const u = useContext(Ctx);
  if (!u) throw new Error("useErpUi outside ErpUiProvider");
  return u;
}

export function ErpUiProvider({
  children,
  voice = false,
  kit: rawKit = ERP_KIT,
}: {
  children: React.ReactNode;
  voice?: boolean;
  /** The app whose server actions, uploads and vocabulary the screens use. The ERP's unless another app says so. */
  kit?: ScreenKit;
}) {
  // The provider calls its kit directly too, so it gets the throw-safe one.
  const kit = safeKit(rawKit);
  const router = useRouter();
  /* A save that revalidated came back with the page already redrawn (`ScreenKit.revalidates`): asking
     again drew the whole page twice per click. Only an app whose actions do not revalidate refreshes. */
  const redraw = useCallback(() => {
    if (!kit.revalidates) router.refresh();
  }, [kit, router]);
  const { push } = useToast();
  const [confirmState, setConfirmState] = useState<Confirm | null>(null);
  const [promptState, setPromptState] = useState<PromptState | null>(null);
  const [form, setForm] = useState<FormSpec | null>(null);
  const [formKey, setFormKey] = useState(0);
  const [resultDialog, setResultDialog] = useState<{ screen: string; d: NonNullable<ToolResult["dialog"]> } | null>(null);
  const [share, setShare] = useState<{ screen: string; a: ActionSpec; recordId: string; after?: () => void; key: number } | null>(null);
  /* A record action or a bulk act over a selection: the modal asks about one
     record (a selection is one, by its batch key) and `run` sends the act.
     Where a prompt asked for a reason first, `run` carries those values too —
     the reason is part of what is being confirmed. */
  const [impact, setImpact] = useState<{
    kind: string;
    id: string;
    label: string;
    run: (values: Record<string, string>) => Promise<Result<unknown>>;
    screen?: string;
    after?: () => void;
    key: number;
  } | null>(null);

  const toast = useCallback((t: string, tone: "info" | "error" = "info") => push(t, tone), [push]);

  const confirm = useCallback((msg: string, fn: () => void) => setConfirmState({ msg, fn }), []);
  const prompt = useCallback(
    (spec: PromptSpec, done: PromptState["done"]) => setPromptState({ spec, done }),
    [],
  );
  const openForm = useCallback((spec: FormSpec) => {
    setForm(spec);
    setFormKey((k) => k + 1);
  }, []);

  /* A FORM THAT HAS TO BE ASKED FOR OPENS ON THE PRESS. The window comes up at
     once and fills when the answer lands: a button that does nothing for a few
     seconds gets pressed again, and on a factory tablet nothing says it worked.
     Closing it before then drops the answer rather than opening over whatever
     the person has moved on to. */
  const [asking, setAsking] = useState<string | null>(null);
  const askNo = useRef(0);
  const cancelAsk = useCallback(() => {
    askNo.current += 1;
    setAsking(null);
  }, []);
  const askForm = useCallback(
    (label: string, ask: () => Promise<Result<FormSpec>>, shape?: (f: FormSpec) => FormSpec) => {
      const no = ++askNo.current;
      setAsking(label);
      void ask().then(
        (res) => {
          if (askNo.current !== no) return;
          setAsking(null);
          if (res.ok) openForm(shape ? shape(res.data) : res.data);
          else toast(res.error, "error");
        },
        () => {
          if (askNo.current !== no) return;
          setAsking(null);
          toast("That form could not be opened. Check the connection and try again.", "error");
        },
      );
    },
    [openForm, toast],
  );

  const finish = useCallback(
    (res: Result<unknown> | void, after?: () => void, screen?: string) => {
      if (!res) return;
      if (res.ok) {
        toast(res.message ?? "Saved");
        redraw();
        after?.();
        /* An action may answer like a tool does: "Send to vendor" hands back the PO written out. */
        const dialog = (res.data as ToolResult | undefined)?.dialog;
        if (dialog && screen) setResultDialog({ screen, d: dialog });
        /* …or send the person on: "Print labels" over a selection opens the sheet. */
        const navigate = (res.data as ToolResult | undefined)?.navigate;
        if (navigate) router.push(navigate);
      } else {
        toast(resultError(res), "error");
      }
    },
    [redraw, router, toast],
  );

  const act = useCallback(
    (screenOf: string, a: ActionSpec, recordOf: string, after?: () => void) => {
      if (a.why) return;
      /* Another screen's act on another record: a requirement's Receive goods is its PO's. */
      const screen = a.on?.screen ?? screenOf;
      const recordId = a.on?.id ?? recordOf;
      if (a.share) {
        setShare({ screen, a, recordId, after, key: Date.now() });
        return;
      }
      /* A delete that reaches other records says what moves with it, and asks
         for the name, instead of a bare "are you sure". Where the act also
         wants a reason, the reason is asked first — it is part of what is
         being confirmed — and travels with the confirmation. */
      if (a.impact) {
        const imp = a.impact;
        const open = (values?: Record<string, string>) => {
          /* The part of the record a prompt picked is part of what the report describes. */
          const id = imp.withValue && values ? impactPart(imp.id, values[imp.withValue]) : imp.id;
          const run = (v: Record<string, string>) => kit.runAction(screen, a.id, recordId, { ...values, ...v });
          setImpact({ kind: imp.kind, id, label: a.l, run, screen, after, key: Date.now() });
        };
        if (a.prompt) {
          prompt(a.prompt, async (values) => open(values));
          return;
        }
        open();
        return;
      }
      if (a.href) {
        router.push(a.href);
        return;
      }
      if (a.form) {
        openForm(a.form);
        return;
      }
      if (a.loadsForm) {
        askForm(a.l, () => kit.loadForm(screen, a.id, recordId));
        return;
      }
      const go = () => {
        if (a.prompt) {
          prompt(a.prompt, async (v) => {
            const res = await kit.runAction(screen, a.id, recordId, v);
            if (res.ok) finish(res, after, screen);
            return res;
          });
          return;
        }
        void kit.runAction(screen, a.id, recordId).then((res) => finish(res, after, screen));
      };
      if (a.confirm) confirm(a.confirm, go);
      else go();
    },
    [askForm, confirm, finish, kit, openForm, prompt, router],
  );

  const bulk = useCallback(
    (screen: string, b: BulkSpec, ids: string[], after?: () => void) => {
      /* The selection is one record to the impact modal, named by its batch
         key — the same spelling the bulk act checks the confirmation against. */
      if (b.impact) {
        const kind = b.impact.kind;
        const open = (values?: Record<string, string>) => {
          const run = (v: Record<string, string>) => kit.runBulk(screen, b.id, ids, { ...values, ...v });
          setImpact({ kind, id: impactBatchKey(ids), label: b.l, run, screen, after, key: Date.now() });
        };
        if (b.prompt) {
          prompt(b.prompt, async (values) => open(values));
          return;
        }
        open();
        return;
      }
      const go = () => {
        if (b.prompt) {
          const asked = b.prompt.preview ? { ...b.prompt, preview: { ...b.prompt.preview, ids } } : b.prompt;
          prompt(asked, async (v) => {
            const res = await kit.runBulk(screen, b.id, ids, v);
            if (res.ok) finish(res, after);
            return res;
          });
          return;
        }
        void kit.runBulk(screen, b.id, ids).then((res) => finish(res, after));
      };
      if (b.confirm) confirm(b.confirm, go);
      else go();
    },
    [confirm, finish, kit, prompt],
  );

  const tool = useCallback(
    (screen: string, t: ToolSpec) => {
      if (t.why) return;
      if (t.href) {
        router.push(t.href);
        return;
      }
      const run = kit.runTool;
      if (!run) return;
      const land = (res: Result<unknown>) => {
        if (!res.ok) {
          toast(res.error, "error");
          return;
        }
        const data = (res.data ?? {}) as ToolResult;
        if (res.message) toast(res.message);
        redraw();
        if (data.dialog) setResultDialog({ screen, d: data.dialog });
        if (data.navigate) router.push(data.navigate);
      };
      const go = () => {
        if (t.prompt) {
          prompt(t.prompt, async (v) => {
            const res = await run(screen, t.id, v);
            if (res.ok) land(res);
            return res;
          });
          return;
        }
        void run(screen, t.id).then(land);
      };
      if (t.confirm) confirm(t.confirm, go);
      else go();
    },
    [confirm, kit, prompt, redraw, router, toast],
  );

  return (
    <KitContext.Provider value={kit}>
    <ErpVoice.Provider value={voice}>
      <Ctx.Provider value={{ toast, confirm, prompt, openForm, askForm, act, bulk, tool }}>
        {children}
        {asking != null ? (
          <ErpDialog onClose={cancelAsk} label={asking}>
            <DialogHeader onClose={cancelAsk}>
              <DialogTitle>{asking}</DialogTitle>
            </DialogHeader>
            <DialogBody>
              <div role="status" aria-label="Opening the form" className="flex animate-pulse flex-col gap-4">
                {[0, 1, 2, 3, 4].map((n) => (
                  <div key={n} className="flex flex-col gap-1.5">
                    <span className="h-3 w-28 rounded bg-divider" />
                    <span className="h-9 w-full rounded bg-divider" />
                  </div>
                ))}
              </div>
            </DialogBody>
          </ErpDialog>
        ) : null}
        {form?.flow === "grn" ? (
          <GrnDialog
            key={formKey}
            spec={form}
            onClose={() => setForm(null)}
            onSaved={(msg) => {
              setForm(null);
              toast(msg);
              redraw();
            }}
          />
        ) : form ? (
          <FormDialog
            key={formKey}
            spec={form}
            onClose={() => setForm(null)}
            onSaved={(msg) => {
              setForm(null);
              toast(msg);
              redraw();
            }}
            confirm={confirm}
          />
        ) : null}
        {share?.a.share ? (
          <ShareDialog
            key={share.key}
            screen={share.screen}
            actionId={share.a.id}
            recordId={share.recordId}
            spec={share.a.share}
            onClose={() => setShare(null)}
            onDone={(msg) => {
              toast(msg);
              redraw();
              share.after?.();
            }}
          />
        ) : null}
        {impact ? (
          <ImpactDialog
            key={impact.key}
            kind={impact.kind}
            id={impact.id}
            confirmLabel={impact.label}
            onClose={() => setImpact(null)}
            onConfirm={async (confirmation) => {
              const res = await impact.run({ [IMPACT_FIELD]: JSON.stringify(confirmation) });
              if (res.ok) finish(res, impact.after, impact.screen);
              return res;
            }}
          />
        ) : null}
        {promptState ? (
          <PromptDialog key={promptState.spec.title} state={promptState} onClose={() => setPromptState(null)} />
        ) : null}
        {resultDialog ? (
          <ResultDialog
            d={resultDialog.d}
            onClose={() => setResultDialog(null)}
            onNext={
              resultDialog.d.next && kit.runTool
                ? async () => {
                    const n = resultDialog.d.next!;
                    const res = await kit.runTool!(resultDialog.screen, n.tool, n.values ?? {});
                    setResultDialog(null);
                    if (res.ok) {
                      toast(res.message ?? "Done");
                      redraw();
                    } else toast(res.error, "error");
                  }
                : undefined
            }
          />
        ) : null}
        <ConfirmDialog
          open={!!confirmState}
          title="Please confirm"
          body={confirmState?.msg ?? ""}
          confirmLabel="Yes, go ahead"
          onConfirm={() => {
            const fn = confirmState?.fn;
            setConfirmState(null);
            fn?.();
          }}
          onClose={() => setConfirmState(null)}
        />
      </Ctx.Provider>
    </ErpVoice.Provider>
    </KitContext.Provider>
  );
}

/* -------------------------------------------------------------- prompt */

function PromptDialog({ state, onClose }: { state: PromptState; onClose: () => void }) {
  const { spec } = state;
  const [v, setV] = useState<Record<string, string>>(() => {
    const init: Record<string, string> = {};
    spec.fields.forEach((f) => (init[f.k] = spec.init?.[f.k] ?? f.def ?? ""));
    return init;
  });
  const [errs, setErrs] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  /* A prompt's fields as they stand for what is typed: shown by `when`, and
     `reqWhen` folded into `req` the way the form dialog folds it. Drawn raw,
     a field the server demands on this answer — the chemical scrap weight on a
     scrap decision — wore the "Optional" tag and was only refused after Save. */
  const shown = spec.fields.filter((f) => whenHolds(f.when, v)).map((f) => resolveField(f, v));
  const preview = spec.preview ? gracePreviewLines(spec.preview, typedMinutes(v.hours, v.mins)) : [];
  const submit = async () => {
    const e: Record<string, string> = {};
    shown.forEach((f) => {
      const m = checkField(f, v[f.k] ?? "");
      if (m) e[f.k] = m;
    });
    setErrs(e);
    if (Object.keys(e).length) return;
    setBusy(true);
    const res = await state.done(v);
    setBusy(false);
    if (res && !res.ok) {
      const fe: Record<string, string> = {};
      res.fieldErrors?.forEach((x) => (fe[x.field] = x.message));
      if (Object.keys(fe).length) return setErrs(fe);
      return;
    }
    onClose();
  };
  return (
    <Modal
      open
      onClose={onClose}
      width={spec.fields.some((f) => f.tile) ? 600 : 480}
      title={
        <>
          {spec.title}
          {promptSub(spec.sub) ? <span className="mt-0.5 block text-meta font-normal text-muted">{promptSub(spec.sub)}</span> : null}
        </>
      }
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" onClick={submit} disabled={busy}>
            {busy ? "Saving…" : spec.submit}
          </Button>
        </>
      }
    >
      <div className="grid gap-3.5">
        {promptRuns(shown).map((run) => {
          const field = (f: FieldSpec) => {
            const onChange = (x: string) => {
              /* A field filled from this one (`fillBy`) follows it — a hold's
                 reason fills the sentence the customer reads — and stays editable. */
              setV((s) => {
                const next = { ...s, [f.k]: x };
                for (const g of spec.fields) {
                  if (!g.fillBy?.by.includes(f.k)) continue;
                  const filled = fillOf(g, next);
                  if (filled !== undefined) next[g.k] = filled;
                }
                return next;
              });
              setErrs((s) => ({ ...s, [f.k]: "" }));
            };
            return f.tile ? (
              <PhotoTile key={f.k} f={f} value={v[f.k] ?? ""} error={errs[f.k]} onChange={onChange} />
            ) : (
              <Field key={f.k} f={f} value={v[f.k] ?? ""} error={errs[f.k]} options={optsFor(f, v)} onChange={onChange} />
            );
          };
          return (
            <section key={run.fields[0].k} className="grid gap-2">
              {run.heading ? <SectionLabel>{run.heading}</SectionLabel> : null}
              {run.kind === "one" ? (
                field(run.fields[0])
              ) : run.kind === "tiles" ? (
                /* auto-fill, not a CardGrid's auto-fit: two tiles stay tile-sized rather than stretching across the dialog. */
                <div className="grid grid-cols-[repeat(auto-fill,minmax(112px,1fr))] gap-2.5">{run.fields.map(field)}</div>
              ) : (
                <CardGrid min={130} gap="gap-x-3 gap-y-2.5">
                  {run.fields.map(field)}
                </CardGrid>
              )}
            </section>
          );
        })}
        {preview.length ? (
          <div role="status" className="rounded-control border border-brand-softer bg-brand-soft px-3 py-2">
            <p className="text-sm font-semibold text-brand-deep">{preview[0]}</p>
            {preview.slice(1).map((l) => (
              <p key={l} className="text-meta text-muted">
                {l}
              </p>
            ))}
          </div>
        ) : null}
      </div>
    </Modal>
  );
}

/**
 * A prompt's fields in runs: tiles beside each other in one grid, inline
 * fields sharing a row, everything else one to a row. A run starts where the
 * kind or the section changes, and carries the section's heading the first
 * time it is reached.
 */
type PromptRun = { heading?: string; kind: "tiles" | "inline" | "one"; fields: FieldSpec[] };
function promptRuns(fields: FieldSpec[]): PromptRun[] {
  const runs: PromptRun[] = [];
  let lastSec: string | undefined;
  for (const f of fields) {
    const kind: PromptRun["kind"] = f.tile ? "tiles" : f.inline ? "inline" : "one";
    const prev = runs.at(-1);
    const newSec = f.sec !== lastSec;
    if (prev && !newSec && kind !== "one" && prev.kind === kind) prev.fields.push(f);
    else runs.push({ heading: newSec && f.sec?.toLowerCase() !== f.l.toLowerCase() ? f.sec : undefined, kind, fields: [f] });
    lastSec = f.sec;
  }
  return runs;
}

/* ---------------------------------------------------------------- form */

/*
 * A form is a dialog of PAGES (`form-pages.ts`): a short form is one page, a
 * long one is cut at its sections, a document's lines are a page of their
 * own, and a form of several pages ends on Review, which says back what will
 * be saved before Save is pressed. Next checks the page you are on; Save
 * checks everything and, where a field is wrong — in the browser or on the
 * server — goes back to the page it is on, so an error is never on a page
 * nobody is looking at.
 */
function FormDialog({
  spec,
  onClose,
  onSaved,
  confirm,
}: {
  spec: FormSpec;
  onClose: () => void;
  onSaved: (msg: string) => void;
  confirm: (msg: string, fn: () => void) => void;
}) {
  const [h, setH] = useState<Record<string, string>>(() => {
    /* Every init key travels, not only the drawn ones: "ADD More" carries the
       document's number (prFixed, sfgFixed, orderFixed…) as a value the form
       never draws, and dropping it would start a new document instead. */
    const init: Record<string, string> = { ...(spec.init ?? {}) };
    spec.header.forEach((f) => (init[f.k] = spec.init?.[f.k] ?? f.def ?? ""));
    return init;
  });
  const blankLine = () => {
    const l: Record<string, string> = {};
    (spec.line ?? []).forEach((f) => (l[f.k] = f.def ?? ""));
    return l;
  };
  const table = spec.lineLayout === "table";
  /* A table starts empty — its lines arrive from the search or a paste — and a card layout starts with one blank card. */
  const [lines, setLines] = useState<Record<string, string>[]>(() =>
    spec.line ? (spec.initLines?.length ? spec.initLines.map((l) => ({ ...blankLine(), ...l })) : table ? [] : [blankLine()]) : [],
  );
  const [errs, setErrs] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  /* A goods receipt only: set the instant Save is pressed, because `busy` is state and a second click can land before it renders. */
  const inFlight = useRef(false);
  const [topError, setTopError] = useState("");
  /* The duplicate check's answer (the New order form): the same order already punched today. */
  const [dup, setDup] = useState<DuplicateFound | null>(null);
  const [dupReason, setDupReason] = useState("");
  const [dupError, setDupError] = useState<string | null>(null);
  const [page, setPage] = useState(0);
  const [reached, setReached] = useState(0);
  /* The lines a `linesFrom` pick (or the opening recipe) laid out, so a later pick knows whether anybody has touched them. */
  const [laidOut, setLaidOut] = useState<string | null>(() => (spec.initLines?.length ? JSON.stringify(spec.initLines.map((l) => ({ ...blankLine(), ...l }))) : null));
  const data = spec.data ?? {};
  const kit = useKit();
  const findParty = useCallback((key: string, opts: { billedDirectly?: boolean }) => erpPartyLookalikes(spec.screen, key, opts.billedDirectly === true), [spec.screen]);
  const { guard: guardParty, dialog: partyDialog } = usePartyConfirm(findParty);
  /* The pick is applied after the check answers, onto the form as it then stands. */
  const applyHeader = useRef<(f: FieldSpec, v: string) => void>(() => undefined);

  /* A line's `fillBy` fields, refreshed after `changed` moved — header or line. */
  const fillLine = (l: Record<string, string>, hdr: Record<string, string>, changed: string) => {
    let out = l;
    for (const f of spec.line ?? []) {
      if (!f.fillBy || !f.fillBy.by.includes(changed)) continue;
      const v = fillOf(f, { ...hdr, ...out });
      if (v != null) out = { ...out, [f.k]: v };
    }
    return out;
  };

  const visible = (f: FieldSpec, l: Record<string, string> = {}) => whenHolds(f.when, { ...h, ...l }, data);
  const resolved = (f: FieldSpec, l: Record<string, string> = {}) => resolveField(f, { ...h, ...l }, data);

  const shownHeader = spec.header.filter((f) => visible(f)).map((f) => resolved(f));
  const pages = planPages(shownHeader, { lines: spec.line ? spec.lineLabel ?? "Line" : null });
  const at = Math.min(page, pages.length - 1);
  const current = pages[at];
  const last = at === pages.length - 1;

  /* A table row nobody filled in is not a line: it is dropped before anything is checked, so the errors name the rows that are left. */
  const filledLines = () =>
    table ? lines.filter((l) => (spec.line ?? []).some((f) => f.t !== "derived" && (l[f.k] ?? "") !== "" && (l[f.k] ?? "") !== (f.def ?? ""))) : lines;

  const checkHeader = (keys?: string[]) => {
    const e: Record<string, string> = {};
    shownHeader
      .filter((f) => !keys || keys.includes(f.k))
      .forEach((f) => {
        const m = checkField(f, h[f.k] ?? "");
        if (m) e[`h.${f.k}`] = m;
      });
    return e;
  };
  const checkLines = (ls: Record<string, string>[]) => {
    const e: Record<string, string> = {};
    ls.forEach((l, i) =>
      (spec.line ?? []).filter((f) => visible(f, l)).map((f) => resolved(f, l)).forEach((f) => {
        const m = checkField(f, l[f.k] ?? "");
        if (m) e[`l${i}.${f.k}`] = m;
      }),
    );
    return e;
  };

  const go = (i: number) => {
    setPage(i);
    setReached((r) => Math.max(r, i));
  };
  /** Shows the errors and goes to the first page carrying one. */
  const land = (e: Record<string, string>) => {
    setErrs(e);
    const first = Object.keys(e)
      .map((k) => pageOfError(pages, k))
      .filter((i) => i >= 0)
      .sort((a, b) => a - b)[0];
    if (first != null) setPage(first);
  };

  const next = () => {
    let e: Record<string, string> = {};
    if (current.kind === "fields") e = checkHeader(current.keys);
    if (current.kind === "lines") {
      const ls = filledLines();
      if (ls.length !== lines.length) setLines(ls);
      e = checkLines(ls);
    }
    setErrs((s) => ({ ...s, ...e }));
    if (Object.keys(e).length) return;
    go(at + 1);
  };

  const submit = () => {
    const ls = filledLines();
    if (ls.length !== lines.length) setLines(ls);
    const e = { ...checkHeader(), ...checkLines(ls) };
    if (Object.keys(e).length) return land(e);
    setErrs({});
    const save = async () => {
      const receipt = isGrnReview(spec);
      if (receipt) {
        if (inFlight.current) return;
        inFlight.current = true;
      }
      setBusy(true);
      setTopError("");
      let res: Awaited<ReturnType<typeof kit.submitForm>>;
      try {
        res = await kit.submitForm(spec.screen, spec.id, h, ls, spec.recordId);
      } finally {
        if (receipt) inFlight.current = false;
      }
      setBusy(false);
      if (res.ok) return onSaved(res.message ?? "Saved");
      if (res.code === "duplicate" && res.detail) {
        setDupReason("");
        setDupError(null);
        return setDup(res.detail as DuplicateFound);
      }
      const fe: Record<string, string> = {};
      res.fieldErrors?.forEach((x) => {
        const key = /^l\d+\./.test(x.field) || x.field.startsWith("h.") ? x.field : `h.${x.field}`;
        fe[key] = x.message;
      });
      if (Object.keys(fe).length) land(fe);
      else setTopError(res.error);
    };
    if (spec.confirm) {
      const msg = spec.confirm.replace(/\{(\w+)\}/g, (_, k: string) => h[k] ?? "");
      confirm(msg, () => void save());
    } else void save();
  };

  const summary = runCalc(`${spec.screen}.summary`, { h, l: {}, lines, i: -1, data });
  const errored = new Set(Object.entries(errs).filter(([, m]) => m).map(([k]) => pageOfError(pages, k)).filter((i) => i >= 0));

  const setHeader = (f: FieldSpec, v: string) => {
    let nh = { ...h, [f.k]: v };
    /* A header field filled from another (a PO item fills the item it
       names). It moves too, so the lines reading it refill: the billing
       party fills its price list, and the list fills each line's rate. */
    const moved = [f.k];
    for (const g of spec.header) {
      if (!g.fillBy || !g.fillBy.by.includes(f.k)) continue;
      const x = refillOf(g, h, nh);
      if (x != null) {
        nh = { ...nh, [g.k]: x };
        moved.push(g.k);
      }
    }
    /* A pick that brings its own lines (an SFG product its recipe). */
    const from = spec.linesFrom?.by === f.k ? spec.linesFrom.map[v] : undefined;
    if (from?.length) {
      for (const [k, x] of Object.entries(spec.linesFrom!.set ?? {})) if (!nh[k]) nh = { ...nh, [k]: x };
      const nextLines = from.map((l) => ({ ...blankLine(), ...l }));
      const blank = JSON.stringify(blankLine());
      const untouched = lines.every((l) => JSON.stringify(l) === blank) || JSON.stringify(lines) === laidOut;
      const lay = () => {
        setLines(nextLines);
        setLaidOut(JSON.stringify(nextLines));
      };
      if (untouched) lay();
      else confirm(`Replace these lines with ${v}'s ${from.length === 1 ? "line" : `${from.length} lines`}? What you have entered on them is cleared.`, lay);
    }
    setH(nh);
    if (!from?.length && spec.line?.some((x) => x.fillBy?.by.some((k) => moved.includes(k)))) setLines((s) => s.map((x) => moved.reduce((l, k) => fillLine(l, nh, k), x)));
    setErrs((s) => ({ ...s, [`h.${f.k}`]: "" }));
  };
  useEffect(() => {
    applyHeader.current = setHeader;
  });

  const pickHeader = async (f: FieldSpec, v: string) => {
    if (!v || !spec.confirmParty?.includes(f.k)) return setHeader(f, v);
    const party = await guardParty({ id: v, name: v }, { billedDirectly: f.k === "billing" });
    if (party) applyHeader.current(f, party.id);
  };

  const headerField = (f: FieldSpec, i: number, shown: FieldSpec[], drawSec: boolean) => (
    <Fragment key={f.k}>
      {/* A section named after its own first field ("Purchase rule" over
          "Purchase rule") says the word twice: the field alone does. A page
          named after its one section has the heading on the step already. */}
      {drawSec && f.sec && f.sec !== shown[i - 1]?.sec && !(f.sec.toLowerCase() === f.l.toLowerCase() && shown[i + 1]?.sec !== f.sec) ? (
        <SectionLabel className="col-span-full mt-1 border-b border-divider pb-1">{f.sec}</SectionLabel>
      ) : null}
      <Field
        f={f}
        value={h[f.k] ?? ""}
        error={errs[`h.${f.k}`]}
        options={optsFor(f, h)}
        derived={f.t === "derived" || f.t === "suggest" ? runCalc(f.calc, { h, l: {}, lines, i: -1, data }) : undefined}
        onUseSuggestion={(v) => {
          const target = f.k.replace(/^ai/, "").replace(/^./, (c) => c.toLowerCase());
          setH((s) => ({ ...s, [target]: v }));
        }}
        onChange={(v) => void pickHeader(f, v)}
      />
    </Fragment>
  );

  const fieldsPage = (keys: string[], titled: boolean) => {
    const shown = shownHeader.filter((f) => keys.includes(f.k));
    /* One section on the page: the step already names it. */
    const secs = new Set(shown.map((f) => f.sec).filter(Boolean));
    return <Block title="">{shown.map((f, i) => headerField(f, i, shown, !titled || secs.size > 1))}</Block>;
  };

  const linesPage = (
    <>
      {table ? (
        <LineTable
          spec={spec}
          h={h}
          lines={lines}
          setLines={setLines}
          errs={errs}
          clearErr={(k) => setErrs((s) => ({ ...s, [k]: "" }))}
          options={optsFor}
        />
      ) : (
        lines.map((l, i) => (
          <Block
            key={i}
            title={`${spec.lineLabel ?? "Line"} ${i + 1} of ${lines.length}`}
            onRemove={lines.length > 1 ? () => setLines((s) => s.filter((_, j) => j !== i)) : undefined}
          >
            {spec.line!
              .filter((f) => visible(f, l))
              .map((f) => resolved(f, l))
              .map((f) => (
                <Field
                  key={f.k}
                  f={f}
                  value={l[f.k] ?? ""}
                  error={errs[`l${i}.${f.k}`]}
                  options={optsFor(f, { ...h, ...l })}
                  derived={f.t === "derived" ? runCalc(f.calc, { h, l, lines, i, data }) : undefined}
                  onChange={(v) => {
                    setLines((s) => s.map((x, j) => (j === i ? fillLine({ ...x, [f.k]: v }, h, f.k) : x)));
                    setErrs((s) => ({ ...s, [`l${i}.${f.k}`]: "" }));
                  }}
                />
              ))}
          </Block>
        ))
      )}
      {!table ? (
        <div className="flex flex-wrap items-center gap-3">
          <Button variant="secondary" onClick={() => setLines((s) => [...s, blankLine()])} className="border-dashed text-brand-hover">
            + Add more {(spec.lineLabel ?? "line").toLowerCase()}
          </Button>
          <span className="text-xs text-muted">
            Each new line keeps the header:{" "}
            {spec.header
              .filter((f) => f.t !== "derived")
              .slice(0, 3)
              .map((f) => f.l.toLowerCase())
              .join(", ")}
            .
          </span>
        </div>
      ) : null}
    </>
  );

  /** What will be saved, page by page — each heading goes back to its page. */
  const linesAt = pages.findIndex((p) => p.kind === "lines");
  const review = isGrnReview(spec) ? (
    /* A goods receipt says back the same three sections whichever way it was opened (`grn-review.ts`). */
    <GrnReview
      model={grnReview({ header: spec.header, line: spec.line ?? [], h, lines: filledLines(), data })}
      go={{
        items: linesAt >= 0 ? () => setPage(linesAt) : undefined,
        /* A PO opened from the PO, or added to on its PR, is fixed: there is nothing on the header to change it with. */
        orders: spec.header.find((f) => f.k === "po")?.readOnly ? undefined : () => setPage(0),
        lines: linesAt >= 0 ? () => setPage(linesAt) : undefined,
        delivery: () => setPage(0),
      }}
    />
  ) : spec.review?.fields ? (
    <CompactReview spec={spec} h={h} lines={filledLines()} header={shownHeader} />
  ) : (
    <div className="grid gap-3">
      {pages.map((p, pi) => {
        if (p.kind === "review") return null;
        return (
          <section key={pi} className="rounded-card border border-line">
            <div className="flex items-center justify-between border-b border-divider bg-canvas px-4 py-2">
              <span className="text-meta font-semibold text-ink">{p.title || "Details"}</span>
              <LinkButton onClick={() => setPage(pi)} className="text-meta">
                Change
              </LinkButton>
            </div>
            {p.kind === "fields" ? (
              <dl className="grid grid-cols-[repeat(auto-fill,minmax(200px,1fr))] gap-x-6 gap-y-3 px-4 py-3">
                {shownHeader
                  .filter((f) => p.keys.includes(f.k))
                  .map((f) => {
                    const shown = reviewValue(f, f.t === "derived" || f.t === "suggest" ? runCalc(f.calc, { h, l: {}, lines, i: -1, data }) ?? "" : h[f.k] ?? "");
                    return (
                      <div key={f.k} className="min-w-0">
                        <dt className={labelClass}>{f.l}</dt>
                        <dd className={cx("mt-0.5 text-sm break-words", shown ? "text-ink" : "text-line-strong")}>{shown || "—"}</dd>
                      </div>
                    );
                  })}
              </dl>
            ) : (
              <ReviewLines spec={spec} lines={filledLines()} h={h} data={data} />
            )}
          </section>
        );
      })}
    </div>
  );

  const width = spec.evidence ? 1180 : table ? 1080 : spec.line ? 920 : 760;

  return (
    <ErpDialog onClose={onClose} label={spec.title} width={width} tall={pages.length > 1 || !!spec.line || !!spec.evidence}>
      <DialogHeader onClose={onClose}>
        <DialogTitle>{spec.title}</DialogTitle>
        {formSub(spec.sub) ? <div className="mt-0.5 text-meta text-muted">{formSub(spec.sub)}</div> : null}
      </DialogHeader>
      {pages.length > 1 ? <StepBar steps={pages.map((p) => p.title || "Details")} active={at} reached={reached} errored={errored} onChange={setPage} /> : null}
      <div className={cx("flex min-h-0 flex-1", spec.evidence && "divide-x divide-divider")}>
        {/* What an AI reading was read from stays in view on every page, beside the values it proposed. */}
        {spec.evidence ? (
          <aside className="w-[380px] flex-none overflow-y-auto p-4">
            <Evidence e={spec.evidence} />
          </aside>
        ) : null}
        {/* A goods receipt starts each page at the top, and says a general refusal beside Save; every other form is as it was. */}
        <DialogBody key={isGrnReview(spec) ? at : undefined}>
          {current.kind === "fields" ? fieldsPage(current.keys, pages.length > 1) : null}
          {current.kind === "lines" ? linesPage : null}
          {current.kind === "review" ? review : null}
          {last && summary ? <FormSummary text={summary} /> : null}
          {topError && !isGrnReview(spec) ? (
            <Callout tone="danger" className="mb-0 text-sm font-medium text-danger">
              {topError}
            </Callout>
          ) : null}
        </DialogBody>
      </div>
      {topError && isGrnReview(spec) ? (
        <div className="flex-none px-6 pt-3">
          <Callout tone="danger" className="mb-0 text-sm font-medium text-danger">
            {topError}
          </Callout>
        </div>
      ) : null}
      <DialogFooter left={pages.length > 1 ? `Step ${at + 1} of ${pages.length}` : null}>
        {at === 0 ? (
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
        ) : (
          <Button variant="secondary" onClick={() => setPage(at - 1)}>
            Back
          </Button>
        )}
        {last ? (
          <Button variant="primary" onClick={submit} disabled={busy}>
            {busy ? "Saving…" : spec.submit}
          </Button>
        ) : (
          <Button variant="primary" onClick={next}>
            Next
          </Button>
        )}
      </DialogFooter>
      {dup ? (
        <DuplicateDialog
          found={dup}
          newLabel="YOU ARE PUNCHING · now"
          layout="side"
          reason={dupReason}
          onReason={setDupReason}
          busy={busy}
          error={dupError}
          onClose={() => setDup(null)}
          onSame={async () => {
            setBusy(true);
            const r = await reportSameOrderAction(dup.match.id);
            setBusy(false);
            if (!r.ok) return setDupError(r.error);
            setDup(null);
            onSaved(r.message ?? "Not created - it is the same order");
          }}
          onDifferent={async (reason) => {
            setBusy(true);
            const res = await kit.submitForm(spec.screen, spec.id, { ...h, dupOf: dup.match.id, dupReason: reason }, filledLines(), spec.recordId);
            setBusy(false);
            if (res.ok) {
              setDup(null);
              return onSaved(res.message ?? "Saved");
            }
            if (res.code === "duplicate" && res.detail) return setDup(res.detail as DuplicateFound);
            setDupError(res.fieldErrors?.[0]?.message ?? res.error);
          }}
        />
      ) : null}
      {partyDialog}
    </ErpDialog>
  );
}

/** The review a form asked to be drawn compact (`FormSpec.review`): the order's few facts, its lines with their amounts, a possible duplicate and a notice. */
function CompactReview({ spec, h, lines, header }: { spec: FormSpec; h: Record<string, string>; lines: Record<string, string>[]; header: FieldSpec[] }) {
  const r = spec.review!;
  const fields = (r.fields ?? []).map((k) => header.find((f) => f.k === k)).filter((f): f is FieldSpec => !!f);
  const cols = (r.lineCols ?? []).map((k) => (spec.line ?? []).find((f) => f.k === k)).filter((f): f is FieldSpec => !!f);
  const num = (v: string | undefined) => {
    const n = Number(String(v ?? "").replace(/,/g, ""));
    return Number.isFinite(n) ? n : NaN;
  };
  const amountOf = (l: Record<string, string>) => {
    if (!r.amount) return null;
    const q = num(l[r.amount.qty]);
    const rate = num(l[r.amount.rate]);
    if (!Number.isFinite(q) || !Number.isFinite(rate) || !l[r.amount.rate]) return null;
    const d = r.amount.discount ? num(l[r.amount.discount]) || 0 : 0;
    return Math.round(q * rate * 100 * (1 - d / 100));
  };
  const dup = r.dup
    ? (() => {
        const d = r.dup;
        const mine = new Map<string, number>();
        for (const l of lines) if (l[d.item]) mine.set(l[d.item], (mine.get(l[d.item]) ?? 0) + (num(l[d.qty]) || 0));
        return (
          d.against.find(
            (a) => a.party === h[d.party] && a.date === h[d.date] && a.lines.length === mine.size && a.lines.every(([item, q]) => mine.get(item) === q),
          ) ?? null
        );
      })()
    : null;
  return (
    <div className="grid gap-4">
      <div className="grid gap-3" style={{ gridTemplateColumns: `repeat(${Math.max(1, fields.length)}, minmax(0, 1fr))` }}>
        {fields.map((f) => (
          <label key={f.k} className="flex min-w-0 flex-col gap-1.5">
            <span className="text-sm font-medium text-ink">{f.l}</span>
            <span className="truncate rounded-control border border-line bg-surface px-3 py-2 text-sm text-ink">{reviewValue(f, h[f.k] ?? "") || "—"}</span>
          </label>
        ))}
      </div>
      <div className="overflow-hidden rounded-card border border-line">
        <table className="w-full">
          <thead>
            <tr>
              {cols.map((c, i) => (
                <Th key={c.k} align={i === 0 ? "left" : "right"}>
                  {c.l.replace(/\s*\(.*\)$/, "")}
                </Th>
              ))}
              {r.amount ? <Th align="right">Amount</Th> : null}
            </tr>
          </thead>
          <tbody>
            {lines.map((l, i) => {
              const a = amountOf(l);
              return (
                <Tr key={i}>
                  {cols.map((c, ci) => (
                    <Td key={c.k} align={ci === 0 ? "left" : "right"} className="text-ink tabular-nums">
                      {c.k === r.amount?.rate && l[c.k] ? inrRate(Math.round(num(l[c.k]) * 100)) : l[c.k] || "—"}
                    </Td>
                  ))}
                  {r.amount ? (
                    <Td align="right" className="text-ink tabular-nums">
                      {a != null ? inr(a) : "—"}
                    </Td>
                  ) : null}
                </Tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {dup ? (
        <div className="rounded-card border border-warn-line bg-warn-soft px-4 py-3 text-sm text-ink">
          <b className="font-semibold">Possible duplicate.</b> {dup.label} for {dup.party} on {fd(dup.date)} has the same goods. Save anyway only if this is a separate order.
        </div>
      ) : null}
      {r.notice ? (
        <div className="rounded-card bg-info-soft px-4 py-3 text-sm text-info">
          <span className="mr-2 rounded bg-brand-soft px-1.5 py-0.5 text-2xs font-bold text-brand">NEW</span>
          {r.notice}
        </div>
      ) : null}
    </div>
  );
}

/** The goods receipt form ("Receive goods" on a PO, "Add another" on a PR): not its edit or its transport form. */
function isGrnReview(spec: FormSpec): boolean {
  return spec.screen === "inward" && spec.id === "new" && !!spec.line;
}

/** A value as the review says it back: a photo is "Attached", a list is commas. */
function reviewValue(f: FieldSpec, v: string): string {
  if (!v) return "";
  if (f.t === "photo" || f.t === "video") return "Attached";
  if (f.t === "csv") return "File read";
  if (f.t === "multi") return v.split("|").filter(Boolean).join(", ");
  return f.optLabels?.[v] ?? v;
}

/** The lines on the review: the fields somebody fills in, a row each. */
function ReviewLines({ spec, lines, h, data }: { spec: FormSpec; lines: Record<string, string>[]; h: Record<string, string>; data: Record<string, unknown> }) {
  if (!lines.length) return <div className="px-4 py-3 text-meta text-muted">No {(spec.lineLabel ?? "line").toLowerCase()}s yet.</div>;
  const cols = (spec.line ?? []).filter((f) => f.t !== "photo" && f.t !== "video" && f.t !== "area").slice(0, 6);
  return (
    <div className="overflow-x-auto">
      <table className="w-full">
        <thead>
          <tr>
            <Th className="px-4">#</Th>
            {cols.map((c) => (
              <Th key={c.k}>
                {c.l}
              </Th>
            ))}
          </tr>
        </thead>
        <tbody>
          {lines.map((l, i) => (
            <Tr key={i}>
              <Td className="px-4 text-meta text-muted tabular-nums">{i + 1}</Td>
              {cols.map((c) => (
                <Td key={c.k} className="text-meta text-ink tabular-nums">
                  {(c.t === "derived" ? runCalc(c.calc, { h, l, lines, i, data }) : l[c.k]) || "—"}
                </Td>
              ))}
            </Tr>
          ))}
        </tbody>
      </table>
      <div className="border-t border-divider px-4 py-2 text-xs text-muted">
        {lines.length} {lines.length === 1 ? (spec.lineLabel ?? "line").toLowerCase() : plural((spec.lineLabel ?? "line").toLowerCase())}
      </div>
    </div>
  );
}

/** What an AI reading was read from — the photographs and words — and what the checks found, beside the proposed values. */
function Evidence({ e }: { e: NonNullable<FormSpec["evidence"]> }) {
  const tone: Record<string, string> = {
    danger: "bg-danger-soft text-danger",
    warn: "bg-warn-soft text-warn-ink",
    success: "bg-success-soft text-success",
    info: "bg-brand-soft text-brand-hover",
    brand: "bg-brand-soft text-brand-hover",
    neutral: "bg-canvas text-body",
    muted: "bg-canvas text-muted",
  };
  return (
    <section className="grid gap-2.5 rounded-card border border-brand-softer border-l-[3px] border-l-brand bg-brand-soft/40 p-3">
      <SectionLabel>Read by AI · check it against the source</SectionLabel>
      {e.images?.length ? (
        <div className="flex gap-2 overflow-x-auto">
          {e.images.map((id) => (
            <a key={id} href={`/api/attachments/${id}`} target="_blank" rel="noreferrer" className="flex-none">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={`/api/attachments/${id}`} alt="Source" className="h-40 max-w-[260px] rounded-control border border-divider bg-surface object-contain" />
            </a>
          ))}
        </div>
      ) : null}
      {e.text ? (
        <blockquote className="m-0 rounded-control border border-divider bg-surface px-2.5 py-2 text-meta whitespace-pre-wrap text-body">{e.text}</blockquote>
      ) : null}
      {e.flags?.map((f, i) => (
        <span key={i} className={cx("rounded-control px-2.5 py-1.5 text-meta", tone[f.tone] ?? tone.neutral)}>
          {f.text}
        </span>
      ))}
      {e.note ? <span className="text-xs text-muted">{e.note}</span> : null}
    </section>
  );
}

/** A summary line under a form: "ok:…" draws success, "warn:…" draws a warning. */
/** A form's live summary line ("ok:" / "warn:" from its calc), drawn as the ordinary Callout. */
function FormSummary({ text }: { text: string }) {
  const warn = text.startsWith("warn:");
  return (
    <Callout tone={warn ? "warn" : "success"} className={cx("mb-0 text-sm font-medium", warn ? "text-warn-ink" : "text-success")}>
      {text.replace(/^(ok|warn):/, "")}
    </Callout>
  );
}

function Block({ title, onRemove, children }: { title: string; onRemove?: () => void; children: React.ReactNode }) {
  return (
    <div className="min-w-0 rounded-card border border-line">
      {title ? (
        <div className="flex items-center justify-between rounded-t-card border-b border-divider bg-canvas px-3 py-2">
          <span className="text-meta font-semibold text-ink">{title}</span>
          {onRemove ? (
            <LinkButton tone="danger" onClick={onRemove} className="px-2 text-meta">
              Remove line
            </LinkButton>
          ) : null}
        </div>
      ) : null}
      <div className="grid grid-cols-[repeat(auto-fill,minmax(220px,1fr))] gap-3.5 px-3 py-3.5">{children}</div>
    </div>
  );
}

/** What a header tool answered with: a message to send, a preview to confirm. */
function ResultDialog({ d, onClose, onNext }: { d: NonNullable<ToolResult["dialog"]>; onClose: () => void; onNext?: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const tone: Record<string, string> = {
    danger: "bg-danger-soft text-danger",
    warn: "bg-warn-soft text-warn-ink",
    success: "bg-success-soft text-success",
    info: "bg-brand-soft text-brand-hover",
    brand: "bg-brand-soft text-brand-hover",
  };
  return (
    <Modal
      open
      onClose={onClose}
      width={560}
      title={
        <>
          {d.title}
          {promptSub(d.sub) ? <span className="mt-0.5 block text-meta font-normal text-muted">{promptSub(d.sub)}</span> : null}
        </>
      }
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Close
          </Button>
          {d.copy && d.text ? (
            <Button
              variant="secondary"
              onClick={() => {
                void navigator.clipboard?.writeText(d.text ?? "").then(() => setCopied(true));
              }}
            >
              {copied ? "Copied" : "Copy"}
            </Button>
          ) : null}
          {d.open ? (
            <a href={d.open.href} target="_blank" rel="noreferrer" onClick={onClose} className={buttonClass({ variant: "primary" })}>
              {d.open.label}
            </a>
          ) : null}
          {d.next && onNext ? (
            <Button
              variant="primary"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                await onNext();
                setBusy(false);
              }}
            >
              {busy ? "Working…" : d.next.label}
            </Button>
          ) : null}
        </>
      }
    >
      {d.text ? <pre className="m-0 max-h-[50vh] overflow-y-auto rounded-card bg-canvas p-3 text-meta leading-5 whitespace-pre-wrap text-ink">{d.text}</pre> : null}
      {d.lines?.length ? (
        <div className="max-h-[50vh] overflow-y-auto rounded-card border border-line">
          {d.lines.map((l, i) => (
            <div key={i} className={cx("border-b border-divider px-3 py-2 text-meta last:border-0", l.tone ? tone[l.tone] : "text-body")}>
              {l.text}
            </div>
          ))}
        </div>
      ) : null}
    </Modal>
  );
}
