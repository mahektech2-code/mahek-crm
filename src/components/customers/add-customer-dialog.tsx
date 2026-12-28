"use client";

import * as React from "react";
import { Button, Checkbox, Field, Input, MoneyInput, Select, Textarea, cx } from "@/components/ui/primitives";
import { Modal, Tabs } from "@/components/ui/overlays";
import { useToast } from "@/components/ui/toast";
import { createDirectCustomer, listCustomerFormChoices } from "@/lib/actions/customer-create";
import { CustomerPlacePicker } from "@/components/customers/customer-place-picker";
import { resolveCustomerPick, rungNameOf } from "@/lib/customer-place";
import { DELIVERED_BY, DELIVERED_BY_WORD, transporterFor } from "@/lib/delivered-by";
import { needsSignedCopy } from "@/lib/erp/engines/logistics";
import type { PlaceOption, PlacePick } from "@/lib/erp/transporter-godowns";
import type { PlaceKind } from "@/lib/place-parse";
import { NEW_CUSTOMER_TAB, newCustomerSchema, seatFromPick, type NewCustomerInput } from "@/lib/new-customer";

/* ---------------------------------------------------------------------------
 * ADD CUSTOMER — the Accounts desk opening an account we invoice.
 *
 * The same five tabs the edit form has, in the same order, so somebody who has
 * corrected a record knows where everything is on a new one. What differs is
 * only what a new record needs: the mobile is asked directly (the contacts list
 * is built from it on save), the state is a fixed list rather than free text
 * (it is what a salesman's territory matches on), and the account managers are
 * a first answer rather than a move, so no reason is asked.
 *
 * The rules are `newCustomerSchema` — the server's own — run here before the
 * request goes, so a missing field is shown on its tab rather than as a toast.
 * The server runs them again regardless.
 * ------------------------------------------------------------------------- */

type Person = { id: string; name: string };
type TabKey = "details" | "address" | "commercial" | "managers";

const EMPTY = {
  name: "",
  contactPerson: "",
  phone: "",
  whatsappPhone: "",
  email: "",
  customerType: "",
  externalCode: "",
  address: "",
  gstin: "",
  creditTermDays: "30",
  creditLimit: "",
  priceTag: "",
  freightTerm: "",
  deliveryType: "",
  deliveredBy: "",
  transporter: "",
  sales: "",
  backOffice: "",
  salesManager: "",
};
type Values = typeof EMPTY;

function without(errors: Record<string, string>, key: string): Record<string, string> {
  const next = { ...errors };
  delete next[key];
  return next;
}

function paiseOf(rupees: string): number | null {
  const v = rupees.replace(/[,\s₹]/g, "");
  if (!v) return null;
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n * 100) : null;
}

type Choices = { placeTree: PlaceOption[]; priceLists: string[]; transporters: string[] };

function toInput(v: Values, allowSameName: boolean, pick: PlacePick, tree: PlaceOption[]): NewCustomerInput {
  return {
    name: v.name,
    contactPerson: v.contactPerson,
    phone: v.phone.replace(/\D/g, "").slice(-10),
    whatsappPhone: v.whatsappPhone.replace(/\D/g, "").slice(-10),
    email: v.email,
    customerType: v.customerType as NewCustomerInput["customerType"],
    // Never typed: the database gives every customer its code.
    externalCode: "",
    address: v.address,
    // The typed mirrors, from the place picked; the place itself goes as `place`.
    city: rungNameOf(pick, "city", tree),
    state: rungNameOf(pick, "state", tree),
    area: rungNameOf(pick, "area", tree),
    place: pick,
    gstin: v.gstin,
    creditTermDays: v.creditTermDays === "" ? 30 : Number(v.creditTermDays),
    creditLimitPaise: paiseOf(v.creditLimit),
    priceTag: v.priceTag,
    freightTerm: v.freightTerm as NewCustomerInput["freightTerm"],
    deliveryType: v.deliveryType,
    deliveredBy: v.deliveredBy as NewCustomerInput["deliveredBy"],
    transporter: v.transporter,
    sales: seatFromPick(v.sales),
    backOffice: seatFromPick(v.backOffice),
    salesManager: seatFromPick(v.salesManager),
    allowSameName,
  };
}

