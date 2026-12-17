import Link from "next/link";
import { cx } from "@/components/ui/primitives";
import { fd, fdLong } from "@/lib/erp/ui";
import { APP_TIMEZONE } from "@/lib/business-date";
import { ADMIN } from "@/lib/admin-routes";
import type { PolicyDetail, PolicyRegister, PolicyRow } from "@/lib/hrms/services/policies-register";
import type { AccessCard, AuditLine, AuditQuery, MatrixRow } from "@/lib/hrms/services/policies-control";
import { AckButton, DraftForm, PolicyForm, RetirePolicy } from "./policies-forms";

/**
 * POLICIES (Dec 2026 canvas, "Policies, approvals and audit"), as three tabs.
 * Server components; the forms are `policies-forms.tsx`. Every figure is the
 * register's (`services/policies-register.ts`) or read from the rules and the
 * audit log (`services/policies-control.ts`) — nothing typed here.
 */

const PILL = "inline-flex h-[22px] items-center gap-1 rounded-[5px] px-2 text-[12px] font-semibold whitespace-nowrap";
const BTN = "inline-flex items-center justify-center gap-1.5 rounded-[7px] border text-[13px] font-semibold no-underline hover:no-underline";
const BTN_PLAIN = `${BTN} border-line-strong bg-surface text-ink hover:bg-canvas hover:text-ink`;
const BTN_MAIN = `${BTN} border-brand bg-brand text-white hover:bg-brand-hover hover:text-white`;
const TH = "bg-heading px-3 py-2.5 text-left text-[11px] font-bold tracking-[0.05em] text-white uppercase";
const TD = "border-b border-divider px-3 py-2.5 text-body";
const TABLE = "w-full border-separate border-spacing-0 overflow-clip rounded-[7px] text-[13px]";

const stamp = (iso: string) =>
  new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hour12: false, timeZone: APP_TIMEZONE }).format(new Date(iso));
const dayOf = (iso: string) => new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: APP_TIMEZONE }).format(new Date(iso));

function Head({ title, sub, right }: { title: string; sub: string; right?: React.ReactNode }) {
  return (
    <div className="flex flex-wrap items-end justify-between gap-3">
      <div>
        <h1 className="text-[22px] leading-7 font-bold tracking-[-0.02em] text-ink">{title}</h1>
        <div className="mt-1 text-[13px] text-muted">{sub}</div>
      </div>
      {right}
    </div>
  );
}

/* =============================================================== policies */

function StatusPill({ r }: { r: PolicyRow }) {
  if (r.status === "signed_off") return <span className={cx(PILL, "bg-success-soft text-success")}>Signed off</span>;
  if (r.status === "draft") return <span className={cx(PILL, "bg-warn-soft text-warn-ink")}>Draft{r.draft?.pendingWith ? ` · ${r.draft.pendingWith}` : ""}</span>;
  return <span className={cx(PILL, "bg-canvas text-body")}>Decision needed</span>;
}

