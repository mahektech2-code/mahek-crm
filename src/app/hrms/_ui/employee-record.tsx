import Link from "next/link";
import type { EmployeeRecord, PartState, RecordDocument } from "@/lib/hrms/services/employee-record";
import { coverLine, serviceLength, shareLine, SCHEMES, type RecordPart } from "@/lib/hrms/services/employee-record-rules";
import { hrmsLink } from "@/lib/hrms/registry";
import { daysBetweenISO, monthName } from "@/lib/hrms/time";
import { fd, fdLong, inr } from "@/lib/erp/ui";
import { cx } from "@/components/ui/primitives";
import { Badge } from "@/app/erp/_ui/badge";
import {
  AddFamily,
  AddPrevious,
  AddressDecision,
  DocumentActions,
  EditRecord,
  FamilyRowActions,
  PreviousActions,
  RevealId,
  SendReminder,
  VerifyPart,
} from "./employee-record-client";

/**
 * ONE EMPLOYEE'S RECORD (Dec 2026 canvas, "Employee") — HR's view of a
 * person: the header with how complete the record is, nine tabs, and on
 * Profile the personal facts, addresses, family and nominees, previous
 * employer, joining documents, the company's things, money at a glance and
 * recent changes. Every fact says whether HR verified it; ID numbers are
 * masked until revealed, and a reveal is logged. A manager reads their
 * team's record here with no ID numbers, pay or bank, and no buttons.
 *
 * Every figure is `employeeRecord()` (`services/employee-record.ts`).
 */

type Rec = NonNullable<EmployeeRecord>;

export const RECORD_TABS = [
  { key: "profile", label: "Profile" },
  { key: "employment", label: "Employment" },
  { key: "documents", label: "Documents" },
  { key: "pay", label: "Pay & bank", hr: true },
  { key: "attendance", label: "Attendance & leave" },
  { key: "advances", label: "Advance ledger", hr: true },
  { key: "assets", label: "Assets" },
  { key: "performance", label: "Performance" },
  { key: "history", label: "History" },
] as const;
export type RecordTab = (typeof RECORD_TABS)[number]["key"];

const CARD = "rounded-[8px] border border-line bg-surface p-4";
const H2 = "text-[15px] font-bold text-ink";
const K = "text-[12px] text-muted";
const V = "mt-0.5 text-[13.5px] font-medium text-ink";
const money = (p: number | null | undefined) => (p == null ? "—" : inr(p) || "₹0");
const dash = (v: string | null | undefined) => (v ? v : "—");
const daysAgo = (on: string, today: string) => {
  const d = daysBetweenISO(on, today);
  return d <= 0 ? "today" : d === 1 ? "yesterday" : `${d} days ago`;
};
const ordinal = (n: number) => `${n}${n % 100 >= 11 && n % 100 <= 13 ? "th" : ["th", "st", "nd", "rd"][n % 10] ?? "th"}`;
const TH = "bg-heading px-3 py-2.5 text-left text-[11px] font-bold tracking-[0.05em] text-white uppercase";
const TD = "border-b border-divider px-3 py-[9px] text-body";

function Fact({ k, children, mono }: { k: string; children: React.ReactNode; mono?: boolean }) {
  return (
    <div className="min-w-0">
      <div className={K}>{k}</div>
      <div className={cx(V, mono && "font-mono tabular-nums")}>{children}</div>
    </div>
  );
}

function Tick() {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" aria-hidden="true">
      <path d="M5 12l5 5 9-10" />
    </svg>
  );
}

/** "Verified by Sneha (HR) · 12 Mar 2024", or "Awaiting HR" and, for HR, Verify. */
function PartStatus({ rec, part, empty }: { rec: Rec; part: RecordPart; empty?: boolean }) {
  const s: PartState = rec.parts[part];
  const hr = rec.access === "hr";
  if (s.verified)
    return (
      <span className="inline-flex h-[22px] items-center gap-[5px] rounded-[5px] bg-success-soft px-2 text-[12px] font-semibold whitespace-nowrap text-success">
        <Tick />
        Verified{s.by ? ` by ${s.by} (HR)` : ""}
        {s.at ? ` · ${fdLong(s.at)}` : ""}
      </span>
    );
  if (empty) return null;
  return (
    <span className="inline-flex items-center gap-2">
      <Badge label={s.lapsed ? "Changed · awaiting HR" : "Awaiting HR"} tone="warn" />
      {hr ? <VerifyPart employeeId={rec.employee.id} part={part} /> : null}
    </span>
  );
}

const DOC_BADGE: Record<RecordDocument["state"], { l: string; tone: "success" | "danger" | "warn" | "muted" }> = {
  verified: { l: "Verified", tone: "success" },
  missing: { l: "Missing", tone: "danger" },
  to_verify: { l: "To verify", tone: "warn" },
  not_needed: { l: "Not needed", tone: "muted" },
};
const docBadge = (d: RecordDocument) => (d.kind === "appointment" && d.state === "verified" ? { l: "Signed", tone: "success" as const } : DOC_BADGE[d.state]);

