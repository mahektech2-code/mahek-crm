import "server-only";
import { requireUser } from "@/lib/auth";
import { listUserApps, listUserModules } from "@/lib/access";
import { levelInApp } from "@/lib/access-control";
import type { SectionKey } from "./types";

/* ---------------------------------------------------------------------------
 * Who may open which section, and act in it.
 *
 * Modules decide what a delegate SEES (PRD §5.4); the level on the Founder
 * app decides what they may DO. Admin is the founder: every action. A manager
 * acts inside the modules they hold. An associate reads — except on the two
 * desks associates have always run, price lists and WhatsApp.
 *
 * Every server action checks this on the server; the shell hides what a
 * person cannot open, and a hidden link is not a permission (PRD P11).
 * ------------------------------------------------------------------------- */

export const SECTION_MODULE: Record<SectionKey, string> = {
  company: "founder.overview",
  inbox: "founder.inbox",
  sales: "founder.crm",
  margins: "founder.margins",
  costing: "founder.cost-calculator",
  team: "founder.team",
  customers: "founder.customers",
  leads: "founder.leads",
  enquiries: "founder.enquiries",
  calling: "founder.calling",
  field: "founder.field",
  service: "founder.service",
  money: "founder.money",
  deadlines: "founder.accounts-deadlines",
  expenses: "founder.expenses",
  prices: "founder.price-lists",
  whatsapp: "founder.whatsapp",
  people: "founder.people",
  system: "founder.system",
  /* Last, so it is never the section somebody lands on: it is always open. */
  tasks: "founder.my-tasks",
  feedback: "founder.feedback",
};

export class NotAllowedHere extends Error {}

export async function founderAccess() {
  const user = await requireUser();
  const apps = await listUserApps(user.id);
  if (!apps.includes("founder")) throw new NotAllowedHere("HQ is not on your account.");
  const modules = await listUserModules(user.id, "founder");
  const keys = new Set(modules.map((m) => m.key));
  const level = (await levelInApp(user, "founder")) ?? "associate";
  /* The Cost calculator is the OWNER's (PRD: owner-only): its module is not
     enough without the admin level on HQ, because "no module rows means the
     whole app" would otherwise open it to every HQ delegate. */
  const allowed = (Object.keys(SECTION_MODULE) as SectionKey[]).filter((s) => keys.has(SECTION_MODULE[s]) && (s !== "costing" || level === "admin"));
  return { user, allowed, level };
}

/**
 * THE SAME GATE, FOR A PAGE OR A LAYOUT.
 *
 * Next renders a page beside the layouts above it, not after them, so the
 * Founder layout's redirect for somebody without the app does not stop
 * `founderAccess` running in the page underneath — and its throw was printed
 * as a stack trace for every refused visit, hundreds an hour, burying the
 * errors that mean something. A render refuses the way the layout does: to
 * the launcher. Nothing is widened — the person is sent away either way —
 * and a server action keeps the throw, which `refusal()` turns into words.
 */
export async function founderPageAccess() {
  const user = await requireUser();
  if (!(await listUserApps(user.id)).includes("founder")) {
    // Imported lazily, as `requireUser` does: next/navigation pulls in the
    // client React runtime, which a test importing this file cannot load.
    const { redirect } = await import("next/navigation");
    redirect("/apps");
  }
  return founderAccess();
}

export async function requireSection(section: SectionKey) {
  const a = await founderAccess();
  if (!a.allowed.includes(section)) {
    throw new NotAllowedHere("That section is not part of your access.");
  }
  return a;
}

/** Acting needs the section AND a level that may act in it. */
export async function requireActIn(section: SectionKey) {
  const a = await requireSection(section);
  if (a.level === "admin") return a;
  if (a.level === "manager") return a;
  if (section === "prices" || section === "whatsapp") return a;
  throw new NotAllowedHere("Your access to HQ is read-only here. The founder or a manager-level delegate can do this.");
}

/**
 * WHICH SECTIONS OWN A NOTE'S TARGET.
 *
 * "Add a note" posted to an action that asked only whether the caller held the
 * Founder app — so a delegate given Money alone could write a note against an
 * employee, a complaint or a price list by sending a different `kind`, and an
 * associate the screen calls read-only could write against anything. A note is
 * an act in the section the record belongs to, so it is asked exactly as
 * `runAction` asks: the section's module, and a level that may act there.
 *
 * Several sections draw the same kind of record — a customer is on Customers
 * and on Money, a person on four screens — so holding ANY of them is enough. A
 * kind nobody listed here is refused rather than guessed at: a new note target
 * added without a line here fails shut, which is the direction to fail.
 */
export const NOTE_SECTIONS: Record<string, readonly SectionKey[]> = {
  customer: ["customers", "money"],
  user: ["team", "field", "calling", "people"],
  employee: ["people"],
  order: ["sales"],
  lead_funnel: ["sales"],
  bill: ["money"],
  payment_receipt: ["money"],
  aging_bucket: ["money"],
  price_list: ["prices"],
  price_request: ["prices"],
  enquiry: ["enquiries"],
  lead: ["leads"],
  lead_cohort: ["leads"],
  complaint: ["service"],
  whatsapp_readiness: ["whatsapp"],
  system_source: ["system"],
};

export async function requireNoteIn(kind: string) {
  const sections = NOTE_SECTIONS[kind] ?? [];
  let refusal: unknown = new NotAllowedHere("A note cannot be added to that record here.");
  for (const section of sections) {
    try {
      return await requireActIn(section);
    } catch (e) {
      refusal = e;
    }
  }
  throw refusal;
}
