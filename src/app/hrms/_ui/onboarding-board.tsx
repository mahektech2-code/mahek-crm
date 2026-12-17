import Link from "next/link";
import { cx } from "@/components/ui/primitives";
import { inr } from "@/lib/erp/ui";
import { ONB_STAGES, type OnbBoard, type OnbDetail, type OnbDocLine } from "@/lib/hrms/services/onboarding-hire";

/**
 * ONBOARDING (Dec 2026 canvas, "Onboarding") — eight stages from "selected"
 * to induction, and the picked person's record below. Everything is READ
 * from Hire; every act is a link into Hire, where it is done. A server
 * component: picking a card is a link (`?a=`), not state.
 */

const BTN = "inline-flex items-center justify-center gap-1.5 rounded-[7px] border text-[13px] font-semibold no-underline hover:no-underline";
const BTN_PLAIN = `${BTN} border-line-strong bg-surface text-ink hover:bg-canvas hover:text-ink`;
const BTN_MAIN = `${BTN} border-brand bg-brand text-white hover:bg-brand-hover hover:text-white`;
const BTN_OFF = `${BTN} cursor-not-allowed border-line-strong bg-surface text-ink opacity-55`;
const PILL = "inline-flex h-[22px] items-center gap-1 rounded-[5px] px-2 text-[12px] font-semibold whitespace-nowrap";

const NO_HIRE = "Hire is not on your account — onboarding is done there. Ask for it on the Access screen.";

export function OnboardingScreen({ board, detail }: { board: OnbBoard; detail: OnbDetail | null }) {
  const hire = board.hire;
  return (
    <div className="flex flex-col gap-[18px] px-7 pt-6 pb-12">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-[22px] leading-7 font-bold tracking-[-0.02em] text-ink">Onboarding</h1>
          <div className="mt-1 text-[13px] text-muted">From &ldquo;selected&rdquo; to first day on the floor. Candidates arrive here from Hire.</div>
        </div>
        <div className="flex gap-2">
          {hire ? (
            <>
              <Link href="/hire/blueprints" className={cx(BTN_PLAIN, "h-9 px-3.5")} title="Each role's onboarding checklist — documents, assets, induction and setup — is part of its blueprint in Hire">
                Checklist templates
              </Link>
              <Link href="/hire/decisions" className={cx(BTN_MAIN, "h-9 px-3.5")} title="Onboarding starts when a candidate is advanced at the decision gate in Hire">
                Start onboarding
              </Link>
            </>
          ) : (
            <>
              <span className={cx(BTN_OFF, "h-9 px-3.5")} title={NO_HIRE}>
                Checklist templates
              </span>
              <span className={cx(BTN_OFF, "h-9 px-3.5")} title={NO_HIRE}>
                Start onboarding
              </span>
            </>
          )}
        </div>
      </div>

      <div className="overflow-x-auto pb-1">
        <div className="flex min-w-max gap-2.5">
          {ONB_STAGES.map((st) => {
            const cards = board.cards.filter((c) => c.stage === st.n);
            return (
              <div key={st.n} className="flex w-[188px] flex-none flex-col gap-2 rounded-[8px] bg-line p-2">
                <div className="flex items-center justify-between px-1 pt-1 pb-0.5 text-[12px] font-bold text-ink">
                  {st.n} · {st.label} <span>{cards.length}</span>
                </div>
                {cards.map((c) => {
                  const on = detail?.card.id === c.id;
                  return (
                    <Link
                      key={c.id}
                      href={`/hrms/onboarding?a=${c.id}`}
                      scroll={false}
                      className={cx(
                        "block rounded-[7px] border bg-surface p-2.5 text-[12px] text-muted no-underline hover:no-underline",
                        on ? "border-brand ring-2 ring-brand-soft" : "border-line hover:border-line-strong",
                      )}
                    >
                      <b className="mb-0.5 block text-[13px] text-ink">{c.name}</b>
                      {[c.role, c.location].filter(Boolean).join(" · ")}
                      <br />
                      <span className={cx(c.tone === "late" && "font-semibold text-danger", c.tone === "held" && "font-semibold text-warn-ink", c.tone === "done" && "font-semibold text-success")}>{c.line}</span>
                    </Link>
                  );
                })}
              </div>
            );
          })}
        </div>
      </div>

      {detail ? <Detail d={detail} hire={hire} /> : <Empty />}
    </div>
  );
}