export function EmployeeRecordView({ rec, tab }: { rec: Rec; tab: RecordTab }) {
  const e = rec.employee;
  const hr = rec.access === "hr";
  const base = `/hrms/employee/${e.id}`;
  const directory = hrmsLink("employees", { open: e.id, scope: "all" });
  const tabs = RECORD_TABS.filter((t) => hr || !("hr" in t && t.hr));
  const reminderWhy = !rec.missing.length ? "Nothing is missing from this record" : !e.hasAccount ? "No MahekOne sign-in to remind — give them access first" : undefined;
  const line = [e.position, e.department, e.office].filter(Boolean).join(" · ");

  return (
    <div className="flex flex-col gap-4 px-7 pt-5 pb-12">
      <div className="text-[13px] text-muted">
        <Link href={hrmsLink("employees", { scope: "all" })} className="text-brand-hover no-underline hover:text-brand-deep">
          Employees
        </Link>{" "}
        / {e.name}
      </div>

      {/* ------------------------------------------------------------ header */}
      <section className={cx(CARD, "flex flex-wrap items-center gap-[18px] p-[18px]")}>
        {e.photoId ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={`/api/attachments/${e.photoId}`} alt="" className="size-[72px] flex-none rounded-full object-cover" />
        ) : (
          <div className="grid size-[72px] flex-none place-items-center rounded-full bg-brand-soft text-[12px] font-semibold text-brand-hover">Photo</div>
        )}
        <div className="min-w-0 flex-[1_1_320px]">
          <div className="flex flex-wrap items-center gap-2.5">
            <h1 className="m-0 text-[22px] leading-7 font-bold tracking-[-0.02em] text-ink">{e.name}</h1>
            {e.employmentType ? <Badge label={e.employmentType} tone={e.employmentType === "Permanent" ? "success" : "neutral"} /> : null}
            {rec.payCycle ? <Badge label={`${rec.payCycle.label} cycle · ${ordinal(rec.payCycle.payDay)}`} tone="neutral" /> : null}
            {e.status !== "active" ? <Badge label={e.status === "inactive" ? "Inactive" : "Status not set"} tone="muted" /> : null}
          </div>
          <div className="mt-1 text-[13px] text-muted">
            <span className="font-mono tabular-nums">{e.code}</span>
            {line ? ` · ${line}` : ""}
            {rec.manager ? (
              <>
                {" · reports to "}
                {hr ? (
                  <Link href={`/hrms/employee/${rec.manager.id}`} className="text-brand-hover no-underline hover:text-brand-deep">
                    {rec.manager.name}
                  </Link>
                ) : (
                  rec.manager.name
                )}
              </>
            ) : null}
          </div>
          <div className="mt-2 flex flex-wrap gap-4 text-[13px] text-body">
            {e.joined ? (
              <span>
                Joined <b className="text-ink">{fdLong(e.joined)}</b> · {serviceLength(e.joined, e.left ?? rec.today)}
              </span>
            ) : (
              <span>Joining date not recorded</span>
            )}
            {e.phoneMasked ? <span className="font-mono tabular-nums">{e.phoneMasked}</span> : null}
            <span>
              Blood group <b className="text-ink">{dash(e.bloodGroup)}</b>
            </span>
          </div>
        </div>
        <div className="min-w-[220px] flex-[0_1_260px]">
          <div className="flex justify-between text-[12px]">
            <span className="text-muted">Record complete</span>
            <b className="text-ink">{rec.complete}%</b>
          </div>
          <div className="mt-1.5 h-1.5 rounded-[3px] bg-divider">
            <div className="h-1.5 rounded-[3px] bg-brand" style={{ width: `${rec.complete}%` }} />
          </div>
          {rec.missing.length ? <div className="mt-1.5 text-[12px] font-semibold text-danger">Missing: {rec.missing.join(", ")}</div> : <div className="mt-1.5 text-[12px] text-success">Nothing missing</div>}
        </div>
        {hr ? (
          <div className="flex gap-2">
            <SendReminder employeeId={e.id} why={reminderWhy} />
            <EditRecord
              employeeId={e.id}
              init={{
                employmentType: e.employmentType ?? "",
                education: e.education ?? "",
                bloodGroup: e.bloodGroup ?? "",
                emergencyName: e.emergencyName ?? "",
                emergencyRelation: e.emergencyRelation ?? "",
                nativePlace: e.nativePlace ?? "",
              }}
            />
          </div>
        ) : null}
      </section>

      {/* -------------------------------------------------------------- tabs */}
      <nav className="flex gap-0.5 overflow-x-auto border-b border-line" aria-label="Record">
        {tabs.map((t) => (
          <Link
            key={t.key}
            href={t.key === "profile" ? base : `${base}?tab=${t.key}`}
            aria-current={t.key === tab ? "page" : undefined}
            className={cx(
              "-mb-px border-b-2 px-3.5 py-2.5 text-[13.5px] whitespace-nowrap no-underline hover:no-underline",
              t.key === tab ? "border-brand font-semibold text-brand-hover" : "border-transparent text-body hover:text-ink",
            )}
          >
            {t.label}
            {t.key === "documents" && rec.documentsWaiting ? (
              <span className="ml-1.5 inline-flex h-[18px] items-center rounded-[5px] bg-danger-soft px-1.5 text-[11px] font-semibold text-danger">{rec.documentsWaiting}</span>
            ) : null}
          </Link>
        ))}
      </nav>

      {tab === "profile" ? <Profile rec={rec} directory={directory} /> : null}
      {tab === "employment" ? <Employment rec={rec} directory={directory} /> : null}
      {tab === "documents" ? <Documents rec={rec} /> : null}
      {tab === "pay" && hr ? <PayBank rec={rec} /> : null}
      {tab === "attendance" ? <AttendanceLeave rec={rec} /> : null}
      {tab === "advances" && hr ? <AdvanceLedger rec={rec} /> : null}
      {tab === "assets" ? <Assets rec={rec} /> : null}
      {tab === "performance" ? <Performance /> : null}
      {tab === "history" ? <History rec={rec} /> : null}
    </div>
  );
}