export function AddCustomerDialog(props: {
  open: boolean;
  onClose: () => void;
  onAdded: (customer: { id: string; name: string }) => void;
  /** Accounts and current employees — the list the edit form's seats offer. */
  people: Person[];
  salesManagerPeople: Person[];
  salesManagerSuggestions: Record<string, string>;
  canAssignSalesManager: boolean;
  canDecideCredit: boolean;
}) {
  if (!props.open) return null;
  // Mounted fresh on every open, so a half-filled form never leaks into the next one.
  return <AddCustomerBody {...props} />;
}

function AddCustomerBody({
  onClose,
  onAdded,
  people,
  salesManagerPeople,
  salesManagerSuggestions,
  canAssignSalesManager,
  canDecideCredit,
}: React.ComponentProps<typeof AddCustomerDialog>) {
  const { run } = useToast();
  const [tab, setTab] = React.useState<TabKey>("details");
  const [values, setValues] = React.useState<Values>(EMPTY);
  const [errors, setErrors] = React.useState<Record<string, string>>({});
  const [sameNameWarning, setSameNameWarning] = React.useState<string | null>(null);
  const [allowSameName, setAllowSameName] = React.useState(false);
  const [salesManagerTouched, setSalesManagerTouched] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [choices, setChoices] = React.useState<Choices | null>(null);
  const [pick, setPick] = React.useState<PlacePick>({});
  const [placeError, setPlaceError] = React.useState<{ kind: PlaceKind; message: string } | null>(null);
  const transporters = choices?.transporters ?? null;

  // The place tree, the price lists and the transporters are read when the
  // form opens, so each is as of now; until they land the pickers say so.
  React.useEffect(() => {
    let live = true;
    listCustomerFormChoices().then((r) => {
      if (live) setChoices(r.ok ? r.data : { placeTree: [], priceLists: [], transporters: [] });
    });
    return () => {
      live = false;
    };
  }, []);

  const set = (k: keyof Values) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) => {
    const value = e.target.value;
    setValues((v) => ({
      ...v,
      [k]: value,
      ...(k === "deliveredBy" ? { transporter: transporterFor(value, undefined, v.transporter) ?? v.transporter } : {}),
    }));
    if (errors[k]) setErrors((e) => without(e, k));
    if (k === "name") {
      setSameNameWarning(null);
      setAllowSameName(false);
    }
  };

  /** Errors per tab, so a tab carrying a problem says so in its label. */
  const tabHasError = (key: TabKey) =>
    Object.keys(errors).some((f) => (NEW_CUSTOMER_TAB[f] ?? "details") === key);
  const label = (key: TabKey, text: string) => (tabHasError(key) ? `${text} •` : text);

  function showErrors(list: { field: string; message: string }[]) {
    const next: Record<string, string> = {};
    for (const e of list) if (!next[e.field]) next[e.field] = e.message;
    setErrors(next);
    const first = list[0];
    if (first) setTab(NEW_CUSTOMER_TAB[first.field] ?? "details");
  }

  async function save() {
    const tree = choices?.placeTree ?? [];
    const placed = resolveCustomerPick(pick, tree);
    if (!placed.ok) {
      setPlaceError(placed);
      setTab("address");
      return;
    }
    setPlaceError(null);
    const input = toInput(values, allowSameName, pick, tree);
    const checked = newCustomerSchema.safeParse(input);
    if (!checked.success) {
      showErrors(checked.error.issues.map((i) => ({ field: String(i.path[0] ?? ""), message: i.message })));
      return;
    }
    if (values.creditLimit && !canDecideCredit) {
      showErrors([{ field: "creditLimitPaise", message: "Set by whoever confirms payments in Accounts." }]);
      return;
    }
    setBusy(true);
    try {
      const result = await run(createDirectCustomer(input));
      if (result.ok) {
        onAdded(result.data);
        return;
      }
      const fields = result.fieldErrors ?? [];
      if (fields.some((f) => f.field === "allowSameName")) {
        setSameNameWarning(result.error);
        setTab("details");
      }
      showErrors(fields.filter((f) => f.field !== "allowSameName"));
    } finally {
      setBusy(false);
    }
  }

  const err = (f: string) => errors[f] ?? null;

  return (
    <Modal
      open
      onClose={onClose}
      title="Add customer"
      width={780}
      footer={
        <>
          <span className="mr-auto self-center text-[12px] text-muted">
            Fields marked required must be filled. Everything else can be added later from Edit.
          </span>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" disabled={busy} onClick={save}>
            {busy ? "Adding…" : "Add customer"}
          </Button>
        </>
      }
    >
      <Tabs
        className="-mx-5 -mt-4 mb-4 px-3"
        value={tab}
        onChange={setTab}
        tabs={[
          { key: "details", label: label("details", "Details") },
          { key: "address", label: label("address", "Address & area") },
          { key: "commercial", label: label("commercial", "Commercial") },
          { key: "managers", label: label("managers", "Account managers") },
        ]}
      />

      <div className="min-h-[420px]">
        {tab === "details" ? (
          <div className="grid grid-cols-2 gap-3">
            <Field
              label="Business name" required
              hint="Exactly as it appears on the bill — the order sheet matches on it."
              error={err("name")}
              className="col-span-2"
            >
              <Input value={values.name} onChange={set("name")} placeholder="As it appears on the bill" autoFocus />
            </Field>
            {sameNameWarning ? (
              <div className="col-span-2 rounded-[4px] border border-warn-line bg-warn-soft px-3 py-2 text-[13px] text-warn-ink">
                <p>{sameNameWarning}</p>
                <div className="mt-1.5">
                  <Checkbox
                    label="It is a different shop — add it anyway"
                    checked={allowSameName}
                    onChange={(e) => setAllowSameName(e.target.checked)}
                  />
                </div>
              </div>
            ) : null}
            <Field label="Contact person" hint="Who we speak to.">
              <Input value={values.contactPerson} onChange={set("contactPerson")} />
            </Field>
            <Field label="Mobile" required hint="The number we ring." error={err("phone")}>
              <Input
                value={values.phone}
                onChange={set("phone")}
                inputMode="numeric"
                placeholder="10 digits"
                maxLength={14}
              />
            </Field>
            <Field
              label="WhatsApp number"
              hint="Only if different from the mobile."
              error={err("whatsappPhone")}
            >
              <Input
                value={values.whatsappPhone}
                onChange={set("whatsappPhone")}
                inputMode="numeric"
                placeholder="Same as mobile"
                maxLength={14}
              />
            </Field>
            <Field label="Email" hint="For statements and invoices." error={err("email")}>
              <Input type="email" value={values.email} onChange={set("email")} />
            </Field>
            <Field label="Type of business">
              <Select value={values.customerType} onChange={set("customerType")}>
                <option value="">Not stated</option>
                <option value="dealer">Dealer</option>
                <option value="retailer">Retailer</option>
                <option value="distributor">Distributor</option>
                <option value="manufacturer">Manufacturer</option>
              </Select>
            </Field>
            <Field label="Customer code" hint="Given automatically when the customer is added.">
              <Input value="" placeholder="Given on save" readOnly disabled />
            </Field>
          </div>
        ) : null}

        {tab === "address" ? (
          <div className="grid grid-cols-2 gap-3">
            <Field label="Address" className="col-span-2">
              <Textarea rows={2} value={values.address} onChange={set("address")} />
            </Field>
            {choices ? (
              <CustomerPlacePicker
                tree={choices.placeTree}
                pick={pick}
                error={placeError}
                onChange={(next) => {
                  setPick(next);
                  setPlaceError(null);
                }}
              />
            ) : (
              <p className="col-span-2 text-[13px] text-muted">Reading the list of places…</p>
            )}
            <p className="col-span-2 text-[12px] text-muted">
              The state decides which salesmen&apos;s handsets carry this shop. A district, city or area
              that is not listed is added when you save, under the one above it.
            </p>
          </div>
        ) : null}

        {tab === "commercial" ? (
          <div className="grid grid-cols-2 gap-3">
            <Field label="GSTIN" hint="Checked against its own check digit." error={err("gstin")}>
              <Input
                value={values.gstin}
                onChange={set("gstin")}
                maxLength={15}
                className="uppercase"
                placeholder="15 characters"
              />
            </Field>
            <Field label="Credit terms (days)" error={err("creditTermDays")}>
              <Input type="number" min={0} max={180} value={values.creditTermDays} onChange={set("creditTermDays")} />
            </Field>
            <Field
              label="Credit limit (₹)"
              hint={canDecideCredit ? "Blank means no limit." : "Set by whoever confirms payments in Accounts."}
              error={err("creditLimitPaise")}
            >
              <MoneyInput value={values.creditLimit} onChange={set("creditLimit")} disabled={!canDecideCredit} />
            </Field>
            <Field label="Price list" hint="Every price list in force, by its full name." className="col-span-2">
              <Select value={values.priceTag} onChange={set("priceTag")} disabled={!choices} title={values.priceTag || undefined}>
                <option value="">{choices ? "Not stated" : "Loading price lists…"}</option>
                {(choices?.priceLists ?? []).map((n) => (
                  <option key={n} value={n}>
                    {n}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label="Freight">
              <Select value={values.freightTerm} onChange={set("freightTerm")}>
                <option value="">Not stated</option>
                <option value="paid">Paid — built into the price</option>
                <option value="to_pay">To pay — the shop pays on delivery</option>
                <option value="paid_by_customer">Paid by customer — we pay, and add it to their bill</option>
              </Select>
            </Field>
            <Field label="Delivery">
              <Select value={values.deliveryType} onChange={set("deliveryType")}>
                <option value="">Not stated</option>
                <option value="Door Delivery">Door delivery</option>
                <option value="Godown Delivery">Godown delivery</option>
              </Select>
            </Field>
            <Field label="Delivered by">
              <Select value={values.deliveredBy} onChange={set("deliveredBy")}>
                <option value="">Not stated</option>
                {DELIVERED_BY.map((v) => (
                  <option key={v} value={v}>
                    {DELIVERED_BY_WORD[v]}
                  </option>
                ))}
              </Select>
            </Field>
            {values.deliveredBy === "transporter" || values.deliveredBy === "customer_decides" ? (
              <Field label="Transporter" hint="Who carries their goods. The ERP fills each order's transporter from this.">
                <Select value={values.transporter} onChange={set("transporter")} disabled={transporters === null}>
                  <option value="">{transporters === null ? "Loading transporters…" : "Not stated"}</option>
                  {(transporters ?? []).filter((t) => !needsSignedCopy(t)).map((t) => (
                    <option key={t} value={t}>
                      {t}
                    </option>
                  ))}
                </Select>
              </Field>
            ) : null}
          </div>
        ) : null}

        {tab === "managers" ? (
          <div className="grid grid-cols-2 gap-3">
            <Field
              label="Account manager · sales" required
              hint="Whose book this account is in — their Call Log, collections and target."
              error={err("sales")}
            >
              <Select
                value={values.sales}
                onChange={(e) => {
                  const picked = e.target.value;
                  const suggested = salesManagerSuggestions[picked];
                  setValues((v) => ({
                    ...v,
                    sales: picked,
                    // The org chart's suggestion, only while nobody has answered it.
                    ...(!salesManagerTouched && suggested && canAssignSalesManager
                      ? { salesManager: suggested }
                      : {}),
                  }));
                  if (errors.sales) setErrors((e) => without(e, "sales"));
                }}
              >
                <option value="">Pick somebody</option>
                {people.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </Select>
              {values.sales.startsWith("emp:") ? (
                <span className="mt-1 block text-[12px] text-warn-ink">
                  No MahekOne sign-in: the account is recorded under their name but lands on nobody&apos;s
                  Call Log or handset until they have one.
                </span>
              ) : null}
            </Field>
            <Field
              label="Account manager · back office"
              hint="Dispatch, billing and paperwork."
              error={err("backOffice")}
            >
              <Select value={values.backOffice} onChange={set("backOffice")}>
                <option value="">Unassigned</option>
                {people.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </Select>
            </Field>
            <Field
              label="Sales manager"
              hint={
                canAssignSalesManager
                  ? "Who the salesperson answers to. Suggested from the org chart."
                  : "Only a manager or admin can set this."
              }
              error={err("salesManager")}
            >
              <Select
                value={values.salesManager}
                disabled={!canAssignSalesManager}
                onChange={(e) => {
                  setSalesManagerTouched(true);
                  set("salesManager")(e);
                }}
              >
                <option value="">Unassigned</option>
                {salesManagerPeople.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </Select>
            </Field>
            <div
              className={cx(
                "col-span-2 rounded-[4px] border border-line bg-canvas px-3 py-2.5 text-[13px] text-body",
              )}
            >
              On save the account appears straight away in Accounts and the CRM, on the sales account
              manager&apos;s Call Log and collections list, and on their handset at its next sync if the
              state and city are inside their territory. The people named here are notified.
            </div>
          </div>
        ) : null}
      </div>
    </Modal>
  );
}
