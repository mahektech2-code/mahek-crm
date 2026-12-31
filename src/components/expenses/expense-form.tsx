"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { Modal } from "@/components/ui/modal";
import { Button, Callout, Checkbox, controlClass, Field, Input, PaiseInput, Select, Textarea } from "@/components/ui/primitives";
import { useToast } from "@/components/ui/toast";
import { findPayment, saveExpense } from "@/lib/actions/expense-entries";
import { entryLabel, EXPENSE_COMPANIES, mayUse, PAID_BY, type PaidBy } from "@/lib/engines/expense-entries";
import type { ExpenseDetail, ExpenseFormKit } from "@/lib/services/expense-entry-service";
import type { AssignmentView } from "@/lib/services/expense-matching-service";
import type { BillFields } from "@/lib/services/expense-ai-service";
import { AiNote } from "./ai-note";
import { shrinkImage } from "@/lib/shrink-image";

type File_ = { id: string; name: string };

/** One page, amount first. A box appears only once an answer makes it matter. */
export function ExpenseForm({
  kit,
  editing,
  assignment = null,
  today,
  readsBills = false,
  onClose,
}: {
  kit: ExpenseFormKit;
  editing: ExpenseDetail | null;
  /** A payment Accounts asked the department to enter: its amount, date and company start the form, and are only a start. */
  assignment?: AssignmentView | null;
  today: string;
  /** AI may read an attached bill into the empty boxes. */
  readsBills?: boolean;
  onClose: () => void;
}) {
  const router = useRouter();
  const { push } = useToast();
  const start = kit.rules.find((r) => r.code === (editing?.subcategory ?? assignment?.subcategory ?? assignment?.draft?.subcategory));
  const [requestKey] = React.useState(() => crypto.randomUUID());
  const [amount, setAmount] = React.useState<number | null>(editing?.amountPaise ?? assignment?.amountPaise ?? null);
  const [date, setDate] = React.useState(editing?.date ?? assignment?.paidOn ?? today);
  const [company, setCompany] = React.useState(editing?.company ?? assignment?.company ?? "mahek");
  const [department, setDepartment] = React.useState(editing?.department ?? assignment?.department ?? kit.myDepartment ?? "");
  const [category, setCategory] = React.useState(start?.categoryCode ?? "");
  const [subcategory, setSubcategory] = React.useState(start?.code ?? "");
  const [description, setDescription] = React.useState(editing?.description ?? assignment?.draft?.description ?? "");
  const [payee, setPayee] = React.useState(editing?.payee ?? assignment?.draft?.payee ?? "");
  const [forEmployee, setForEmployee] = React.useState(editing?.forEmployeeId ?? "");
  const [billNo, setBillNo] = React.useState(editing?.billNo ?? "");
  const [paidBy, setPaidBy] = React.useState(editing?.paidBy ?? (assignment ? (assignment.isCash ? "petty_cash" : "bank") : ""));
  const [reference, setReference] = React.useState(editing?.reference ?? assignment?.reference ?? "");
  const [files, setFiles] = React.useState<File_[]>([]);
  const [uploading, setUploading] = React.useState(false);
  const [refused, setRefused] = React.useState<Record<string, { message: string; was: unknown }>>({});
  const [similar, setSimilar] = React.useState<string | null>(null);
  const [separate, setSeparate] = React.useState(false);
  /* Past the month's limit: what it goes past, and the person's reason for the approver. */
  const [over, setOver] = React.useState<{ message: string; approvers: string[] } | null>(null);
  const [overReason, setOverReason] = React.useState("");
  const [emergency, setEmergency] = React.useState(false);
  const [busy, go] = React.useTransition();
  /* What AI put in, and what it put: a box somebody then changes is theirs again. */
  const [filled, setFilled] = React.useState<Record<string, unknown>>({});
  const [reading, setReading] = React.useState(false);
  const [photo, setPhoto] = React.useState<string | null>(null);
  React.useEffect(() => () => void (photo && URL.revokeObjectURL(photo)), [photo]);
  /* Payments Tally already has for this amount, kept with the question they answer. */
  const [found, setFound] = React.useState<{ ask: string; list: Array<{ key: string; label: string; cash: boolean }> } | null>(null);
  const [paymentKey, setPaymentKey] = React.useState<{ ask: string; key: string | null } | null>(null);
  const ask = !editing && !assignment && amount && date && paidBy !== "employee" && paidBy !== "unpaid" ? `${company}|${amount}|${date}` : null;
  React.useEffect(() => {
    if (!ask) return;
    const [c, a, d] = ask.split("|");
    let live = true;
    const t = setTimeout(() => void findPayment({ company: c, amountPaise: Number(a), date: d }).then((r) => live && r.ok && setFound({ ask, list: r.data }), () => undefined), 500);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [ask]);
  const tally = ask && found?.ask === ask ? found.list : [];
  const answered = paymentKey?.ask === ask ? paymentKey : null;

  /* A message stands until its own box changes, so a corrected box stops being red. */
  const now: Record<string, unknown> = { amount, date, company, subcategory, paidBy, description, files: files.length };
  const errors = Object.fromEntries(Object.entries(refused).flatMap(([k, r]) => (r.was === now[k] ? [[k, r.message]] : [])));

  const usable = kit.rules.filter((r) => mayUse(r, department));
  const categories = [...new Map(usable.map((r) => [r.categoryCode, r.category]))];
  const subs = usable.filter((r) => r.categoryCode === category);
  const sub = usable.find((r) => r.code === subcategory);
  const had = editing?.fileList ?? [];

  /** The boxes the bill can answer, wherever nobody has typed. */
  const read = async (id: string) => {
    setReading(true);
    try {
      const r = await fetch("/api/expenses/bill-read", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id }) });
      const said = (await r.json().catch(() => null)) as { fields?: BillFields; error?: string } | null;
      if (!r.ok || !said?.fields) return push(said?.error ?? "The bill could not be read. Fill the form yourself.", "error");
      const b = said.fields;
      const did: Record<string, unknown> = {};
      const put = <T,>(name: string, value: T | null, set: React.Dispatch<React.SetStateAction<T>>, empty: (was: T) => boolean) => {
        if (value === null) return;
        set((was) => (empty(was) ? value : was));
        did[name] = value;
      };
      const blank = (v: string) => !v.trim();
      put<number | null>("amount", b.amountPaise, setAmount, (v) => !v);
      put("payee", b.payee, setPayee, blank);
      put("billNo", b.billNo, setBillNo, blank);
      put("reference", b.reference, setReference, blank);
      put("description", b.description, setDescription, blank);
      put("date", b.date, setDate, (v) => v === today);
      if (b.company) put("company", b.company, setCompany, (v) => v === "mahek");
      const rule = usable.find((x) => x.code === b.subcategory);
      if (rule && !subcategory) {
        setCategory(rule.categoryCode);
        setSubcategory(rule.code);
        did.subcategory = rule.code;
      }
      setFilled(did);
    } catch {
      push("The bill could not be read. Fill the form yourself.", "error");
    } finally {
      setReading(false);
    }
  };
  const boxes: Record<string, unknown> = { amount, payee, billNo, reference, description, date, company, subcategory };
  const from = (name: string, label = "From the bill") => (filled[name] !== undefined && filled[name] === boxes[name] ? <span className="mt-1 block text-[12px] font-semibold text-ai">{label}</span> : null);

  const upload = async (list: FileList | null) => {
    const all = Array.from(list ?? []);
    setUploading(true);
    try {
      for (const raw of all) {
        const body = new FormData();
        body.set("file", await shrinkImage(raw));
        const r = await fetch("/api/expenses/attachments", { method: "POST", body });
        const said = (await r.json().catch(() => null)) as { id?: string; error?: string } | null;
        if (!r.ok || !said?.id) push(said?.error ?? `${raw.name} did not upload. Try again.`, "error");
        else {
          setFiles((f) => [...f, { id: said.id!, name: raw.name }]);
          if (raw.type.startsWith("image/")) setPhoto(URL.createObjectURL(raw));
          /* Only the first bill of a new expense: a second would argue with it. */
          if (readsBills && !editing && !files.length && raw === all[0]) void read(said.id);
        }
      }
    } catch {
      push("The file did not upload. Check the internet and try again.", "error");
    } finally {
      setUploading(false);
    }
  };

  const save = () =>
    go(async () => {
      try {
        const r = await saveExpense(editing?.id ?? null, {
          requestKey, date, company, department: department || null, subcategory, amountPaise: amount, description, payee,
          forEmployeeId: forEmployee || null, billNo, paidBy, reference, files: files.map((f) => f.id), separate, assignmentId: assignment?.id ?? null, paymentKey: answered?.key ?? null,
          overLimitReason: overReason.trim() || null, emergency,
        });
        if (r.ok) {
          push(r.message ?? "Saved");
          onClose();
          router.refresh();
          return;
        }
        setRefused(Object.fromEntries((r.fieldErrors ?? []).map((e) => [e.field, { message: e.message, was: now[e.field] }])));
        const overLimit = (r.detail as { overLimit?: { approvers: string[] } } | undefined)?.overLimit;
        if (r.code === "duplicate") setSimilar(r.error);
        else if (overLimit) {
          if (over && overReason.trim().length >= 3) push(r.error, "error");
          setOver({ message: r.error, approvers: overLimit.approvers });
        } else push(r.error, "error");
      } catch {
        push("It did not save. Check the internet and press Save again.", "error");
      }
    });

  return (
    <Modal
      open
      onClose={onClose}
      width={560}
      title={editing ? `Change ${entryLabel(editing.no)}` : assignment ? "Enter the payment Accounts asked about" : "Add expense"}
      footer={
        <>
          <Button onClick={onClose}>Close</Button>
          <Button variant="primary" onClick={save} disabled={busy || uploading || (!!similar && !separate) || (!!over && overReason.trim().length < 3)}
            title={similar && !separate ? "Say it is a separate expense first." : over && overReason.trim().length < 3 ? "Say why it has to go over the limit." : uploading ? "Wait for the bill to upload." : undefined}
          >
            {busy ? "Saving…" : over ? "Save and ask approval" : "Save"}
          </Button>
        </>
      }
    >
      <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
        {editing?.status === "returned" ? (
          <div className="sm:col-span-2">
            <Callout tone="danger">{editing.statusReason}</Callout>
          </div>
        ) : null}
        {assignment ? (
          <div className="sm:col-span-2 text-[13px] text-body">
            {assignment.label}. Change anything the bill says differently: the expense is what was spent, and Accounts match the payment to it.
          </div>
        ) : null}
        <Field label="Bill" required={sub?.billRequired} optional={!sub?.billRequired} error={errors.files} group className="sm:col-span-2">
          <input type="file" aria-label="Bill photo or PDF" accept="image/jpeg,image/png,application/pdf" multiple disabled={uploading} onChange={(e) => (void upload(e.target.files), (e.target.value = ""))} className="block w-full text-[13px] text-body file:mr-3 file:cursor-pointer file:rounded-control file:border file:border-solid file:border-line-strong file:bg-surface file:px-3 file:py-1.5 file:text-[13px] file:font-semibold file:text-ink" />
          {readsBills && !editing && !assignment && !files.length && !uploading ? <span className="mt-1 block text-[12.5px] text-ai">Add the bill first and the form fills itself.</span> : null}
          {reading ? <span role="status" className="mt-1 block text-[13px] font-semibold text-ai">Reading the bill…</span> : null}
          {photo && files.length ? (
            /* eslint-disable-next-line @next/next/no-img-element -- a photo on this device, never uploaded to an optimiser */
            <img src={photo} alt="The bill" className="mt-2 max-h-[220px] max-w-full rounded-control border border-line object-contain" />
          ) : null}
          {uploading ? <span className="mt-1 block text-[13px] text-muted">Uploading…</span> : null}
          {had.map((f) => (
            <span key={f.id} className="mt-1 block text-[13px] text-muted">{f.name}</span>
          ))}
          {files.map((f) => (
            <span key={f.id} className="mt-1 flex items-center gap-2 text-[13px] text-ink">
              {f.name}
              <button type="button" className="text-brand-deep underline" onClick={() => setFiles((l) => l.filter((y) => y.id !== f.id))}>Remove</button>
            </span>
          ))}
        </Field>
        <Field label="Amount" required error={errors.amount}>
          <PaiseInput paise={amount} onPaise={setAmount} placeholder="₹" autoFocus className={controlClass({ invalid: !!errors.amount, className: "h-8.5" })} />
          {from("amount")}
        </Field>
        <Field label="Date spent" required error={errors.date}>
          <Input type="date" max={today} value={date} onChange={(e) => setDate(e.target.value)} invalid={!!errors.date} />
          {from("date")}
        </Field>
        <Field label="Category" required error={errors.subcategory && !category ? errors.subcategory : null}>
          <Select value={category} onChange={(e) => (setCategory(e.target.value), setSubcategory(""))}>
            <option value="">Choose…</option>
            {categories.map(([code, name]) => (
              <option key={code} value={code}>{name}</option>
            ))}
          </Select>
        </Field>
        <Field label="What for" required error={category ? errors.subcategory : null} hint={sub?.guidance ?? undefined} hintShown>
          <Select value={sub ? subcategory : ""} onChange={(e) => setSubcategory(e.target.value)} disabled={!category} title={category ? undefined : "Choose the category first."}>
            <option value="">Choose…</option>
            {subs.map((s) => (
              <option key={s.code} value={s.code}>{s.name}</option>
            ))}
          </Select>
          {from("subcategory", "Suggested")}
        </Field>
        <Field label="How was it paid" required error={errors.paidBy} hint={paidBy === "employee" ? "To be paid back, claim it in HRMS › Pay › Expenses too." : undefined} hintShown>
          <Select value={paidBy} onChange={(e) => setPaidBy(e.target.value)}>
            <option value="">Choose…</option>
            {(Object.keys(PAID_BY) as PaidBy[]).map((k) => (
              <option key={k} value={k}>{PAID_BY[k]}</option>
            ))}
          </Select>
        </Field>
        <Field label="Paid to" optional>
          <Input value={payee} onChange={(e) => setPayee(e.target.value)} maxLength={200} />
          {from("payee")}
        </Field>
        {paidBy === "bank" ? (
          <Field label="UTR or cheque number" optional>
            <Input value={reference} onChange={(e) => setReference(e.target.value)} maxLength={80} />
          {from("reference")}
          </Field>
        ) : null}
        <Field label="Bill number" optional>
          <Input value={billNo} onChange={(e) => setBillNo(e.target.value)} maxLength={80} />
          {from("billNo")}
        </Field>
        <Field label="Company" required error={errors.company}>
          <Select value={company} onChange={(e) => setCompany(e.target.value)}>
            {Object.entries(EXPENSE_COMPANIES).map(([k, name]) => (
              <option key={k} value={k}>{name}</option>
            ))}
          </Select>
        </Field>
        <Field label="Department">
          <Select value={department} onChange={(e) => setDepartment(e.target.value)}>
            <option value="">Not set</option>
            {[...new Set([...kit.departments, ...(department ? [department] : [])])].map((d) => (
              <option key={d}>{d}</option>
            ))}
          </Select>
        </Field>
        <Field label="Spent for" optional>
          <Select value={forEmployee} onChange={(e) => setForEmployee(e.target.value)}>
            <option value="">Nobody in particular</option>
            {kit.people.map((p) => (
              <option key={p.id} value={p.id}>{p.name}</option>
            ))}
          </Select>
        </Field>
        <Field label="Description" required={sub?.descriptionRequired} optional={!sub?.descriptionRequired} error={errors.description} className="sm:col-span-2">
          <Textarea rows={2} value={description} onChange={(e) => setDescription(e.target.value)} maxLength={1000} invalid={!!errors.description} />
          {from("description")}
        </Field>
        {tally.length ? (
          <div className="sm:col-span-2">
            <AiNote>
              {answered?.key ? (
                <span>
                  Accounts will see that this is the payment Tally has.{" "}
                  <button type="button" className="underline" onClick={() => setPaymentKey(null)}>Change</button>
                </span>
              ) : answered ? (
                <span>Kept apart from the payment Tally has.</span>
              ) : (
                <>
                  <b>{tally.length === 1 ? "Tally already has this payment." : "Tally already has payments of this amount."}</b> Is it one of these?
                  {tally.map((t) => (
                    <span key={t.key} className="mt-2 flex flex-wrap items-center gap-2">
                      <span className="min-w-[180px] flex-1">{t.label}</span>
                      <Button size="sm" onClick={() => (setPaymentKey({ ask: ask!, key: t.key }), !paidBy && setPaidBy(t.cash ? "petty_cash" : "bank"))}>Yes, this is it</Button>
                    </span>
                  ))}
                  <span className="mt-2 block"><Button size="sm" onClick={() => setPaymentKey({ ask: ask!, key: null })}>No, a different one</Button></span>
                </>
              )}
            </AiNote>
          </div>
        ) : null}
        {similar ? (
          <div className="sm:col-span-2">
            <Callout tone="warn" className="block">
              <span className="mb-2 block text-[13px] text-body">{similar}</span>
              <Checkbox label="This is a separate expense" checked={separate} onChange={(e) => setSeparate(e.target.checked)} />
            </Callout>
          </div>
        ) : null}
        {over ? (
          <div className="sm:col-span-2">
            <Callout tone="warn" className="block">
              <span className="mb-2 block text-[13px] text-body">{over.message}</span>
              <Field label="Why it has to go over the limit" required>
                <Textarea rows={2} value={overReason} onChange={(e) => setOverReason(e.target.value)} placeholder="What it was for, and why it could not wait" />
              </Field>
              <div className="mt-2">
                <Checkbox label="Already spent: it could not wait for approval" checked={emergency} onChange={(e) => setEmergency(e.target.checked)} />
              </div>
            </Callout>
          </div>
        ) : null}
      </div>
    </Modal>
  );
}