/* ================================================================ PROFILE */

function Profile({ rec, directory }: { rec: Rec; directory: string }) {
  const e = rec.employee;
  const hr = rec.access === "hr";
  const pendingOf = (k: "current" | "permanent") => rec.pending.find((p) => p.kind === k);
  const cur = pendingOf("current");
  const perm = pendingOf("permanent");
  const addrBadge = rec.pending.length ? (
    <Badge label="Employee edited · awaiting HR" tone="warn" />
  ) : rec.parts.address_current.verified && (rec.parts.address_permanent.verified || !e.permanentAddress) ? (
    <Badge label="Verified" tone="success" />
  ) : e.address || e.permanentAddress ? (
    <Badge label="Awaiting HR" tone="warn" />
  ) : null;
  const gaps = rec.nomineeGaps;

  return (
    <div className="flex flex-wrap items-start gap-4">
      <div className="flex min-w-0 flex-[3_1_560px] flex-col gap-4">
        {/* ---------------------------------------------------------- personal */}
        <section className={CARD}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className={H2}>Personal</h2>
            <PartStatus rec={rec} part="personal" />
          </div>
          <div className="mt-3.5 grid grid-cols-2 gap-x-4 gap-y-3.5 lg:grid-cols-4">
            <Fact k="Full name">{e.name}</Fact>
            <Fact k="Date of birth">{e.dob ? fdLong(e.dob) : "—"}</Fact>
            <Fact k="Gender">{dash(e.gender)}</Fact>
            <Fact k="Education">{dash(e.education)}</Fact>
            <Fact k="Aadhaar">
              <RevealId employeeId={e.id} field="aadhaar" masked={e.aadhaarMasked} canReveal={hr} />
            </Fact>
            <Fact k="PAN">
              <RevealId employeeId={e.id} field="pan" masked={e.panMasked} canReveal={hr} />
            </Fact>
            <Fact k="Emergency contact">{e.emergencyName ? [e.emergencyName, e.emergencyRelation?.toLowerCase()].filter(Boolean).join(" · ") : "—"}</Fact>
            <Fact k="Emergency phone" mono>
              {dash(e.emergencyPhoneMasked)}
            </Fact>
          </div>
          {hr ? (
            <div className="mt-3 flex items-center gap-1.5 text-[12px] text-muted">
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                <rect x="5" y="11" width="14" height="10" rx="2" />
                <path d="M8 11V8a4 4 0 0 1 8 0v3" />
              </svg>
              Revealing an ID is logged with your name and reason.
            </div>
          ) : null}
        </section>

        {/* --------------------------------------------------------- addresses */}
        <section className={CARD}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className={H2}>Addresses</h2>
            {addrBadge}
          </div>
          <div className="mt-3 grid grid-cols-1 gap-3 md:grid-cols-3">
            <AddressBox
              label="Current"
              value={e.address}
              pending={cur}
              verified={rec.parts.address_current.verified}
              proof={rec.addressProof}
              today={rec.today}
              hr={hr}
              employeeId={e.id}
              part="address_current"
            />
            <AddressBox
              label="Permanent"
              value={e.permanentAddress}
              pending={perm}
              verified={rec.parts.address_permanent.verified}
              proof={rec.addressProof}
              today={rec.today}
              hr={hr}
              employeeId={e.id}
              part="address_permanent"
            />
            <div className="rounded-[8px] border border-divider p-3">
              <div className={K}>Native place</div>
              <div className={cx(V, "leading-5")}>{dash(e.nativePlace)}</div>
            </div>
          </div>
          {hr && rec.pending.length ? <AddressDecision employeeId={e.id} pending={rec.pending} /> : null}
        </section>

        {/* ------------------------------------------------------------ family — HR's only */}
        {hr ? (
        <section className={CARD}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className={H2}>Family, dependents &amp; nominees</h2>
            <span className="inline-flex items-center gap-3">
              {rec.family.length ? <PartStatus rec={rec} part="family" /> : null}
              {hr ? <AddFamily employeeId={e.id} /> : null}
            </span>
          </div>
          {rec.family.length ? (
            <div className="mt-3 overflow-x-auto">
              <table className="w-full min-w-[600px] border-separate border-spacing-0 overflow-clip rounded-[7px] text-[13px]">
                <thead>
                  <tr>
                    {[
                      ["Name", "26%"],
                      ["Relation", "14%"],
                      ["Date of birth", "16%"],
                      ["Covered under", "24%"],
                      ["Nominee share", "20%"],
                    ].map(([h, w]) => (
                      <th key={h} scope="col" style={{ width: w }} className={TH}>
                        {h}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {rec.family.map((m) => {
                    const shares = shareLine(m);
                    const missingHere = !shares ? gaps.filter((g) => m.covered[g]) : [];
                    return (
                      <tr key={m.id} className="[&:last-child>td]:border-0">
                        <td className={cx(TD, "font-semibold text-ink")}>
                          <div>{m.name}</div>
                          {hr ? <FamilyRowActions employeeId={e.id} member={{ id: m.id, name: m.name, relation: m.relation, dob: m.dob, covered: m.covered, share: m.share }} /> : null}
                        </td>
                        <td className={TD}>{m.relation}</td>
                        <td className={TD}>{m.dob ? fdLong(m.dob) : "—"}</td>
                        <td className={TD}>{coverLine(m) || "—"}</td>
                        <td className={TD}>
                          {shares ||
                            (missingHere.length ? (
                              <Badge label={`${missingHere.map((g) => SCHEMES.find((s) => s.key === g)!.label).join(" · ")} nominee missing`} tone="danger" />
                            ) : (
                              "—"
                            ))}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="mt-3 text-[13px] text-muted">Nobody is listed yet.{hr ? " Add the spouse, children and parents the schemes cover." : ""}</div>
          )}
          <div className="mt-2.5 text-[12px] text-muted">
            {[
              "Spouse Aadhaar is not collected — no scheme here requires it.",
              e.anniversary ? `Marriage anniversary: ${fd(e.anniversary)}.` : null,
              e.nominee ? `Nominee the employee named: ${e.nominee.name}${e.nominee.relation ? ` (${e.nominee.relation.toLowerCase()})` : ""}.` : null,
              gaps.length && rec.family.length ? `Shares under ${gaps.map((g) => SCHEMES.find((s) => s.key === g)!.label).join(" and ")} come to less than 100%.` : null,
            ]
              .filter(Boolean)
              .join(" ")}
          </div>
        </section>
        ) : null}

        {/* ------------------------------------------------- previous employer */}
        <section className={CARD}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className={H2}>Previous employer</h2>
            <span className="inline-flex items-center gap-3">
              {rec.previous[0] ? rec.previous[0].checkedAt ? <Badge label="Reference checked" tone="success" /> : <Badge label="Reference not checked" tone="warn" /> : null}
              {hr ? <AddPrevious employeeId={e.id} /> : null}
            </span>
          </div>
          {rec.previous.length === 0 ? <div className="mt-3 text-[13px] text-muted">None recorded — a first job, or not asked yet.</div> : null}
          {rec.previous.map((p, i) => (
            <div key={p.id} className={cx("mt-3.5", i > 0 && "border-t border-divider pt-3.5")}>
              <div className="grid grid-cols-2 gap-x-4 gap-y-3.5 lg:grid-cols-4">
                <Fact k="Company">{p.company}</Fact>
                <Fact k="Designation">{dash(p.designation)}</Fact>
                <Fact k="Last drawn" mono>
                  {hr ? (p.lastDrawnPaise != null ? `${money(p.lastDrawnPaise)} / mo` : "—") : "—"}
                </Fact>
                <Fact k="Contact">{[p.contactName, p.contactPhoneMasked].filter(Boolean).join(" · ") || "—"}</Fact>
              </div>
              {hr ? (
                <div className="mt-2.5 flex flex-wrap items-center gap-3 text-[12px] text-muted">
                  {p.checkedAt ? <span>Reference checked{p.checkedBy ? ` by ${p.checkedBy}` : ""} · {fdLong(p.checkedAt)}</span> : null}
                  <PreviousActions
                    employeeId={e.id}
                    p={{ id: p.id, company: p.company, designation: p.designation, lastDrawnPaise: p.lastDrawnPaise, contactName: p.contactName, contactPhone: p.contactPhone, checkedAt: p.checkedAt }}
                  />
                </div>
              ) : null}
            </div>
          ))}
        </section>
      </div>

      {/* ================================================================ aside */}
      <aside className="flex min-w-0 flex-[1_1_300px] flex-col gap-4">
        <section className={CARD}>
          <h2 className={H2}>Joining documents</h2>
          <div className="mt-2 flex flex-col text-[13px]">
            {rec.documents.map((d) => {
              const b = docBadge(d);
              return (
                <div key={d.kind} className="flex items-center justify-between gap-2 border-b border-divider py-2 last:border-0">
                  <span className="text-body">{d.label}</span>
                  <span className="inline-flex items-center gap-2">
                    {hr && d.state !== "verified" ? <DocumentActions employeeId={e.id} doc={d} compact /> : null}
                    <Badge label={b.l} tone={b.tone} />
                  </span>
                </div>
              );
            })}
          </div>
        </section>

        <section className={CARD}>
          <h2 className={H2}>With the company&rsquo;s things</h2>
          <div className="mt-3 flex flex-col gap-2.5 text-[13px]">
            {e.companyMobileMasked ? (
              <div>
                <div className="font-semibold text-ink">Company SIM · {e.companyMobileMasked}</div>
                <div className={K}>The number on the record</div>
              </div>
            ) : null}
            {rec.assets
              .filter((a) => a.status !== "Restored")
              .map((a) => (
                <div key={a.id}>
                  <div className="font-semibold text-ink">
                    {a.name}
                    {a.qty > 1 ? ` × ${a.qty}` : ""}
                  </div>
                  <div className={K}>
                    {a.code} · issued {fdLong(a.date)}
                    {a.status !== "Assigned" ? ` · ${a.status.toLowerCase()}` : ""}
                  </div>
                </div>
              ))}
            <div>
              <div className="font-semibold text-ink">ID card</div>
              <div className={K}>{e.idCard ? "Issued · on the ID cards list" : "Not issued yet"}</div>
            </div>
            {!e.companyMobileMasked && !rec.assets.some((a) => a.status !== "Restored") ? <div className={K}>Nothing else of the company&rsquo;s is with them.</div> : null}
          </div>
        </section>

        {rec.money ? (
          <section className={CARD}>
            <h2 className={H2}>Money at a glance</h2>
            <div className="mt-3 grid grid-cols-2 gap-3">
              <Fact k="Gross / month" mono>
                {money(rec.money.grossPaise)}
              </Fact>
              <Fact k="Advance outstanding" mono>
                {money(rec.money.owedPaise)}
              </Fact>
              <Fact k="EMI" mono>
                {rec.money.emi && rec.money.owedPaise ? `${money(rec.money.emi.monthlyPaise)}${rec.money.emi.lastOn ? ` · ${monthName(rec.money.emi.lastOn.slice(0, 7)).slice(0, 3)}` : ""}` : "—"}
              </Fact>
              <Fact k="Leave taken this year">{`${rec.money.leaveTaken} day${rec.money.leaveTaken === 1 ? "" : "s"}${rec.money.leaveWaiting ? ` · ${rec.money.leaveWaiting} waiting` : ""}`}</Fact>
            </div>
          </section>
        ) : null}

        <section className={CARD}>
          <div className="flex items-center justify-between gap-2">
            <h2 className={H2}>Recent changes</h2>
            <Link href={`/hrms/employee/${e.id}?tab=history`} className="text-[13px] text-brand-hover no-underline hover:text-brand-deep">
              All →
            </Link>
          </div>
          <div className="mt-3 flex flex-col gap-3 text-[13px]">
            {rec.history.length === 0 ? <div className={K}>Nothing changed on HRMS yet.</div> : null}
            {rec.history.slice(0, 4).map((h) => (
              <div key={h.id}>
                <div className="text-ink">
                  <b>{h.what}</b>
                </div>
                <div className={K}>
                  {fd(h.at)}
                  {h.by ? ` · ${h.by}` : ""}
                  {h.detail ? ` · ${h.detail}` : ""}
                </div>
              </div>
            ))}
          </div>
        </section>
        {hr ? (
          <Link href={directory} className="text-[13px] text-brand-hover no-underline hover:text-brand-deep">
            Name, job, pay and bank are edited on the People list →
          </Link>
        ) : null}
      </aside>
    </div>
  );
}

function AddressBox({
  label,
  value,
  pending,
  verified,
  proof,
  today,
}: {
  label: string;
  value: string | null;
  pending?: { oldValue: string | null; at: string };
  verified: boolean;
  proof: { verified: boolean } | null;
  today: string;
  hr: boolean;
  employeeId: string;
  part: RecordPart;
}) {
  return (
    <div className={cx("rounded-[8px] border p-3", pending ? "border-warn-line bg-warn-soft/40" : "border-divider")}>
      <div className={K}>
        {label}
        {pending ? ` · changed ${daysAgo(pending.at, today)}` : ""}
      </div>
      <div className={cx(V, "leading-5")}>{dash(value)}</div>
      {pending ? (
        <div className="mt-1.5 text-[12px] text-warn-ink">Was: {pending.oldValue || "nothing"}</div>
      ) : value ? (
        verified ? (
          <div className="mt-1.5 text-[12px] text-success">{proof?.verified ? "Proof verified · address proof" : "Verified by HR"}</div>
        ) : (
          <div className="mt-1.5 text-[12px] text-muted">Not verified yet</div>
        )
      ) : null}
    </div>
  );
}

/* ============================================================= EMPLOYMENT */

function Employment({ rec, directory }: { rec: Rec; directory: string }) {
  const e = rec.employee;
  const hr = rec.access === "hr";
  return (
    <div className="flex flex-col gap-4">
      <section className={CARD}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className={H2}>Employment</h2>
          {hr ? (
            <Link href={directory} className="text-[13px] text-brand-hover no-underline hover:text-brand-deep">
              Edit on the People list →
            </Link>
          ) : null}
        </div>
        <div className="mt-3.5 grid grid-cols-2 gap-x-4 gap-y-3.5 lg:grid-cols-4">
          <Fact k="Employee ID" mono>
            {e.code}
          </Fact>
          <Fact k="Employment type">{dash(e.employmentType)}</Fact>
          <Fact k="Status">{e.status === "active" ? "Active" : e.status === "inactive" ? "Inactive" : "Not set"}</Fact>
          <Fact k="Joined">{e.joined ? `${fdLong(e.joined)} · ${serviceLength(e.joined, e.left ?? rec.today)}` : "—"}</Fact>
          <Fact k="Position">{dash(e.position)}</Fact>
          <Fact k="Position type">{dash(e.department)}</Fact>
          <Fact k="Office">{dash(e.office)}</Fact>
          <Fact k="Sales area">{dash(e.area)}</Fact>
          <Fact k="Reports to">{rec.manager ? `${rec.manager.name}${rec.manager.position ? ` · ${rec.manager.position}` : ""}` : "Not on the org chart"}</Fact>
          {hr ? (
            <>
              <Fact k="PF / ESIC">{e.pfEsic == null ? "—" : e.pfEsic ? "Applicable" : "Not applicable"}</Fact>
              <Fact k="UAN" mono>
                {dash(e.uan)}
              </Fact>
              <Fact k="ESIC number" mono>
                {dash(e.esicNo)}
              </Fact>
            </>
          ) : null}
          {e.left ? <Fact k="Leaving date">{fdLong(e.left)}</Fact> : null}
          <Fact k="Record">{e.source === "hrms" ? "Signed up in HRMS" : "From the employee sheet"}</Fact>
        </div>
      </section>
      <section className={CARD}>
        <div className="flex items-center justify-between gap-2">
          <h2 className={H2}>Reporting line</h2>
          <Link href="/hrms/org" className="text-[13px] text-brand-hover no-underline hover:text-brand-deep">
            Org chart →
          </Link>
        </div>
        <div className="mt-3 text-[13px] text-body">
          {rec.manager ? (
            <div>
              Reports to <b className="text-ink">{rec.manager.name}</b>
              {rec.manager.position ? ` · ${rec.manager.position}` : ""}
            </div>
          ) : (
            <div className="text-muted">Nobody is named as their manager on the org chart.</div>
          )}
          <div className="mt-3 text-[12px] text-muted">{rec.reports.length ? `${rec.reports.length} report${rec.reports.length === 1 ? "s" : ""} to them` : "Nobody reports to them."}</div>
          {rec.reports.length ? (
            <div className="mt-1.5 flex flex-wrap gap-2">
              {rec.reports.map((r) =>
                hr ? (
                  <Link key={r.id} href={`/hrms/employee/${r.id}`} className="rounded-[6px] border border-line px-2.5 py-1 text-[13px] text-ink no-underline hover:border-brand hover:no-underline">
                    {r.name}
                    {r.position ? <span className="text-muted"> · {r.position}</span> : null}
                  </Link>
                ) : (
                  <span key={r.id} className="rounded-[6px] border border-line px-2.5 py-1 text-[13px] text-ink">
                    {r.name}
                  </span>
                ),
              )}
            </div>
          ) : null}
        </div>
      </section>
    </div>
  );
}

/* ============================================================== DOCUMENTS */

function Documents({ rec }: { rec: Rec }) {
  const hr = rec.access === "hr";
  return (
    <section className={CARD}>
      <h2 className={H2}>Joining documents</h2>
      <p className="mt-1 text-[13px] text-muted">
        {hr ? "A received document is checked against the original and then verified. Scans open only for the HR team." : "What HR holds for this person. The scans are the HR team’s."}
      </p>
      <div className="mt-3 overflow-x-auto">
        <table className="w-full min-w-[640px] border-separate border-spacing-0 overflow-clip rounded-[7px] text-[13px]">
          <thead>
            <tr>
              {["Document", "Status", "Received", "Verified", hr ? "" : null]
                .filter((x) => x !== null)
                .map((h, i) => (
                  <th key={i} scope="col" className={TH}>
                    {h}
                  </th>
                ))}
            </tr>
          </thead>
          <tbody>
            {rec.documents.map((d) => {
              const b = docBadge(d);
              return (
                <tr key={d.kind} className="[&:last-child>td]:border-0">
                  <td className={cx(TD, "font-semibold text-ink")}>
                    {d.label}
                    {d.note ? <div className="text-[12px] font-normal text-muted">{d.note}</div> : null}
                  </td>
                  <td className={TD}>
                    <Badge label={b.l} tone={b.tone} />
                  </td>
                  <td className={TD}>{d.receivedAt ? `${fdLong(d.receivedAt)}${d.receivedBy ? ` · ${d.receivedBy}` : ""}` : "—"}</td>
                  <td className={TD}>{d.verifiedAt ? `${fdLong(d.verifiedAt)}${d.verifiedBy ? ` · ${d.verifiedBy}` : ""}` : "—"}</td>
                  {hr ? (
                    <td className={cx(TD, "text-right")}>
                      <DocumentActions employeeId={rec.employee.id} doc={d} />
                    </td>
                  ) : null}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}

/* =============================================================== PAY & BANK */

function PayBank({ rec }: { rec: Rec }) {
  const e = rec.employee;
  const s = rec.money?.salary;
  return (
    <div className="flex flex-col gap-4">
      <section className={CARD}>
        <h2 className={H2}>Pay</h2>
        <div className="mt-3.5 grid grid-cols-2 gap-x-4 gap-y-3.5 lg:grid-cols-4">
          <Fact k="Salary allocated" mono>
            {money(s?.net)}
          </Fact>
          <Fact k="Conveyance" mono>
            {money(s?.conveyance)}
          </Fact>
          <Fact k="Other salary" mono>
            {money(s?.other)}
          </Fact>
          <Fact k="Gross / month" mono>
            {money(rec.money?.grossPaise)}
          </Fact>
        </div>
      </section>
      <section className={CARD}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className={H2}>Bank</h2>
          <PartStatus rec={rec} part="bank" empty={!e.bankName} />
        </div>
        <div className="mt-3.5 grid grid-cols-2 gap-x-4 gap-y-3.5 lg:grid-cols-4">
          <Fact k="Bank">{dash(e.bankName)}</Fact>
          <Fact k="IFSC" mono>
            {dash(e.ifsc)}
          </Fact>
          <Fact k="Account">
            <RevealId employeeId={e.id} field="bank" masked={e.accountMasked} canReveal />
          </Fact>
        </div>
      </section>
      <section className={CARD}>
        <h2 className={H2}>Salaries</h2>
        {rec.payslips.length === 0 ? <div className="mt-3 text-[13px] text-muted">No salary prepared yet.</div> : null}
        {rec.payslips.length ? (
          <div className="mt-3 overflow-x-auto">
            <table className="w-full min-w-[520px] border-separate border-spacing-0 overflow-clip rounded-[7px] text-[13px]">
              <thead>
                <tr>
                  {["Month", "Status", "Paid on", "In hand", ""].map((h, i) => (
                    <th key={i} scope="col" className={TH}>
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rec.payslips.map((p) => (
                  <tr key={p.id} className="[&:last-child>td]:border-0">
                    <td className={cx(TD, "font-semibold text-ink")}>{monthName(p.month)}</td>
                    <td className={TD}>
                      <Badge label={p.status} tone={p.status === "Paid" ? "success" : "warn"} />
                    </td>
                    <td className={TD}>{p.paidOn ? fdLong(p.paidOn) : "—"}</td>
                    <td className={cx(TD, "font-mono tabular-nums")}>{money(p.inHandPaise)}</td>
                    <td className={cx(TD, "text-right")}>
                      <a href={`/api/hrms/payslip/${p.id}`} target="_blank" rel="noopener" className="text-[12px] text-brand-hover no-underline hover:text-brand-deep">
                        Payslip
                      </a>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : null}
      </section>
    </div>
  );
}

/* ======================================================= ATTENDANCE & LEAVE */

function AttendanceLeave({ rec }: { rec: Rec }) {
  const a = rec.attendance;
  const day = a.today;
  return (
    <section className={CARD}>
      <h2 className={H2}>Attendance &amp; leave</h2>
      <div className="mt-3.5 grid grid-cols-2 gap-x-4 gap-y-3.5 lg:grid-cols-4">
        <Fact k="Today">{day?.checkIn ? `In ${day.checkIn}${day.checkOut ? ` · out ${day.checkOut}` : ""}${day.field ? " · field" : ""}` : "Not punched in"}</Fact>
        <Fact k="Days not checked out">{a.openDays}</Fact>
        <Fact k="Leave taken this year">{`${a.leaveTaken} day${a.leaveTaken === 1 ? "" : "s"}`}</Fact>
        <Fact k="Leave requests waiting">{a.leaveWaiting}</Fact>
      </div>
      <div className="mt-4 flex flex-wrap gap-4 text-[13px]">
        <Link href={hrmsLink("attendance", { scope: "all" })} className="text-brand-hover no-underline hover:text-brand-deep">
          Attendance register →
        </Link>
        <Link href={hrmsLink("leave", { scope: "all" })} className="text-brand-hover no-underline hover:text-brand-deep">
          Leave requests →
        </Link>
      </div>
      <p className="mt-3 text-[12px] text-muted">Leave balances are not shown — Mahek’s decision, the same on My HR and the phone.</p>
    </section>
  );
}

/* ========================================================== ADVANCE LEDGER */

function AdvanceLedger({ rec }: { rec: Rec }) {
  return (
    <section className={CARD}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className={H2}>Advance ledger</h2>
        <span className="text-[13px] text-body">
          Outstanding <b className="font-mono text-ink tabular-nums">{money(rec.money?.owedPaise ?? 0)}</b>
        </span>
      </div>
      {rec.ledger.length === 0 ? <div className="mt-3 text-[13px] text-muted">No advance given.</div> : null}
      {rec.ledger.length ? (
        <div className="mt-3 overflow-x-auto">
          <table className="w-full min-w-[560px] border-separate border-spacing-0 overflow-clip rounded-[7px] text-[13px]">
            <thead>
              <tr>
                {["Date", "What", "Given", "Recovered", "Balance"].map((h) => (
                  <th key={h} scope="col" className={TH}>
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rec.ledger.map((l, i) => (
                <tr key={i} className="[&:last-child>td]:border-0">
                  <td className={TD}>{fdLong(l.date)}</td>
                  <td className={cx(TD, "text-ink")}>{l.what}</td>
                  <td className={cx(TD, "font-mono tabular-nums")}>{l.givenPaise ? money(l.givenPaise) : ""}</td>
                  <td className={cx(TD, "font-mono tabular-nums")}>{l.recoveredPaise ? money(l.recoveredPaise) : ""}</td>
                  <td className={cx(TD, "font-mono font-semibold text-ink tabular-nums")}>{money(l.balancePaise)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
      <div className="mt-3 text-[13px]">
        <Link href={hrmsLink("advanceRequests", { scope: "all" })} className="text-brand-hover no-underline hover:text-brand-deep">
          Advance requests →
        </Link>
      </div>
    </section>
  );
}

/* ================================================================= ASSETS */

function Assets({ rec }: { rec: Rec }) {
  return (
    <section className={CARD}>
      <h2 className={H2}>Assets</h2>
      {rec.assets.length === 0 ? <div className="mt-3 text-[13px] text-muted">Nothing of the company&rsquo;s has been given to them.</div> : null}
      {rec.assets.length ? (
        <div className="mt-3 overflow-x-auto">
          <table className="w-full min-w-[560px] border-separate border-spacing-0 overflow-clip rounded-[7px] text-[13px]">
            <thead>
              <tr>
                {["Asset", "Qty", "Issued", "Status", "Returned"].map((h) => (
                  <th key={h} scope="col" className={TH}>
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rec.assets.map((a) => (
                <tr key={a.id} className="[&:last-child>td]:border-0">
                  <td className={cx(TD, "font-semibold text-ink")}>
                    {a.name}
                    <div className="text-[12px] font-normal text-muted">{a.code}</div>
                  </td>
                  <td className={TD}>{a.qty}</td>
                  <td className={TD}>{fdLong(a.date)}</td>
                  <td className={TD}>
                    <Badge label={a.status} tone={a.status === "Restored" ? "muted" : "brand"} />
                  </td>
                  <td className={TD}>{a.restoredOn ? fdLong(a.restoredOn) : "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
      <div className="mt-3 text-[13px]">
        <Link href={hrmsLink("assignments", { scope: "all" })} className="text-brand-hover no-underline hover:text-brand-deep">
          Asset assignments →
        </Link>
      </div>
    </section>
  );
}

/* ============================================================ PERFORMANCE */

function Performance() {
  return (
    <section className={CARD}>
      <h2 className={H2}>Performance</h2>
      <p className="mt-2 text-[13px] text-body">The score is worked out month by month from hours, punctuality and — for a salesman — field work and sales, on the Performance screen.</p>
      <div className="mt-3 text-[13px]">
        <Link href={hrmsLink("kpi")} className="text-brand-hover no-underline hover:text-brand-deep">
          Performance →
        </Link>
      </div>
    </section>
  );
}

/* ================================================================ HISTORY */

const REVEALED: Record<string, string> = { aadhaar: "Aadhaar", pan: "PAN", bank: "Bank account" };

function History({ rec }: { rec: Rec }) {
  return (
    <div className="flex flex-col gap-4">
      <section className={CARD}>
        <h2 className={H2}>History</h2>
        {rec.history.length === 0 ? <div className="mt-3 text-[13px] text-muted">Nothing changed on HRMS yet.</div> : null}
        <div className="mt-3 flex flex-col">
          {rec.history.map((h) => (
            <div key={h.id} className="flex flex-wrap items-baseline justify-between gap-2 border-b border-divider py-2.5 text-[13px] last:border-0">
              <div className="min-w-0">
                <div className="font-semibold text-ink">{h.what}</div>
                {h.detail ? <div className={K}>{h.detail}</div> : null}
              </div>
              <div className={cx(K, "whitespace-nowrap")}>
                {fdLong(h.at)}
                {h.by ? ` · ${h.by}` : ""}
              </div>
            </div>
          ))}
        </div>
      </section>
      {rec.access === "hr" ? (
        <section className={CARD}>
          <h2 className={H2}>ID numbers revealed</h2>
          {rec.reveals.length === 0 ? <div className="mt-3 text-[13px] text-muted">Nobody has revealed a full ID number on this record.</div> : null}
          {rec.reveals.length ? (
            <div className="mt-3 overflow-x-auto">
              <table className="w-full min-w-[520px] border-separate border-spacing-0 overflow-clip rounded-[7px] text-[13px]">
                <thead>
                  <tr>
                    {["When", "Who", "Number", "Why"].map((h) => (
                      <th key={h} scope="col" className={TH}>
                        {h}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {rec.reveals.map((r) => (
                    <tr key={r.id} className="[&:last-child>td]:border-0">
                      <td className={TD}>{fdLong(r.at)}</td>
                      <td className={cx(TD, "text-ink")}>{r.by ?? "—"}</td>
                      <td className={TD}>{REVEALED[r.field] ?? r.field}</td>
                      <td className={TD}>{r.reason}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}
        </section>
      ) : null}
    </div>
  );
}