export function PoliciesView({
  tabs,
  reg,
  detail,
  offices,
  adding,
  editing,
}: {
  tabs: React.ReactNode;
  reg: PolicyRegister;
  detail: PolicyDetail | null;
  offices: string[];
  adding: boolean;
  editing: boolean;
}) {
  const toAck = reg.rows.filter((r) => r.live && r.needsAck && r.mine.meant && !r.mine.ackedAt).length;
  const badges = reg.manage ? (
    <div className="flex flex-wrap gap-2">
      <span className={cx(PILL, "h-[30px] bg-success-soft text-success")}>{reg.counts.signedOff} signed off</span>
      <span className={cx(PILL, "h-[30px] bg-warn-soft text-warn-ink")}>{reg.counts.draft} draft</span>
      <span className={cx(PILL, "h-[30px] bg-canvas text-body")}>{reg.counts.decision} awaiting a decision</span>
      {adding ? null : (
        <Link href="/hrms/policies?new=1" className={cx(BTN_MAIN, "h-[30px] px-3")}>
          Add a policy
        </Link>
      )}
    </div>
  ) : (
    <div className="flex flex-wrap gap-2">
      <span className={cx(PILL, "h-[30px]", toAck ? "bg-warn-soft text-warn-ink" : "bg-success-soft text-success")}>{toAck ? `${toAck} to acknowledge` : "All acknowledged"}</span>
    </div>
  );
  return (
    <div className="flex flex-col gap-[18px] px-7 pt-6 pb-12">
      <Head title="Policies" sub="Every rule HRMS applies, with its version, where it applies and who signed it off." right={badges} />
      {tabs}

      {adding && reg.manage ? (
        <section className="rounded-[8px] border border-line bg-surface p-4">
          <div className="flex items-center justify-between">
            <h2 className="text-[15px] font-bold text-ink">Add a policy</h2>
            <Link href="/hrms/policies" className="text-[13px] text-brand-hover">
              Close
            </Link>
          </div>
          <div className="mt-1 text-[12px] text-muted">It enters the register as &ldquo;Decision needed&rdquo;; write and publish a version to sign it off.</div>
          <div className="mt-3">
            <PolicyForm offices={offices} />
          </div>
        </section>
      ) : null}

      <section className="rounded-[8px] border border-line bg-surface p-4">
        {reg.rows.length === 0 ? (
          <div className="text-[13px] text-muted">
            {reg.manage ? "The register is empty. Add the rules HRMS applies — salary advance, pay dates, office hours — and publish a version of each." : "No policy is published for you yet."}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className={cx(TABLE, "min-w-[860px]")}>
              <thead>
                <tr>
                  {[
                    ["Policy", "27%"],
                    ["Applies to", "21%"],
                    ["Version", "10%"],
                    ["Effective", "13%"],
                    ["Status", "17%"],
                    ["Signed by", "12%"],
                  ].map(([h, w]) => (
                    <th key={h} scope="col" style={{ width: w }} className={TH}>
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {reg.rows.map((r) => (
                  <tr key={r.id} className={cx("[&:last-child>td]:border-0", detail?.row.id === r.id && "bg-brand-softer")}>
                    <td className={TD}>
                      <Link href={`/hrms/policies?p=${r.id}`} scroll={false} className="font-semibold text-ink no-underline hover:text-brand-hover">
                        {r.title}
                      </Link>
                      {r.summary ? <div className="text-[12px] text-muted">{r.summary}</div> : null}
                    </td>
                    <td className={TD}>{r.appliesTo}</td>
                    <td className={TD}>{r.live ? `v${r.live.version}` : r.draft ? "draft" : "—"}</td>
                    <td className={TD}>{r.live?.effectiveOn ? fdLong(r.live.effectiveOn) : "—"}</td>
                    <td className={TD}>
                      <StatusPill r={r} />
                      {r.acks ? (
                        <div className={cx("mt-1 text-[12px]", r.acks.done < r.acks.of ? "text-warn-ink" : "text-muted")}>
                          {r.acks.done} of {r.acks.of} acknowledged
                        </div>
                      ) : null}
                      {r.live && r.draft ? <div className="mt-1 text-[12px] text-muted">v{r.live.version + 1} in draft</div> : null}
                      {!reg.manage && r.needsAck ? (
                        <div className="mt-1 text-[12px]">{r.mine.ackedAt ? <span className="text-success">You acknowledged {dayOf(r.mine.ackedAt)}</span> : <AckButton versionId={r.live!.id} />}</div>
                      ) : null}
                    </td>
                    <td className={TD}>{r.live?.signedBy ?? <span className="text-[12px] text-muted">—</span>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {detail ? <PolicyPanel d={detail} manage={reg.manage} offices={offices} editing={editing} /> : null}
    </div>
  );
}

function PolicyPanel({ d, manage, offices, editing }: { d: PolicyDetail; manage: boolean; offices: string[]; editing: boolean }) {
  const r = d.row;
  const next = Math.max(0, ...d.versions.map((v) => v.version ?? 0)) + 1;
  const notYet = d.people.filter((p) => !p.ackedAt);
  return (
    <section className="flex flex-wrap rounded-[8px] border border-line bg-surface">
      <div className="min-w-0 flex-[2_1_480px] border-r border-divider p-[18px]">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <div className="text-[12px] text-muted">{r.appliesTo}</div>
            <h2 className="mt-0.5 text-[18px] font-bold text-ink">{r.title}</h2>
            {r.summary ? <div className="mt-0.5 text-[13px] text-muted">{r.summary}</div> : null}
          </div>
          <div className="flex items-center gap-2">
            <StatusPill r={r} />
            {manage && !editing ? (
              <Link href={`/hrms/policies?p=${r.id}&edit=1`} scroll={false} className={cx(BTN_PLAIN, "h-8 px-3")}>
                Edit
              </Link>
            ) : null}
            <Link href="/hrms/policies" scroll={false} className="text-[13px] text-brand-hover">
              Close
            </Link>
          </div>
        </div>
        {manage && editing ? (
          <div className="mt-4 rounded-[8px] border border-divider p-3">
            <PolicyForm
              policyId={r.id}
              offices={offices}
              initial={{ title: r.title, summary: r.summary ?? "", appliesTo: r.appliesTo, offices: r.audienceOffices, needsAck: r.needsAck }}
            />
          </div>
        ) : null}

        <h3 className="mt-5 text-[14px] font-bold text-ink">{r.live ? `In force · v${r.live.version}` : "Not in force yet"}</h3>
        {r.live ? (
          <>
            <div className="mt-1 text-[12px] text-muted">
              Effective {r.live.effectiveOn ? fdLong(r.live.effectiveOn) : "—"} · signed off by {r.live.signedBy ?? "—"} · published {dayOf(r.live.publishedAt)}
              {r.live.publishedBy ? ` by ${r.live.publishedBy}` : ""}
            </div>
            <div className="mt-3 text-[13px] leading-[21px] whitespace-pre-wrap text-body">{r.live.body}</div>
            {!manage && r.needsAck ? (
              <div className="mt-3">{r.mine.ackedAt ? <span className="text-[13px] text-success">You acknowledged this version on {dayOf(r.mine.ackedAt)}.</span> : <AckButton versionId={r.live.id} label="I have read it — acknowledge" />}</div>
            ) : null}
          </>
        ) : (
          <div className="mt-1 text-[13px] text-muted">No version has been published. Until one is, nobody is asked to acknowledge it.</div>
        )}

        {manage ? (
          <div className="mt-5 border-t border-divider pt-4">
            <h3 className="text-[14px] font-bold text-ink">{r.draft ? "The draft" : "Next version"}</h3>
            <div className="mt-3">
              <DraftForm key={r.draft?.updatedAt ?? "none"} policyId={r.id} draft={r.draft} nextVersion={next} />
            </div>
          </div>
        ) : null}

        {manage && d.versions.length ? (
          <div className="mt-5 overflow-x-auto">
            <table className={cx(TABLE, "min-w-[520px]")}>
              <thead>
                <tr>
                  {["Version", "Effective", "Signed off by", "Published", "Acknowledged"].map((h) => (
                    <th key={h} scope="col" className={TH}>
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {d.versions.map((v) => (
                  <tr key={v.id} className="[&:last-child>td]:border-0">
                    <td className={TD}>
                      v{v.version} {v.status === "superseded" ? <span className="text-[12px] text-muted">· replaced</span> : null}
                    </td>
                    <td className={TD}>{v.effectiveOn ? fdLong(v.effectiveOn) : "—"}</td>
                    <td className={TD}>{v.signedBy ?? "—"}</td>
                    <td className={TD}>
                      {v.publishedAt ? fd(v.publishedAt.slice(0, 10)) : "—"}
                      {v.publishedBy ? <span className="text-[12px] text-muted"> · {v.publishedBy}</span> : null}
                    </td>
                    <td className={TD}>{v.acks}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : null}
        {manage ? (
          <div className="mt-4">
            <RetirePolicy policyId={r.id} />
          </div>
        ) : null}
      </div>

      {manage ? (
        <div className="flex min-w-0 flex-[1_1_300px] flex-col gap-3 p-[18px]">
          <h3 className="text-[14px] font-bold text-ink">{r.live ? (r.needsAck ? `Who has not acknowledged v${r.live.version}` : "Acknowledgement not asked") : "Acknowledgements"}</h3>
          {!r.live ? <div className="text-[13px] text-muted">Asked for once a version is published.</div> : null}
          {r.live && r.needsAck ? (
            <>
              <div className="text-[12px] text-muted">
                {notYet.length} of {d.people.length} still to acknowledge
              </div>
              <div className="flex max-h-[420px] flex-col overflow-y-auto text-[13px]">
                {d.people.map((p) => (
                  <div key={p.employeeId} className="flex items-center justify-between gap-3 border-b border-divider py-2 last:border-0">
                    <div className="min-w-0">
                      <div className="truncate text-ink">{p.name}</div>
                      <div className="text-[12px] text-muted">{[p.code, p.office].filter(Boolean).join(" · ")}</div>
                    </div>
                    {p.ackedAt ? <span className={cx(PILL, "bg-success-soft text-success")}>{dayOf(p.ackedAt)}</span> : <span className={cx(PILL, "bg-warn-soft text-warn-ink")}>Not yet</span>}
                  </div>
                ))}
              </div>
            </>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

/* ========================================================= approval matrix */

export function MatrixView({ tabs, rows, admin }: { tabs: React.ReactNode; rows: MatrixRow[]; admin: boolean }) {
  return (
    <div className="flex flex-col gap-[18px] px-7 pt-6 pb-12">
      <Head title="Policies" sub="Every rule HRMS applies, with its version, where it applies and who signed it off." />
      {tabs}
      <section className="rounded-[8px] border border-line bg-surface p-4">
        <div className="flex items-center justify-between">
          <h2 className="text-[15px] font-bold text-ink">Approval matrix</h2>
          {admin ? (
            <Link href={ADMIN.accessFor("hrms")} className="text-[13px] text-brand-hover" title="Who holds each power is set on the Access screen; the order of the steps is the handlers' own">
              Edit
            </Link>
          ) : null}
        </div>
        <div className="mt-1 text-[12px] text-muted">Who acts, in order — as the HRMS enforces it today. Names are who holds each step now; the steps change only with the rules in the code.</div>
        <div className="mt-1.5">
          {rows.map((m) => (
            <div key={m.what} className="flex flex-wrap items-start gap-x-2 gap-y-1.5 border-b border-divider py-[11px] last:border-0">
              <Link href={m.href} className="w-[150px] flex-none text-[13px] font-semibold text-ink no-underline hover:text-brand-hover">
                {m.what}
              </Link>
              <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
                  {m.steps.map((alts, i) => (
                    <span key={i} className="contents">
                      {i > 0 ? <span className="text-[12px] text-faint">→</span> : null}
                      {alts.map((a, j) => (
                        <span key={`${i}-${j}`} className="contents">
                          {j > 0 ? <span className="text-[12px] text-faint">or</span> : null}
                          <span
                            className="inline-flex h-[26px] items-center rounded-[6px] border border-line bg-canvas px-[9px] text-[12px] font-semibold whitespace-nowrap text-ink"
                            title={a.role === "self" ? "The person the policy applies to" : a.holders.length ? a.holders.join(", ") : "Nobody holds this today"}
                          >
                            {a.label}
                            {a.role !== "self" ? <span className={cx("ml-1.5 font-normal", a.holders.length ? "text-muted" : "text-danger")}>{a.holders.length}</span> : null}
                          </span>
                        </span>
                      ))}
                    </span>
                  ))}
                </div>
                <div className="text-[12px] text-muted">{m.rule}</div>
              </div>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}

/* ========================================================== access & audit */

export function AccessAndAudit({
  tabs,
  cards,
  lines,
  actors,
  query,
}: {
  tabs: React.ReactNode;
  cards: AccessCard[];
  lines: AuditLine[];
  actors: { id: string; name: string }[];
  query: AuditQuery;
}) {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries({ who: query.who, q: query.q, from: query.from, to: query.to, all: query.all ? "1" : "" })) if (v) qs.set(k, v);
  const filtered = qs.toString().length > 0;
  return (
    <div className="flex flex-col gap-[18px] px-7 pt-6 pb-12">
      <Head title="Policies" sub="Every rule HRMS applies, with its version, where it applies and who signed it off." />
      {tabs}
      <section className="rounded-[8px] border border-line bg-surface p-4">
        <h2 className="text-[15px] font-bold text-ink">Who sees what</h2>
        <div className="mt-3 grid grid-cols-1 gap-2.5 sm:grid-cols-2 xl:grid-cols-3">
          {cards.map((c) => (
            <div key={c.who} className="rounded-[8px] border border-divider px-3 py-2.5">
              <div className="text-[13px] font-semibold text-ink">{c.who}</div>
              <div className="text-[12px] text-muted">{c.sees}</div>
              {c.who !== "Employee" ? (
                <div className="mt-1 text-[12px] text-body" title={c.people.join(", ")}>
                  {c.people.length ? `${c.people.slice(0, 4).join(", ")}${c.people.length > 4 ? ` +${c.people.length - 4}` : ""}` : "Nobody today"}
                </div>
              ) : null}
            </div>
          ))}
        </div>
      </section>

      <section className="rounded-[8px] border border-line bg-surface p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-[15px] font-bold text-ink">Audit trail · sensitive changes</h2>
          <div className="flex gap-2">
            <details className="relative" open={filtered}>
              <summary className={cx(BTN_PLAIN, "h-8 cursor-pointer list-none px-3.5 [&::-webkit-details-marker]:hidden")}>Filter</summary>
              <form action="/hrms/policies" className="absolute right-0 z-10 mt-1 grid w-[280px] gap-2 rounded-[7px] border border-line bg-surface p-3 shadow-pop">
                <input type="hidden" name="tab" value="audit" />
                <label className="grid gap-1 text-[12px] text-muted">
                  Who
                  <select name="who" defaultValue={query.who ?? ""} className="h-8 rounded-control border border-line bg-surface px-2 text-[13px] text-ink">
                    <option value="">Anybody</option>
                    {actors.map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.name}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="grid gap-1 text-[12px] text-muted">
                  What
                  <input name="q" defaultValue={query.q ?? ""} placeholder="salary, leave, policy…" className="h-8 rounded-control border border-line bg-surface px-2 text-[13px] text-ink" />
                </label>
                <div className="grid grid-cols-2 gap-2">
                  <label className="grid gap-1 text-[12px] text-muted">
                    From
                    <input type="date" name="from" defaultValue={query.from ?? ""} className="h-8 rounded-control border border-line bg-surface px-2 text-[13px] text-ink" />
                  </label>
                  <label className="grid gap-1 text-[12px] text-muted">
                    To
                    <input type="date" name="to" defaultValue={query.to ?? ""} className="h-8 rounded-control border border-line bg-surface px-2 text-[13px] text-ink" />
                  </label>
                </div>
                <label className="flex items-center gap-2 text-[12px] text-body">
                  <input type="checkbox" name="all" value="1" defaultChecked={query.all} className="accent-brand" />
                  Include punches and breaks
                </label>
                <div className="flex gap-2">
                  <button type="submit" className={cx(BTN_MAIN, "h-8 cursor-pointer px-3")}>
                    Apply
                  </button>
                  <Link href="/hrms/policies?tab=audit" className={cx(BTN_PLAIN, "h-8 px-3")}>
                    Clear
                  </Link>
                </div>
              </form>
            </details>
            <a href={`/hrms/policies/audit-export${qs.toString() ? `?${qs}` : ""}`} className={cx(BTN_PLAIN, "h-8 px-3.5")}>
              Export
            </a>
          </div>
        </div>
        <div className="mt-3 overflow-x-auto">
          {lines.length === 0 ? (
            <div className="text-[13px] text-muted">Nothing recorded{filtered ? " for this filter" : ""}.</div>
          ) : (
            <table className={cx(TABLE, "min-w-[860px]")}>
              <thead>
                <tr>
                  {[
                    ["When", "13%"],
                    ["Who", "15%"],
                    ["What", "22%"],
                    ["Old → new", "22%"],
                    ["Reason", "28%"],
                  ].map(([h, w]) => (
                    <th key={h} scope="col" style={{ width: w }} className={TH}>
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {lines.map((l) => (
                  <tr key={l.id} className="[&:last-child>td]:border-0">
                    <td className={cx(TD, "whitespace-nowrap")}>{stamp(l.at)}</td>
                    <td className={TD}>{l.who}</td>
                    <td className={TD}>{l.what}</td>
                    <td className={TD}>{l.change ?? <span className="text-[12px] text-muted">—</span>}</td>
                    <td className={TD}>{l.reason ?? <span className="text-[12px] text-muted">—</span>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {lines.length >= 100 ? <div className="mt-2 text-[12px] text-muted">The latest 100. Filter, or export for more.</div> : null}
        </div>
      </section>
    </div>
  );
}