function Empty() {
  return (
    <section className="rounded-[8px] border border-line bg-surface p-[18px] text-[13px] text-muted">
      Nobody is being onboarded. When a candidate is advanced at the decision gate in Hire, they appear here on Selected.
    </section>
  );
}

const ICON: Record<OnbDocLine["state"], { cls: string; path: string }> = {
  verified: { cls: "text-success", path: "M8 12l3 3 5-6" },
  waived: { cls: "text-faint", path: "M8 12h8" },
  to_verify: { cls: "text-warn", path: "M12 7v6M12 16v.5" },
  requested: { cls: "text-danger", path: "M9 9l6 6M15 9l-6 6" },
  failed: { cls: "text-danger", path: "M9 9l6 6M15 9l-6 6" },
  missing: { cls: "text-danger", path: "M9 9l6 6M15 9l-6 6" },
};

function Detail({ d, hire }: { d: OnbDetail; hire: boolean }) {
  const c = d.card;
  const stage = ONB_STAGES[c.stage - 1];
  const toVerify = d.docs.filter((x) => x.state === "to_verify").length;
  const line = [
    c.role,
    c.location,
    d.joining ? `joins ${d.joining}` : null,
    d.grossMonthPaise != null ? `${inr(d.grossMonthPaise)} gross a month` : null,
    d.ctcPaise ? `${inr(d.ctcPaise)} CTC a year` : null,
  ]
    .filter(Boolean)
    .join(" · ");
  const docHref = `/hire/documents?app=${c.id}`;
  const act = (label: string, href: string, title?: string) =>
    hire ? (
      <Link href={href} className={cx(BTN_PLAIN, "h-9 px-3.5")} title={title}>
        {label}
      </Link>
    ) : (
      <span className={cx(BTN_OFF, "h-9 px-3.5")} title={NO_HIRE}>
        {label}
      </span>
    );
  const missing = d.docs.filter((x) => x.state === "missing" || x.state === "requested" || x.state === "failed").map((x) => x.label);
  return (
    <section className="flex flex-wrap rounded-[8px] border border-line bg-surface">
      <div className="min-w-0 flex-[2_1_480px] border-r border-divider p-[18px]">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <div className="text-[12px] text-muted">
              {stage.label} · step {c.stage} of 8
            </div>
            <h2 className="mt-0.5 text-[18px] font-bold text-ink">{c.name}</h2>
            <div className="mt-0.5 text-[13px] text-muted">{line}</div>
          </div>
          {d.docsDue ? (
            <span className={cx(PILL, "bg-warn-soft text-warn-ink")}>
              {d.docsDue} document{d.docsDue === 1 ? "" : "s"} due
            </span>
          ) : (
            <span className={cx(PILL, "bg-success-soft text-success")}>Documents complete</span>
          )}
        </div>

        <div className="mt-4 grid grid-cols-2 gap-2.5">
          <div className={cx("rounded-[8px] border p-3", d.asked.count ? "border-brand bg-brand-softer" : "border-line")}>
            <div className="text-[13px] font-semibold text-ink">They send it themselves</div>
            <div className="mt-0.5 text-[12px] text-muted">
              {d.asked.count ? `Asked for ${d.asked.count} document${d.asked.count === 1 ? "" : "s"} from Hire${d.asked.first ? ` · first on ${d.asked.first}` : ""}` : "Nothing asked of them yet — Hire's “Ask for documents” sends the list."}
            </div>
          </div>
          <div className={cx("rounded-[8px] border p-3", d.asked.count ? "border-line" : "border-brand bg-brand-softer")}>
            <div className="text-[13px] font-semibold text-ink">HR enters it for them</div>
            <div className="mt-0.5 text-[12px] text-muted">For anyone who can&rsquo;t use the form: HR uploads in Hire, and still verifies.</div>
          </div>
        </div>

        <div className="mt-4 flex flex-col text-[13px]">
          {d.docs.length === 0 ? <div className="py-2 text-muted">This role&rsquo;s blueprint asks for no documents.</div> : null}
          {d.docs.map((x) => {
            const ic = ICON[x.state];
            return (
              <div key={x.key} className="grid grid-cols-[22px_1fr_auto_auto] items-center gap-2.5 border-b border-divider py-[9px] last:border-0">
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" aria-hidden="true" className={ic.cls}>
                  <circle cx="12" cy="12" r="9" />
                  <path d={ic.path} />
                </svg>
                <span className={x.state === "waived" ? "text-muted" : "text-ink"}>{x.label}</span>
                <span className="text-[12px] text-muted">{x.note}</span>
                {x.state === "verified" ? (
                  <span className={cx(PILL, "bg-success-soft text-success")}>Verified</span>
                ) : x.state === "waived" ? (
                  <span className={cx(PILL, "bg-canvas text-body")}>Not applicable · HR noted</span>
                ) : x.state === "to_verify" ? (
                  hire ? (
                    <Link href={docHref} className={cx(BTN_PLAIN, "h-7 px-3")}>
                      Verify
                    </Link>
                  ) : (
                    <span className={cx(PILL, "bg-warn-soft text-warn-ink")}>To verify</span>
                  )
                ) : hire ? (
                  <Link href={docHref} className="text-[13px] font-medium text-brand-hover">
                    {x.state === "failed" ? "Ask again" : "Remind"}
                  </Link>
                ) : (
                  <span className={cx(PILL, "bg-danger-soft text-danger")}>{x.state === "failed" ? "Failed" : "Missing"}</span>
                )}
              </div>
            );
          })}
        </div>
        <div className="mt-4 flex flex-wrap gap-2">
          {missing.length ? act("Send reminder", docHref, `Ask again for: ${missing.join(", ")}`) : null}
          {toVerify ? act(`Verify ${toVerify}`, docHref) : null}
          {d.docsDue ? (
            <span className={cx(BTN_OFF, "h-9 px-3.5")} title={`${missing.length ? missing.join(", ") : "Documents"} still to come in and be verified. Hire moves them on by itself once every required document is verified.`}>
              Move to verification
            </span>
          ) : (
            act("Open in Hire", c.hireHref, "Where the next step is done")
          )}
          {hire ? (
            <Link href={c.recordHref} className="inline-flex h-9 items-center px-1 text-[13px] font-medium text-brand-hover">
              Candidate record →
            </Link>
          ) : null}
        </div>
      </div>

      <div className="flex min-w-0 flex-[1_1_300px] flex-col gap-[18px] p-[18px]">
        <div>
          <h3 className="text-[14px] font-bold text-ink">Ready for day one</h3>
          <div className="mt-2.5 flex flex-col gap-2 text-[13px]">
            {d.ready.map((r) => (
              <div key={r.label} className="flex justify-between gap-3">
                <span>{r.label}</span>
                <span className={cx(PILL, r.tone === "done" ? "bg-success-soft text-success" : "bg-canvas text-body")}>{r.value}</span>
              </div>
            ))}
          </div>
        </div>
        <div>
          <h3 className="text-[14px] font-bold text-ink">Induction &amp; training</h3>
          <div className="mt-2.5 flex flex-col gap-2 text-[13px]">
            {d.induction.length + d.training.length === 0 ? <div className="text-muted">No induction or training track on this role&rsquo;s blueprint.</div> : null}
            {d.induction.map((t) => (
              <div key={`i-${t.label}`} className="flex justify-between gap-3">
                <span>{t.label}</span>
                <span className="text-[12px] text-muted">{t.note}</span>
              </div>
            ))}
            {d.training.map((t) => (
              <div key={`t-${t.label}`} className="flex justify-between gap-3">
                <span>{t.label}</span>
                <span className={cx("text-[12px]", t.note.startsWith("Retraining") ? "font-semibold text-danger" : "text-muted")}>{t.note}</span>
              </div>
            ))}
            {d.trackTitle ? <div className="text-[12px] text-muted">Track: {d.trackTitle}</div> : null}
          </div>
        </div>
        <div className="rounded-[8px] border border-divider bg-canvas p-3 text-[12px] leading-[18px] text-muted">
          Provisioning in Hire creates their MahekOne account from these details — nothing typed twice. Their HRMS employee record is signed up on People and linked to that account
          {d.employeeRecord?.linked ? ` (linked: ${d.employeeRecord.code})` : ""}; payroll picks them up from it.
        </div>
      </div>
    </section>
  );
}
